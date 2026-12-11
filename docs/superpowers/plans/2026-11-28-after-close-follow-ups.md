# GEXBot After-Close Follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the after-close build's open follow-ups:
- the session-hours check lives with the other session helpers;
- an unreadable GEXBot capture reads as no capture, instead of a fake zero map;
- the two panel endpoints share one live-mode row read.

The `useAutoFill` entry-time change (Task 2) was dropped by the owner; see Decision 1.

**Architecture:** Four small tasks.
- **Client:** move `isCashSessionOpen` into `src/utils/closed-session.ts` (Task 1).
- **Chain 2 (server):** fold the duplicated live-mode SELECT into the shared panel-row module and rename that module (Task 3); make the decoders safe on a non-object payload (Task 4); then answer an unreadable newest capture as no capture in both endpoints (Task 5).

**Tech Stack:** React 19 hooks, Vercel Functions (TypeScript), Neon via `getDb`, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-20-gexbot-after-close-design.md`. Read its "As built" section. The calculator seed rule is in the useTimeInputs fix `b89bbcddb`, and in CLAUDE.md "Market hours time init".

## Decisions behind this plan (owner, 2026-11-28)

1. **`useAutoFill` stays as it is: DROPPED (owner, 2026-11-28).** The entry time keeps following the clock outside the cash session for an owner or guest with live quotes. To get calculator results then, pick a time.
   - **Why: the entry time is also the analyze endpoint's data cutoff.** `api/_lib/analyze-context.ts:209-216` turns `entryTime` into `asOf` for the time-bounded reads, the prompt says "analyze charts ONLY up to this time", and `api/analyze.ts:402-406` stores the analysis under that time.
   - **Any hold at 10:00 cuts some analysis:**
     - Held after the close, it cuts a 6 PM review to 8:30–10:00 AM. This includes a pending update auto-applying after the close and reloading the tab.
     - Held pre-market, it tells a 7:30 AM analysis it is 10:00.
     - Held on weekends only, picking Friday on Saturday keeps 10:00 (`App.tsx:473-491` leaves the time alone), so a weekend review of Friday is cut at Friday 10:00. A Sunday-evening prep's futures context (`api/_lib/futures-context.ts:356-364`) is cut at Sunday 10:00 and shows Friday's futures.
     - A weekend hold also shows BACKTEST from 10:05 AM CT (`isBacktestMode`, `App.tsx:547-560`), and an open tab never gets it without a reload.
   - **History of the decision.** The owner first chose "whenever the session is closed", then narrowed it to weekends and holidays after review round 1. Round 2 showed the weekend costs, and the owner dropped it.
   - **Not decided:** a separate analysis cutoff, decoupled from the calculator time. That would be an analyze change, the owner's area.
2. **An unreadable newest capture is answered as no capture.** Zero strikes decode from it. The endpoint logs a warning by name and gives its existing no-row answer (`no_slot`).
   - No fallback to an older capture, and no new empty-state reason.
   - **Production check on 2026-11-28.** All 1,688 Greek captures of the one retained session (2026-11-27, 8 categories × 211) carry a non-empty `mini_contracts` array, the first at 14:30:11Z (8:30 AM CT). So the case is rare.
     - The SQL checked the array, not the decoder's per-row filter, so a capture whose every row fails `parseRowCore` would not show in it.
     - The three `*/maxchange` categories have a different shape and are not decoded by these endpoints.

## Global Constraints

- **`isCashSessionOpen` keeps its exact behavior.** Weekdays only; `getMarketCloseHourET` gives `null` on a holiday and 13 on a half day; open from `CASH_OPEN_MIN_ET`; closed at `closeHour * 60` ET minutes. Task 1 is a move, not a change.
- **`.js` extensions.** `src/utils/closed-session.ts` is in `API_COMPILED_SRC`, and `api/_lib/validation/snapshot.ts` imports it. Every non-type relative import in it ends in `.js`. It already imports `../data/marketHours.js` (~12-17); the move adds `getETDayOfWeek` and `getETTotalMinutes` to its `./timezone.js` import.
- **`src/data/marketHours.ts` stays import-free.** Plain-Node scripts load it as `.ts` (`scripts/_lib/backfill-cli.mjs:45`).
- **No test-only seams (R3).** Pin clocks with `vi.setSystemTime`.
- **Failure modes tested (R4).** Every new warn path asserts its message string by name.
- **Size.** At most 5 files per task.
- **Off limits.** Another session is building the level ladder in `src/components/Gexbot/` (branch `gexbot-level-ladder-p2c`). No task touches that folder.
- **Times in comments and docs are CT.** Convert ET first; ET appears only where the code works in ET.

## Review Focus

1. **Nothing in the calculator's entry time changes.** Task 2 was dropped, so no task touches `useAutoFill`. Task 1 moves `isCashSessionOpen` without changing it, which `useTimeInputs.test.ts` pins.
2. **The closed-session helpers on a non-US machine timezone** (T8-m3), with `process.env.TZ = 'Asia/Tokyo'`. Owner: Task 1.
3. **A JSON-null `raw_response` on the closed path** (the weekend view). Today it throws and becomes a 500. After this plan it answers 200 `no_slot` with the warning. Owners: Tasks 4 and 5.

---

### Task 1: `isCashSessionOpen` moves to `closed-session.ts`

**Files:**
- Modify: `src/utils/closed-session.ts`: add `isCashSessionOpen`, and move its doc comment with it.
- Modify: `src/lib/sw-update-policy.ts`: delete the function. Import it from `../utils/closed-session` for `isSafeToApplyUpdate`, and keep its own comment accurate.
- Modify: `src/hooks/useTimeInputs.ts:24` and `src/lib/live-session-signal.ts:58`: import from the new home.
- Test: `src/__tests__/utils/closed-session.test.ts`.

**Interfaces:**
- Produces: `export function isCashSessionOpen(now: Date): boolean` in `src/utils/closed-session.ts`.
- No re-export from `sw-update-policy.ts`.
- Bundle note: `sw-update.ts`, main-thread code and not `src/sw.ts`, will now reach `closed-session.ts` and zod through `sw-update-policy.ts`. The app entry already loads both. Confirm `npm run review`'s `check-build-output` passes.

- [ ] **Step 1: Write the failing tests.** Add an `isCashSessionOpen` table to `closed-session.test.ts`:

```ts
it.each([
  ['2026-11-25T14:29:59Z', false], // Wed 8:29:59 AM CT, before the open
  ['2026-11-25T14:30:00Z', true],  // 8:30 AM CT open
  ['2026-11-25T20:59:59Z', true],  // 2:59:59 PM CT
  ['2026-11-25T21:00:00Z', false], // 3:00 PM CT close
  ['2026-11-27T17:59:59Z', true],  // half day, 11:59:59 AM CT
  ['2026-11-27T18:00:00Z', false], // half day close, 12:00 PM CT
  ['2026-11-26T17:00:00Z', false], // Thanksgiving
  ['2026-11-28T17:00:00Z', false], // Saturday
  ['2026-07-15T13:30:00Z', true],  // EDT: 8:30 AM CT open
  ['2026-07-15T20:00:00Z', false], // EDT: 3:00 PM CT close
])('isCashSessionOpen(%s) is %s', (iso, open) => {
  expect(isCashSessionOpen(new Date(iso))).toBe(open);
});
```

  Add a `describe('on a non-US machine timezone')` block, following `useLocalZone` in `api/__tests__/yesterday.test.ts:74-88`:
  - **Before setting TZ,** capture the zone to restore: `process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone`. Capture it before the set, not in `afterAll`, which would read Tokyo back.
  - **Set** `process.env.TZ = 'Asia/Tokyo'`.
  - **Restore** the captured value afterwards. Never `delete process.env.TZ`; on this host a delete leaves the zone set.
  - **Assert the switch took effect:** `Intl.DateTimeFormat().resolvedOptions().timeZone` is `'Asia/Tokyo'`. Without this the block passes even when the zone never changed, because every helper names its own zone.
  - **Re-run** the `isCashSessionOpen` rows and one representative case each of `isCarriedOver`, `nextFinalFetchMs` and `formatClosedLabel` from the existing file. Each must equal its CT-box value.

- [ ] **Step 2:** Run `npx vitest run src/__tests__/utils/closed-session.test.ts`. Expected: FAIL (no export).
- [ ] **Step 3:** Move the function and update the three importers.
- [ ] **Step 4:** Run `closed-session.test.ts`, `src/__tests__/sw-update-policy.test.ts`, `src/__tests__/hooks/useTimeInputs.test.ts`, and the `live-session-signal` test (find it with grep). Expected: PASS.
- [ ] **Step 5:** Gate, then commit: `refactor(calculator): Keep the cash-session check with the other session helpers`.

---

### Task 2: dropped (owner, 2026-11-28)

Holding the 10:00 AM entry time was dropped; see Decision 1. No task touches `src/hooks/useAutoFill.ts`, and the SDD run skips this number.

---

### Task 3: One live-mode panel read, in a module named for what it holds

**Files:**
- Rename: `api/_lib/closed-spx-bound.ts` → `api/_lib/gexbot-panel-rows.ts` (`git mv`). Add `readPanelRowSince`.
- Rename: `api/__tests__/closed-spx-bound.test.ts` → `api/__tests__/gexbot-panel-rows.test.ts`. Add the reader's tests.
- Modify: `api/periscope-map.ts` (~86-150) and `api/gex-landscape.ts` (~87-245): import from the new path, and replace each inline live-mode SELECT with the shared reader.

**Interfaces:**
- **Produces** `export async function readPanelRowSince(panel, cutoffIso: string): Promise<CaptureRow | undefined>`.
  - It takes the same `panel` type and panel→category mapping as `readPanelRowInBound`. Read that function and match it.
  - It runs the exact SELECT both endpoints inline today, under `withDbRetry`, and returns `rows[0]`:

    ```sql
    SELECT captured_at, raw_response FROM gexbot_api_capture
    WHERE ticker = <TICKER> AND endpoint = 'state' AND category = <category> AND captured_at >= <cutoff>
    ORDER BY captured_at DESC LIMIT 1
    ```

- **The endpoints.** Each keeps its cutoff computation (from the shared `STALENESS_CUTOFF_MS`, `api/_lib/periscope-gexbot.ts:26`) and its no-row warning text; only the query moves.
  - Neither endpoint owns `PANEL_TO_CATEGORY`; both import it. After the move, `gex-landscape.ts`' import becomes unused, so remove it. `periscope-map.ts` still needs its import (~225).
  - If the two endpoints' panel unions differ, keep the narrower type at the call site.
- **References to update:** every other mention of `closed-spx-bound` (`git grep -n closed-spx-bound`). Today these are the two endpoint imports and one line in the spec; the spec line is updated at landing.

- [ ] **Step 1: Write the failing tests** in `gexbot-panel-rows.test.ts`, using the file's existing `getDb` mock pattern:
  - `readPanelRowSince` returns the first row;
  - it returns `undefined` on an empty result;
  - it passes the cutoff and the panel's category as template values;
  - its SQL text (the joined template strings) contains `endpoint = 'state'`. `'state'` is a literal in the SQL, not a bound value, as in `readPanelRowInBound` (~71);
  - a DB reject propagates (named error, no swallow).
- [ ] **Step 2:** Run the renamed file. Expected: FAIL (no export).
- [ ] **Step 3:** Rename, add the reader, and switch both endpoints.
- [ ] **Step 4:** Run `gexbot-panel-rows.test.ts`, `periscope-map.test.ts`, `gex-landscape.test.ts` and `gex-landscape-pglite.test.ts`. Expected: PASS, with the endpoint tests unchanged (the query still goes through the mocked `sql`).
- [ ] **Step 5:** Gate, then commit: `refactor(gexbot): Share the live panel read and name its module for both reads`.

---

### Task 4: The decoders are safe on a non-object payload

**Files:**
- Modify: `api/_lib/periscope-gexbot.ts`: `decodeStrikes` (~113) and `decodeStrikesWithHistory`.
- Test: `api/__tests__/periscope-gexbot.test.ts`.
- Test: `api/__tests__/populate-periscope-from-gexbot.test.ts`.

**Interfaces:**
- **Both decoders return `[]`** when the payload is `null`, not an object, or an array, as well as today's case of `mini_contracts` not being an array.
  - Today a JSON-`null` `raw_response` (allowed by the NOT NULL jsonb column) throws a `TypeError` on `payload.mini_contracts`.
  - Widen the parameter type (e.g. `GexbotStatePayload | null | undefined`, or `unknown` narrowed inside) so the guard isn't flagged as an unnecessary condition. Callers keep their casts.
- **The cron.** `api/cron/populate-periscope-from-gexbot.ts:147-150` already pushes `` `${category}: no strikes decoded from payload` `` and skips the category. Its test must assert that this message surfaces, by name, wherever the cron reports `errors` (response, Axiom or Sentry; read the handler), and that the run does not report plain success.

- [ ] **Step 1: Write the failing tests.**
  - `decodeStrikes` and `decodeStrikesWithHistory`, each with an `it.each` over `null`, `undefined`, `'oops'`, `[]`, `{}` and `{ mini_contracts: 'oops' }`: every one returns `[]` and none throws.
  - The cron, with one category whose newest row has `raw_response: null`: the named error string appears in the reported errors, and the other categories still insert.
- [ ] **Step 2:** Run both files. Expected: the `null` and `undefined` decoder rows FAIL with a TypeError. `'oops'`, `[]`, `{}` and `{ mini_contracts: 'oops' }` already return `[]` and pin existing behavior.
  - **The cron case FAILS too.** With `raw_response: null`, `decodeStrikes` throws inside the panel loop (`populate-periscope-from-gexbot.ts:145`) and the run aborts, so "the other categories still insert" fails before the fix.
  - After the guard, the cron reports `partial` through `deriveCronStatus` and sends a Sentry warning with `extra.errors`; assert those.
  - `decodeStrikeIvs` has the same null crash, but its only caller guards a non-object payload first (`api/_lib/gexbot-queries.ts:1204-1207`), so it is left as is.
- [ ] **Step 3:** Add the guard.
- [ ] **Step 4:** Run both files plus `periscope-map.test.ts` and `gex-landscape.test.ts`. Expected: PASS.
- [ ] **Step 5:** Gate, then commit: `fix(gexbot): Decode a malformed capture to no strikes instead of throwing`.

---

### Task 5: An unreadable newest capture answers as no capture

**Files:**
- Modify: `api/periscope-map.ts`: the newest-slot decode (~170, live and closed paths; Periscope has no scrub) and the prior-slice decode (~246, `fetchPriorGexbotSlot`).
- Test: `api/__tests__/periscope-map.test.ts`, in the "failures surface by name" block (~771-820).
- Modify: `api/gex-landscape.ts`: the decode after the row read (~255).
- Test: `api/__tests__/gex-landscape.test.ts`.

**Interfaces:**
- Consumes Task 3's readers and Task 4's safe decoders.
- **The rule, in each endpoint:** if the row the endpoint read decodes to zero strikes, `logger.warn` with the panel, ticker and bound, then return `null`. That gives the endpoint's existing `no_slot` answer, exactly as the no-row branch does. Messages:
  - `'periscope-map: gexbot row for panel decodes no strikes — returning no_slot'`
  - `'gex-landscape: gexbot row for panel decodes no strikes — returning no_slot'`
- **The landscape's `?at=` scrub** goes through the same `fetchPanelSlot`. A scrub to a minute whose row is unreadable also answers `no_slot`, with the scrub cache (300 s + 60 s SWR), as a scrub to a minute with no row does.
- **Periscope's prior slice:** zero strikes means no prior, so the deltas are `null`, as when no prior row exists. Warn with `'periscope-map: prior gexbot slice decodes no strikes — no deltas'`.
- **Caching:** a `no_slot` from this rule gets the same headers as a `no_slot` from no row (live and closed). Read the no-row branch and assert the same.

- [ ] **Step 1: Write the failing tests.** In both endpoint test files, each asserting status 200, `no_slot` and the warn message:
  - the live path, newest row `{ mini_contracts: [] }`;
  - the live path, newest row `null`;
  - the closed path (weekend clock), newest row `null`. This is Review Focus 5: no 500 and no Sentry capture.
  - Periscope only: a good newest row with a prior row `{}` returns the view with `null` deltas and the prior warn.
  - Landscape only: a `?at=` scrub whose row is `{ mini_contracts: [] }` gives `no_slot` with the scrub cache headers.
  - On a legitimate capture decoding to zero strikes at the open: on 2026-11-28 the 14:30:11Z (8:30 AM CT) captures of 2026-11-27 all carried a non-empty strike array (see Decision 2 for what that check covers). Add one test: a row whose array holds only sparse rows that `parseRowCore` drops answers `no_slot` with the warn, the same as an empty array.
- [ ] **Step 2:** Run both files. Expected: the new cases FAIL (today: 200 with a populated zero view, and no warn).
- [ ] **Step 3:** Implement the rule in both endpoints.
- [ ] **Step 4:** Run `periscope-map.test.ts`, `gex-landscape.test.ts`, `gex-landscape-pglite.test.ts` and `gexbot-panel-rows.test.ts`. Expected: PASS.
- [ ] **Step 5:** Gate, then commit: `fix(gexbot): Answer an unreadable newest capture as no capture`.

## Review round (CLAUDE.md, Plan First)

- **Round 1 (2026-11-28).** The owner finding: the entry time is also analyze's data cutoff, so holding 10:00 after the close would cut evening reviews. The owner narrowed Decision 1 to weekends and holidays, and Task 2 was redesigned around `isTradingDay`.
- **Author fixes:**
  - the 5-minute snap in the expected times;
  - only the time block's condition changes, not `live`;
  - the landscape scrub path in Task 5;
  - only `null` and `undefined` throw in Task 4;
  - `'state'` asserted in the SQL text;
  - the TZ restore pattern;
  - four wording slips (the `marketHours.js` import, `PANEL_TO_CATEGORY`, `STALENESS_CUTOFF_MS`, Periscope's line references);
  - CLAUDE.md wording no longer overclaims.
- **Round 2 (2026-11-28).** Owner findings: even the weekend-only hold cuts weekend reviews and Sunday prep, shows BACKTEST all weekend, and an open tab never gets it. The owner dropped Task 2.
- **Author fixes:**
  - the Tokyo test asserts the zone switch and captures the restore value before setting it;
  - the cron case fails before the fix;
  - the `decodeStrikeIvs` note.
- Tasks 1, 3, 4 and 5 held up against the source in both rounds. This was the second and last review; dropping a task adds no design.

## As built (2026-12-10)

- **Tasks 1, 3, 4 and 5** are built as written, plus one test-only commit for the review notes. Work stopped on 2026-11-28 and resumed on 2026-12-10, rebased onto a main 670 commits on that had not touched this code.
- **Task 5's trap.** Main had since gained two `periscope-map.test.ts` tests that mocked `decodeStrikes` to return `null`, which it never does. They now feed a real unreadable capture instead.
- **Final review fixes.** An in-session `no_slot` reached client code that handled a gap badly. Both bugs are older than this plan.
  - The Top 5 tracker took an empty list for a real set, so the next good capture rang a false alert. It now ignores a gap, and starts a new baseline when the trading date changes.
  - The landscape sent Claude a bias worked out from no strikes. It now sends none.
  - Both panels' empty messages now read true when a capture landed but can't be read.
  - `periscope-map.ts` lost two null checks that nothing could reach.
  - The re-review turned up a third older bug: the landscape's NEW pill was wiped in the instant it appeared, and ANCHOR could land on the wrong strike. The panel handed the Top 5 tracker its strikes one render ahead of their timestamp.
- **Decision 2's open question is settled:** does a normal capture ever decode to zero strikes at the open? The `populate-periscope-from-gexbot` cron decodes the same captures every 10 minutes in session and warns in Sentry by name. Its only warning group (SENTRY-EMERALD-DESERT-D9) last fired on 2026-09-29, at 8:30:16 AM CT. That event reads "no fresh … row", a capture not landed yet rather than an unreadable one.

## Landing (controller)

- [ ] Whole-branch review (opus), one fix wave, a scoped re-review.
- [ ] Rebase onto `origin/main` if it moved, one gate, one push. These are client and api changes only; no Railway or nightly paths.
- [ ] Update the spec with Edit, a status-only "As built" note:
  - the module rename (line 21 names `api/_lib/closed-spx-bound.ts`);
  - the unreadable-capture rule;
  - the owner's 2026-11-28 decision to leave `useAutoFill` alone, because the entry time is also the analyze cutoff.
- [ ] Update the memory note `project_gexbot_after_close.md`: the follow-ups are done.
