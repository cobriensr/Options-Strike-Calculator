/**
 * GexLandscape with the REAL useGexLandscapeData hook and only `fetch`
 * stubbed. `GexLandscape.test.tsx` mocks the hook file-wide, so it can't
 * see what the two do together. Three things only show up here:
 *
 *   1. The age on screen is the one the hook measured: the response's
 *      `ageSec` plus its `Age` header, then the 15 s tick.
 *   2. The panel settles. The hook once built new arrays and Maps on every
 *      render; the panel mirrors `timestamps` into state and feeds `strikes`
 *      to the Top 5 tracker, and both effects re-fired on the new identity,
 *      so it re-rendered in a loop (hundreds to thousands of commits a
 *      second). A `<Profiler>` commit count over a quiet interval is the
 *      regression guard.
 *   3. A scrub's age never reads as live, and a session edge refetches.
 *   4. The last session's strikes, held across the open, are gone on the
 *      render of the flip, before the refetch lands.
 *   5. The Top 5 pills. The panel mirrors the capture minutes into state one
 *      commit after the strikes arrive, so the tracker once saw each poll's
 *      new strikes under the previous poll's minute, then again under the new
 *      one: NEW never showed and ANCHOR landed late or on the wrong strike.
 *   6. A scrub leaves no trace on the live pills: no ANCHOR while scrubbed, and
 *      back on live the pills a scrub left are what a pause would have left.
 */

import { Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import GexLandscape from '../../components/GexLandscape';
import { CollapseAllContext } from '../../components/collapse-context';
import type { CollapseSignal } from '../../components/collapse-context';

const NOW = Date.parse('2026-11-20T15:30:00.000Z'); // 9:30 AM CT, a Friday
const MIN = 60_000;
const collapseSignal: CollapseSignal = { version: 0, collapsed: false };
// The real panel renders a full strike table after each fetch; the default 1 s
// wait is not enough when several test files share the CPU.
const ASYNC = { timeout: 5_000 };

/**
 * Let React finish what a response started. The data lands outside `act`, so
 * the commit that shows the rows, its passive effects (the 15 s interval, the
 * mirrored capture minutes that enable the scrub buttons) and the re-render
 * they cause are separate tasks; `findBy*` can resolve between them. Without
 * this, a click on a still-disabled button or an advance of the fake clock
 * before the interval exists is a silent no-op.
 */
const flushReact = () =>
  act(async () => {
    await Promise.resolve();
  });

function row(strike: number, gamma: number) {
  return {
    strike,
    gamma,
    charm: gamma / 10,
    vanna: gamma / 20,
    gammaPrev5m: gamma * 0.9,
    gammaPrev15m: gamma * 0.8,
    gammaPrev30m: gamma * 0.7,
    charmPrev5m: null,
    charmPrev15m: null,
    charmPrev30m: null,
    vannaPrev5m: null,
    vannaPrev15m: null,
    vannaPrev30m: null,
  };
}

const STRIKES = [5980, 5985, 5990, 5995, 6000, 6005, 6010, 6015, 6020];

/** A /api/gex-landscape body with data; `over` replaces top-level fields. */
function body(over: Record<string, unknown> = {}, strikes = STRIKES) {
  return {
    marketOpen: true,
    asOf: new Date(NOW).toISOString(),
    data: {
      spot: 6000,
      strikes: strikes.map((k, i) => row(k, (i - 4) * 1000 + 500)),
    },
    ageSec: 5,
    availableMinutes: [
      new Date(NOW - 3 * MIN).toISOString(),
      new Date(NOW - 2 * MIN).toISOString(),
      new Date(NOW - MIN).toISOString(),
    ],
    ...over,
  };
}

/** A 200 response carrying an edge `Age` header, as Vercel's cache sends. */
function jsonResponse(payload: unknown, edgeAgeSec = 0): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json', Age: String(edgeAgeSec) },
  });
}

function stubFetch(handler: (url: string) => Response | Promise<Response>) {
  const spy = vi.fn(async (input: RequestInfo | URL) => handler(String(input)));
  vi.stubGlobal('fetch', spy);
  return spy;
}

const tree = (marketOpen: boolean) => (
  <CollapseAllContext.Provider value={collapseSignal}>
    <GexLandscape marketOpen={marketOpen} />
  </CollapseAllContext.Provider>
);

describe('GexLandscape with the real data hook: the age on screen', () => {
  beforeEach(() => {
    // Only the interval and the clock are faked: fetch, Response.json and
    // React's scheduler run for real, and no poll fires unless advanced.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('ageSec 170 with Age 5 shows LIVE, and one 15 s tick later DELAYED 3m', async () => {
    stubFetch(() => jsonResponse(body({ ageSec: 170 }), 5));
    render(tree(true));
    await screen.findByRole('tab', { name: 'All strikes' }, ASYNC);
    await flushReact();

    // 170 s + 5 s at the edge = 175 s, under the 3-minute threshold.
    expect(screen.queryByText(/^DELAYED/)).toBeNull();
    expect(screen.getAllByText('LIVE').length).toBeGreaterThan(0);

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    // 175 s + 15 s since receipt = 190 s: past 3 minutes, with no new response.
    expect(screen.getByText('DELAYED 3m')).toBeDefined();
  });

  it('leaving a scrub never shows the scrubbed response age, only the live one once it lands', async () => {
    let resolveLive: ((r: Response) => void) | undefined;
    let liveCalls = 0;
    const fetchSpy = stubFetch((url) => {
      // The scrubbed minute carries a 15-minute-old capture and one extra
      // strike (6025), so it is told apart from the live bodies on screen.
      if (url.includes('at=')) {
        return jsonResponse(body({ ageSec: 900 }, [...STRIKES, 6025]));
      }
      liveCalls += 1;
      if (liveCalls === 1) return jsonResponse(body({ ageSec: 5 }));
      return new Promise<Response>((resolve) => {
        resolveLive = resolve;
      });
    });
    render(tree(true));
    await screen.findByRole('tab', { name: 'All strikes' }, ASYNC);
    expect(screen.queryByText('6,025')).toBeNull();

    // Step back: the panel fetches the scrubbed minute and shows it. The
    // button enables once the capture minutes are mirrored, a commit after
    // the rows appear.
    await waitFor(
      () => expect(screen.getByLabelText('Previous snapshot')).toBeEnabled(),
      ASYNC,
    );
    await flushReact();
    fireEvent.click(screen.getByLabelText('Previous snapshot'));
    await screen.findAllByText('6,025', {}, ASYNC);
    expect(screen.getByText('SCRUBBED')).toBeDefined();
    expect(screen.queryByText(/^DELAYED/)).toBeNull();

    // Resume live: the live fetch is pending, and the stored response is
    // still the scrubbed one, 900 s old. Its age must not read as live.
    fireEvent.click(screen.getByLabelText('Resume live'));
    await waitFor(() => expect(resolveLive).toBeDefined(), ASYNC);
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.queryByText(/^DELAYED/)).toBeNull();
    expect(screen.getAllByText('LIVE').length).toBeGreaterThan(0);

    // The live response lands: still LIVE, now on its own age.
    await act(async () => {
      resolveLive?.(jsonResponse(body({ ageSec: 5 })));
    });
    await waitFor(() => expect(screen.queryByText('6,025')).toBeNull(), ASYNC);
    expect(screen.queryByText(/^DELAYED/)).toBeNull();
    expect(screen.getAllByText('LIVE').length).toBeGreaterThan(0);
  });

  it('refetches at once when the market opens, replacing the previous response, with no poll', async () => {
    // A panel left open with the market closed holds an old response. At the
    // open, `usePolling` doesn't fetch when its gate flips (and its interval
    // is fake here, so no poll fires): only the session-edge refetch can
    // replace it.
    let call = 0;
    const fetchSpy = stubFetch(() => {
      call += 1;
      return jsonResponse(body({ ageSec: call === 1 ? 20 : 5 }));
    });
    const view = render(tree(false));
    await screen.findByRole('tab', { name: 'All strikes' }, ASYNC);
    await flushReact();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/^DELAYED/)).toBeNull(); // closed: no badge

    // Half an hour passes, then the market opens.
    act(() => {
      vi.setSystemTime(NOW + 30 * MIN);
    });
    view.rerender(tree(true));
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // The stored response is now 30 minutes old; the fresh one replaces it.
    await waitFor(
      () => expect(screen.queryByText(/^DELAYED/)).toBeNull(),
      ASYNC,
    );
    expect(screen.getAllByText('LIVE').length).toBeGreaterThan(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('drops the last session’s strikes on the render of the open, before the refetch lands', async () => {
    // Friday's close, held by a panel left open over the weekend. The market
    // opens Monday 09:30 ET; the refetch the open starts never lands here, so
    // only the render-time drop can clear the strikes.
    vi.setSystemTime(Date.parse('2026-11-23T14:29:50.000Z'));
    const friClose = '2026-11-20T21:00:50.036Z';
    let call = 0;
    const fetchSpy = stubFetch(() => {
      call += 1;
      if (call > 1) return new Promise<Response>(() => undefined);
      return jsonResponse(
        body(
          {
            marketOpen: false,
            asOf: friClose,
            ageSec: 5 * 3_600,
            availableMinutes: ['2026-11-20T21:00:00.000Z'],
          },
          [6025, 6030],
        ),
      );
    });
    const view = render(tree(false));
    await screen.findAllByText('6,025', {}, ASYNC);
    await flushReact();

    act(() => {
      vi.setSystemTime(Date.parse('2026-11-23T14:30:00.000Z'));
    });
    view.rerender(tree(true));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('6,025')).toBeNull();
    expect(screen.queryByText('6,030')).toBeNull();
  });
});

// The render-loop regression guard (C1). Real timers and no act(): a loop
// yields to the event loop between commits, so the waits below still end and
// the count shows it; inside act() a loop would never return. Each case
// mounts the real panel under a <Profiler> and counts commits over a quiet
// interval (no poll, no tick: both are far longer than the wait).
describe('GexLandscape with the real data hook: it settles', () => {
  type ActEnv = { IS_REACT_ACT_ENVIRONMENT?: boolean };

  beforeEach(() => {
    // The hook drops a body from before today's open once the market is open,
    // so on the wall clock "with data" would depend on the day it ran. Pin the
    // date to the body's session; it keeps ticking, so the settle deadline
    // below still ends.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  it.each([
    ['with data', () => Promise.resolve(jsonResponse(body()))],
    ['with the fetch pending', () => new Promise<Response>(() => undefined)],
    [
      'after a 401',
      () => Promise.resolve(new Response('Unauthorized', { status: 401 })),
    ],
  ])('commits nothing over a quiet interval (%s)', async (_label, respond) => {
    stubFetch(respond);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(String(args[0]));
    });
    const env = globalThis as ActEnv;
    const priorActEnv = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = false;

    let commits = 0;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      root.render(
        <Profiler
          id="gex-landscape"
          onRender={() => {
            commits += 1;
          }}
        >
          {tree(true)}
        </Profiler>,
      );

      // Settle: wait until a 250 ms window adds no commit, for at most 3 s.
      let seen = -1;
      const deadline = Date.now() + 3_000;
      while (commits !== seen && Date.now() < deadline) {
        seen = commits;
        await wait(250);
      }
      const atSettle = commits;
      expect(atSettle).toBeGreaterThan(0);

      await wait(750);
      expect(commits - atSettle).toBe(0);
      expect(errors.filter((e) => e.includes('Maximum update depth'))).toEqual(
        [],
      );
    } finally {
      root.unmount();
      container.remove();
      env.IS_REACT_ACT_ENVIRONMENT = priorActEnv;
    }
  });
});

// The NEW and ANCHOR pills, through the real panel and the real data hook. Poll
// k is answered at NOW + k minutes, so the clock, the capture time and the
// minute list move together, as they do live.
describe('GexLandscape with the real data hook: the Top 5 pills', () => {
  const minuteAt = (k: number) => new Date(NOW + k * MIN).toISOString();
  const PILL_STRIKES = [5980, 5985, 5990, 5995, 6000, 6005, 6010, 6015, 6020];

  // |net gamma| by strike. A's Top 5 is 6020, 6015, 5980, 5985, 6010.
  const GAMMA_A: Record<number, number> = {
    5980: -3000,
    5985: -2500,
    5990: -1000,
    5995: -500,
    6000: 400,
    6005: 900,
    6010: 2000,
    6015: 3500,
    6020: 4500,
  };
  // B: 5990 enters with the largest |gamma| of all (ANCHOR ties once went to
  // the strike first in rank order), and 6010 drops out.
  const GAMMA_B: Record<number, number> = { ...GAMMA_A, 5990: -5000 };
  // C: 6005 enters, and 5985 drops out.
  const GAMMA_C: Record<number, number> = { ...GAMMA_B, 6005: 2600 };
  // The strikes still in the Top 5 that were there from A on.
  const HELD_FROM_A_TO_B = [5980, 5985, 6015, 6020];
  const HELD_FROM_A_TO_C = [5980, 6015, 6020];

  /** A live reply for poll `k` with `gamma` per strike; `over` replaces fields. */
  function reply(
    k: number,
    gamma: Record<number, number>,
    over: Record<string, unknown> = {},
  ) {
    return body({
      asOf: minuteAt(k),
      availableMinutes: [minuteAt(k - 2), minuteAt(k - 1), minuteAt(k)],
      data: {
        spot: 6000,
        strikes: PILL_STRIKES.map((s) => row(s, gamma[s]!)),
      },
      ...over,
    });
  }

  /** The reply while a panel has no usable capture: no strikes, minutes kept. */
  function noSlot(k: number) {
    return {
      marketOpen: true,
      asOf: null,
      data: null,
      reason: 'no_slot',
      availableMinutes: [minuteAt(k - 2), minuteAt(k - 1), minuteAt(k)],
    };
  }

  let chimes = 0;
  let next: (url: string) => unknown;

  beforeEach(() => {
    chimes = 0;
    window.localStorage.clear();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(NOW);
    // The chime is one `start()` on the oscillator of a fresh AudioContext.
    class CountingAudioContext {
      currentTime = 0;
      destination = {};
      createOscillator() {
        return {
          type: '',
          connect() {},
          frequency: { setValueAtTime() {} },
          start() {
            chimes += 1;
          },
          stop() {},
        };
      }
      createGain() {
        return { connect() {}, gain: { value: 0 } };
      }
    }
    vi.stubGlobal('AudioContext', CountingAudioContext);
    stubFetch((url) => jsonResponse(next(url)));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** The capture-minute select; absent until the first minutes are mirrored. */
  const mirroredMinute = () =>
    (screen.queryByRole('combobox') as HTMLSelectElement | null)?.value;
  const top5Panel = () => screen.getByRole('tabpanel', { name: 'Top 5 GEX' });
  /** The strikes carrying a pill, read off the Top 5 table. */
  const pilled = (pill: 'New' | 'Anchor'): number[] =>
    within(top5Panel())
      .queryAllByText(pill)
      .map((el) => {
        const label =
          el.closest('[role="listitem"]')?.querySelector('span')?.textContent ??
          '';
        return Number(label.replaceAll(',', ''));
      });

  /** The strikes the Top 5 table lists, in row order. */
  const listed = (): number[] =>
    within(top5Panel())
      .queryAllByRole('listitem')
      .map((el) =>
        Number(
          (el.querySelector('span')?.textContent ?? '').replaceAll(',', ''),
        ),
      );

  /**
   * Wait until `minute` has been mirrored into the capture-minute select, which
   * is the panel's last commit for a response, then let React finish. A DOM
   * property change gives `waitFor` nothing to observe, so this waits on real
   * timers by hand.
   */
  async function settleOnMinute(minute: string) {
    for (let i = 0; i < 500 && mirroredMinute() !== minute; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(mirroredMinute()).toBe(minute);
    await flushReact();
  }

  /** Wait for poll `k`'s response to be mirrored (see `settleOnMinute`). */
  const settleOn = (k: number) => settleOnMinute(minuteAt(k));

  /** Answer poll `k` with `answer`, fire the 60 s poll, and let it settle. */
  async function pollTo(k: number, answer: () => unknown) {
    next = answer;
    act(() => {
      vi.advanceTimersByTime(MIN);
    });
    await settleOn(k);
  }

  const panel = (
    marketOpen: boolean,
    onBiasChange?: (summary: string | null, closedAsOf: string | null) => void,
  ) => (
    <CollapseAllContext.Provider value={collapseSignal}>
      <GexLandscape marketOpen={marketOpen} onBiasChange={onBiasChange} />
    </CollapseAllContext.Provider>
  );

  /** Load the first reply and open the Top 5 view. */
  async function loadOnTop5(
    first: () => unknown,
    onBiasChange?: (summary: string | null, closedAsOf: string | null) => void,
  ) {
    next = first;
    const view = render(panel(true, onBiasChange));
    await screen.findByRole('tab', { name: 'Top 5 GEX' }, ASYNC);
    await settleOn(0);
    fireEvent.click(screen.getByRole('tab', { name: 'Top 5 GEX' }));
    return view;
  }

  /** Friday's close: the market is shut and the reply is the session's last. */
  function closeTheSession(view: ReturnType<typeof render>) {
    act(() => {
      vi.setSystemTime(Date.parse('2026-11-20T21:05:00.000Z'));
    });
    next = () => reply(1, GAMMA_B, { marketOpen: false, ageSec: 5 * 3_600 });
    view.rerender(panel(false));
  }

  it('shows NEW on the strike that entered and ANCHOR on one held since the start, with one chime', async () => {
    await loadOnTop5(() => reply(0, GAMMA_A));
    // The first load is a baseline: no chime, no pills.
    expect(chimes).toBe(0);
    expect(pilled('New')).toEqual([]);
    expect(pilled('Anchor')).toEqual([]);

    await pollTo(1, () => reply(1, GAMMA_B));

    expect(chimes).toBe(1);
    expect(pilled('New')).toEqual([5990]);
    const anchors = pilled('Anchor');
    expect(anchors).toHaveLength(1);
    expect(HELD_FROM_A_TO_B).toContain(anchors[0]);
  });

  it('clears NEW on the next new minute with no chime, and the ANCHOR stays', async () => {
    await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    expect(pilled('New')).toEqual([5990]);
    const anchor = pilled('Anchor');

    await pollTo(2, () => reply(2, GAMMA_B));

    expect(pilled('New')).toEqual([]);
    expect(chimes).toBe(1);
    expect(pilled('Anchor')).toEqual(anchor);
  });

  it('keeps NEW when the alert is muted right after the change', async () => {
    await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    expect(pilled('New')).toEqual([5990]);
    const anchor = pilled('Anchor');

    fireEvent.click(
      screen.getByRole('button', { name: 'Mute Top 5 composition alert' }),
    );
    await flushReact();

    // Muting re-runs the tracker with the same strikes and the same minute: a
    // setting, not a new snapshot, so the pills stay.
    expect(pilled('New')).toEqual([5990]);
    expect(pilled('Anchor')).toEqual(anchor);
    expect(chimes).toBe(1);
  });

  it('never gives the ANCHOR to a strike that entered later, even one that ranks first', async () => {
    await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    await pollTo(2, () => reply(2, GAMMA_C));

    const anchors = pilled('Anchor');
    expect(anchors).toHaveLength(1);
    // 5990 entered at poll 1 and ranks above every strike held since the start.
    expect(HELD_FROM_A_TO_C).toContain(anchors[0]);
    expect(pilled('New')).toEqual([6005]);
    expect(chimes).toBe(2);
  });

  it('treats a poll with no strikes as a gap: no chime, no NEW, and no bias while it lasts', async () => {
    const onBiasChange = vi.fn();
    await loadOnTop5(() => reply(0, GAMMA_A), onBiasChange);

    await pollTo(1, () => noSlot(1));
    // The panel has no rows, so it sends Claude no bias at all.
    expect(onBiasChange.mock.calls.at(-1)).toEqual([null, null]);

    await pollTo(2, () => reply(2, GAMMA_A));

    expect(chimes).toBe(0);
    expect(pilled('New')).toEqual([]);
    expect(pilled('Anchor')).toEqual([]);
    expect(onBiasChange.mock.calls.at(-1)?.[0]).not.toBeNull();
  });

  it('shows the pills for a scrub step without a chime', async () => {
    await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    expect(chimes).toBe(1);

    // Step back one minute: the scrubbed reply is A's Top 5, in which 6010
    // came back in place of 5990. Like the endpoint's, it lists the day's
    // minutes up to the newest, not up to the minute it was asked for.
    const live = reply(1, GAMMA_B);
    const scrubbed = {
      ...reply(0, GAMMA_A),
      availableMinutes: live.availableMinutes,
    };
    next = (url) => (url.includes('at=') ? scrubbed : live);
    await waitFor(
      () => expect(screen.getByLabelText('Previous snapshot')).toBeEnabled(),
      ASYNC,
    );
    fireEvent.click(screen.getByLabelText('Previous snapshot'));

    await waitFor(() => expect(pilled('New')).toEqual([6010]), ASYNC);
    expect(screen.getByText('SCRUBBED')).toBeDefined();
    expect(chimes).toBe(1);
    // A scrubbed Top 5 has no ANCHOR: the tracker knows only the minutes it has
    // seen, so it can't say which strike anchored at a past minute. The test
    // below pins the run before the scrubbed reply lands.
    expect(pilled('Anchor')).toEqual([]);
  });

  it('shows no ANCHOR the moment a pin is set, while the scrubbed fetch is still pending', async () => {
    await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    expect(pilled('New')).toEqual([5990]);
    expect(pilled('Anchor')).toHaveLength(1);

    // The scrubbed fetch never lands: the strikes are still the live ones, and
    // `trackerTimestamp` is the pin minute, older than the newest. If it were
    // the newest again, this run would look like the live snapshot already
    // shown and keep its NEW and ANCHOR up through the scrub.
    const live = reply(1, GAMMA_B);
    const fetchSpy = stubFetch((url) =>
      url.includes('at=')
        ? new Promise<Response>(() => undefined)
        : jsonResponse(live),
    );
    await waitFor(
      () => expect(screen.getByLabelText('Previous snapshot')).toBeEnabled(),
      ASYNC,
    );
    fireEvent.click(screen.getByLabelText('Previous snapshot'));

    expect(
      fetchSpy.mock.calls.some(([input]) => String(input).includes('at=')),
    ).toBe(true);
    expect(pilled('Anchor')).toEqual([]);
    expect(pilled('New')).toEqual([]);
  });

  it('shows no ANCHOR for a scrubbed Top 5 that lacks it, and the same ANCHOR once live again', async () => {
    await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    const [anchor] = pilled('Anchor');
    expect(HELD_FROM_A_TO_B).toContain(anchor);
    expect(chimes).toBe(1);

    // The scrubbed minute is A's Top 5 with the ANCHOR strike's gamma zeroed, so
    // that strike is not listed there.
    const live = reply(1, GAMMA_B);
    const scrubbed = {
      ...reply(0, { ...GAMMA_A, [anchor!]: 0 }),
      availableMinutes: live.availableMinutes,
    };
    next = (url) => (url.includes('at=') ? scrubbed : live);
    await waitFor(
      () => expect(screen.getByLabelText('Previous snapshot')).toBeEnabled(),
      ASYNC,
    );
    fireEvent.click(screen.getByLabelText('Previous snapshot'));
    await waitFor(() => expect(listed()).not.toContain(anchor), ASYNC);
    expect(screen.getByText('SCRUBBED')).toBeDefined();
    expect(pilled('Anchor')).toEqual([]);

    // Back on live, the reply is the same snapshot the owner left: the ANCHOR is
    // the one held since before the scrub, not a strike re-stamped by it. Wait
    // on that pill: the run after the pin clears shows none.
    fireEvent.click(screen.getByLabelText('Resume live'));
    await waitFor(() => expect(pilled('Anchor')).toEqual([anchor]), ASYNC);
    await flushReact();
    expect(screen.queryByText('SCRUBBED')).toBeNull();
    expect(listed()).toContain(anchor);
    expect(pilled('New')).toEqual([5990]);
    expect(chimes).toBe(1);
  });

  it('stays silent when a scrub ends on a Top 5 that already rang, then rings once for the next change', async () => {
    await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    expect(chimes).toBe(1);
    expect(pilled('New')).toEqual([5990]);

    // Scrub back one minute to A's Top 5, as in the scrub-step test above.
    const live = reply(1, GAMMA_B);
    const scrubbed = {
      ...reply(0, GAMMA_A),
      availableMinutes: live.availableMinutes,
    };
    next = (url) => (url.includes('at=') ? scrubbed : live);
    await waitFor(
      () => expect(screen.getByLabelText('Previous snapshot')).toBeEnabled(),
      ASYNC,
    );
    fireEvent.click(screen.getByLabelText('Previous snapshot'));
    await waitFor(() => expect(pilled('New')).toEqual([6010]), ASYNC);
    expect(screen.getByText('SCRUBBED')).toBeDefined();
    expect(chimes).toBe(1);

    // Return to live: the live reply is the same B the owner already heard
    // ring before the scrub, which differs from the scrubbed A. Wait on B's
    // NEW pill, not on the capture minute: the scrub's list already ends at
    // minute 1, so `settleOn(1)` would return before the live reply lands.
    fireEvent.click(screen.getByLabelText('Resume live'));
    await waitFor(() => expect(pilled('New')).toEqual([5990]), ASYNC);
    await flushReact();
    expect(screen.queryByText('SCRUBBED')).toBeNull();
    expect(chimes).toBe(1);

    // The next poll brings a new strike: that rings, once.
    await pollTo(2, () => reply(2, GAMMA_C));
    expect(pilled('New')).toEqual([6005]);
    expect(chimes).toBe(2);
  });

  it('rings once on the return from a scrub when the live Top 5 gained a strike meanwhile', async () => {
    await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    expect(chimes).toBe(1);

    // Scrub back one minute to A's Top 5, as in the scrub-step test above.
    const live = reply(1, GAMMA_B);
    const scrubbed = {
      ...reply(0, GAMMA_A),
      availableMinutes: live.availableMinutes,
    };
    next = (url) => (url.includes('at=') ? scrubbed : live);
    await waitFor(
      () => expect(screen.getByLabelText('Previous snapshot')).toBeEnabled(),
      ASYNC,
    );
    fireEvent.click(screen.getByLabelText('Previous snapshot'));
    await waitFor(() => expect(pilled('New')).toEqual([6010]), ASYNC);
    expect(screen.getByText('SCRUBBED')).toBeDefined();
    expect(chimes).toBe(1);

    // Meanwhile the live Top 5 moves on to C: 6005 enters, which was not in B,
    // the last live Top 5 the owner heard.
    const liveLater = reply(2, GAMMA_C);
    next = (url) => (url.includes('at=') ? scrubbed : liveLater);
    act(() => {
      vi.setSystemTime(Date.parse(minuteAt(2)));
    });

    // Return to live. Wait on the live Top 5 itself, its NEW pill for 6005.
    fireEvent.click(screen.getByLabelText('Resume live'));
    await waitFor(() => expect(pilled('New')).toContain(6005), ASYNC);
    await flushReact();
    expect(screen.queryByText('SCRUBBED')).toBeNull();
    expect(chimes).toBe(2);
    // NEW marks the strike that rang and no other: 5990, also absent from the
    // scrubbed A, entered before the scrub and already rang.
    expect(pilled('New')).toEqual([6005]);
  });

  it('starts a new baseline at the 8:30 AM CT open after a closed session: no chime, no NEW, no ANCHOR', async () => {
    const view = await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    expect(chimes).toBe(1);
    expect(pilled('New')).toEqual([5990]);

    // The close changes no snapshot, so it leaves the pills as they were.
    closeTheSession(view);
    await flushReact();
    expect(pilled('New')).toEqual([5990]);

    // Monday's open: the hook drops Friday's response on the render of the
    // flip, then Monday's first capture lands with a Top 5 that differs from
    // Friday's close (6005 in, 5985 out). Friday's strikes are not what it is
    // measured against, so nothing chimes and no strike is NEW or the ANCHOR.
    const mondayOpen = '2026-11-23T14:30:00.000Z';
    const mondayNext = '2026-11-23T14:31:00.000Z';
    act(() => {
      vi.setSystemTime(Date.parse('2026-11-23T14:31:20.000Z'));
    });
    next = () =>
      reply(0, GAMMA_C, {
        asOf: mondayNext,
        availableMinutes: [mondayOpen, mondayNext],
      });
    view.rerender(panel(true));
    await settleOnMinute(mondayNext);

    expect(chimes).toBe(1);
    expect(pilled('New')).toEqual([]);
    expect(pilled('Anchor')).toEqual([]);
  });

  it('keeps no pills across the ET midnight roll while the market is closed', async () => {
    const view = await loadOnTop5(() => reply(0, GAMMA_A));
    await pollTo(1, () => reply(1, GAMMA_B));
    expect(pilled('New')).toEqual([5990]);
    closeTheSession(view);
    await flushReact();

    // Saturday 12:01 AM ET. The panel follows the new date, drops its mirrored
    // minutes and refetches: the closed reply is the same Friday session.
    act(() => {
      vi.setSystemTime(Date.parse('2026-11-21T05:01:00.000Z'));
    });
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mirroredMinute()).toBeUndefined();
    await settleOn(1);

    // The roll cleared the tracker, and the refetched session is a baseline.
    expect(chimes).toBe(1);
    expect(pilled('New')).toEqual([]);
    expect(pilled('Anchor')).toEqual([]);

    // A setting changed after the roll re-runs the tracker on that snapshot.
    fireEvent.click(
      screen.getByRole('button', { name: 'Mute Top 5 composition alert' }),
    );
    await flushReact();
    expect(chimes).toBe(1);
    expect(pilled('New')).toEqual([]);
  });
});
