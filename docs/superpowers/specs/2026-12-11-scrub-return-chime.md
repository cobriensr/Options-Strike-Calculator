# No Top 5 chime on the return from a scrub

**Goal:** When the owner scrubs the GEX Landscape panel back, sees a past minute's Top 5 and returns to live, the chime stays silent for the first live Top 5. The next change after that rings as usual.

**Owner's decision (2026-12-11):** silence it. Asked as "should the chime stay silent when you return to live after scrubbing?"; the answer was yes.

## Today

`useTopStrikesTracker` compares each Top 5 with the last one it tracked, and scrubbed ones are tracked too. `isLive` in `GexLandscape` (`scrubTimestamp == null && marketOpen`) keeps the chime off during the scrub. On the return, two runs matter:

1. **The pin clears.** `isLive` is true at once, but the strikes are still the scrubbed response's: `useGexLandscapeData` keeps it stored until the live fetch lands. Nothing was added, so no chime.
2. **The live response lands.** Its Top 5 is compared with the scrubbed minute's. Any difference rings.

Example: at 10:30 the Top 5 changes and the chime rings. The owner scrubs to 10:20 and comes back. The chime rings again for the same change.

## Design

The tracker has to know which response the strikes came from. "Was the last run live?" is not enough: run 1 above is live with scrubbed strikes, so run 2 would still ring.

- **`useGexLandscapeData`** returns a new field, `fromScrub: boolean`: true while the stored response is one fetched with `at` (`stored.requestedAt != null`), false with no stored response. It is keyed on the response, not on the current `at`, as `freshness` already is. So it stays true after the pin clears, until the live response lands, and through a live fetch that fails. (A 401 is the exception: it clears the stored response, so the field goes false with no strikes to track.)
- **`GexLandscape`** passes `fromScrub` to the tracker. `isLive` and `trackerTimestamp` don't change.
- **`useTopStrikesTracker`** takes `fromScrub: boolean` and remembers, in a ref, the value the last tracked Top 5 carried. It chimes only when both the current and the last tracked Top 5 are not from a scrub, on top of today's conditions.
  - **The ref is updated for every non-empty Top 5, before the early return** for a snapshot already read. Otherwise a live response that repeats the scrubbed strikes under the same newest minute would leave the ref saying "scrub", and the next real change would be silent.
  - **An empty Top 5 does not touch the ref.** A gap right after the return leaves the first live Top 5 silent, whenever it comes.

The NEW and ANCHOR pills don't change. On the return they still mark what differs from the scrubbed minute, as today.

**What the owner gives up:** a Top 5 change that happens during the scrub doesn't ring on the return. NEW may mark it, but only on the Top 5 tab, until the next capture, and only if the scrubbed minute's Top 5 didn't have that strike.

**When it can still ring on the return (accepted):** no scrubbed Top 5 was ever shown. The day's first minute has none (`no_slot`), the scrub fetch failed, or the owner came back before it landed. The last tracked Top 5 is then the last live one, so a ring is a real change the owner hasn't heard, never a repeat.

**Considered and dropped:**
- Using `freshness == null` as the signal, with no new field: it works today, but a later reason for a null `freshness` would silence the chime with no sign of it.
- Comparing with the last live Top 5 on every return, so only an unheard change rings: the answer was silent on the return, and this rings after ordinary scrubs.
- Silencing on the pin itself, to cover the accepted cases above too: more state, to hide changes that are real.
- Folding the scrub state into `resetKey`: it would clear the pills and the ANCHOR on every scrub.

## Files (one phase, one commit)

- `src/hooks/useGexLandscapeData.ts`: the field, in `UseGexLandscapeDataReturn` and the return.
- `src/components/GexLandscape/index.tsx`: pass it on.
- `src/hooks/useTopStrikesTracker.ts`: the input, the ref, the chime condition; the header comment's behavior list.
- Tests: `src/__tests__/hooks/useGexLandscapeData.test.ts`, `src/__tests__/hooks/useTopStrikesTracker.test.ts`, `src/__tests__/components/GexLandscape.freshness.integration.test.tsx`.

No data, API, environment or migration change.

## Tests (written first)

**Tracker:**
- Live A, scrubbed B, the pin clears (live, still B, `fromScrub` true), live C: no chime. Then live D: one chime.
- Live A, scrubbed B, then a live response with B's strikes and the same timestamp, then live C: one chime (the early-return case).
- Live A, scrubbed B, an empty live Top 5, live C: no chime. Then live D: one chime.
- Live A, then a different scrubbed B first tracked with `isLive` true (its response lands in the commit that clears the pin): no chime. It must be a change from A; a first-ever Top 5 is a baseline and is silent anyway.

**`useGexLandscapeData`:** `fromScrub` is false before any response and on a live one; after `at` is set it turns true only when that response lands; after `at` clears it stays true until the live response lands; a failed live fetch (a 500, not a 401) leaves it true.

**Panel, with the real data hook:** scrub to a minute with a different Top 5, resume live: no chime when the live Top 5 lands. The next poll with a new strike: one chime. Wait on the live Top 5 itself before asserting silence: `settleOn` returns at once when the live reply's newest minute is the one already mirrored.

## Review tier

Light: three frontend code files and their tests. No file in `API_COMPILED_SRC`.
