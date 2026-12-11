# The Top 5 chime on the return from a scrub

**Goal:** When the owner scrubs the GEX Landscape panel back and returns to live, the Top 5 chime rings only for a change the owner hasn't heard: a strike in the live Top 5 that wasn't in the last live Top 5 before the scrub.

**Owner's decisions (2026-12-11):**
1. Silence the chime on the return. Shipped as e0d354a29.
2. Minutes later, replacing 1: silence it only for a change already heard. A change that happened during the scrub rings. Shipped as c6f779136.
3. Later the same day: on the return, the NEW pill marks the strike that rang, not what differs from the scrubbed minute.
4. Widening 3, after the spec review and a verified ANCHOR bug: a scrub leaves no trace on the live pills. Back on live, NEW and ANCHOR show exactly what they would have shown with no scrub. While scrubbed, NEW is as today and there is no ANCHOR. Design under "Pills on the return".

## The problem, and what shipped first

`useTopStrikesTracker` compares each Top 5 with the last one it tracked, and scrubbed ones are tracked too. Before e0d354a29 the first live Top 5 after a scrub was compared with the scrubbed minute's, and any difference rang:

- **A repeat.** At 10:30 the live Top 5 changes and the chime rings. The owner scrubs to 10:20 and comes back. It rings again for the same change.
- **News.** At 10:30 the owner scrubs to 10:20. At 10:33 a new strike enters. The owner comes back, and it rings. This is the ring the owner wants.

e0d354a29 silences both. It added `fromScrub: boolean` to `useGexLandscapeData`'s return: true while the stored response is one fetched with `at`. It is keyed on the response, not on the current `at`, so it stays true after the pin clears until the live response lands. `GexLandscape` passes it to the tracker, which rings only when neither the current nor the last tracked Top 5 is from a scrub.

## Design

Only `useTopStrikesTracker` changes behavior. `fromScrub` stays as it is, and the chime gets its own baseline: the last **live** Top 5 and its ET date, in one ref (`lastLiveRef`, null until there is one).

For each non-empty Top 5 with a usable timestamp:

- **From a scrub (`fromScrub` true):** no ring, and the ref is left alone.
- **Live (`fromScrub` false):** ring when all of these hold, then store this Top 5 and its ET date in the ref, whether or not it rang.
  - the ref is not null, and its ET date is this snapshot's;
  - this Top 5 has a strike the stored one doesn't;
  - `isLive`, and not `muted`.

An empty Top 5 rings nothing and leaves the ref alone, as today. A `resetKey` change clears the ref, as it clears the other tracking.

**The check and the store both run before the early return for a snapshot already read.** That return compares with the last tracked Top 5, which may be a scrubbed one. Example: live A; the owner scrubs to a minute whose Top 5 was B; meanwhile live becomes B too. On the return the live B repeats the strikes and the newest minute already tracked, so the early return would swallow the change from A. With only the check moved up, the early return would skip the store instead, and the same change would ring again on every re-run, such as an unmute.

`lastFromScrubRef` goes, and the pills' `added` set no longer decides the chime. With no scrub, the last live Top 5 is the last tracked one, so ordinary chimes don't change.

**Pills as c6f779136 shipped them:** NEW and ANCHOR still compared with the scrubbed minute on the return. So for that one capture the chime and NEW could disagree. Example: the last live Top 5 had 7140, which already rang; the scrubbed minute had 7150 in its place; on the return live has both. The chime rings for 7150, and NEW marks 7140.

## Pills on the return (owner's decisions 3 and 4)

**The rule:** a scrub leaves no trace on the live pills. Back on live, NEW and ANCHOR are what they would have been if the panel's polls had paused for the scrub. While scrubbed, NEW is as today and ANCHOR is hidden: the tracker knows only the minutes it has seen, so it can't say which strike anchored at a past minute.

"Paused", not "no scrub": the panel doesn't poll while a pin is set (`useGexLandscapeData`'s polling is gated on `!at`), so the live state never sees the minutes that passed during the scrub. The return compares with the last live Top 5 from before the scrub. So a strike that entered during the scrub is NEW on the return (the owner's third example), and a strike that left and came back during the scrub keeps its first-seen time and can keep ANCHOR. Making ANCHOR exact across the scrub would mean fetching the skipped minutes on the return. Not part of this decision; the owner is told.

Examples (the owner approved these):
- **ANCHOR:** 7140 has been in the Top 5 since 9:00 and is the ANCHOR. The owner scrubs to 8:45, when 7140 wasn't in it, and comes back. 7140 is still the ANCHOR. (Today the scrub deletes 7140's first-seen time and the return stamps it anew, so ANCHOR moves or vanishes. A strike seen only in the scrubbed minute gets that minute as its first-seen time and can take ANCHOR. Verified 2026-12-11 with a probe of the real hook.)
- **NEW, same minute:** at 10:30 the chime rings for 7150 and NEW marks it. The owner clicks back and resumes within the minute. NEW is still on 7150.
- **NEW, later minute:** 7160 entered while the owner was scrubbed. On the return the chime rings for 7160 and NEW marks 7160, not what differs from the scrubbed minute.

### Live runs and scrub runs

A **live run** has `fromScrub` false and a timestamp no older than the last live run's. Every other run is a **scrub run**:
- a scrubbed response, `fromScrub` true;
- the run after the pin clears, `fromScrub` true, scrubbed strikes still showing under the scrubbed response's last listed minute (`timestamps.at(-1)` of the stored scrubbed response). Scrub reads are edge-cached (`setLiveReadCache` with `historical`), so that minute can be older or newer than the last live run's. Nothing may rely on it: `fromScrub` decides the kind, and the times the P rows give this run are only test inputs;
- the run after a pin is set, `fromScrub` false and `isLive` false, the live strikes still showing under the older pin minute (`trackerTimestamp` in `GexLandscape/index.tsx` is the pin as soon as it is set). A live snapshot can't be older than the last live one, so the older timestamp marks this run.

The panel never pins the newest minute (`useScrubController`'s `scrubNext` and `scrubTo` resume live instead), so a pin is always older than the last live minute.

An empty Top 5 or an unusable timestamp is a gap for both kinds, as today: nothing changes.

### What each kind does

**The live pill state** is kept only by live runs. Scrub runs never read or write it. It holds the last live Top 5, its timestamp and ET date, the first-seen times, and the NEW set and ANCHOR the last live run produced.

**A live run:**
- **The same snapshot as the last live run** (same timestamp, same strikes): show the stored NEW and ANCHOR, the same Set object. This covers the return to the minute the owner left, and every re-run such as an unmute.
- **A new live snapshot:** the pills work as they do today with no scrub, against the live state. With no last live Top 5, or one from another ET date, it is a baseline: NEW empty, first-seen times restarted, ANCHOR null. Otherwise NEW is the strikes not in the last live Top 5; strikes that left lose their first-seen time and newcomers are stamped with this snapshot's time; ANCHOR is the strike with the earliest first-seen time, null when all are equal. Store it all.

**A scrub run:** NEW as today, compared with the last tracked Top 5, live or scrubbed, with today's early return for a snapshot already read and today's new-ET-date baseline. ANCHOR null.

**The last tracked Top 5** (its strikes, timestamp and ET date: what a scrub run compares with) is updated by every non-gap run of either kind, the live same-snapshot run included. Showing the stored live pills is not an early return that skips this. Otherwise the next pin-set run after a same-snapshot return would compare with the scrubbed minute and show a stale NEW (P10).

**The chime is unchanged.** It keeps its own rule as c6f779136 shipped it. With the live state, NEW on a new live snapshot is exactly the set the chime compared, so the two agree. A `resetKey` change clears everything, as today.

**Not a shortcut:** don't decide whether the early return applies by comparing the live strikes with the chime's baseline. When the run after the pin clears shows the same strikes and minute the live response then brings (P9), that shortcut returns early and leaves the scrub run's NEW on screen. Live runs use the live state's own same-snapshot check.

**Copy:** the NEW title "Just entered Top 5 on the latest snapshot" stays. On a live run NEW is still what entered on the latest snapshot relative to the last live one the panel showed. (Author's call.)

### Tests for decisions 3 and 4 (written first)

In `useTopStrikesTracker.test.ts`, a block "the pills across a scrub". Sets: A = {7100, 7110, 7120, 7130, 7140}; B = A with 7150 for 7140; S0 = {7110, 7120, 7130, 7140, 7160}, which lacks 7100; L = {7100, 7110, 7120, 7140, 7150}. Times: t0 < t0' < t1 < t2 < t3, all on one ET date unless the row says otherwise. Pass each set in the order written: ANCHOR picks the first strike, in that order, among those with the earliest first-seen time. "Pin set" is a run with `fromScrub` false, `isLive` false, the last live strikes and the pin minute as timestamp. "Scrubbed X at t" uses the block's existing `scrubbed` helper; "pin clears with X at t" uses `pinCleared`.

| # | Sequence | After the last step | Chimes |
| --- | --- | --- | --- |
| P1 | live A t1; pin set (A at t0); scrubbed B t0; pin clears with B at t2; live L t2 | NEW {7150} (today {7140}); ANCHOR 7100 (today 7150) | 1 |
| P2 | live A t1; live B t2; pin set (B at t0); scrubbed S0 t0; pin clears with S0 at t2; live B t2 | NEW {7150} (today {7100, 7150}); ANCHOR 7100 (today 7110). After scrubbed S0: ANCHOR null (today 7140) | 1 |
| P3 | live A t1; scrubbed S0 t0; scrubbed B t0'; pin clears with B at t2; live B t2; the same muted | NEW {7150} after the live B (today empty); after the muted run, the same Set object | 1 |
| P4 | scrubbed B t0, first tracked; pin clears with B at t2; live A t2 | NEW empty (today {7140}); ANCHOR null | 0 |
| P5 | live A yesterday; scrubbed A today; pin clears with A; live B today | NEW empty (today {7150}); ANCHOR null | 0 |
| P6 | live A t1; scrubbed B t0'; scrubbed S0 t0 | NEW {7150} after B, {7140, 7160} after S0, as today; ANCHOR null after each scrubbed run | 0 |
| P7 | P1, then live M = {7110, 7120, 7140, 7150, 7160} t3 | NEW {7160}; ANCHOR 7110 | 2 |
| P8 | live A t1; scrubbed B t0; pin clears with B at t2; live L t2 while muted | NEW {7150} (L minus A; L minus B is {7140}) | 0 |
| P9 | live A t1; scrubbed S0 t0; pin clears with A at t2; live A t2 | NEW empty (today {7100}) | 0 |
| P10 | P2, then pin set again (B at t0) | NEW empty, not {7100, 7150}; ANCHOR null | 1 |

- Every value marked "today" must fail on the code before this change. P2 also fails if the pin-set run is treated as a live run (it would store t0, so the return to B at t2 would count as a new snapshot with nothing new). P3 fails if the early return still swallows the first live Top 5 after a scrub run.
- The existing tests that assert NEW or ANCHOR across a scrub change only where this rule requires it. The implementer lists each with the old and new expected value.
- All chime assertions in the file stay as they are.

**Panel**, in `GexLandscape.freshness.integration.test.tsx`:
- "stays silent when a scrub ends on a Top 5 that already rang" passes unchanged. Its wait for NEW `[5990]` after Resume live is now met only by the live reply (the run after the pin clears shows NEW `[]`), so it waits on the live reply as it should.
- The test where the live Top 5 gains a strike during the scrub also asserts that after the return NEW is on the strike that rang and on no other.
- New: a session with a distinct ANCHOR; scrub to a minute whose Top 5 lacks it; no ANCHOR pill while scrubbed; resume live; the same ANCHOR as before the scrub.
- New: after Previous, with the scrubbed fetch held pending, no ANCHOR pill. This is the panel's only guard on the pin-set run's older timestamp: if `trackerTimestamp` went back to `timestamps.at(-1)` during a pin, that run would look like the live same snapshot and keep the live pills up through the scrub.

## Files (one commit)

- `src/hooks/useTopStrikesTracker.ts`: the ref, the chime check; the header's behavior list, the `fromScrub` doc comment.
- `src/components/GexLandscape/index.tsx`: the comment above the tracker call, which says the first live Top 5 is silent.
- Tests: `src/__tests__/hooks/useTopStrikesTracker.test.ts`, `src/__tests__/components/GexLandscape.freshness.integration.test.tsx`.

No change to `useGexLandscapeData`, and no data, API, environment or migration change.

Decisions 3 and 4, one more commit:
- `src/hooks/useTopStrikesTracker.ts`: the live pill state, the run kinds, the header's behavior list and the `fromScrub` doc comment. Also the comments about the timestamp, which the design now relies on being the older pin minute for the pin-set run: the `timestamp` doc on `UseTopStrikesTrackerInput` ("never an older one") and the header's caller-contract paragraph ("costs nothing").
- `src/components/GexLandscape/index.tsx`: comments only. The one above the tracker call, and the `trackerTimestamp` one ("the mismatch costs nothing"): the pin minute is now what marks the pin-set run as a scrub run.
- The two test files above. Their comments that say the pills are unaffected by a scrub (the `describe('the return from a scrub')` header, the "news rings" test), and the comment in the panel test "shows the pills for a scrub step without a chime" that credits the pin-minute dating for ANCHOR `[]`, are updated.

Review tier: Light (two frontend code files, one of them comments only, plus tests). Not an owner-reads change: the pills label strikes the panel already lists and compute no strike, premium, Greek, size or level. Same call as decisions 1 and 2.

## Tests (written first)

**Tracker**, replacing the block "the return from a scrub". A, B, C and D differ by one strike; "pin clears" is a run with `isLive` true, `fromScrub` true and the scrubbed strikes.

| # | Sequence | Chimes |
| --- | --- | --- |
| 1 | live A, live B, scrubbed A, pin clears, live B, live C | 1 after the first B; still 1 after the return to B; 2 after C |
| 2 | live A, scrubbed B, pin clears, live C, live D | 1 after C; 2 after D |
| 3 | live A, scrubbed B, pin clears, live B with the pin-clears timestamp, the same muted, the same unmuted, live B at the next minute | 1 after the first live B; still 1 at the end |
| 4 | live A, scrubbed B, scrubbed C, pin clears, live A | 0 |
| 5 | live A, scrubbed B, pin clears, empty live, live A | 0 |
| 6 | live A, scrubbed B, pin clears, empty live, live C | 1 |
| 7 | live A, scrubbed B first tracked with `isLive` true, live A | 0 |
| 8 | live A, scrubbed B, pin clears, live C while muted, unmuted | 0 |
| 9 | live A yesterday, scrubbed A today, pin clears, live B today | 0 |
| 10 | live A, live B under a new `resetKey` and the same ET date | 0 |

- 2 also checks that NEW is C's strike on the return.
- 9 fails if the date check reads the last tracked snapshot's date instead of the live one's.

**Panel, with the real data hook:**
- The existing test stays (a repeat is silent, the next change rings), renamed: its title states the replaced rule.
- New: scrub back, the live Top 5 gains a new strike meanwhile, resume live: one chime when it lands. Wait on the live Top 5 itself (its NEW pill), not on `settleOn`, which returns at once when the newest minute is already mirrored.

## Review tier

Light: two frontend code files and their tests. No file in `API_COMPILED_SRC`.
