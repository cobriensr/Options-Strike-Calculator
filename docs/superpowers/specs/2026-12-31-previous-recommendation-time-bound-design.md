# Previous recommendation: read only what came earlier in the day

**Goal:** a midday or review analysis is shown, as its previous recommendation, only an analysis from earlier in the same day by entry time and never a review. The browser's copy is used only when the server's read fails, and never in a backtest.

**Owner decision (2026-12-31):** "Bound it by time" was picked over "Skip it in backtests" and "Leave it for my rework".

## What happens today

`buildAnalysisContext` (`api/_lib/analyze-context.ts`) calls `getPreviousRecommendation(analysisDate, mode)` (`api/_lib/db-analyses.ts`) for `midday` and `review`. It then uses `previousRec ?? context.previousRecommendation`, so the browser's copy fills in whenever the server returns nothing. The result goes into the "Previous Recommendation (from earlier today)" block of the user message.

`getPreviousRecommendation` reads `analyses` for the date and ignores the call's entry time:

- **midday:** the newest row by `created_at`, of any mode, a `review` included.
- **review:** the newest `midday` by `created_at`, else the newest `entry`.

The browser's copy comes from `buildPreviousRecommendation(lastAnalysisRef.current)` in `src/hooks/useChartAnalysis.ts`. It is the last analysis that tab received, whatever its date.

`created_at` is when the call was saved, after the model answered, not the time of day being analyzed. The lookup runs earlier, while the context is built. In a replay of a past day the two differ, so "newest" can mean later in that day, or the review written after its close.

The same happens on a live call set to an earlier time. `isBacktest` is true only for a past date (`analysisIsBacktest = isPastETDate(vix.selectedDate, vix.etToday)` in `src/App.tsx`), so a call for today set back to 9:00 AM is live. Two cases where that goes wrong:

- **At 4:30 PM**, a midday set to 9:00 AM finds the day's review as the newest row.
- **The browser's copy carries over.** A tab left open overnight still holds yesterday's review, and if the server finds nothing, that copy fills in.

`docs/AI_SYSTEMS.md` lists this under "Known gaps", "Affects backtests and calls set to an earlier time". `docs/case-studies/ai-engineering.md` lists it under "What's still open".

### It has not happened yet (checked 2026-12-31)

These were read-only SELECTs on the production `analyses` table. For each midday row, I rebuilt what the lookup would have returned when it ran: the newest row of the same date with an earlier `created_at`. `saveAnalysis` is a plain INSERT. The only later writes set `analysis_embedding` (`api/cron/fetch-outcomes.ts`, `api/_lib/embeddings.ts`, `scripts/backfill-analysis-embeddings.mjs`), and nothing deletes rows. So `date`, `mode`, `entry_time` and `created_at` are as they were written, and the rebuild is faithful for every row.

- **The server lookup:** of 127 midday rows (90 live, 37 replays), none got a review and none got a row with a later entry time. 7 live rows got a row at the same entry time (re-runs).
  - The lookup runs before the model call, and its row is saved after, up to about 14 minutes later. 36 middays had another row of their date saved in that gap, so the rebuild could name the wrong row for them.
  - It can't name a leak, though. For none of the 127 was any row of its date saved before it a review or later in the day, so whenever the lookup ran, it had nothing to leak.
- **The browser's copy:** at least 19 of the 37 replay middays ran before the server lookup existed, so they used the browser's copy. The lookup was committed in 7194ddff8 at 2026-03-16 13:32 CT; git doesn't record when it was deployed.
  - For all 37, the analysis stored just before each, on any date, is from the same day: its entry (32) or an earlier midday (5), never another day and never a review.
  - The copy lives in one tab's memory, and the table records no tab. So this shows what the copy held only if one tab ran the replays in order. A second tab could have held something else.
- **Why:** the replays ran one day at a time, in the order entry, midday, review.
- **Reviews:** no stored review has an entry or midday of its date with a later entry time than its own, so the bound changes nothing a past review would read.
- **The data the rules lean on:** every stored `entry_time` has the shape `H:MM AM|PM CT`, and no date holds more than 9 entry and midday rows.

The risk is ahead, not behind. Every past day now has its review stored, so a new midday replay of any of them would be shown that review.

## The rule

For a call on date D at entry time T, where T is that call's entry time and `asOf = parseEntryTimeAsUtc(T, D)` (already computed in `buildAnalysisContext`):

1. **Candidates** are the rows of date D with mode `entry` or `midday`. A `review` is never a candidate, for either mode. A review call has no use for an earlier review, and today's review query already excludes it.
   - The stored `mode` is the model's own label (`saveAnalysis` stores `analysis.mode ?? 'entry'`), and `analyze.ts` saves a response that failed the schema as it was parsed. So any call can be stored under the wrong mode.
   - **A mislabelled review** (stored as `entry` or `midday`): the time bound (rule 2) still keeps it away from a midday set earlier in the day. What's left is a call with no `asOf` (rule 4), or a later review, reading it.
   - **A mislabelled midday** (stored as `entry`): a re-run of that midday at its own minute sees a "different mode" row, so rule 2 lets it in, and the re-run is shown the run it repeats. That breaks the owner's "Only earlier runs".
   - What it would take: no stored row lacks a label today (0 of 251 have no `mode` in `full_response`, checked 2026-12-31), but a wrong label can't be detected, because the call's own mode isn't stored. Phase 1a stores it from now on (open question 6, settled by the owner); past rows stay as stored.
2. **Bound.** When `asOf` is defined, a row is a candidate only if its own `entry_time` parses (`parseEntryTimeAsUtc(row.entry_time, D)`) and is earlier than `asOf`, or at the same minute with a different mode from the call's. So a midday at 9:05 may read the 9:05 entry, but not an earlier midday at 9:05, and a review may read anything up to its own minute. A re-run at the same entry time is never shown the run it repeats (open question 1, settled by the owner). A live retry may still be; see open question 4.
   - A row whose `entry_time` doesn't parse is skipped. Every stored row parses today (all are `H:MM AM|PM CT`), so this only guards against bad future rows.
   - "Doesn't parse" includes a throw. `parseEntryTimeAsUtc` returns `undefined` for a string its pattern rejects (`09:35`, `9:35 AM`, `13:00 CT`). But it throws `RangeError` for one the pattern accepts with an hour or minute out of range (`13:00 PM CT`, `9:75 AM CT`), because `toISOString()` runs on an invalid date. So the lookup parses each row inside its own guard, and one bad row can't make the whole read throw.
   - The call's own `entryTime` goes through the same parser at the top of `buildAnalysisContext`, outside any guard. That's existing behavior and out of scope: the browser builds the time from fixed pickers, so it's always in range.
3. **Pick**, by mode, as today:
   - **midday:** the candidate with the latest entry time, ties broken by the newest `created_at`. Compare `created_at` as a time (`new Date(value).getTime()`), because the driver may hand it back as a `Date` or a string.
   - **review:** the latest `midday` candidate by the same order, else the latest `entry` candidate.
4. **No `asOf`** (the call's entry time is missing or doesn't parse):
   - A live call keeps today's order, with reviews still excluded by rule 1. A midday reads the newest candidate by `created_at`. A review reads the newest `midday` by `created_at`, else the newest `entry`.
   - A backtest gets no previous recommendation. It fails closed, because nothing bounds it.
   - This path is close to unreachable, because the browser always sends an entry time in that format.
5. **The browser's copy** (`context.previousRecommendation`) is used only when the server's read throws, and never in a backtest.
   - When the read returns nothing, the call gets no previous recommendation. The copy is the last analysis the tab received, whatever its date and time, so it can't be trusted to come from earlier the same day (both cases under "What happens today").
   - Today the copy also fills in when the server finds nothing. So a live midday whose entry wasn't stored loses that fallback, for example when the entry's save failed (`analyze.ts` gives up after 3 attempts and still returns the analysis). The owner accepted that loss (open question 5).
   - The copy on a failed read stays a known gap; Phase 2 narrows the doc bullet to it.

The output format of `getPreviousRecommendation` doesn't change.

## Phases

### Phase 1a: the bounded lookup (3 files)

It ships on its own. The new `asOf` parameter is optional, and nothing passes it until 1b. Until then, the read changes in one way: it never returns a review, or any other row not stored as `entry` or `midday`. A response that failed the schema can be stored under an off-list label such as `Midday`, and the old midday read could return it. The review read already excluded both. On a date with nothing else stored, the browser's copy still fills in, as it does today, until 1b. The save changes too: new rows store the mode the call asked for (open question 6).

- `api/_lib/db-analyses.ts`: `getPreviousRecommendation(date, currentMode, asOf?: string)`.
  - The SQL selects the date's `entry` and `midday` rows (columns as today), with `ORDER BY created_at DESC LIMIT 50`. 50 is a bound, not a tuning knob: the most entry and midday rows any one date holds is 9 (checked 2026-12-31).
  - Cutting by `created_at` can, on a date with 50 or more newer rows, drop the only row that qualifies: for example a 9:05 entry behind 50 re-runs of the 11:05 midday. That's accepted. A read that returns all 50 rows logs a warning, so a cut can be seen.
  - Rules 2–4 run in TypeScript with `parseEntryTimeAsUtc`, so one parser serves both the call and the rows. Each row is parsed inside its own guard (rule 2).
  - The mode check of rule 1 is repeated in TypeScript, so a mocked or stray `review` row is never picked.
- `api/_lib/db-analyses.ts`, `saveAnalysis`: the stored `mode` is `context.mode` when it is `entry`, `midday` or `review`, else `analysis.mode ?? 'entry'` as today. Its `context` parameter type gains `mode?: unknown`; `analyze.ts` already passes the whole request context, so it doesn't change. `full_response` still holds the model's own label.
- Tests (written first, watched to fail):
  - `api/__tests__/db-analyses.test.ts` (mocked SQL):
    - picks the latest earlier entry time over a newer `created_at`;
    - skips a row after `asOf`;
    - at the same minute, a midday call skips an earlier midday but reads an entry, and a review call reads a midday;
    - breaks a tie at the same entry time by the newer `created_at`;
    - skips an unparseable row when bounded, both one the pattern rejects (`09:35`) and one that makes the parser throw (`13:00 PM CT`), and still picks the good row beside it;
    - compares a row stored in ET with a call in CT, the reason for using one parser;
    - never picks a `review` row handed back by the mock;
    - with no `asOf`, picks by `created_at`, and in review mode still prefers a midday;
    - review mode prefers a bounded midday, else an entry;
    - logs the warning when 50 rows come back;
    - `saveAnalysis` stores `context.mode` over a different model label, falls back to the model's label when `context.mode` is missing or not one of the three, and to `entry` when both are missing (assert the value bound to the `mode` column).
  - The real SQL against Postgres, as a new `describe` in the existing `api/__tests__/db-analyses-pglite.test.ts`, on the tables `initDb` builds. Seed one date with entry `9:05 AM CT`, two middays at `10:30 AM CT` with different `created_at`, midday `11:05 AM CT`, midday `1:00 PM CT` and review `3:00 PM CT`. Give the rows a `created_at` order unlike their time order, with the review newest. Write PM times this way; `13:00 PM CT` makes the parser throw. Then:
    - a midday at 11:05 reads the newer 10:30 midday, not the 11:05 midday it would be re-running (the tie-break on real `created_at` values);
    - a midday at 12:00 reads the 11:05 midday, not the 1:00 PM one or the review;
    - a review at 3:00 PM reads the 1:00 PM midday;
    - the SQL's mode filter: seed 50 more reviews on the date, each newer than every entry and midday. A midday with no `asOf` reads the newest entry or midday. Without the filter, `LIMIT 50` returns only reviews, the TypeScript check drops them all, and the read comes back empty.
  - `api/__tests__/db.test.ts` stays as it is. Its `getPreviousRecommendation` block passes no `asOf`, and every mocked row is an entry or a midday. Its `saveAnalysis` block passes no `context.mode` and checks only the call count. So it should pass unchanged; it runs in the gate.

### Phase 1b: the call site (5 files)

- `api/_lib/analyze-context.ts`:
  - Pass `asOf` to the lookup.
  - In a backtest with `asOf` undefined, don't call it (rule 4).
  - Use `context.previousRecommendation` only when the lookup throws, and never in a backtest (rule 5).
- `src/utils/analysis.ts`, `buildPreviousRecommendation`:
  - **Its doc comment** says the copy is used when the "DB doesn't have the previous analysis yet" and in "Backtesting mode". Both are false after this phase.
  - **An existing bug, fixed alongside.** It calls `.join` on any truthy `managementRules.stopConditions`. A response that failed the schema reaches `lastAnalysisRef` as parsed, so a string `stopConditions` throws while the next payload is built, and no request is sent. Guard it with `Array.isArray`, as `getPreviousRecommendation` already does on the server. Test it in `src/__tests__/utils/analysis.test.ts`.
- That makes 5 files in 1b.
- Tests (written first, watched to fail):
  - `api/__tests__/analyze-context.test.ts`:
    - the calls in "fetches previousRecommendation in midday/review mode" now include `asOf`;
    - new: a backtest midday with `entryTime: '10:30 AM CT'` calls the lookup with `(date, 'midday', asOf)` and prints the block with what it returns. Without this test, skipping the lookup in every backtest, the option the owner turned down, would pass;
    - new: a backtest ignores `context.previousRecommendation`, both when the lookup returns null and when it throws (no block either way);
    - new: a backtest whose `entryTime` doesn't parse makes no lookup and prints no "Previous Recommendation" block;
    - new: a live call uses `context.previousRecommendation` when the lookup throws, and not when it returns null.
  - `api/__tests__/analyze.test.ts`: "includes review mode text and previous recommendation in context" sends the copy on a live review while the module mock returns `null` from the lookup, and expects the copy in the context. Under rule 5 that's wrong. Make the lookup throw in that test, so the copy still shows. Also add the null case with no block.

### Phase 2: the docs (once 1a and 1b are on main)

- `docs/AI_SYSTEMS.md`, "Known gaps":
  - Remove the bullet "the previous recommendation is read in backtests too …" from "Affects backtests and calls set to an earlier time".
  - Add the gap that's left under "Affects live answers". When the read fails on a live call, the browser's last analysis is used instead, and it can come from later that day or another day, such as yesterday's review in a tab left open overnight.
  - Add under "Affects live answers" that a live retry may be shown its own first attempt (open question 4, accepted by the owner).
- `docs/case-studies/ai-engineering.md`, "What's still open": remove the clause "a midday call's previous recommendation can be a review written after the close;". A replay is a backtest, and rule 5 never uses the copy there.
- `docs/FEATURES.md`: the line "Previous recommendation (for mid-day/review continuity …)" says the `lastAnalysisRef` fallback serves "first-run or backtest scenarios". It should say the fallback is used only when the server's read fails, and never in a backtest.

## Data dependencies

None. There's no migration, env var or new endpoint. The `analyses` columns used (`date`, `mode`, `entry_time`, `created_at` and the ones the format already reads) exist today.

## Not in scope

- The other replay leaks listed under "Known gaps": whole-day blocks, the analog-day and range-forecast search, and the undated lessons, similar-analyses and win-rate blocks. They are part of the owner's prompt and lessons rework.
- The self-grade and win-rate hint loop, also part of that rework.
- The prompt text of the "Previous Recommendation" block.
- `useChartAnalysis.ts`: the browser keeps sending its copy, and the server decides whether to use it.

## Open questions (default picks)

1. **Same-minute rows: settled by the owner 2026-12-31, "Only earlier runs".** Rows must be strictly earlier within the same mode; a midday may still read an entry at the same minute (rule 2). "At or before", where a re-run reads the run it repeats, was turned down. Two cases weighed against it:
   - A re-run of a replay, to compare outputs after a prompt change, is told to "be consistent with" the original run.
   - A retry after "Server connection dropped" reads its own first attempt. `analyze.ts` calls `saveAnalysis` before it writes the response, and `useChartAnalysis` treats a dropped stream as `retryable`. Today's lookup does the same, because the newest `created_at` is that first attempt.
2. **A live call with no usable entry time:** today's order, minus reviews (rule 4). The alternative, no previous recommendation, would drop continuity on a live call for a parsing slip.
3. **The pglite test:** included. Two of its cases need real Postgres. The 50 extra reviews make the SQL's mode filter decide the answer, which the TypeScript mode check would otherwise hide. The two 10:30 middays run the tie-break on the `created_at` values the driver really returns.
4. **A live retry: settled by the owner 2026-12-31, "Accept and document".** The same-minute rule stops a re-run only when it carries the same entry time.
   - **How a retry gets a new time.** During a session, `useAutoFill` moves the time to the clock, rounded down to 5 minutes, every 60 s unless the owner set it by hand. `useChartAnalysis` builds a fresh payload for each attempt, and an attempt can take minutes (`PER_ATTEMPT_TIMEOUT = 800_000`).
   - **What follows.** A live midday sent as `10:30 AM CT` is saved, then its stream drops. The retry goes out as `10:40 AM CT` and is shown the 10:30 run as earlier today, just as it would be today.
   - **The reverse.** Two separate live middays inside one 5-minute step share an entry time, so the second isn't shown the first.
   - Two ways to settle it:
     - **Accept it and say so in AI_SYSTEMS.md.** The first attempt is not later data, only an anchor.
     - **Have the browser keep attempt 1's `entryTime` across its retries.** That touches `useChartAnalysis.ts`, which is out of scope, and mixes an old time with fresh market data.
   - Default pick: accept it.
5. **A live midday with no stored entry: settled by the owner 2026-12-31, "Accept the loss".** Rule 5 drops the browser's copy when the server finds nothing. A live midday whose entry wasn't saved then gets no previous recommendation, where today it gets the tab's last analysis. That copy is usually the morning's entry, but it can be yesterday's review or a later analysis. Two ways to settle it:
   - **Accept the loss.** No leak, but occasional lost continuity on a live trade.
   - **Keep the copy on a live call when the server finds nothing.** Continuity stays, and so does the cross-day leak.
   - Default pick: accept the loss.
6. **A midday stored under the wrong mode: settled by the owner 2026-12-31, "Store the call's own mode".** Rule 1 explains how a midday can be stored as `entry`. A re-run at its minute is then shown it, which breaks "Only earlier runs". No stored row lacks its label, but a wrong label can't be seen. Two ways to settle it:
   - **Store the call's own mode.** `saveAnalysis` stores `context.mode` when it is `entry`, `midday` or `review`, and the model's label otherwise. This closes the gap for new rows; past rows stay as stored. `context.mode` isn't checked against the three values today (`analyzeBodySchema` is a loose record), hence the fallback. The cost: everything that reads `analyses.mode` then sees the requested mode, not the model's. That's in Phase 1a: `db-analyses.ts` and `db-analyses.test.ts`, no new file.
   - **Accept it and say so.** Nothing is built, and the gap stays as rare as a wrong label.
   - Default pick: store the call's own mode.

## Review

Full tier: `code-reviewer`, plus `analyze-prompt-reviewer`, because `analyze-context.ts` changes. This isn't an owner-read change: no login, migration, trade math or research ledger. Phases 1a and 1b deploy Vercel; Phase 2 changes only `.md` files, which Vercel skips. None touches a Railway watch path.
