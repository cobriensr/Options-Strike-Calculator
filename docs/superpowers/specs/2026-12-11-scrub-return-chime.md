# The Top 5 chime on the return from a scrub

**Goal:** When the owner scrubs the GEX Landscape panel back and returns to live, the Top 5 chime rings only for a change the owner hasn't heard: a strike in the live Top 5 that wasn't in the last live Top 5 before the scrub.

**Owner's decisions (2026-12-11):**
1. Silence the chime on the return. Shipped as e0d354a29.
2. Minutes later, replacing 1: silence it only for a change already heard. A change that happened during the scrub rings.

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

**Pills (unchanged):** NEW and ANCHOR still compare with the scrubbed minute on the return, as they always have. So for that one capture the chime and NEW can disagree. Example: the last live Top 5 had 7140, which already rang; the scrubbed minute had 7150 in its place; on the return live has both. The chime rings for 7150, and NEW marks 7140. It lasts until the next capture and shows only on the Top 5 tab.

Whether to line the pills up with the chime on the return is the owner's call (asked 2026-12-11). Until then they stay as they are.

## Files (one commit)

- `src/hooks/useTopStrikesTracker.ts`: the ref, the chime check; the header's behavior list, the `fromScrub` doc comment.
- `src/components/GexLandscape/index.tsx`: the comment above the tracker call, which says the first live Top 5 is silent.
- Tests: `src/__tests__/hooks/useTopStrikesTracker.test.ts`, `src/__tests__/components/GexLandscape.freshness.integration.test.tsx`.

No change to `useGexLandscapeData`, and no data, API, environment or migration change.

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
