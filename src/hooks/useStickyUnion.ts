/**
 * useStickyUnion — absolute "never-vanish" accumulator for alert feeds.
 *
 * Once an item appears in the server response it stays in the returned
 * list FOREVER for the life of a `storageKey`, even if later responses
 * omit it. This backstops the Lottery Finder / Silent Boom feeds, where
 * a row that briefly drops out of a snapshot must not visually vanish.
 *
 * Semantics
 * ---------
 * - UPSERT every incoming item keyed by `key(item)`: insert if new,
 *   REPLACE the stored value with the latest one if the key already
 *   exists (so live fields like % gain stay fresh).
 * - PIN: keys already in the union but absent from `items` are kept with
 *   their last-seen value. Nothing is ever deleted EXCEPT keys listed in
 *   `tombstones` (the only deletion path — for genuinely-retracted rows).
 * - Order is deterministic: previously-seen keys hold their original
 *   insertion position (with refreshed values), brand-new keys append.
 *   The caller re-sorts, so only stability matters.
 *
 * Guards
 * ------
 * - Items whose `key(item)` is falsy/empty or carries a literal
 *   `undefined`/`null` key segment are SKIPPED, never upserted — a
 *   degenerate key would otherwise clobber a distinct row.
 * - The union is capped at `MAX_UNION_ENTRIES`; if exceeded, eviction is
 *   SAFE: a key present in the CURRENT `items` (the latest server payload)
 *   is NEVER evicted, and among the rest the LEAST-RECENTLY-SEEN keys go
 *   first (tracked by a per-key monotonic seen-counter). The earlier policy
 *   evicted by Map insertion order, which the caller's score/peak re-sort
 *   made unsafe — an early-morning conviction fire is oldest-inserted yet
 *   often still on-screen, so insertion-order eviction could drop a row the
 *   server was still reporting. A day's distinct chains are far below the
 *   raised cap, so this only guards pathological growth / storage quota.
 *
 * Persistence
 * -----------
 * Keyed by `storageKey`. On mount and whenever `storageKey` changes the
 * in-memory union RESETS and rehydrates from `localStorage[storageKey]`
 * (a JSON array of [key, value] pairs; absent/malformed → empty). The
 * rehydrate is in the SAME commit as the key: the returned rows are tagged
 * with the slot they belong to, and while the ingested rows are another slot's
 * the hook returns what the current slot holds, read in render (a pure,
 * memoized read; the effect then builds the working union from the same slot).
 * No committed render ever returns rows from a key other than `storageKey`,
 * and the first render of a mount already holds the stored rows. The
 * durable write is DEBOUNCED (`PERSIST_DEBOUNCE_MS`): the in-memory union
 * and returned snapshot update synchronously, only the localStorage write
 * lags and coalesces. The pending write is force-flushed on slot change,
 * React unmount, AND page lifecycle (`pagehide` / `hidden` visibility) so a
 * fire ingested moments before a hard refresh or tab close is never lost.
 * A new `storageKey` (e.g. a new trading day) starts a fresh union. A sweep
 * removes the same feed token's slots on any day but the LIVE day, on mount
 * and whenever the live day changes (the ET-midnight roll), so yesterday's
 * union does not linger (date-aware, so same-day filter-signature siblings all
 * coexist). The live day is the shared ET clock (`useETToday`), the one the
 * panels' `date` follows, NOT the date in `storageKey`: a picked past date
 * changes the key, and a sweep relative to it would delete today's union on a
 * detour to yesterday, which the panels promise survives it. A key change
 * inside the live day does not sweep.
 *
 * Resilience
 * ----------
 * All `window` / `localStorage` access is feature-checked and wrapped in
 * try/catch — SSR, private mode, quota-exceeded, and corrupt JSON degrade
 * to in-memory-only behaviour rather than throwing.
 *
 * Render safety
 * -------------
 * The union map lives in a ref; the ingested rows are held in state (tagged
 * with their slot) and only replaced with a fresh array when an ingest
 * actually CHANGES the union (tracked by a per-item dirty check,
 * O(incoming) not O(union)). Those effects fire only on `items` /
 * `storageKey` changes, so a stable `items` reference cannot drive a
 * re-render loop. The render read of the slot (`readRetainedRows`) reads
 * storage but never writes it and touches no ref. The only ref writes in
 * render are the latest-value refs (key fn, tombstones, retain), plain
 * assignments of this render's props, so a Strict Mode double render or a
 * discarded concurrent render changes nothing.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
// Prefix all day-scoped feed slots share, used by the stale-key sweep. Named in
// a leaf module so `clearLicensedClientCaches` can purge every slot.
import { FEED_UNION_PREFIX } from '../lib/licensed-cache-keys.js';
import { useETToday } from './useETToday';

interface UseStickyUnionOptions<T> {
  /** Stable identity for an item. Two items with the same key are "the same". */
  key: (item: T) => string;
  /** localStorage slot; changing it resets + rehydrates the union. */
  storageKey: string;
  /**
   * Keys that have been genuinely retracted. Any key here is not ingested
   * and is removed from the union (and the persisted blob) if present. This
   * is the ONLY deletion path — absent keys still pin forever.
   */
  tombstones?: ReadonlySet<string>;
  /**
   * Intrinsic per-row validity check against the active view (trading day,
   * hard user floors). Drop any item for which `retain(item) === false` at
   * BOTH hydrate and ingest — incoming failing rows are never upserted, and
   * already-pinned rows that newly fail (e.g. after a premium floor tightens)
   * are purged. Distinct from `tombstones` (explicit per-key retraction): this
   * is a value-derived predicate the never-vanish guarantee must respect, so a
   * sticky row can never render below the user's active hard floor. Tombstones
   * still take precedence; `retain` is additive.
   */
  retain?: (item: T) => boolean;
}

/**
 * Defensive cap on union size; least-recently-SEEN non-visible entries are
 * evicted past this.
 *
 * Sizing: the union key is a distinct option-chain id (`optionChainId`), not
 * a per-fire id, so growth is bounded by DISTINCT contracts touched in a day
 * across the ~50-ticker Lottery Finder / Silent Boom universe. A heavy storm
 * day realistically touches low-thousands of distinct strikes; 8000 sits
 * comfortably (~4×) above any observed daily distinct-chain count while still
 * bounding the localStorage blob (each entry is a small trimmed JSON object;
 * 8000 stays well under the ~5 MB per-origin quota). The previous 2000 cap
 * was reachable on a true storm day, which — combined with the old oldest-
 * inserted eviction — could silently drop a still-visible early fire.
 */
const MAX_UNION_ENTRIES = 8000;
/** Trailing-debounce window for the durable localStorage write. */
const PERSIST_DEBOUNCE_MS = 1000;
function isStorageAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof globalThis.localStorage !== 'undefined'
  );
}

/**
 * A key is degenerate (must be skipped) when it is falsy/empty or when any
 * `|`-delimited segment is the literal string `undefined`/`null` — these
 * arise from `${maybeUndefined}` template interpolation and would silently
 * collide distinct rows onto one slot.
 */
function isDegenerateKey(k: string): boolean {
  if (!k) return true;
  return k
    .split('|')
    .some((seg) => seg === 'undefined' || seg === 'null' || seg === '');
}

/** Read + parse a JSON array of [key, value] pairs from a slot. Never throws. */
function readUnion<T>(storageKey: string): Map<string, T> {
  const map = new Map<string, T>();
  if (!isStorageAvailable()) return map;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw == null) return map;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return map;
    // We persisted [key, value] pairs to preserve insertion order AND
    // the caller's key without re-deriving it (the key fn identity may
    // change across mounts; the stored key is authoritative).
    for (const entry of parsed) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string'
      ) {
        map.set(entry[0], entry[1] as T);
      }
    }
    return map;
  } catch {
    return map;
  }
}

/**
 * The rows a slot holds that `retain` still accepts and `tombstones` has not
 * retracted, in stored order. A read and nothing else: it writes no storage,
 * touches no ref and keeps no state, so running it twice (a Strict Mode double
 * render, a discarded concurrent render) gives the same rows and changes
 * nothing. The hydrate effect does the healing write; this only says what that
 * effect is about to hold.
 */
function readRetainedRows<T>(
  storageKey: string,
  retain: ((item: T) => boolean) | undefined,
  tombstones: ReadonlySet<string> | undefined,
): T[] {
  const rows: T[] = [];
  for (const [k, row] of readUnion<T>(storageKey)) {
    // A retracted key never draws, even for the commit that carries the slot:
    // the ingest effect evicts it, but only after that commit.
    if (tombstones?.has(k)) continue;
    if (retain == null || retain(row)) rows.push(row);
  }
  return rows;
}

/** Best-effort persist of an already-serialized union string. */
function persistUnion(storageKey: string, serialized: string): void {
  if (!isStorageAvailable()) return;
  try {
    window.localStorage.setItem(storageKey, serialized);
  } catch {
    // Quota / private mode / disabled storage — degrade to in-memory only.
  }
}

/** A debounced write that has been staged but not yet landed. */
interface StagedWrite {
  storageKey: string;
  payload: string;
}

/**
 * Land the staged write, if there is one, and drop the timer that was waiting
 * to. The debounce timer and every flush (slot change, unmount, page hide) run
 * this same step, so the timer always fires with the write still staged.
 */
function flushStagedWrite(
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  stagedRef: { current: StagedWrite | null },
): void {
  if (timerRef.current != null) {
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }
  const staged = stagedRef.current;
  if (staged != null) {
    stagedRef.current = null;
    persistUnion(staged.storageKey, staged.payload);
  }
}

/** The token that opens every feed-union storageKey: the prefix sans its `:`. */
const FEED_UNION_TOKEN = FEED_UNION_PREFIX.slice(0, -1);

/**
 * The `<feed>` token (e.g. `lottery` or `lottery-reignited`) of a storageKey of
 * the form `feed-union:<feed>:<date>[:<sig>...]`. Returns `null` when the key
 * does not match the scheme or is malformed (fewer than three segments, or an
 * empty feed or date) — callers then no-op.
 *
 * Segment-aware (NOT lastIndexOf-based) so a later filter-signature suffix on
 * the storageKey cannot mislead the stale-key sweep into deleting a live
 * same-day sibling union belonging to a different filter setting.
 */
function parseFeedToken(storageKey: string): string | null {
  if (!storageKey.startsWith(FEED_UNION_PREFIX)) return null;
  const segments = storageKey.split(':');
  // ['feed-union', <feed>, <date>, ...maybe <sig>] — need at least 3, with
  // non-empty feed + date tokens.
  if (segments.length < 3) return null;
  const [token, feed, date] = segments;
  if (token !== FEED_UNION_TOKEN || !feed || !date) return null;
  return feed;
}

/**
 * Stale-key sweep: delete every localStorage slot for `feed` on a date that is
 * not `liveDay`. Bounded, guarded, best-effort.
 *
 * `liveDay` is the day on the shared ET clock, NOT the date the panel happens
 * to be viewing: a picked past date changes the storageKey, and a sweep
 * relative to it would delete today's union on a detour to yesterday.
 *
 * Suffix-proof: keys are matched by parsed segments, not string prefix, so
 * ALL of the live day's slots survive — including filter-signature
 * siblings (`feed-union:<feed>:<date>:<sigA>`, `...:<sigB>`), each of which
 * holds its own never-vanish union. Only other-day slots for THIS feed are
 * removed. Distinct feed tokens (e.g. `lottery-reignited` vs `lottery`),
 * other feeds, malformed keys, and unrelated keys are all left untouched.
 */
function sweepStaleKeys(feed: string, liveDay: string): void {
  if (!isStorageAvailable()) return;
  try {
    const ls = window.localStorage;
    const toDelete: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k == null) continue;
      const segments = k.split(':');
      if (segments.length < 3) continue; // malformed — skip
      const [token, slotFeed, date] = segments;
      // Same feed token, a date other than the live day → a stale slot.
      if (token === FEED_UNION_TOKEN && slotFeed === feed && date !== liveDay) {
        toDelete.push(k);
      }
    }
    for (const k of toDelete) ls.removeItem(k);
  } catch {
    // Storage iteration/removal failed — leave slots as-is.
  }
}

/**
 * Evict down to the cap WITHOUT ever dropping a key the server is still
 * reporting.
 *
 * - `protectedKeys` are the keys in the CURRENT `items` payload (on-screen,
 *   live) — these are never eviction candidates.
 * - Among the remaining (pinned-but-absent) keys, the LEAST-RECENTLY-SEEN go
 *   first, ranked by their `seen` counter (lower = staler).
 * - `seen` entries for evicted keys are pruned to keep the two maps in sync.
 *
 * If protected keys alone exceed the cap (pathological: a single payload
 * larger than the cap) we keep them all rather than violate the never-vanish
 * guarantee — the cap is a soft guard, correctness wins.
 *
 * Exported only for its own table test (coverage-gaps spec 2026-12-06,
 * "Fallbacks stay": a pure private helper may be exported). It mutates its
 * arguments and holds no state. `union` and `seen` are always written
 * together, so the `seen.get(...) ?? 0` arms are reached only by a direct
 * call.
 */
export function enforceCap<T>(
  union: Map<string, T>,
  seen: Map<string, number>,
  protectedKeys: ReadonlySet<string>,
): void {
  if (union.size <= MAX_UNION_ENTRIES) return;
  const overflow = union.size - MAX_UNION_ENTRIES;

  // Candidates = pinned-but-not-currently-reported keys, staler first.
  const candidates: string[] = [];
  for (const k of union.keys()) {
    if (!protectedKeys.has(k)) candidates.push(k);
  }
  candidates.sort((a, b) => (seen.get(a) ?? 0) - (seen.get(b) ?? 0));

  // `slice` stops at the end of the list, so a pile of protected keys that is
  // itself over the cap evicts only what is there to evict.
  for (const victim of candidates.slice(0, overflow)) {
    union.delete(victim);
    seen.delete(victim);
  }
}

export function useStickyUnion<T>(
  items: T[],
  opts: UseStickyUnionOptions<T>,
): T[] {
  const { key, storageKey, tombstones, retain } = opts;

  // The accumulator. Insertion order is the Map's own iteration order.
  const unionRef = useRef<Map<string, T>>(new Map());
  // Per-key monotonic "last seen" counter, parallel to `unionRef`. Higher =
  // more recently reported by the server; drives least-recently-SEEN eviction.
  // Reset + reseeded on every storageKey change alongside the union.
  const seenRef = useRef<Map<string, number>>(new Map());
  const seenClockRef = useRef(0);
  // Latest key fn without re-triggering the ingest effect on identity change.
  const keyFnRef = useRef(key);
  keyFnRef.current = key;
  // Latest tombstones without widening the ingest effect's dep surface; the
  // effect already re-runs on `items`, which is what carries new retractions.
  const tombstonesRef = useRef<ReadonlySet<string> | undefined>(tombstones);
  tombstonesRef.current = tombstones;
  // Latest retain predicate without re-triggering the ingest effect on
  // identity change — callers pass inline closures over live filter state
  // (date, premium floor) that get a fresh reference every render; reffing it
  // (like `keyFn`) keeps the ingest effect deps stable while still applying
  // the current predicate. The effect already re-runs on `items`, which is
  // what delivers rows to re-check against the active floor.
  const retainRef = useRef<((item: T) => boolean) | undefined>(retain);
  retainRef.current = retain;

  // Pending debounced-persist timer + the storageKey/payload it will write.
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPersistRef = useRef<StagedWrite | null>(null);

  // The rows last ingested, tagged with the slot they belong to. State, so
  // React re-renders when the union grows or updates; set only when an ingest
  // actually changed the union, so a stable `items` reference cannot drive a
  // loop. The tag is what makes a key change safe: `live` is returned only
  // while its slot is the current `storageKey`, so a commit that carries a new
  // key can never return the old key's rows (the response-key pattern).
  const [live, setLive] = useState<{ slot: string; rows: T[] } | null>(null);
  // What the current slot holds before any ingest has changed it, read in
  // render so the commit that carries a new key (or the first mount) already
  // returns that key's own rows. A pure read (see `readRetainedRows`), memoized
  // on the key. `retain` and `tombstones` are left out of the deps on purpose,
  // the trade-off being that the read uses the ones in hand when the key
  // arrives: callers pass a fresh closure (and may pass a fresh Set) every
  // render, and keying the memo on either would re-read and re-parse storage
  // on every render. A floor tightened, or a row retracted, later in the key's
  // life reaches the rows through the ingest effect, which purges, evicts and
  // re-snapshots.
  const hydrated = useMemo(
    () => readRetainedRows<T>(storageKey, retain, tombstones),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storageKey],
  );

  // Flush any pending debounced write immediately (used on slot change +
  // unmount). Clears the timer and writes the staged payload synchronously.
  const flushPersist = (): void => {
    flushStagedWrite(persistTimerRef, pendingPersistRef);
  };

  // Stage a debounced write: snapshot the payload now, write at most once
  // per PERSIST_DEBOUNCE_MS (trailing edge). Rapid ingests coalesce into one.
  const schedulePersist = (slot: string, payload: string): void => {
    pendingPersistRef.current = { storageKey: slot, payload };
    if (persistTimerRef.current != null) return; // a trailing write is queued
    persistTimerRef.current = setTimeout(() => {
      flushStagedWrite(persistTimerRef, pendingPersistRef);
    }, PERSIST_DEBOUNCE_MS);
  };

  // The live day, from the shared ET clock the panels' `date` follows
  // (`useFollowedDate` reads `useETToday`), and the feed this hook serves. The
  // sweep below is relative to the live day, never to the date in
  // `storageKey`: a picked past date changes the key, and a sweep relative to
  // it would delete today's union on a detour to yesterday.
  const liveDay = useETToday();
  const feed = parseFeedToken(storageKey);

  // Reset + hydrate whenever the slot changes. Runs before the ingest
  // effect below on the same commit, so ingest sees the fresh union. Any
  // pending write for the OLD slot is flushed first so it isn't lost. The rows
  // this returns to the caller were already read in render (`hydrated`); this
  // effect builds the working union and counters from the same slot, and does
  // the healing write.
  useEffect(() => {
    flushPersist();
    const union = readUnion<T>(storageKey);
    // Hard-floor / cross-day self-heal: a slot persisted while the filter was
    // looser can hold rows the active `retain` now rejects (a sub-floor pin,
    // a stale prior-day row). Drop them on hydrate and — if anything dropped —
    // persist the cleaned blob so the poisoned slot heals durably, not just for
    // this session. Runs before the seen-counter reseed so the counters track
    // only surviving keys. Skipped when no predicate is supplied.
    const retainFn = retainRef.current;
    if (retainFn != null) {
      let dropped = false;
      for (const [k, v] of union) {
        if (!retainFn(v)) {
          union.delete(k);
          dropped = true;
        }
      }
      if (dropped) {
        // Direct write (not the debounced scheduler): a hydrate self-heal must
        // land immediately so a reload can't re-read the poisoned blob.
        persistUnion(storageKey, JSON.stringify([...union]));
      }
    }
    unionRef.current = union;
    // Reseed the seen-counter from scratch for the new slot: hydrated keys get
    // ascending counters in their persisted (insertion) order, so the oldest
    // hydrated entry is the stalest until the server re-reports it. The clock
    // continues from the hydrated count so subsequent live ingests rank above.
    const seen = new Map<string, number>();
    let clock = 0;
    for (const k of union.keys()) seen.set(k, ++clock);
    seenRef.current = seen;
    seenClockRef.current = clock;
    // Drop rows held for a slot we are no longer on, so coming back to it
    // returns what it holds now (re-read in render and retain-filtered), not
    // the rows it held when it was left.
    setLive((prev) => (prev != null && prev.slot !== storageKey ? null : prev));
  }, [storageKey]);

  // Sweep the same feed's slots on any day but the live one: on mount, and
  // whenever the live day changes (the ET-midnight roll), so yesterday's union
  // does not linger. A key change inside the live day (a filter, a detour to a
  // past date) is not a reason to sweep, and does not run it. Declared AFTER the
  // hydrate effect on purpose: at the roll the panel's key and the live day
  // change in the same commit, and that effect flushes the old slot's pending
  // write first, so the sweep removes the slot instead of the write recreating
  // it. Bounded cleanup, best-effort.
  useEffect(() => {
    if (feed != null) sweepStaleKeys(feed, liveDay);
  }, [feed, liveDay]);

  // Ingest `items`: upsert each (skipping degenerate/tombstoned keys), pin
  // the rest, evict tombstones, then persist + re-snapshot ONLY when the
  // union actually changed.
  //
  // CRITICAL loop guard: callers routinely pass a fresh `items` array on
  // every render (e.g. `unionEngaged ? memoizedFires : []` — the `[]`
  // branch is a new reference each render). The effect deps therefore fire
  // on every render. We track a per-item `dirty` flag during the upsert
  // loop (O(incoming), not O(union)): a write is dirty when the key is new
  // OR its serialized value differs from the stored one. Only when `dirty`
  // is true do we re-snapshot + (debounced) persist, so an identical-content
  // ingest from a brand-new array reference is a true no-op — breaking the
  // loop while still refreshing live fields the instant any value changes.
  useEffect(() => {
    const union = unionRef.current;
    const seen = seenRef.current;
    const keyFn = keyFnRef.current;
    const tombs = tombstonesRef.current;
    const retainFn = retainRef.current;

    let dirty = false;

    // Evict any tombstoned keys already present (the only deletion path).
    if (tombs != null && tombs.size > 0) {
      for (const t of tombs) {
        if (union.delete(t)) {
          seen.delete(t);
          dirty = true;
        }
      }
    }

    // Purge already-pinned rows that newly fail `retain` (e.g. the premium
    // floor tightened, or the row is cross-day). This is what makes a sticky
    // sub-floor pin drop instead of rendering indefinitely — the qualifying
    // rep re-populates on a later poll that delivers it. Runs BEFORE the
    // upsert loop so failing incoming rows are also never re-added below.
    if (retainFn != null) {
      for (const [k, v] of union) {
        if (!retainFn(v)) {
          union.delete(k);
          seen.delete(k);
          dirty = true;
        }
      }
    }

    // Keys reported by the server THIS ingest — protected from cap eviction
    // (a row the server is still reporting must never vanish), regardless of
    // whether its value changed (dirty) this tick.
    const protectedKeys = new Set<string>();

    for (const item of items) {
      const k = keyFn(item);
      if (isDegenerateKey(k)) continue; // #9: never clobber a distinct row
      if (tombs?.has(k)) continue; // #6: retracted — do not re-ingest
      if (retainFn != null && !retainFn(item)) continue; // sub-floor / cross-day — never pin

      protectedKeys.add(k);
      // Bump last-seen for every currently-reported key (even unchanged ones)
      // so re-sorted-but-still-live early fires stay "recently seen".
      seen.set(k, ++seenClockRef.current);

      const prev = union.get(k);
      // Per-item dirty check: new key, or value changed. Cheap stringify of
      // the single item, not the whole union.
      if (prev === undefined || JSON.stringify(prev) !== JSON.stringify(item)) {
        union.set(k, item);
        dirty = true;
      }
    }

    if (!dirty) return; // no-op ingest: skip state update + persist

    // #7: bound pathological growth (post-mutation). Never evicts a key in
    // `protectedKeys`; among the rest, least-recently-SEEN go first.
    enforceCap(union, seen, protectedKeys);

    schedulePersist(storageKey, JSON.stringify([...union]));
    setLive({ slot: storageKey, rows: [...union.values()] });
  }, [items, storageKey, tombstones]);

  // Flush any pending debounced write on unmount so a final ingest is not
  // lost when the component tears down before the timer fires.
  useEffect(() => {
    return () => {
      flushPersist();
    };
  }, []);

  // Durably flush on PAGE lifecycle, not just React unmount. React cleanup
  // does NOT run on a hard refresh (F5/Cmd-R), tab close, or bfcache
  // navigation — so a fire ingested < PERSIST_DEBOUNCE_MS before a reload
  // would be lost from localStorage and the row would vanish across refresh.
  // `pagehide` (preferred over `beforeunload` for bfcache) and a `hidden`
  // `visibilitychange` are the last reliable moments to land the staged write.
  useEffect(() => {
    const flushOnPageHide = (): void => {
      flushPersist();
    };
    const flushOnHidden = (): void => {
      if (document.visibilityState === 'hidden') flushPersist();
    };
    window.addEventListener('pagehide', flushOnPageHide);
    document.addEventListener('visibilitychange', flushOnHidden);
    return () => {
      window.removeEventListener('pagehide', flushOnPageHide);
      document.removeEventListener('visibilitychange', flushOnHidden);
    };
    // flushPersist closes over refs only (stable across renders); mount-only.
  }, []);

  // The ingested rows if they are this slot's, else what this slot holds.
  return live != null && live.slot === storageKey ? live.rows : hydrated;
}
