/**
 * useTopStrikesTracker — tracks the Top 5 GEX strike composition across
 * snapshots, surfacing when the SET changes (a new strike enters and an
 * old one leaves) and which strike has been in Top 5 the longest this
 * session.
 *
 * The Top 5 list is recomputed each 60s poll by sorting all strikes on
 * |netGamma|. Rank shuffles within the existing five are noise; a
 * membership change is the real signal — dealers are repositioning and
 * the walls the trader has been watching just shifted. This hook fires
 * a single short chime on each membership change so attention can be
 * redirected without the trader staring at the panel.
 *
 * Behavior:
 *   - Records, for live Top 5s only, the snapshot each strike first entered
 *     (see "Live runs and scrub runs" below).
 *   - Skips the chime on the first observed snapshot (no baseline to
 *     compare against, otherwise every page load would ding).
 *   - Treats an empty Top 5 as a gap in the data, not a set: a capture that
 *     can't be read or the open before the first capture leaves the tracked
 *     set, the live pill state, the first-seen times and the returned state
 *     as they were. When strikes come back, only a real membership change
 *     chimes. A first snapshot that is empty has no baseline yet, so the first
 *     set to follow is the baseline.
 *   - Starts a new baseline when the snapshot's ET date differs from the last
 *     live snapshot's (for a scrub run's NEW: from the last tracked
 *     snapshot's). After the close the panel keeps showing the last session's
 *     strikes, so a tab left open overnight tracks yesterday's closing set;
 *     today's first capture must not chime against it, nor let a strike
 *     carried over from yesterday take the ANCHOR ("longest this session").
 *     `resetKey` can't do this: it rolls at ET midnight, hours before the open,
 *     while yesterday's strikes are still showing.
 *   - Honors `muted` and `isLive` — historical scrubbing never chimes.
 *   - Rings on the return from a scrub only for a change the trader hasn't
 *     heard: a strike that wasn't in the last live Top 5. The chime has its
 *     own baseline (`lastLiveRef`: the last live Top 5 and its ET date),
 *     because the last tracked Top 5 can be a scrubbed one. `fromScrub` says
 *     whether `topFive` came from a response fetched for a scrub pin. The data
 *     hook keeps that response stored after the pin clears, until the live one
 *     lands, so the flag stays true while `isLive` is already true again. A
 *     scrubbed Top 5 neither rings nor moves the baseline. A live one rings
 *     when it has a strike the baseline lacks, on the same ET date, with
 *     `isLive` and not `muted`, and then becomes the baseline whether or not it
 *     rang. Without a scrub the baseline is the last tracked Top 5, so
 *     ordinary chimes are unchanged. The check and the store run for every
 *     non-empty Top 5, ahead of the pill logic. An empty Top 5 leaves the
 *     baseline alone, and a `resetKey` change clears it. On a new live
 *     snapshot NEW is the same set the chime compared, so the two agree.
 *   - Leaves no trace of a scrub on the live pills. Back on live, NEW and
 *     ANCHOR are what they would have been had the panel's polls paused for
 *     the scrub: the panel does not poll while a pin is set, so a strike that
 *     entered during the scrub is NEW on the return, and one that left and
 *     came back keeps its first-seen time (and can keep the ANCHOR). See
 *     "Live runs and scrub runs".
 *   - Resets all state when `resetKey` changes (pass `selectedDate` so
 *     scrubbing to a different day starts fresh).
 *   - Returns `justEntered` (strikes added this tick, for NEW pills) and
 *     `oldestStrike` (min-firstSeenAt, for the ANCHOR pill). Both are
 *     null / empty when the set is still at its session baseline — a
 *     single distinct "oldest" only surfaces once drift has occurred.
 *
 * Live runs and scrub runs. A live run has `fromScrub` false and a timestamp no
 * older than the last live run's. Every other run is a scrub run: a scrubbed
 * response (`fromScrub` true); the run after the pin clears, whose strikes are
 * still the scrubbed response's (`fromScrub` true, and its timestamp is no
 * guide: `fromScrub` decides); and the run after a pin is set, whose strikes
 * are still the live response's (`fromScrub` false) but whose timestamp is the
 * older pin minute. An empty Top 5 or an unusable timestamp is a gap for both.
 *   - The live pill state is kept by live runs only: the last live Top 5, its
 *     time and ET date, the first-seen times, and the NEW set and ANCHOR the
 *     last live run produced.
 *   - A live run on a new snapshot (another timestamp or other strikes)
 *     compares with the last live Top 5 and stores the result. With no last
 *     live Top 5, or one from another ET date, it is a baseline. A live run on
 *     the same snapshot as the last live run (a mute, a click out of the live
 *     view, the return to the minute the owner left) shows the stored NEW (the
 *     same Set) and ANCHOR.
 *   - A scrub run never reads or writes the live pill state. It shows NEW
 *     against the last tracked Top 5, live or scrubbed (the early return for a
 *     snapshot already read included), and no ANCHOR: the tracker knows only
 *     the minutes it has seen, so it can't say which strike anchored at a
 *     past minute.
 *   - The last tracked Top 5 (what a scrub run compares with) is updated by
 *     every non-gap run of either kind, the live run on the same snapshot
 *     included. Otherwise the next pin would compare with a scrubbed minute
 *     and show a stale NEW.
 *
 * The caller must hand in a `timestamp` that belongs to the same response as
 * `topFive`. A timestamp that lags the strikes by a render dates a newcomer a
 * poll early, and the re-run once the timestamp catches up finds nothing
 * added and clears NEW. The one exception is a pin being set: the strikes are
 * the live response's until the fetch for the pin lands, and the timestamp is
 * the pin minute, older than the last live one. That older timestamp is what
 * makes the run a scrub run, so the live pills don't show through the scrub.
 * When the pin ends or moves, `fromScrub` marks the scrubbed strikes still
 * showing.
 */

import { useEffect, useRef, useState } from 'react';
import type { GexStrikeLevel } from '../components/GexLandscape/types';
import { getETDateStr } from '../utils/timezone';

export interface UseTopStrikesTrackerInput {
  /** Current Top 5 (caller computes; order doesn't matter for this hook). */
  topFive: GexStrikeLevel[];
  /**
   * ISO timestamp of the snapshot `topFive` came from. A live Top 5 is never
   * dated older than the last live one; the one older timestamp is the pin
   * minute on the run after a pin is set, while the strikes are still the live
   * response's. That older timestamp is what marks the run as a scrub run.
   */
  timestamp: string | null;
  /** False during historical scrub — suppresses the chime. */
  isLive: boolean;
  /**
   * True when `topFive` came from a response fetched for a scrub pin. Not the
   * same as `!isLive`: it stays true after the pin clears, until the live
   * response lands. Such a Top 5 never chimes, doesn't move the chime's
   * baseline (the last live Top 5) and doesn't touch the live NEW and ANCHOR,
   * so the live one after it rings only for a strike that wasn't in that
   * baseline and shows the pills the live Top 5 would have shown with no scrub.
   */
  fromScrub: boolean;
  /** When true, the chime never fires. */
  muted: boolean;
  /** When this value changes, firstSeen / prevSet tracking is cleared. */
  resetKey?: string;
}

export interface UseTopStrikesTrackerReturn {
  /** Strikes added to Top 5 on the most recent tick. Empty on baseline. */
  justEntered: Set<number>;
  /** Strike with the earliest firstSeenAt; null until drift occurs. */
  oldestStrike: number | null;
}

// Exported for tests that need to verify empty-state equality. Never mutate.
export const EMPTY_JUST_ENTERED: ReadonlySet<number> = new Set();

/**
 * Two-note ding-dong chime — distinct from the futures-playbook single
 * tones (660/880/1040Hz) so the trader can tell "Top 5 changed" apart
 * from regime/level/trigger alerts. Uses B5 → E6 (988Hz → 1318Hz),
 * bright enough to cut through trading-floor ambience.
 */
function playTopStrikeChime(): void {
  try {
    type AudioCtor = typeof AudioContext;
    const AC: AudioCtor | undefined =
      (window as unknown as { AudioContext?: AudioCtor }).AudioContext ??
      (window as unknown as { webkitAudioContext?: AudioCtor })
        .webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.value = 0.08;
    osc.frequency.setValueAtTime(988, ctx.currentTime);
    osc.frequency.setValueAtTime(1318, ctx.currentTime + 0.15);
    osc.start();
    osc.stop(ctx.currentTime + 0.3);
    // Let the browser GC the context after the oscillator stops. We
    // intentionally don't schedule ctx.close() — orphaned timers can
    // hang test workers, and the hardware release delay is imperceptible
    // for a 300ms sine tone.
  } catch {
    // Autoplay blocked / unsupported API / suspended context — silent.
  }
}

/** True when both sets hold the same strikes. */
function sameStrikes(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const strike of b) {
    if (!a.has(strike)) return false;
  }
  return true;
}

/** True when `current` holds a strike that `known` doesn't. */
function hasStrikeNotIn(
  current: ReadonlySet<number>,
  known: ReadonlySet<number>,
): boolean {
  for (const strike of current) {
    if (!known.has(strike)) return true;
  }
  return false;
}

/** The strikes of `current` that `known` doesn't hold, in `current`'s order. */
function strikesNotIn(
  current: ReadonlySet<number>,
  known: ReadonlySet<number>,
): Set<number> {
  const added = new Set<number>();
  for (const strike of current) {
    if (!known.has(strike)) added.add(strike);
  }
  return added;
}

/**
 * Never replace an empty Set with another empty one. A snapshot with a new
 * timestamp and the same strikes adds nothing, and a new empty Set would
 * re-render the panel for no change; returning `prev` bails out. This is only a
 * saved render: nothing loops without it, since the effect's dependencies never
 * include the state it sets.
 */
function keepEmpty(prev: Set<number>, next: Set<number>): Set<number> {
  return next.size === 0 && prev.size === 0 ? prev : next;
}

/**
 * What the last live run produced and what it was built from. Only live runs
 * read or write it (see "Live runs and scrub runs" in the header).
 */
interface LivePills {
  strikes: ReadonlySet<number>;
  snapMs: number;
  date: string;
  /** strike → ms of the live snapshot it first entered Top 5 (current ones only). */
  firstSeen: ReadonlyMap<number, number>;
  justEntered: Set<number>;
  oldest: number | null;
}

/**
 * The live pills for a live Top 5. The same snapshot as the last live run
 * (same minute, same strikes) returns `prev` itself, so its NEW is the same
 * Set. Otherwise it is a baseline (NEW empty, first-seen times restarted) when
 * there is no last live Top 5 or it is from another ET date; else NEW is the
 * strikes not in the last live Top 5, strikes that left lose their first-seen
 * time and newcomers are stamped with this snapshot's. The ANCHOR is the
 * strike with the strictly earliest first-seen time (the first one in
 * `strikes`' order on a tie), null when all are equal: no drift yet.
 */
function nextLivePills(
  prev: LivePills | null,
  strikes: ReadonlySet<number>,
  snapMs: number,
  date: string,
): LivePills {
  if (
    prev !== null &&
    prev.snapMs === snapMs &&
    sameStrikes(prev.strikes, strikes)
  ) {
    return prev;
  }
  const known = prev !== null && prev.date === date ? prev : null;

  const firstSeen = new Map<number, number>();
  let minTs = Infinity;
  let maxTs = -Infinity;
  let minStrike: number | null = null;
  for (const strike of strikes) {
    const ts = known?.firstSeen.get(strike) ?? snapMs;
    firstSeen.set(strike, ts);
    if (ts < minTs) {
      minTs = ts;
      minStrike = strike;
    }
    if (ts > maxTs) maxTs = ts;
  }

  return {
    strikes,
    snapMs,
    date,
    firstSeen,
    // Skip on baseline so the whole initial Top 5 doesn't flash as NEW.
    justEntered:
      known === null ? new Set() : strikesNotIn(strikes, known.strikes),
    oldest: minTs < maxTs ? minStrike : null,
  };
}

export function useTopStrikesTracker(
  input: UseTopStrikesTrackerInput,
): UseTopStrikesTrackerReturn {
  const { topFive, timestamp, isLive, fromScrub, muted, resetKey } = input;

  // The live pill state, kept by live runs only: the last live Top 5, its
  // time and ET date, the first-seen times and the NEW and ANCHOR it produced.
  // A scrub run never reads or writes it, so a scrub leaves no trace on the
  // live pills. Null until the first live run.
  const livePillsRef = useRef<LivePills | null>(null);
  // The last tracked Top 5 of either kind, live or scrubbed: what a scrub run
  // compares with. Null = no baseline yet.
  const prevSetRef = useRef<Set<number> | null>(null);
  // ET date of the last snapshot that was tracked (one with strikes); null
  // until there is one.
  const trackedDateRef = useRef<string | null>(null);
  // Timestamp of the snapshot `prevSetRef` was read from; null with it.
  const trackedTimestampRef = useRef<string | null>(null);
  // The chime's own baseline: the last live Top 5 (not a scrubbed one) and the
  // ET date it was tracked under; null until there is one. A live Top 5 rings
  // for a strike that is not in it. `prevSetRef` can't be the baseline, because
  // it also holds scrubbed Top 5s. In practice it holds the same strikes and
  // date as the live pill state (`livePillsRef`), and stays separate because it
  // is the chime's rule as c6f779136 shipped it, and the pin-set run (whose
  // strikes are the live ones) stores into it too, while that run never
  // touches the live pill state.
  const lastLiveRef = useRef<{
    strikes: ReadonlySet<number>;
    date: string;
  } | null>(null);

  const [justEntered, setJustEntered] = useState<Set<number>>(() => new Set());
  const [oldestStrike, setOldestStrike] = useState<number | null>(null);

  // Reset tracking when the scrub date changes so firstSeen for today
  // isn't polluted by yesterday's snapshots (and vice versa).
  useEffect(() => {
    livePillsRef.current = null;
    prevSetRef.current = null;
    trackedTimestampRef.current = null;
    lastLiveRef.current = null;
    setJustEntered(new Set());
    setOldestStrike(null);
  }, [resetKey]);

  useEffect(() => {
    if (!timestamp) return;
    const snapMs = new Date(timestamp).getTime();
    if (!Number.isFinite(snapMs)) return;

    // No strikes is a gap in the data, not a Top 5 of nothing. Storing it as
    // a set would make the strikes that come back all count as new: the chime,
    // five NEW pills, and every first-seen time restarted (the ANCHOR lost).
    if (topFive.length === 0) return;

    const currentSet = new Set(topFive.map((s) => s.strike));
    const snapDate = getETDateStr(new Date(snapMs));

    // The chime: a live Top 5 with a strike that was not in the last live one,
    // from the same ET date. A scrubbed Top 5 neither rings nor moves that
    // baseline, so on the return from a scrub a strike the owner has already
    // heard stays silent and one that entered meanwhile rings. The check and
    // the store run for every non-empty Top 5, ahead of the pill logic below.
    // The Top 5 is the baseline from here on, whether or not it rang. The empty
    // Top 5 above returned without touching it.
    if (!fromScrub) {
      const lastLive = lastLiveRef.current;
      lastLiveRef.current = { strikes: currentSet, date: snapDate };
      if (
        lastLive !== null &&
        lastLive.date === snapDate &&
        hasStrikeNotIn(currentSet, lastLive.strikes) &&
        isLive &&
        !muted
      ) {
        playTopStrikeChime();
      }
    }

    // A live run: not from a scrub, and no older than the last live run. Only
    // a live run reads or writes the live pill state. A pin just set is not
    // one: its strikes are still the live response's, but dated with the pin
    // minute, which is older than the last live minute (the panel never pins
    // the newest). Were it a live run it would store that minute, and the
    // return to the live snapshot would count as a new one with nothing new.
    // Re-runs on the same snapshot (a mute, leaving the live view, the return
    // to the minute the owner left) show the stored NEW and ANCHOR. This is
    // not the scrub run's early return below, which compares with the last
    // tracked Top 5 and so can swallow the first live Top 5 after a scrub.
    const livePills = livePillsRef.current;
    if (!fromScrub && (livePills === null || snapMs >= livePills.snapMs)) {
      const next = nextLivePills(livePills, currentSet, snapMs, snapDate);
      livePillsRef.current = next;
      setJustEntered((prev) => keepEmpty(prev, next.justEntered));
      setOldestStrike(next.oldest);
    } else {
      // A scrub run: NEW against the last tracked Top 5, live or scrubbed, and
      // no ANCHOR. Only a new snapshot changes NEW. `muted` and `isLive` are
      // in the dependencies, so a click on mute re-runs this with the snapshot
      // it has already read: nothing was added, and the NEW pills would be
      // cleared the moment they showed. The strikes are compared as well as
      // the timestamp, because a scrub step changes the strikes a beat after
      // it changes the timestamp, and that second run is a snapshot.
      const trackedSet = prevSetRef.current;
      if (
        trackedSet !== null &&
        timestamp === trackedTimestampRef.current &&
        sameStrikes(trackedSet, currentSet)
      ) {
        return;
      }
      // A new ET trading date is a new baseline, as a `resetKey` change is.
      const added =
        trackedSet !== null && snapDate === trackedDateRef.current
          ? strikesNotIn(currentSet, trackedSet)
          : new Set<number>();
      setJustEntered((prev) => keepEmpty(prev, added));
      setOldestStrike(null);
    }

    // Every non-gap run of either kind updates the last tracked Top 5, a live
    // run on the same snapshot included: otherwise the next pin would compare
    // with a scrubbed minute and show a stale NEW.
    prevSetRef.current = currentSet;
    trackedTimestampRef.current = timestamp;
    trackedDateRef.current = snapDate;
  }, [topFive, timestamp, isLive, fromScrub, muted]);

  return { justEntered, oldestStrike };
}
