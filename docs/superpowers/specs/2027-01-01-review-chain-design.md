# Review: show the day's calls, not only the last midday

**Goal:** a review call is shown every entry and midday analysis saved for its date up to its own entry time (at most 12), oldest first, so it can grade each stage as its instructions ask.

## What happens today

- **What a review is told to do.** Review mode grades "the full recommendation chain independently — entry and each midday pivot stand on their own merits" (`analyze-prompts.ts`, review in `<analysis_modes>`; "Retrospective Honesty" in `<position_and_continuity>`). It fills `review.recommendationChain` with one `entry` and one `midday` verdict (`analysisResponseSchema`, `api/_lib/validation/snapshot.ts`). Both came in on 2026-04-17 (`0ca98c5ce`).
- **What a review is shown.** `buildAnalysisContext` (`api/_lib/analyze-context.ts`) calls `getPreviousRecommendation(date, 'review', asOf)` (`api/_lib/db-analyses.ts`). Its `pickPreviousRow` returns one row: the latest midday earlier than `asOf`, else the latest entry. So the review grades the entry call without seeing it.
  - The one stored review with a chain, review 257 (2026-04-20), shows it: its `recommendationChain.entry.time` is "09:30 CT", the prompt example's time (`analyze-prompts.ts`, the `recommendationChain` example). That day's entry was at 9:20 AM CT, and the review was shown only the 12:05 PM midday.
  - In 11 of the 59 stored reviews (10 of the 27 live ones, 1 of the 32 replays), the midday today's pick shows has a different structure from the day's latest entry before the review. A review is "live" when it was saved on its own date in CT. Counted over the export named under Measurements, with a copy of `pickPreviousRow`'s rule.
- **How the block reads.** The user-message template in `buildAnalysisContext` puts the text under `## Previous Recommendation (from earlier today)`, then: "IMPORTANT: This is what YOU recommended earlier today. Be consistent with this analysis unless conditions have materially changed. If you are changing your recommendation, explicitly state WHAT changed and WHY." That's right for a midday and backwards for a grader. A "⚠️ STRIKE OVERRIDE" paragraph follows.
  - `analyze-prompts.ts` refers to the section by the name "Previous Recommendation" in its position rules ("Maintain consistency ONLY where…"), which are written for a midday.
- **How a review's entry time is set** (verifier, 2027-01-01). The picker starts at 10:00 AM CT outside the session (`useTimeInputs`), and `useAutoFill` moves it to the clock, rounded down to 5 minutes, once quotes load, after the close too. So an untouched review at 4:30 PM goes out as "4:30 PM CT".
  - 52 of the 59 stored reviews carry "2:55 PM CT", the last time the calculator accepts (`computeMarketTime`). On a replay it's set by hand. A live review started between 2:55 and 2:59 PM CT gets it from the clock: live 2:55 reviews 116, 188, 197 and 236 were saved at 3:02–3:06 PM CT, and a run takes about 6 minutes.
  - If quotes never load in a tab opened after the close, the picker stays at 10:00 AM CT, and the time bound then leaves out the middays after 10:00. That's an edge of the picker, not of this spec.
  - **A review of a past date is cut at today's clock** (verifier, 2027-01-01, a probe running the real `useTimeInputs`, `useAutoFill` and `parseEntryTimeAsUtc`). `useAutoFill` moves the untouched picker to the clock using the session of now (`computeMarketSession(new Date())`), whatever date is picked, and `handleDateChange` (`App.tsx`) never sets the time. So a review of Friday sent Saturday at 10:35 AM CT gets an `asOf` of Friday 10:35:59, and one sent Tuesday at 7:40 AM for Monday gets Monday 7:40:59, so no call qualifies. The after-midnight case is the same: 00:20 on D.
    - It isn't specific to this read. `asOf` bounds most of `buildAnalysisContext`'s reads (flow, exposures, strikes, futures and more), and the prompt tells the model to ignore chart data after the entry time.
    - No stored review was hit: all 32 replays carry hand-set times (29 at 2:55 PM, 2 at 11:05 AM, 1 at 1:05 PM).
    - The order of the workaround matters. Pick the date first, then the time, because a date change releases the picker's lock, and in any status but `closed` the clock then overwrites a time set before it.
    - The owner ruled on 2026-11-28 that `useAutoFill` keeps following the clock, because the entry time is also the analyze cutoff (`docs/superpowers/plans/2026-11-28-after-close-follow-ups.md`, Decision 1). A separate analysis cutoff was left "Not decided". So this spec doesn't change it (Not in scope); rule 10 only makes the cut visible.
- **When it matters.** The last review ran on 2026-04-20 and no analyze call has run since 2026-07-24. Only one stored review postdates the per-stage instruction. So this changes reviews run from now on; stored grades stay as they are.

## The rule

For a review call on date D, with `asOf` as `buildAnalysisContext` computes it today:

1. **Candidates** are the same as the time-bound spec's (`2026-12-31-previous-recommendation-time-bound-design.md`, rules 1 and 2): rows of D with mode `entry` or `midday` whose own `entry_time` parses and is earlier than `asOf`, or at the same minute. A `review` is never one. An entry or midday at the review's own minute counts, because its mode differs from the call's.
2. **Every candidate is shown** (owner, 2027-01-01, "Every save, labelled"). Saves that share a mode and entry time are not collapsed: they may be a re-run, or a later call made while the picker was set by hand, and the stored data can't tell the two apart.
3. **Order:** entry time, oldest first; at the same minute, the entry before the midday; then save time (`created_at`), oldest first. Compare `created_at` as a time, as `pickPreviousRow` does today.
4. **Each call** is printed with today's per-row text, as the analyze repair leaves it (plan `2027-01-01-analyze-response-repair.md`, Task 5), with two additions for a review:
   - **A save label** in its heading: the save's CT time, with its CT date (`YYYY-MM-DD`) first when that date isn't D. A replay's calls were often saved days later, and a bare time would read as a time on D.
     - Live: `=== Previous MIDDAY Analysis (9:30 AM CT, saved 9:39 AM CT) ===`
     - Replay of 2026-02-02: `=== Previous ENTRY Analysis (9:05 AM CT, saved 2026-03-15 1:26 AM CT) ===`
   - **A `Time rules: <managementRules.timeRules>` line**, after the `Stop conditions:` lines and before `Flow reversal signal:`. Today's text prints the profit target, the stop conditions and the flow reversal signal, but not the time rules, and a grader needs a call's timed exit to judge it. All 192 entry and midday rows in the export carry `timeRules`, and 189 of them name a clock time. `directionalOpportunity` stays out: 4 rows have it, and the answer has no slot for it.
   - The calls are joined with one blank line.
5. **No `asOf`:** a live review gets every entry and midday of D whose entry time parses, in the same order. The order needs the time, so a row whose time doesn't parse is left out here too (none in the export). A backtest still gets nothing, because the call site skips the read (`!context.isBacktest || asOf != null`).
6. **At most 12 calls.** When more qualify, the two calls the answer's slots grade always stay: the first entry and the last midday (rule 11). Of the rest, the oldest middays are left out first, then the oldest entries, until 12 remain, still printed in rule 3's order. A last line says how many were left out (`(3 earlier calls left out: more than 12 qualified.)`), and the read logs a warning. The 50-row read limit alone would allow about 85k tokens of text; the most any review gets today is 9 calls.
7. **Nothing qualifies:** no block, as today.
8. **A midday call is unchanged:** one row, picked and printed exactly as today, with no save label and no `Time rules:` line.
9. **The browser's copy** on a failed read is still used, live calls only, as the time-bound spec left it. A review prints it under its own heading, because it's one unlabelled analysis of any mode and date (`buildPreviousRecommendation`, `src/utils/analysis.ts`), which can be an earlier review on a re-run. A midday prints it as today.
10. **A cut by the time bound is logged**, in two places. The model isn't told of either: in a backtest, saying that later calls exist would hint at them.
    - When a review's bound leaves out entry or midday rows of D, the read logs a warning with their count and the review's `asOf`. It never fires on the stored data (no row is cut), so a warning means a review went out early, such as a past date sent with the picker at today's clock.
    - That warning misses a past-date review sent after D's last call: nothing in this read is cut, but its `asOf` still bounds the context's other reads. So `buildAnalysisContext` also logs, at info, every review whose date D is earlier than the CT date it's sent on, with D, its entry time, its `asOf` and the send time. A replay with a hand-set time logs the same line, so the log doesn't tell the two apart; it gives the open cutoff item its numbers, such as how many past-date reviews went out at a time other than 2:55 PM.
11. **The slot lines.** The answer has one `entry` and one `midday` slot, so the list says which call each grades. `getPreviousRecommendation` starts a review's list with them, each only when the list holds that kind of call, so a day with no midday isn't told of a "last midday call":
    - `The answer's one entry slot grades your first entry call; say in whatMissed if a later one was wrong.` (owner, 2027-01-01, "The first entry")
    - `The answer's one midday slot grades your last midday call; say in whatMissed if an earlier one was wrong.` (owner, 2027-01-01, "The last midday fills it")
    - The two lines come before the first block, with one blank line after them.
    - **More than one run.** A list can hold saves from more than one CT save date, such as a live day and a later replay of it, or two replays. The first entry and the last midday may then come from different runs, so the two slots don't grade one session's pair. The read logs a warning with the number of save dates; the save labels already show each call's run, and the grades spec decides how runs pair (Not in scope). No review's list in the export holds more than one save date (Measurements).

**The review's headings** (the user-message template in `buildAnalysisContext`, for `mode === 'review'` only). When the read returns the list:

```text
## Your Calls For This Date (oldest first)
These are the entry and midday analyses YOU gave for this date, one block per call, oldest entry time first. A call's clock time is its entry time, the first time in its heading; the second is when it was saved. Grade each on its own merits against the session.
Their strikes are what you recommended, not what was filled. This call has no "Current Open Positions" section, whatever a block says.

<the list, from getPreviousRecommendation: rule 11's slot lines, then the blocks>
```

When the read failed and the browser's copy stands in:

```text
## Your Last Analysis In This Tab (the saved calls could not be read)
The server could not read the calls saved for this date. This is the last analysis this browser tab received. It may be of any mode, an earlier review included, and from another date. Treat it as one partial data point, not as the day's calls.
```

The STRIKE OVERRIDE paragraph goes from a review's block: it points to positions a review never has. The positions line above replaces it, once, instead of relying on each block's `Entry plan (RECOMMENDED strikes — actual fills are in "Current Open Positions")` line.

A midday keeps today's heading and text, for both the read and the copy. The new name means the rules in `analyze-prompts.ts` that name "Previous Recommendation" ("Reality Check" and "Recommendation Continuity" in `<position_and_continuity>`) no longer attach to a review's block. Those rules reconcile a call with the open positions, and a review gets none: `buildAnalysisContext` sets `positionContext` to null for `mode === 'review'`. The review's own text ("Retrospective Honesty", and review in `<analysis_modes>`) names no section, so the rename breaks no reference in it. It asks for each stage's clock time, which each call's heading carries.

## Measurements (data rule, last run 2027-01-01 19:57 CT)

The rule above ran over every stored `analyses` row on disk: the analyze repair's Phase 0 export, `docs/tmp/analyze-repair-2027-01-01/rows.json` (251 rows, exported 2027-01-01 16:00 CT, untracked), with the real `parseEntryTimeAsUtc`. Script and per-review output: `docs/tmp/review-chain-2027-01-01/measure.ts` and `measure-out.json` (untracked, read-only). The output lists, for each review, the rows it's shown and their exact heading lines.

- **What it took.** All 59 reviews get at least two calls. Calls shown per review: 2 (26 reviews), 3 (9), 4 (3), 5 (8), 6 (9), 7 (2), 9 (2). No review reaches the 12-call cap.
- **Same-time saves.** On the dates with a review, 4 groups of saves share a date, mode and entry time: 9 saves, 5 of them after their group's first. 2 of the 4 groups changed structure between saves: 03-19's 11:00 AM midday (IC, then CCS, then CCS) and 04-08's 9:30 AM midday (an IC saved at 9:39 CT, a CCS at 10:00 CT). Collapsing them would have hidden the earlier call. Counted per review, 03-19 counts twice, because it has two reviews: 7 extra saves across 5 reviews.
- **Save labels.** 67 shown rows, in 31 of the 32 replay reviews, were saved on a later CT date than D and get a dated label. No live review's row does.
- **Slot lines.** All 59 reviews are shown at least one entry and one midday, so each gets both of rule 11's lines. 2 are shown more than one entry: 03-23 (two 9:00 AM saves) and 03-26 (9:00 and 11:00 AM), each keeping one structure, so the first-entry rule changes no stored grade's structure.
- **Runs.** No review's list holds saves from more than one CT save date, so rule 11's runs warning never fires and no slot pair crosses runs.
- **Same minute, different mode.** 3 reviews have an entry and a midday at the same minute (04-01, 04-08 at 9:05 AM, 04-10). Rule 3 puts the entry first.
- **What it missed.** Nothing: every review's time and every row's time parses, and no row is left out by the time bound. The two reviews stamped 11:05 AM CT (02-19, 03-12) lose nothing, because no later call was saved on those days; each is shown its 9:05 entry and its 11:05 midday, the midday at the review's own minute.
- **Rule 5 (no `asOf`).** Not reached in the data: every review's time parses. Run that way, each review would get the same calls, because no row is later than its review's time and none fails to parse.
- **Chance matches.** None: no row a review is shown was saved after that review. The bound is by entry time, not save time, so a stored row saved after its review would still be shown. It doesn't happen in the data, and a live review runs after the day's calls.
- **Size.** The joined text is 17.0k characters at the median, 42.8k at the 90th percentile and 61.8k at most (03-19: 9 calls). That's about 4k, 11k and 15.5k tokens, once per review. It's measured with a copy of today's per-row text plus rule 4's two additions, over the stored JSON. The SPX/VIX line is a fixed stand-in, and the structure, confidence, delta and hedge come from the JSON, not the columns, so a real block may differ by a few dozen characters per call.
- **Bound.** The read keeps its 50-row limit (`PREVIOUS_REC_ROW_LIMIT`); the most any date holds is 9 entry and midday rows. Rule 6's cap of 12 bounds the printed text to 12 blocks: about 82k characters (21k tokens) at 03-19's average block of 6.9k.
  - On a date with more than 50 entry and midday rows, the SELECT's newest-first limit cuts the oldest saves, usually the entry, before rule 6 runs. That's the opposite of rule 6's order. Accepted: the read already logs when it fills the limit, and no date holds more than 9.

## Phases

Build after the analyze repair ships, because both change `getPreviousRecommendation`'s text. The repair's branch pushes as a whole, after the owner's yes on each of its owner reads (Tasks 1, 2, 5, 6 and 10), so its Task 5 reaches `main` with the rest of it. **Changed by the owner (2027-01-01, "Build now, rebase later"):** it's built now on a held branch and rebased onto the shipped repair before it pushes (plan `2027-01-01-review-chain.md`, Task 4).

Phase 1 is one unit of 7 files in two commits, 1a (the list) and 1b (the headings), pushed together. 1a alone would put the list under the midday's "Be consistent with this analysis".

### Phase 1a: the list (4 files)

- `api/_lib/db-analyses.ts`:
  - Split today's per-row text out of `getPreviousRecommendation` into `formatPreviousRow(row, labelDate?: string)`. With `labelDate` (the call's date D, passed only for a review) it adds rule 4's two additions: the save label inside the heading's parentheses and the `Time rules:` line. Without it the text is byte-identical to today's.
  - `pickPreviousRow` becomes `pickPreviousRows`, returning a list: a midday call gets at most one row, picked as today; a review gets every candidate in rule 3's order, cut to rule 6's cap (which keeps the first entry and the last midday), with the number left out. The bound and the bad-time guard (`rowEntryMs`) stay as they are. The cap is a named constant beside `PREVIOUS_REC_ROW_LIMIT`, with the same kind of comment.
  - `getPreviousRecommendation` prints each row with `formatPreviousRow` (with `labelDate` for a review), joins them with a blank line, puts rule 11's slot lines first for a review, adds rule 6's line when calls were left out, and returns `null` for an empty list. It logs rule 10's warning when a review's bound cut rows, and rule 11's runs warning when a review's list spans more than one CT save date. The SELECT doesn't change.
- `api/__tests__/db-analyses.test.ts`, new:
  - a review gets the entry and every midday before it, oldest first, each heading with its save label;
  - two saves at the same mode and time both show, oldest save first;
  - an entry and a midday at the same minute: the entry first;
  - a midday after the review's time is left out; one at the review's own minute is shown (rule 1; the existing "a review call reads a midday", in "at the same minute as the call", stays as it is);
  - no `asOf` on a live review gives every call whose time parses;
  - a row saved on a later CT date than D gets the dated label;
  - a review's call prints its `Time rules:` line between the stop conditions and the flow reversal signal;
  - a review's list with saves on two CT dates logs rule 11's runs warning with the count 2; a list from one date logs nothing;
  - 14 qualifying calls print 12, the two oldest middays left out, with the closing line, and the warning is logged;
  - with 13 entries and 1 midday qualifying, the cap still keeps the first entry and the midday;
  - rule 11's lines: both when the list holds an entry and a midday; only the entry line when it holds no midday; only the midday line when it holds no entry; none on a midday call;
  - a review whose bound leaves out a later midday logs rule 10's warning with the count and `asOf`, and its text doesn't mention the left-out call; a midday call cut the same way logs nothing new;
  - a midday call's text is byte-identical to today's for the same row (a snapshot of today's output taken before the change);
  - the save label prints in CT across a daylight-saving date (a March and a November `created_at`).
- `api/__tests__/db-analyses.test.ts`, changed, because their meaning changes:
  - "a review call reads the newest midday, else the newest entry" tests the old no-`asOf` pick. It becomes the no-`asOf` list test above.
  - "prefers a bounded midday in review mode, else an entry" would still pass, because its 10:00 midday comes before its 11:00 entry, but the midday preference it names is gone, and its `picked()` helper reads only the first `Structure:` line. It becomes a test of the list's order with both rows.
  - "handles an already-parsed full_response object (review)": its `'12:00 PM'` has no zone, so it doesn't parse and rule 5 drops it. It gets `'12:00 PM CT'` and expects the labelled heading.
- `api/__tests__/db.test.ts`, "queries review mode with midday preference": its `'11:30'` doesn't parse either, so the call returns `null`. Its rows get parseable times, and it expects every call in order.
- `api/__tests__/db-analyses-pglite.test.ts`:
  - "a review at 3:00 PM reads the 1:00 PM midday" becomes "a review at 3:00 PM reads the entry and every midday up to 3:00 PM, in order". Its `picked()` helper reads only the first `Structure:` line, so the test reads every one.
  - New: the order and the same-time saves on real Postgres `created_at` values, as the existing pglite cases do for the midday tie-break.
- `src/` is untouched: the browser's copy is one analysis and stays so.

### Phase 1b: the headings (3 files)

- `api/_lib/analyze-context.ts`: for `mode === 'review'`, the two headings above, the first for the read's list and the second for the browser's copy, which means the call site keeps track of which one it holds. Every other mode keeps today's. It also logs rule 10's info line for a review whose date is earlier than the CT date it's sent on.
- `api/__tests__/analyze-context.test.ts`:
  - new: a review's context with the list has "## Your Calls For This Date (oldest first)", the grading line, the positions line and the list as `getPreviousRecommendation` returned it, and neither "Be consistent with this analysis" nor "STRIKE OVERRIDE"; a midday's is unchanged.
  - new: with the clock set to a later day (`vi.setSystemTime`), a review of a past date logs rule 10's info line with D, the entry time, `asOf` and the send time; a review of today and a midday of a past date log nothing.
  - "uses the browser copy on a live %s call whose read fails, and reports the failure": its review case expects "## Your Last Analysis In This Tab"; its midday case is unchanged.
  - "ignores the browser copy on a live %s call whose read finds nothing" and "makes no read for a %s backtest with %s": their review cases check that neither review heading appears. `BLOCK` is the midday heading, so after the rename their `not.toContain(BLOCK)` would pass without testing anything.
- `api/__tests__/analyze.test.ts`:
  - "includes review mode text and, when the read fails, the browser copy in context" expects the copy's review heading.
  - "leaves the browser copy out when the server finds no previous recommendation" is a review-mode test asserting `not.toContain('## Previous Recommendation')`. It checks the two review headings instead.

### Phase 2: the docs

- `docs/FEATURES.md`: the "Previous recommendation" line says a review sees every entry and midday of the day up to its time.
- `docs/AI_SYSTEMS.md`, "Known gaps": the bullet on the browser's copy stays true. Add that a review shows it under its own heading, as the tab's last analysis.

## Reviews

- Phase 1: Strict tier with `code-reviewer`, because it's an owner read (below), plus the `analyze-prompt-reviewer` agent, because the text reaches the prompt outside the cached block. That agent also weighs the wording of the two review headings.
- **Owner read (owner, 2027-01-01, "Yes, I read it").** The repair spec's answer C put `getPreviousRecommendation`'s diff under owner read, and this spec changes the same function. So Phase 1 gets a Strict review on Sonnet, repeated until it passes, then one Astra run on the committed diff, then the owner reads the diff before it ships. It's held on its worktree branch until the owner's yes.
- Before the build, re-run `measure.ts` if the rule changes.
- After the build, a probe runs the built `getPreviousRecommendation` on every stored review:
  - A `verifier` writes it in a fresh `mktemp -d` folder, with its own small vitest config that points at the worktree's modules, as the 2027-01-01 verifier's picker probe did, runs it once and leaves it there. Nothing goes under `api/` or `src/`, where the repo's config (`TEST_INCLUDE` in `vite.config.ts`) would pick it up in every test run. It reads the export at run time, so no production row is copied into a file.
  - It `vi.mock`s the worktree's `api/_lib/db.js` by its absolute path: `vi.mock` resolves a relative path from the probe's own file, so `../_lib/db.js` would leave the real module in place. The factory supplies both names `db-analyses.ts` imports: `getDb`, returning a tagged-template stub that resolves to the export's entry and midday rows for the date, newest save first, as the SELECT orders them; and `withDbRetry`, which runs its function once. A factory with only `getDb` fails with `No "withDbRetry" export is defined` (verifier probe, 2027-01-01). It runs with no `DATABASE_URL` set and loads no env file.
  - For each review it calls `getPreviousRecommendation(date, 'review', asOf)`, with `asOf` from the real `parseEntryTimeAsUtc`, and compares the `=== … ===` heading lines of the output, in order, with that review's `headings` in `measure-out.json`. Saves that share a mode and entry time differ by their save label (03-19's three 11:00 middays were saved at 11:13, 11:17 and 11:18 CT), so the order is checked one to one.

## Data dependencies

- `analyses` only. No migration, env var or new endpoint.

## Not in scope

- **A grade for each midday call: its own spec, after this ships (owner, 2027-01-01, "Its own spec, after this ships").** `recommendationChain` has one `midday` slot (`analysisResponseSchema` in `api/_lib/validation/snapshot.ts`), so a day with five pivots stores one midday verdict however many calls the review sees. Changing it touches the prompt's review text and example (`analyze-prompts.ts`), the answer check, the review example in `analyze-calibration.ts`, and the repair's handling of `recommendationChain`'s `entry`/`midday`. Nothing in `ml/`, `src/`, `scripts/` or `nightly/` reads the field today, and one stored review has it.
  - Until that spec lands, the review is told to grade each call and has one slot for the middays. If the model wrote a list there, the repair (which ships first) would turn it to `null` under its rule 3, a non-object becomes `null` where the schema allows it, and the day would store no midday grade. The `entry` slot has the same risk on a day with two entries. So rule 11's lines say which call each slot grades: the first entry and the last midday (owner, 2027-01-01). The midday grade keeps its meaning from today, when the review saw only the last midday.
  - That spec should also weigh:
    - the single `entry` slot: 03-23 has two entries at 9:00 AM, and 03-26 has entries at 9:00 AM and 11:00 AM;
    - `wasCorrect`, which grades the whole day and which lessons copy onto every lesson;
    - how the slots pair when a review's list holds more than one run (rule 11).
- **Other prompt text in `analyze-prompts.ts`.** The owner is reworking it.
- **A midday call seeing the entry.** It still sees only the latest earlier call.
- **Stored grades.** Past reviews aren't re-run.
- **The picker's edges:** 10:00 AM CT when quotes never load, and a past date's review cut at today's clock (What happens today). The second bounds the whole context, not only this read, so a fix is a cutoff for analysis, which the owner left "Not decided" on 2026-11-28. Owner, 2027-01-01, "Log it, decide later": rule 10 logs it, and the cutoff stays an open item.

## Open questions (default picks)

1. **Rename the review's heading, or keep "Previous Recommendation"?** Default: rename, as above. Keeping the name would attach the midday position rules to a grader.
2. **Save times in a midday call's heading too?** Default: no. A midday's output stays byte-identical, and it sees one call.
3. **A live review with no usable entry time: every call of the day?** Default: yes, as a live midday keeps today's order under rule 4 of the time-bound spec. The browser always sends a time, so this is close to unreachable.
4. **Owner read: settled by the owner 2027-01-01, "Yes, I read it".** The repair spec's answer C made the diff of `getPreviousRecommendation` an owner read, because that text decides which delta, size and exit text the model is shown. This spec refactors the same function and changes its text.
5. **The browser's copy for a review: its own heading, or drop it?** Default: keep it under its own heading (rule 9). Dropping it for reviews would reverse the time-bound spec, which kept it for both modes.
6. **Which call fills the one `midday` slot until the grades spec lands: settled by the owner 2027-01-01, "The last midday fills it".** Rule 11 says so. That keeps a stored grade's meaning as today's, when the review saw only the last midday, and keeps a list out of the slot.
7. **A past date's review cut at today's clock: settled by the owner 2027-01-01, "Log it, decide later".** Rule 10 logs it; the analysis cutoff stays open. Dropping the bound for this read alone would leave every other read of the context cut at the same time.
8. **Which call fills the one `entry` slot: settled by the owner 2027-01-01, "The first entry".** It's the opening call, so the two slots cover where the day started and where it ended, and `WRONG_RESCUED` keeps its meaning: a wrong morning call a later pivot saved.

Three spec reviews ran, the third by the owner's choice. After the third's fixes the owner chose to go on to Astra without a fourth (2027-01-01). Astra read it once; a verifier found 4 of its 10 claims real, and they're fixed: the probe's mock (Reviews), the past-date info line (rule 10), the runs warning (rule 11) and the `Time rules:` line (rule 4).
