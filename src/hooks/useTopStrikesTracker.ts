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
 *   - Records first-seen snapshot timestamp per strike in a ref.
 *   - Skips the chime on the first observed snapshot (no baseline to
 *     compare against, otherwise every page load would ding).
 *   - Treats an empty Top 5 as a gap in the data, not a set: a capture that
 *     can't be read or the open before the first capture leaves the tracked
 *     set, the first-seen times and the returned state as they were. When
 *     strikes come back, only a real membership change chimes. A first
 *     snapshot that is empty has no baseline yet, so the first set to follow
 *     is the baseline.
 *   - Starts a new baseline when the snapshot's ET date differs from the last
 *     tracked snapshot's. After the close the panel keeps showing the last
 *     session's strikes, so a tab left open overnight tracks yesterday's
 *     closing set; today's first capture must not chime against it, nor let a
 *     strike carried over from yesterday take the ANCHOR ("longest this
 *     session"). `resetKey` can't do this: it rolls at ET midnight, hours
 *     before the open, while yesterday's strikes are still showing.
 *   - Honors `muted` and `isLive` — historical scrubbing never chimes.
 *   - Stays silent on the return from a scrub. `fromScrub` says whether
 *     `topFive` came from a response fetched for a scrub pin. The data hook
 *     keeps that response stored after the pin clears, until the live one
 *     lands, so the flag stays true while `isLive` is already true again. The
 *     chime needs both the current and the last tracked Top 5 to be live
 *     ones: the first live Top 5 after a scrub is compared with a minute the
 *     trader has already seen, and the next change after it rings as usual.
 *     The flag is recorded for every non-empty Top 5, before the early return
 *     for a snapshot already read (a live response that repeats the scrubbed
 *     strikes under the same minute must still end the silence). An empty
 *     Top 5 leaves it alone, so a gap right after the return doesn't spend
 *     the silence. NEW and ANCHOR are unaffected: they still mark what
 *     differs from the scrubbed minute.
 *   - Only a new snapshot changes the pills. A re-run with the same strikes
 *     and the same `timestamp` (the user muted the chime, or the panel went
 *     from live to closed) leaves `justEntered` and `oldestStrike` alone, so
 *     NEW stays up until the next snapshot.
 *   - Resets all state when `resetKey` changes (pass `selectedDate` so
 *     scrubbing to a different day starts fresh).
 *   - Returns `justEntered` (strikes added this tick, for NEW pills) and
 *     `oldestStrike` (min-firstSeenAt, for the ANCHOR pill). Both are
 *     null / empty when the set is still at its session baseline — a
 *     single distinct "oldest" only surfaces once drift has occurred.
 *
 * The caller must hand in a `timestamp` that belongs to the same response as
 * `topFive`. A timestamp that lags the strikes by a render dates a newcomer a
 * poll early, and the re-run once the timestamp catches up finds nothing
 * added and clears NEW. The one exception is a scrub step: when the pin changes
 * or ends, the strikes are the previous response's until the fetch for the new
 * pin lands. That run reads a set already tracked under the new minute, finds
 * nothing added, and costs nothing.
 */

import { useEffect, useRef, useState } from 'react';
import type { GexStrikeLevel } from '../components/GexLandscape/types';
import { getETDateStr } from '../utils/timezone';

export interface UseTopStrikesTrackerInput {
  /** Current Top 5 (caller computes; order doesn't matter for this hook). */
  topFive: GexStrikeLevel[];
  /** ISO timestamp of the snapshot `topFive` came from, never an older one. */
  timestamp: string | null;
  /** False during historical scrub — suppresses the chime. */
  isLive: boolean;
  /**
   * True when `topFive` came from a response fetched for a scrub pin. Not the
   * same as `!isLive`: it stays true after the pin clears, until the live
   * response lands. The first live Top 5 after it doesn't chime.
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

export function useTopStrikesTracker(
  input: UseTopStrikesTrackerInput,
): UseTopStrikesTrackerReturn {
  const { topFive, timestamp, isLive, fromScrub, muted, resetKey } = input;

  // strike → ms of snapshot it first entered Top 5. Survives re-renders;
  // pruned as strikes leave the set to keep memory bounded.
  const firstSeenRef = useRef<Map<number, number>>(new Map());
  // Previous observed Top 5 strike set; null = no baseline yet.
  const prevSetRef = useRef<Set<number> | null>(null);
  // ET date of the last snapshot that was tracked (one with strikes); null
  // until there is one.
  const trackedDateRef = useRef<string | null>(null);
  // Timestamp of the snapshot `prevSetRef` was read from; null with it.
  const trackedTimestampRef = useRef<string | null>(null);
  // Whether the last non-empty Top 5 came from a scrub (`fromScrub`).
  const lastFromScrubRef = useRef(false);

  const [justEntered, setJustEntered] = useState<Set<number>>(() => new Set());
  const [oldestStrike, setOldestStrike] = useState<number | null>(null);

  // Reset tracking when the scrub date changes so firstSeen for today
  // isn't polluted by yesterday's snapshots (and vice versa).
  useEffect(() => {
    firstSeenRef.current = new Map();
    prevSetRef.current = null;
    trackedTimestampRef.current = null;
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

    // Which kind of response the last tracked Top 5 came from, then this one's.
    // Both are settled here, before the early return below: a live response
    // that repeats the scrubbed strikes under the minute already tracked returns
    // there, and would leave the flag at "scrub" and silence the next real
    // change. The empty Top 5 above returned without touching it.
    const lastFromScrub = lastFromScrubRef.current;
    lastFromScrubRef.current = fromScrub;

    const currentSet = new Set(topFive.map((s) => s.strike));

    // Only a new snapshot changes the pills. `muted` and `isLive` are in the
    // dependencies, so a click on mute re-runs this with the snapshot it has
    // already read: nothing was added, and the NEW pills would be cleared the
    // moment they showed. The strikes are compared as well as the timestamp,
    // because a scrub step changes the strikes a beat after it changes the
    // timestamp, and that second run is a snapshot.
    const trackedSet = prevSetRef.current;
    if (
      trackedSet !== null &&
      timestamp === trackedTimestampRef.current &&
      sameStrikes(trackedSet, currentSet)
    ) {
      return;
    }

    // A new ET trading date is a new baseline, as a `resetKey` change is.
    const snapDate = getETDateStr(new Date(snapMs));
    if (snapDate !== trackedDateRef.current) {
      firstSeenRef.current = new Map();
      prevSetRef.current = null;
      trackedDateRef.current = snapDate;
    }

    // Prune strikes that left — unbounded growth would otherwise retain
    // every strike ever seen across a multi-hour session.
    for (const strike of firstSeenRef.current.keys()) {
      if (!currentSet.has(strike)) firstSeenRef.current.delete(strike);
    }
    // Record first-seen for any newcomer (includes the baseline snapshot), and
    // find the oldest and newest first-seen of the current set in the same pass.
    // Oldest = strictly min firstSeenAt. Null when all are equal (no drift).
    let minTs = Infinity;
    let maxTs = -Infinity;
    let minStrike: number | null = null;
    for (const strike of currentSet) {
      let ts = firstSeenRef.current.get(strike);
      if (ts === undefined) {
        ts = snapMs;
        firstSeenRef.current.set(strike, ts);
      }
      if (ts < minTs) {
        minTs = ts;
        minStrike = strike;
      }
      if (ts > maxTs) maxTs = ts;
    }
    const nextOldest = minTs < maxTs ? minStrike : null;

    const prevSet = prevSetRef.current;
    const isBaseline = prevSet === null;

    // Additions = in current, not in prev. Skip on baseline so the whole
    // initial Top 5 doesn't flash as NEW and doesn't fire the chime.
    const added = new Set<number>();
    if (!isBaseline) {
      for (const strike of currentSet) {
        if (!prevSet.has(strike)) added.add(strike);
      }
    }
    const setChanged = added.size > 0;

    prevSetRef.current = currentSet;
    trackedTimestampRef.current = timestamp;

    // Never replace an empty Set with another empty one. A snapshot with a new
    // timestamp and the same strikes adds nothing, and a new empty Set would
    // re-render the panel for no change; returning `prev` bails out. This is
    // only a saved render: what stops a re-run from looping is the early
    // return above for the snapshot already read.
    setJustEntered((prev) =>
      added.size === 0 && prev.size === 0 ? prev : added,
    );
    setOldestStrike(nextOldest);

    if (setChanged && isLive && !muted && !fromScrub && !lastFromScrub) {
      playTopStrikeChime();
    }
  }, [topFive, timestamp, isLive, fromScrub, muted]);

  return { justEntered, oldestStrike };
}
