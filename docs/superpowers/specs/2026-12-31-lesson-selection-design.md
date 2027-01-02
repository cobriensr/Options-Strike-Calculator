# Lesson selection for the analyze prompt: a stable block, a record of what was shown, and a tested rule for choosing by the day's conditions

**Date:** 2026-12-31.

**Status:** P1 and P2 approved by the owner on 2027-01-01, with the defaults on Open 3, 4, 5 and 11. P3 is approved to run and is not built; P4 depends on its verdict. The repo's reviews raised four more questions, Open 17 to 20, and the owner answered them the same evening. No open question holds P1, P2 or P3's build.

- **Where it was written.** In a claude.ai chat, from a shallow clone of `main` at `8ceffbbe6`. It was re-checked against `03ecfb4` on 2027-01-01 at 18:40 CT: of the files cited here, `analyze-context.ts`, `db-analyses.ts`, three test files and two docs had changed since the last check, no statement here changed, and one build-order note was added (P2). `db7008c`, twenty minutes later, changed only `futures-context.ts` and its test. At 20:05 CT `main` was at `9a2ebf2bf`: of the files cited here only `api/cron/build-features.ts` had changed, in its comments.
- **Production.** P0 ran that afternoon, read-only. "P0 results" has its numbers, and they replace what earlier drafts quoted from other specs. A statement still marked `unverified` was not measured.
- **Reviews.** Six adversarial reviews are settled below: four done outside the repo, and two by the repo's own `spec-reviewer`. The fifth read the P3 changes that settled the fourth, which is what P3's build was waiting for. It found one blocker, in P3, and that is fixed. The sixth read the fixes that followed and found no blocker.

## Goal

Every analyze call shows the model the active lessons learned in conditions like the day's, chosen by a deterministic rule, labelled by permanent id and saved on the analysis row.

## Why

Read in the code on 2026-12-31, and measured in production on 2027-01-01 (a query number such as Q2 points at "P0 results"):

- **The block is the 20 newest lessons, whatever the day.** `getActiveLessons` (`api/_lib/lessons.ts`) reads `status = 'active' ORDER BY source_date DESC LIMIT 20` (`MAX_ACTIVE_LESSONS`). `buildAnalysisContext` (`api/_lib/analyze-context.ts`) calls it with no arguments, in all three modes.
- **The store has 216 active lessons and has not grown since April.** The newest is dated 2026-04-20, the day of the last live review (Q1, Q2). The curator still runs every week and finds no reviews (Q6). So every call since late April has drawn its block from the same six review days, 2026-04-07 to 04-20: 14 lessons that are always in it and 9 that compete for the other 6 places. The other 193 active lessons can never appear. Reviews will resume (owner, 2027-01-01), and the block then refreshes by itself. What this spec can change for good is the cut, the labels, the record, and whether a regime-matched block beats a fresh one.
- **The cut at 20 is not deterministic.** One review writes several lessons with the same `source_date` (`api/cron/curate-lessons.ts` inserts each `lessonsLearned` entry with the review's `date`), and the query has no tie-break. Today nine active lessons are dated 2026-04-07 and six of them fit, so Postgres chooses the six on each call (Q3). `futures-contract-mix-repair-2026-11-06.md` recorded this as a side finding, not fixed.
- **Lessons are numbered by position, and the cached prompt cites numbers.** `formatLessonsBlock` labels each lesson `[index + 1]` and says "Reference by number". The cached text cites numbers no block can resolve:
  - `SYSTEM_PROMPT_PART1`, `<max_pain>`: "the cone-lower settlement pattern (Lesson 2)".
  - `SYSTEM_PROMPT_PART1`, the VIX 25+ REGIME OVERRIDE line: "confirmed across five sessions (Lessons 3, 33, 37, 53, and March 24 2026)".
  - `api/_lib/analyze-calibration.ts`: about 30 matches for "Lesson N" across the three worked examples, from "Lesson 1" to "Lesson 125". Each call carries its mode's example inside the cached block (`getCalibrationExample`, `stableSystemText` in `api/analyze.ts`).
  - Positions 1–20 exist on every call, so "Lesson 2", "Lesson 3" and the examples' lessons 1, 4, 10, 11, 12, 16, 17 and 20 each point at whichever lesson sits there today. Which lessons those numbers first meant is `unverified`. Git shows how they could pass 20: until `a440dcfa5` (2026-05-17) the query had no `LIMIT`, so a label was a position among all the active lessons.
  - Lesson text cites numbers too. 14 active lessons cite other lessons by number in their own text (21 numbers, from 4 to 144), and eight of the 14 are in today's block. Four more (L166 to L169) open with a lesson number as a heading, which cites nothing. Two of the numbers those eight cite, 6 and 11, are positions that exist today. What these numbers first meant is also `unverified`.
- **Nothing records which lessons a call saw.** `saveAnalysis` (`api/_lib/db-analyses.ts`) stores `prompt_hash` and no lesson ids. A stored citation can't be traced, and no later grader can tie a call to its lessons.
- **Two stored condition names are wrong, and they reach models.**
  - `market_conditions.gexRegime` holds the VIX zone, not a gamma regime. The chain: `findBucket(vix).zone` (`src/hooks/useRegimeClassification.ts`; `'go' | 'caution' | 'stop' | 'danger'` in `src/data/vixRangeStats.ts`) → `regimeZone` → `market_snapshots.regime_zone` → `buildMarketConditions`. Every stored value is one of those four (Q5).
  - `market_conditions.vixTermShape` holds `classifyTermStructure`'s stress level (`'calm' | 'normal' | 'elevated' | 'extreme'`, `src/hooks/useTermStructure.ts`), not a curve shape.
  - The analyze model sees the first: `formatLessonsBlock` prints `GEX:<zone>` on every lesson, `formatWinRateForClaude` prints `GEX: <zone>`, and the cached `<historical_base_rate>` rule (`SYSTEM_PROMPT_PART2`) says that hint is matched on "VIX range, GEX regime, day of week". The context text names the same value correctly: "VIX regime zone" (`buildAnalysisContext`).
  - The pre-check model sees it too: `runAnalysisPreCheck` (`api/_lib/analyze-precheck.ts`) sends `context.regimeZone` as "GEX Regime" while that model chooses which data to fetch.
  - Both also go to the curator's model (`JSON.stringify(marketConditions)` in `curate-lessons.ts`) and into the analysis embedding text (`GEX:` and `term:` in `buildAnalysisSummary`). Those two are out of scope here.
  - So a lesson's stored conditions are VIX, VIX1D, the VIX zone, the term-stress level and the weekday. No gamma or flow state is stored.
- **Those stored conditions are the review call's, not the morning's.** `api/analyze.ts` links an analysis to the snapshot with the call's own `date` and `entry_time`, and the curator reads VIX, zone, term and weekday from the review's `snapshot_id`. A review run after the close carries whatever time the calculator was set to (`useTimeInputs` defaults to 10:00 AM CT outside market hours). With no matching snapshot all four are NULL, although the curator also selects `a.vix`. Measured: 16 active lessons have no stored VIX, and 19 more have a VIX but no zone, term level or weekday (Q5). Of the 97 that have both a stored VIX and a morning VIX, 8 fall in different buckets. The review's own `a.vix` is on file for every lesson and sits closer to the morning: 4 of 103 differ (Q9). The rules below read it before the stored value.
- **A snapshot row can't be read at face value.** `2026-11-22-feature-snapshot-trust-design.md` found stale-tab rows, placeholders, catch-up rows saved hours after their slot, and upserts that keep the first `created_at` over new values. The repo's answer is `pickFeatureSnapshot` (`api/cron/build-features.ts`): the trusted row nearest 10:00 AM CT, never after it. `build-features` stores that row's values on `training_features`, one row per date, and stores no snapshot features when no row is trusted. Measured: 19 of the 44 trading days from 2026-02-17 to 2026-04-20 have no morning VIX there (Q8).
- **A backtest sees later lessons.** The query has no date bound (`docs/AI_SYSTEMS.md`, Known gaps).
- **At least thirteen active lessons disagree with the prompt as it stands** (Q7, a full read and two reviewers; the list is in Open 6). Each of the three readers found some the others had missed, so the list is not complete. Three earlier specs queued this check as a follow-up, and none is recorded as done:
  - `2026-10-29-floor-back-to-8-delta.md`: three lessons go below the 8Δ floor (#71 "6-7Δ", #78 "6-8Δ", #89 "6Δ"). The owner left them to the weekly curation on 2026-10-28. All three are still active.
  - `2026-12-14-rule8-rescore-numbers.md`: active lessons "might still quote 31% or 61%". None does. Seven weight or rank the flow signals differently from the prompt as it now stands (Rule 2, Rule 8 and the VIX 25+ override), and three more set aside a condition the prompt attaches to Rule 1, Rule 3F or a hold to settlement. These are readings, not verdicts.
  - `2026-11-27-analyze-prev-day-range-vix-design.md`: "curated lessons that may still teach the old 100-pt / 2-pt flags". None was found, and none uses the "7/9" gate or the Tier 1 wording the same change removed.
  - Choosing by fit lets any active lesson appear, not only the newest 20. That moves the owner's rulings from "follow-up" to "before P4b".
  - One of the thirteen, L241, is in today's block, so it already reaches every call. P1 changes nothing about that. On live calls the other twelve stay outside the block until P4. A replay of a past date is different: P1a's date bound gives it that date's own lessons, and each of the thirteen is in the block of some 2026 date (L209 and L215 on 2026-04-08, for example).

**What this spec does not claim.** That better-fitting lessons make better calls. Analyze verdicts are graded only by Claude itself (`docs/AI_SYSTEMS.md`, Known gaps), so nothing here can measure the effect on a call. P3 measures one thing: whether a lesson's stated situation fits the morning of the day it is shown on.

## Owner decisions

- **2027-01-01, "they will eventually resume, yes".** Asked: "Do you still run analyze, and will end-of-day reviews resume?"
  - End-of-day reviews are paused and will come back, so lessons will be written again. P3 and P4 stay in scope.
  - It changes what P3 must compare against: a block of fresh lessons, not today's frozen one. See P3, step 2.
  - Not said: whether entry and midday calls run in the meantime. Q1 shows the last live one on 2026-07-24, and nothing here depends on it.
- **2027-01-01, "yes please".** Asked: "Want me to run P0's read-only queries on your production Neon database after 05:00 CT today, put the measured numbers into the spec, and then send it through a third review?"
  - P0 ran that afternoon, `SELECT` only.
  - It is also the yes to a third review (Open 10).
- **2027-01-01, 18:35 CT, "yes run the study and please run an adversarial review before I accept the defaults on p1 and p2".** Asked to pick one for P3 (keep the pass bar and run it; skip P3 and P4; set a different bar), and whether P1 and P2 are approved as written.
  - P3 runs, with the bar as written: the 0.10 margin and the stops. Two guards added around that answer (the 0.05 fit guard and the per-half floor on the owner check) stand unless the owner strikes them before `label` runs (Open 14).
  - P1 and P2 are not approved yet. A fourth review comes first (Open 15).
  - Not said: the ruling on each flagged lesson (Open 6). Since review 4 that no longer holds P3 up; it is due before P4b.
- **2027-01-01, 18:56 CT, "yes, defaults are fine and yes please open the PR".** Asked for a yes or no on P1 and P2 as they stood after review 4, where yes means the defaults on Open 3, 4, 5 and 11, and whether to open a pull request that adds this file.
  - P1 and P2 are approved to build as written.
  - This file reaches the repo by pull request.
  - Not asked by name: the defaults on P3's items (Open 12, 13 and 16, and the two guards in Open 14). They stand as defaults.
- **2027-01-01, 20:36 CT, three answers in a dialog,** each the recommended option. Asked after the repo's reviews, one question each on Open 17, 18 and 19.
  - Open 17, "Go by form": the block header tells an old lesson number from an id by how it is written, not by a cutoff id. P1a changes.
  - Open 18, "Yes, fix all three": P1d also corrects "GEX zone" in the worked examples.
  - Open 19, "Add the second check": P3's pass bar gains a fit check on what would ship. The first check, the margin and the stops stay as they were.
- **2027-01-01, 21:34 CT, two answers in a dialog,** each the recommended option. Asked after the repo's second review.
  - Open 20, "Only days it runs": the second fit check compares over only the days the rule would run on, with the same 0.05 limit.
  - "Merge it": this file goes to `main`. The question said that no reviewer had read the fixes that settle review 6, and that one of them changes which rule the study builds when two pass.

## Approaches

1. **Rank by the VIX regime and weekday of the day a lesson was learned on, against today's (candidate; ships only if P3 passes).** No model call, no new data, deterministic, testable as an input/output table. Its weak points: the day a lesson was learned on is not always what the lesson is about, and the only conditions on file are from the VIX family. P0's run of the rule showed a third: the weekday point decides most of the block. So P3 also tests the rule without it (`vix-v1`).
2. **Hybrid text search over lessons (full-text plus pgvector, fused).** Rejected for this call, though it is what the chat first suggested. Text search needs a text query. At the open the server has a market state (numbers and categories), not prose, and turning numbers into text for an embedding model is the weakness this spec is trying to avoid. It fits a pre-check tool, where the model writes the query. Not in scope.
3. **Embed a sentence describing today and take the nearest lessons (pgvector only).** Not built from this spec. P3 measures it as a descriptive arm, so the pre-check tool work starts with a baseline.
4. **Inject every active lesson.** Rejected: it puts every unaudited lesson in front of the model, it sits outside the cache breakpoint so it is paid for on every call, and it reverses the reason `MAX_ACTIVE_LESSONS` exists. P0 measured the size so the owner can overrule: about 77,000 characters on every call, against at most 10,000 for a block of 20 (Q4).
5. **Have a model write an "applies when" rule for each lesson, then match on that.** Deferred. It matches what a lesson says instead of when it was learned, but needs a pass over every lesson, the owner's read of each result and a new column. Revisit if P3 finds the lessons separable (neither stop fires) and both rules fail.
6. **Reuse the win-rate hint's filter (VIX ±5, zone, weekday) as a hard filter.** Rejected: a filter can return fewer than 20, or none in a thin regime. A ranking always fills the block.
7. **Read each date's first snapshot row as its "opening state".** Rejected after review 2: it would pick rows the trust spec rules out and skip replayed rows that hold the date's real values. Nothing here reads `market_snapshots` for a quote.

## Definitions

**A date's morning VIX:** `training_features.vix` for that date, which `build-features` takes from the trusted snapshot row nearest 10:00 AM CT. It is NULL, or the row is absent, when the date has no trusted row. One caveat: a rebuild keeps a value already stored over a NULL, so a value written before the trust rule existed survives unless it was blanked. The trust spec blanked the 28 dates it found. Thirteen of them fall between the first and last lesson dates, and P0 found `vix` NULL on each. Whether a stale value survives on some other date is `unverified`.

**Conditions.**

| | VIX | Weekday |
| --- | --- | --- |
| A lesson | its `source_date`'s morning VIX; when that is missing, the `vix` of its source review (`lessons.source_analysis_id` → `analyses.vix`, the value that call was made with); when that is missing too, `market_conditions.vix`; otherwise none | the calendar weekday of `source_date` |
| Today, on an analyze call (P4) | the request's `context.vix`, as the win-rate block reads it | the calendar weekday of `analysisDate` |
| A study day (P3) | the date's morning VIX | the calendar weekday of the date |

**Reading a VIX.** Postgres returns `training_features.vix` and `analyses.vix` as strings (both are `DECIMAL`), and `vixBucketOf` gives no bucket for a string. So every VIX goes through one null-safe parse, `toVix`: NULL, undefined and the empty string mean no value; anything else goes through `Number` and must be finite. A bare `Number(null)` is 0, which would land in `low`.

**VIX bucket:** `vixBucketOf` (`api/_lib/analog-range-forecast.ts`): low < 15 ≤ normal < 22 ≤ elevated < 30 ≤ crisis. Two buckets are adjacent when they are neighbours in that order.

**Available on a day:** a lesson that is active now and whose `source_date` is before the Monday of that day's week. The curator runs on Saturday at 03:00 UTC over the past 7 days' reviews (`vercel.json`, `curate-lessons.ts`), so this is what it would have filed by then. A Friday review saved after that night's run is the exception: this rule counts its lessons as available the next Monday, but today the curator never files them, and once that is fixed it files them a week later ("Not in scope"). None of P0's 35 days is affected: 18 predate the curator, and on the other 17 the rule gives exactly what had been filed ("Data rules").

**Replay day:** a date that has a morning VIX, at least 40 available lessons, and at least one of them dated in the 14 days before it. On such a day the block is fresh, and choosing 20 is a real choice.

**Rules.** Each returns the full active set in order; the block is the first 20.

- **`recency-v1`:** `source_date` descending, then `id` descending.
- **`conditions-v1`:** score descending, then |lesson VIX − today's VIX| ascending (a lesson with no VIX last), then `source_date` descending, then `id` descending. The score is the sum of:
  - 2 if the VIX buckets match, 1 if they are adjacent, 0 if they are further apart or the lesson has no VIX;
  - 1 if the weekdays match.
- **`vix-v1`:** `conditions-v1` without the weekday point. The score is the bucket score alone (2, 1 or 0). The VIX gap, `source_date` and `id` then break ties as above.

Lessons from one review day share a weekday and a VIX bucket, and on 42 of the 45 review days the same VIX (the other three had more than one review). So each rule takes lessons a day at a time. On the replay days a block holds about five source dates under all three rules (see "P0 results"). The rules differ in which days they take:

- `recency-v1` takes the latest.
- `conditions-v1` takes same-bucket days that fall on today's weekday first. A same-bucket, same-weekday lesson scores 3, so it precedes every same-bucket lesson from another weekday (2), however close that one's VIX is.
- `vix-v1` takes the days whose VIX is nearest to today's.

**Worked example** (made-up lessons). Today is Friday 2026-12-04, VIX 26.5 (elevated).

| Lesson | Learned on | VIX | Score | Why |
| --- | --- | --- | --- | --- |
| L907 | Fri 2026-02-20 | 24.0 | 3 | same bucket 2, weekday 1 |
| L902 | Tue 2026-03-24 | 27.9 | 2 | same bucket 2; VIX gap 1.4 |
| L906 | Fri 2026-03-27 | 31.0 | 2 | adjacent bucket 1, weekday 1; VIX gap 4.5 |
| L903 | Fri 2026-03-13 | 31.0 | 2 | as L906, older date |
| L901 | Fri 2026-04-17 | 18.2 | 2 | adjacent bucket 1, weekday 1; VIX gap 8.3 |
| L904 | Mon 2026-04-06 | 13.9 | 0 | two buckets away |
| L905 | Thu 2026-04-02 | none | 0 | no VIX on file; sorts last |

Under `vix-v1` the order is L902, L907, L906, L903, L901, L904, L905. L902's smaller VIX gap puts it ahead of L907, and the three adjacent-bucket lessons score 1.

The weights are fixed here, before any label exists. `vix-v1` was added on 2027-01-01, after P0 ran `conditions-v1` on the replay days. That run uses no labels. P3 tests both rules as written and tunes neither.

## Phases

Each phase ships alone and touches at most 5 files. P0 and P3 write no production data.

### P0: measure (read-only, no code). Done 2027-01-01

The queries in "P0 queries" ran against production between 16:00 and 16:35 CT, `SELECT` only, with the owner's yes. That is inside the 05:00 to 18:00 CT window, so the run did not wake Neon overnight (`2026-12-07-neon-overnight-sleep-design.md`). The session also read every active lesson once. The numbers are in "P0 results". The raw output is one file, `p0.md`, which goes in `docs/tmp/lesson-selection-2026-12-31/` (ignored by git) when this spec lands.

What P0 decided:

- **The cap binds (Q2).** 216 active lessons against a block of 20, so P1 to P4 all stay in scope.
- **No id in today's block is a number the prompt or a lesson cites (Q3).** The block's ids run from 223 to 247. The worked examples cite 1 to 125 and the lesson texts 4 to 144. So nothing in today's block collides with a cited number. The rewording in Open 5 goes out with P1 all the same (P1d), for two reasons. P1a's date bound gives a replayed call the lessons of its own date, and for a date up to 2026-03-16 that block holds an id of 125 or less. And the review example shows lesson numbers to every review, which would then write them into new lessons (P1d).
- **35 replay days (Q8).** P3 has the days it needs, and the owner has said to run it. See P3 for what it still waits on.
- **Q7, the full read and two reviewers** flag thirteen lessons for the owner (Open 6).
- **Every stored `gexRegime` is go, caution, stop or danger (Q5).** The relabel in P1 stands.
- **Q9** sizes the gap named in "Why", and changed the rule: 103 lessons take their VIX from the morning view and 113 from their source review. None is left without one.
- **Q10** (added after review 3): the stored event names carry FOMC on the three decision days in the span and on no other, so the judge and arm E can read them.

### P1: a stable block

P1a, P1b and P1d go out in the same push. The win-rate label and the rule that describes it then never disagree, and no review runs with id labels beside an example that still cites position numbers.

- **P1a (5 files).** In `api/_lib/lessons.ts`:
  - `getActiveLessons(beforeDate)` adds `source_date < beforeDate` and the `id DESC` tie-break. `buildAnalysisContext` passes `analysisDate`.
  - `beforeDate` must be a real calendar date written `YYYY-MM-DD` (it round-trips through `Date` unchanged, so `2026-13-40` fails). Anything else is replaced by today's ET date (`getETDateStr`): `context.selectedDate` is not pattern-checked, and a bad value must not cost the call its lessons.
  - `formatLessonsBlock` labels each lesson `[L<id>]` with the row's id, not its position. The header keeps "Validated lessons from past trading sessions" and "Do not force-apply lessons", and replaces "Reference by number" with one sentence saying the id is permanent and is how to cite a lesson. The wording is the builder's; the analyze-prompt-reviewer checks it.
  - The header also says how to tell an id from an old number (Open 11 and 17). A lesson is cited as `L245`, always with the L. A bare "Lesson N" anywhere in the prompt comes from an older numbering and is never an id. Eight of today's 20 lessons carry such a number.
    - Why by form and not by a cutoff id: a lesson gets its id when the curator files it, not when the review writes it, so a lesson written under position numbers can be filed above any cutoff. Open 17 lists the cases.
    - It needs no constant and no production read, and P1a can ship on any day.
  - `buildContextString` prints `VIX zone:` in place of `GEX:`, and so does `formatWinRateForClaude`. The comment on `getHistoricalWinRate` says "GEX regime" and is corrected with them. The stored key `gexRegime` and the `MarketConditions` type stay: renaming them means rewriting stored rows.
- **P1b (4 files).** In `api/_lib/analyze-precheck.ts`, `runAnalysisPreCheck` sends "VIX zone" in place of "GEX Regime". In `api/_lib/analyze-prompts.ts`, all three change the cached block, so `prompt_hash` changes once:
  - delete the parenthetical "(Lesson 2)" from `<max_pain>`;
  - delete the parenthetical "(Lessons 3, 33, 37, 53, and March 24 2026)" from the VIX 25+ REGIME OVERRIDE line, keeping the sentence (see Open 4);
  - in `<historical_base_rate>`, "GEX regime" becomes "VIX zone".
- **P1c (docs, 2 files).** `docs/AI_SYSTEMS.md`: the lessons block now has a date bound (Known gaps) and id labels ("Lessons"). `docs/FEATURES.md` still says "all active lessons are fetched".
- **P1d (2 files). The worked examples name no lesson number** (Open 5) **and no GEX zone** (Open 18). In `api/_lib/analyze-calibration.ts`, each "Lesson N" citation is reworded to carry its point without the number: 12 in `ENTRY_RAW`, 11 in `MIDDAY_RAW`, 5 in `REVIEW_RAW` and 2 in `CALIBRATION_ENTRY`'s notes (30 matches of `/\bLessons?\s+\d+/`). The examples must still parse. The analyze-prompt-reviewer checks the wording.
  - Why it can't wait for P4: `getCalibrationExample('review')` is in every review's cached block, and `REVIEW_RAW` cites lessons by number. After P1a a review that copies that style writes "Lesson 26" into a new lesson. The header would call that an old number, so the citation would point at nothing.
  - Three places in the examples call the VIX zone a GEX zone: "GEX stop zone" in `ENTRY_RAW` and in `CALIBRATION_ENTRY`'s written steps, and "GEX caution" in `REVIEW_RAW`. Each becomes "VIX zone".
  - What stays: 14 old lesson texts still cite numbers and four open with one, and a review could echo either. The header's sentence covers both. Editing the texts is the owner's alternative (Open 11).

### P2: record what was shown

The order matters. Nothing applies migrations on deploy (`docs/DEPLOYMENT.md`), and `saveAnalysis` is one `INSERT` with a fixed column list. If P2b deployed before the columns exist, every analysis would fail to save on all three tries (`DB_SAVE_ATTEMPTS` in `api/analyze.ts`) while the handler still answered.

1. **P2a (2 files; owner read).** A migration with the next free id (221 at `03ecfb4`; 220 was taken on 2026-12-31) adds `lesson_ids INTEGER[]` and `lesson_rule TEXT` to `analyses`, in the form of the recent `ALTER` migrations (`docs/LOCAL_DEV.md`, "Adding a migration"). After the owner's yes and the push, apply it (`POST /api/journal/migrate` or `scripts/migrate-db.ts`) and confirm the id in `schema_migrations`.
2. **P2b (2 files), only after step 1 is confirmed in production.** `saveAnalysis` takes an optional `lessonSelection?: { ids: number[]; rule: string }` after `promptHash` and writes both columns.
   - `lesson_ids` NULL means the row was saved before this shipped. An empty array means the call showed no lessons.
3. **P2c (4 files).** `buildAnalysisContext` returns `lessonSelection` beside `lessonsBlock`: the ids of the lessons in the block, in block order, and the rule that chose them (`'recency-v1'` until P4). When the lessons fetch throws, it returns `{ ids: [], rule: 'error' }`. `api/analyze.ts` passes it to `saveAnalysis`.
4. **P2d (docs, 1 file).** `docs/AI_SYSTEMS.md`: the two columns, under "Storage".

P1a ships before P2c. P2c stores the name `recency-v1`, and that name is true only once P1a's `id DESC` tie-break decides the cut.

**Build order against other work (read 2027-01-01, 21:30 CT).** Three other pieces of work change the same files, and none of their code is on `main`. Whichever lands second rebases on the first.

- **The repair plan,** `docs/superpowers/plans/2027-01-01-analyze-response-repair.md`, changes `saveAnalysis`, `api/analyze.ts`, `db-analyses.test.ts` and `analyze.test.ts`. It is being built on the branch `fix/analyze-response-repair` (`f46e5777f`).
- **The save-once spec,** `2027-01-01-analyses-save-once-design.md` (approved by the owner; on the branch `fix/analyses-save-once`), waits for the repair plan. It makes the row's id a required third argument of `saveAnalysis` and the first column of its `INSERT`, so every bound value moves one place to the right. It edits those four files too, and `lessons-integration.test.ts` among others.
- **The review-chain spec,** `2027-01-01-review-chain-design.md` (on `main`, not built), changes other parts of `db-analyses.ts` and `analyze-context.ts`, and the tests for those two and for `analyze.ts`. By default it follows the save-once change.

What that means here:

- **P1 waits for none of them.** P1a shares `analyze-context.ts` and its test with the review-chain spec, and `lessons-integration.test.ts` with the save-once spec.
- **P2b and P2c go after the save-once change by default.** P2 has to wait for its migration anyway.
- P2b adds its two columns after `prompt_hash`, at the end of the list, and `lessonSelection` is the last argument. So P2b moves no other value, whichever lands first. The repair plan's and the save-once spec's tests read those values by position.
- The save-once spec adds tests that run the real `INSERT` in `db-analyses-pglite.test.ts`, on a table built without the migrations' columns. Once they exist, P2b also adds its two columns to that file's setup, which makes it 3 files.
- The previous-recommendation change is already on `main`: `saveAnalysis`'s `context` now carries `mode`, and `getPreviousRecommendation` takes a time bound. Neither touches the lessons call, which is still `getActiveLessons()` with no argument.

### P3: offline comparison (read-only study)

P3 needs nothing from P1 or P2. P0 found 35 replay days, and the owner said to run it on 2027-01-01, with the bar as written. Each step that still waits, and on what:

- **P3a and P3b are not built.** They wait on this file landing in the repo, where the build and its gates run. The other thing they waited on, a `spec-reviewer` run over the P3 changes made after review 4, is done (review 5).
- **`label` and `check` read production,** so they run between 05:00 and 18:00 CT, from the main checkout, which has the `.env.local` they need. `verdict` reads only files and can run at any time.
- **`verdict` waits on the owner marking the 40 pairs.**
- **Nothing in P3 waits on the rulings in Open 6.** They change which lessons are active, and a later change costs one more `label` run that labels only the new pairs (113 of them if all thirteen were archived; see "Data rules"). The rulings are due before P4b.

It is two phases. The study script imports code from `api/`, so the repo wants it type-checked: `scripts/_lib/unchecked-writers.test.mjs` fails the gate for such a script unless `tsconfig.scripts.json` lists it (`scripts/README.md`, "Adding a new script", item 7). That is a sixth file.

- **P3a (2 files). A pure module, `api/_lib/lesson-selection.ts`:** `scoreLesson(today, lesson, rule)` and `rankLessons(today, lessons, rule)` for the three rules above, using `vixBucketOf`; `toVix(raw)`, the parse in "Definitions"; and `eventClassOf(eventNames)` for the descriptive arm E. No I/O. The study and, later, the endpoint run this same code.
- **P3b (4 files). A script, `scripts/study-lesson-selection.ts`** (rules in `scripts/_lib/lesson-selection-study.ts`), listed in `tsconfig.scripts.json` and run by hand with `npx tsx --env-file=.env.local`, from the main checkout. A worktree has no `.env.local`, and removing one deletes its ignored files, which would take the labels and the owner's marks with it. The script reads production with `SELECT` only and writes only under `docs/tmp/lesson-selection-2026-12-31/`. It has three commands, and they share one list of days:
  - **The study days are fixed by the first `label` run.** It writes `days.json` once: each day's date, VIX, VIX1D and event names, and the vector arm C needs. Every later `label` run, and `check`, read that file and never rebuild it.
    - Why: a replay day is any date with enough fresh lessons, so once reviews resume there are new ones. A list rebuilt on every run would change the sample under a verdict ("Data rules" has the run).
    - `generateEmbedding` returns null on any error. If a day's vector is null, the first run stops before any judge call and writes nothing, and is run again.
  - **`label`** can run more than once. Each run:
    - reads the active lessons, builds every arm's picks on the saved days, and writes `picks.json` afresh, under a temporary name that is renamed once it is complete (`days.json` is written the same way, once). Both files are in place before the first judge call, so a crash during the calls never leaves labels without the day list they belong to;
    - finds each day-and-lesson pair in the picks that has no line in `labels.jsonl` and sends the judge only those, one call per day;
    - appends a day's labels in one write, after the whole reply has passed its checks;
    - never changes or removes a saved label, so a second run can't replace what the owner is checking;
    - writes `owner-check.csv` only when none exists.
    - It calls OpenAI and Anthropic. A run that dies partway loses nothing, and the next run carries on from the saved labels.
  - **`verdict`** reads those files and the filled-in CSV, calls no model, prints the verdict and writes `report.md`. It refuses to run while any CSV row is unmarked, or when a pick in `picks.json` has no label and its day no dropped mark.
  - **`check`** reads the active lessons again, calls no model, rebuilds every arm's picks on the saved days (arm C from its saved vectors) and compares them with `picks.json`. It fails when any differ, and lists the days and ids. The fix is to run `label` again, which labels only the pairs that are new, and then `verdict`.

The procedure, fixed before any label exists:

1. **Lessons.** Every active lesson: id, text, embedding, and its conditions as defined above (`lessons LEFT JOIN training_features` on `source_date`, `LEFT JOIN analyses` on `source_analysis_id`). The set is whatever is active when `label` runs: it does not wait for the owner's rulings on the flagged lessons (Open 6).
2. **Days.** Every replay day: 35 at P0, in 11 weeks, so nothing is drawn. `training_features` supplies each day's `vix` and `vix1d`. The first `label` run fixes the list (P3b). If the count has changed by then: with more than 40 days, take 40 by a seeded random draw (seed 20261231); with fewer than 20, stop and report. This is the count Q8 returns.
   - Why these days: reviews will resume, so the baseline that matters is a block of fresh lessons. Today's block is 20 lessons from April, and beating it would say nothing about that.
   - A date more than 14 days after the newest lesson is not used: its block is stale. Ten of the 35 days (2026-04-21 to 05-04) fall in the two weeks after the last review, while the 14-day rule still counts the block as fresh.
3. **Arms.** For each day, 20 lessons from those available on that day, by each of:
   - **A**, `recency-v1`: the block a weekly curator and the current rule would have shown.
   - **R**, random: the 20 available lessons with the lowest SHA-256 of `seed:date:id` (seed 20261231). A lesson joining or leaving the store then moves R only on the days it was picked.
   - **B**, `conditions-v1`.
   - **V**, `vix-v1`. B and V are the two arms that can ship (Open 12).
   - **E**, events (descriptive only): `conditions-v1` plus 2 when the day and the lesson's `source_date` share an event class that isn't `none`.
     - A date's event names are the distinct union of `event_names` over its `market_snapshots` rows. They are a fact about the date, set by the server (`2026-11-11-server-side-event-day-flags.md`), not a quote, so the trust rule doesn't bear on them. That spec also calls for a history backfill. Q10 shows it ran for these dates: the three FOMC decision days in the span carry an FOMC name and no other day does. The arm stays descriptive all the same: P4 as designed reads no event names, and a third rule that could pass would widen every interval again.
     - The class, after dropping `CLOSED`, `EARLY CLOSE` and any name `isEarningsEventName` accepts (`api/_lib/market-events.ts`): `fomc` if a name starts with `FOMC`; otherwise `release` if any name is left; otherwise `none`.
   - **C**, semantic (descriptive only): embed one sentence built from the day's state with `generateEmbedding`, then take the 20 nearest available lessons by cosine distance. The template, with `n/a` for a missing value: `Morning conditions: <weekday>. VIX <vix> (<bucket>). VIX1D <vix1d>. Events: <names or none>.`
4. **Labels.** One judge call per day (35 calls on the first run), on the model the pre-check uses: the string in `PRECHECK_MODEL` (`api/_lib/analyze-precheck.ts`), copied into the study's rules file and printed in the report.
   - It sees the day's morning state (weekday, VIX, VIX1D, bucket, event names) and the union of that day's picks as `id: text` (six arms, so at most 120 texts; between 36 and 81 on P0's days for the five arms that can be built without embeddings), in a seeded shuffle. Each text is cut at `MAX_LESSON_CHARS_EACH`, as the prompt shows it.
   - It does not see the day's date, arm names, `source_date`, `market_conditions` or tags. Otherwise it could label by the day a lesson was learned on, which is the rule under test. The date is on that list because at least nine active lessons name a calendar date in their text, four of them their own (L111, L206, L224, L230).
   - It is told that a figure a lesson quotes from its own session is not a stated situation. Nine active lessons quote that session's VIX (L65, L78, L175, L187, L194, L215, L220, L225, L247). Taken for a situation, the figure would make the lesson `not_today` on any day with another VIX, which favours B and V, since they sort by the same number.
   - It returns one label per id:
     - `fits`: the lesson states a situation, and this morning state is consistent with it.
     - `general`: the lesson is guidance tied to no situation a morning state could contradict.
     - `not_today`: the lesson states a situation this morning state contradicts (a VIX-above-25 rule on a VIX-16 day, an FOMC rule on a day with no FOMC, a Friday rule on a Tuesday).
     - `not_shown`: whether it applies depends on a state that is known that morning but is not in the state shown here, such as the gamma or charm profile, the overnight gap or pre-market flow.
     - `intraday`: whether it applies depends on something seen only later in the session.
   - `not_shown` was added after review 4. A lesson about the gamma profile at the open had no label that fitted: nothing shown contradicts it, so it would have counted as `fits`. It counts toward neither waste nor fit nor the intraday stop, and is reported (Open 16).
   - A reply missing an id or holding another label is retried once. If it fails again:
     - on a day with no saved label, the day is dropped for good. A line in `labels.jsonl` says so, later runs skip the day, and `verdict` counts it;
     - on a day that already has labels (a later run that sends only new pairs), nothing is dropped. The new pairs stay unlabelled, the run lists them, and the next run sends them again. `verdict` refuses to run until they have labels.
5. **Metric.** An arm's waste on a day is the share of its 20 labelled `not_today`, and its fit is the share labelled `fits`. Each score is the plain mean over the study's days. Also reported, per arm: both means inside each VIX bucket (a bucket with fewer than 5 study days is marked untested), both on the days whose VIX bucket differs from the previous replay day's (4 of the 35), the `general`, `not_shown` and `intraday` shares, how many distinct blocks it produced, the mean number of source dates in a block, and its overlap with A.
   - Why fit sits beside waste: a rule can lower its waste by showing more `general` lessons and fewer that state any situation. That does less harm, but it is not the Goal.
6. **Owner check.** `owner-check.csv` holds 40 day-and-lesson pairs, without the judge's label and in a seeded shuffle, so the order says nothing about it: 20 the judge labelled `not_today` and 20 it labelled otherwise, by seeded draw. With fewer than 20 `not_today` pairs it takes them all and fills to 40 from the rest; with fewer than 40 pairs in all it takes every pair. The owner marks each "wrong for this day: yes / no". Agreement is the share of pairs where that mark matches the judge's `not_today` or not. `verdict` reports it overall and for each half.
   - The owner answers the question the judge answered. Each row shows what the judge saw: the weekday, VIX, bucket, VIX1D and event names, then the lesson's id and its text, cut the same way. It also carries the date, which the judge doesn't see, only so the owner can find the day. `label` also writes `owner-check-notes.md` with the judge's definition of `not_today`, the rule about a lesson's own figures, and a line saying to mark by the state shown and not by what the owner remembers of that day.
7. **Verdict, from `verdict`, checked in this order:**
   - **TOO FEW DAYS:** fewer than 20 of the study days have labels. No other verdict is given. `label` checks the same floor when it builds the list, but a day dropped after that would slip under it.
   - **VOID:** agreement is under 80% of the pairs checked (32 of 40), or under 80% on either half (16 of 20). The labels can't be used; no other verdict is given.
     - The per-half floor was added after review 4. Without it, a judge that is wrong on 8 of its 20 `not_today` labels passes at 32 of 40, and waste is built from that label alone (Open 14).
     - **A VOID ends this run, and no P4 comes from it.** Running `label` again changes nothing, because saved labels stay. A changed judge prompt is a new study: a new folder, new labels and 40 more pairs for the owner to mark, and it starts only on the owner's yes. Trying prompts until one passes would be tuning.
   - **STOP-INTRADAY:** more than 60% of all labels are `intraday`. The morning state can't separate lessons; note it for the pre-check tool work.
   - **STOP-LOW:** A's waste is under 0.10. A fresh block wastes few slots, so there is nothing to fix and the work ends at P2.
   - **A rule passes** when all four hold. B and V are each tested.
     - A's waste minus the rule's is at least 0.10, and the interval's lower bound is above 0.
     - R's waste minus the rule's has a lower bound above 0. A rule that can't beat a random draw isn't selecting.
     - The rule's fit is no more than 0.05 below A's, which is one lesson in 20. This guard was added after review 3 (Open 14).
     - The same holds where the rule would run: over only the days in a bucket where it may run (below), its mean fit is no more than 0.05 below A's on those same days (Open 19 and 20). With no such bucket the rule doesn't pass, since it would run nowhere.
   - **The interval** is a paired bootstrap that resamples weeks and keeps each week's days together: 10,000 resamples, seed 20261231, 97.5%. The statistic is the mean over the days of the resampled weeks.
     - Weeks, because the days of one week share arm A: the 35 days hold only 10 distinct A blocks.
     - 97.5%, because two rules are tested and either one passing would ship.
   - **Decision.** One rule passes: build it. Both pass: build the one that would ship less waste, and V on an exact tie, since it has fewer parts. What a rule would ship is a mix: its own blocks on the days in a bucket where it may run, and A's on the other days. Waste over all the days can name the wrong one, because it counts a bucket the rule won't run in. Neither passes: stop, no P4. `api/_lib/lesson-selection.ts` then stays as the study's code, which the script still imports, with no production caller.
   - **Where the rule may run.** Only in a VIX bucket with at least 5 study days where the passing rule's waste is below A's. The verdict is a mean over all days, so without this a strong result in one bucket could carry the rule into another where it lost.
8. **Report.** A "P3 results" section here, added with Edit, gives every arm's numbers and the verdict line, whatever it says.

**What a rough proxy already suggests (from review 3; not a result).** The third reviewer wrote its own fit tests for the 48 lessons whose stated situation a morning state could contradict, counted every other lesson as never `not_today`, and ran the rules on the 35 days. Run again after the lesson-VIX change that the same review led to (`proxy_review3_newvix.py`, beside `p0.md`):

| Mean over 35 days | A | B | V | random (the pool's mean) |
| --- | --- | --- | --- | --- |
| waste | 0.12 | 0.05 | 0.08 | 0.11 |
| fit | 0.11 | 0.09 | 0.07 | 0.06 |

- A minus B is 0.08, with a 97.5% week interval of 0.04 to 0.11. On these labels B beats both A and a random draw, and still misses the 0.10 margin.
- A fresh block wastes about 2.5 lessons of 20, so a rule would need almost no waste at all to pass. STOP-LOW sits just below, at 0.10.
- B's gain comes with no more fitting lessons than A shows. Its freed places go to `general` lessons.
- These are one reader's labels from a keyword screen, not the judge's, and a stricter judge raises every number.
- The margin and the stops were fixed before this was seen and are unchanged. The owner has since said to run P3 with them as written (Open 14).

**The limits of this study.**

- The labels say whether a lesson's stated situation fits the day's morning. They don't say whether showing it would have improved the call.
- The study's days use the 10:00 view. A live call uses its own `context.vix`, which at midday or in a review is a later quote.
- **Most lessons turn on a state the rules can't see.** By the fourth reviewer's keyword screen, which is rough, lessons worded around gamma, charm or Periscope fill about 37% of a block, and adding flow wording makes it about 70%. The rules sort by VIX and weekday, so they can only act on the rest. That caps what any of them can gain, and it is the case for the pre-check lesson search this spec leaves out ("Not in scope").
- **Only two VIX buckets occur.** The 35 days are 24 normal and 11 elevated. A pass says nothing about a low or a crisis day, so P4 doesn't use the rule there (Open 13).
- **Eleven weeks, ten distinct fresh blocks.** Resampling weeks deals with the shared block. Days in one VIX regime are still not independent, and eleven groups are few for a bootstrap, so the interval is probably too narrow. Read a pass near the margin as weak.
- **Eighteen of the 35 days predate the curator's first run (2026-03-22).** No block existed on them. Their arm A is the block a weekly curator would have produced. Many of the lessons behind it come from replayed reviews: 95 active lessons are dated in January or February, where every review row is a replay. On the other 17 days the "available" rule gives exactly the set the curator had filed by then.
- The replay picks from today's active lessons. The 13 superseded and 10 archived since are left out, so each day's pool is smaller than the real one was.
- **A fresh block is often in the right bucket already.** Of A's 20 lessons, 13.7 on average are in the day's bucket, against about 18 for B and for V. On 2026-03-05, the first elevated day, no available lesson was in the bucket, so no rule could match it. A fail then means recency is good enough while reviews run. That is a result.
- A lesson that leaves the active set after `label` ran, or an older one that joins it, changes what the arms pick. `check` catches that by comparing picks, and the cost is one more `label` run for the new pairs, with no new marks from the owner. Lessons the curator files with a later date change no pick, because the days are the ones the first run saved.

### P4: choose by conditions (only if B or V passed)

**Before P4b ships,** in this order:

1. P3's verdict is a pass.
2. A second full read of the active lessons against the prompt, by a reader who has not seen the list in Open 6. Three readers have each found lessons the others missed.
3. The owner has ruled on every flagged lesson (Open 6) and archived the ones ruled out.
4. `label` has run again, on the saved days, for the pairs those rulings changed, and `verdict` still says pass.
5. `check` passes on the day of the push, and P1d is on `main`. `check` can't run from 18:00 to 05:00 CT, so for an evening push it runs before 18:00 that day.

- **P4a (2 files).** In `api/_lib/lessons.ts`, `selectLessonsForPrompt(analysisDate, context)`:
  - Today's VIX is `context.vix`. When it is missing or not finite, it returns `getActiveLessons(analysisDate)` and the name `recency-v1`. `getActiveLessons` therefore keeps a caller.
  - When today's bucket is not one the rule may run in (P3, step 7), it does the same (Open 13). On P0's days that rules out low and crisis at least.
  - Otherwise it reads every active lesson with `source_date < analysisDate`, with `training_features` joined on `source_date` and `analyses` on `source_analysis_id`, without the embedding column, newest first, capped at 2,000 rows. It logs a warning at the cap.
  - Each lesson's VIX is the first of the three sources that `toVix` accepts.
  - It ranks them with `rankLessons` under the rule P3 chose (`conditions-v1` or `vix-v1`) and returns the first 20 with that rule's name.
  - The chosen rule and its buckets are constants beside it, copied from P3's report.
  - Under a conditions rule, `buildContextString` prints the VIX and the weekday the rule ranked on, in place of the stored ones. Today 16 active lessons have no stored VIX and 35 no stored weekday, and for 8 of 97 the stored VIX is in another bucket than the one the rule used, while the header tells the model not to apply a lesson whose conditions don't match. It leaves the stored zone out. That zone was read off the stored VIX, and for 33 of the 181 lessons that have one it would contradict the VIX printed beside it.
  - `analysisDate` gets the same calendar-date check as in P1a.
  - It reads no snapshot row.
- **P4b (4 files).** `buildAnalysisContext` calls `selectLessonsForPrompt` in place of `getActiveLessons`, and the three test files that mock the lessons module gain the new export.
- **P4c (docs, 2 files).** `docs/AI_SYSTEMS.md` ("Lessons") and `docs/FEATURES.md`.

Each call selects on its own `context.vix`, so a VIX that crosses a bucket between the entry and midday calls changes the block. Ids are permanent, so a lesson cited at entry is still the same lesson, and `lesson_ids` shows what each call saw. The block still holds 20 lessons at `MAX_LESSON_CHARS_EACH`, so the prompt doesn't grow.

## P0 queries

```sql
-- Q1. Is analyze in use? A row saved on its own ET date, or the next day, is live.
SELECT to_char(date, 'YYYY-MM') AS month, mode,
       COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'America/New_York')::date - date BETWEEN 0 AND 1) AS live,
       COUNT(*) AS all_rows
FROM analyses GROUP BY 1, 2 ORDER BY 1, 2;

-- Q2. Lessons by status.
SELECT status, COUNT(*) AS n, MIN(source_date) AS first, MAX(source_date) AS last, MAX(id) AS max_id
FROM lessons GROUP BY status ORDER BY status;

-- Q3a. Today's block: its ids and dates.
SELECT id, source_date FROM lessons WHERE status = 'active'
ORDER BY source_date DESC, id DESC LIMIT 20;

-- Q3b. Whether the cut splits a day.
WITH ranked AS (
  SELECT id, source_date, ROW_NUMBER() OVER (ORDER BY source_date DESC, id DESC) AS rn
  FROM lessons WHERE status = 'active'),
cut AS (SELECT source_date FROM ranked WHERE rn = 20)
SELECT
  (SELECT COUNT(DISTINCT source_date) FROM ranked WHERE rn <= 20) AS dates_in_block,
  (SELECT COUNT(*) FROM ranked r JOIN cut c ON r.source_date = c.source_date) AS lessons_on_cut_date,
  (SELECT COUNT(*) FROM ranked r JOIN cut c ON r.source_date = c.source_date WHERE r.rn <= 20) AS of_those_in_block;

-- Q4. Size of the active set.
SELECT COUNT(*) AS active, SUM(LENGTH(text)) AS chars, ROUND(AVG(LENGTH(text))) AS avg_chars,
       MAX(LENGTH(text)) AS max_chars, COUNT(*) FILTER (WHERE LENGTH(text) > 500) AS over_cap
FROM lessons WHERE status = 'active';

-- Q5a. How many active lessons carry each stored condition.
SELECT COUNT(*) AS active,
       COUNT(*) FILTER (WHERE market_conditions->>'vix' IS NOT NULL) AS has_vix,
       COUNT(*) FILTER (WHERE market_conditions->>'gexRegime' IS NOT NULL) AS has_zone,
       COUNT(*) FILTER (WHERE market_conditions->>'vixTermShape' IS NOT NULL) AS has_term,
       COUNT(*) FILTER (WHERE market_conditions->>'dayOfWeek' IS NOT NULL) AS has_dow
FROM lessons WHERE status = 'active';

-- Q5b. The values each stored condition takes.
SELECT f.field, f.value, COUNT(*) AS n
FROM lessons l
CROSS JOIN LATERAL (VALUES
  ('gexRegime', l.market_conditions->>'gexRegime'),
  ('vixTermShape', l.market_conditions->>'vixTermShape'),
  ('dayOfWeek', l.market_conditions->>'dayOfWeek'),
  ('category', l.category)
) AS f(field, value)
WHERE l.status = 'active'
GROUP BY 1, 2 ORDER BY 1, 3 DESC;

-- Q6. Is the curator running?
SELECT week_ending, reviews_processed, lessons_added, lessons_superseded, lessons_skipped, error
FROM lesson_reports ORDER BY week_ending DESC LIMIT 8;

-- Q7. Candidates: active lessons that may quote a figure or rule the prompt
-- has dropped, plus the three the floor spec named. A match is a reason to
-- read the lesson, not a verdict, and no match is not a clean bill.
SELECT id, source_date, text FROM lessons
WHERE status = 'active'
  AND (id IN (71, 78, 89)
       OR text ~* '((^|[^0-9.])(31|61) ?%|(^|[^0-9.])100\+? ?-?(pts?|points?)|100 SPX (pts?|points?)|(^|[^0-9.])2\+? ?-?(pts?|points?)|7 ?(/|of) ?9|tier[ -]?1|(^|[^0-9.])([1-7]|10)(-[0-9]+)? ?-?(Δ|delta))')
ORDER BY id;

-- Q8. Replay days: dates with a morning VIX on which the weekly curator would
-- already have filed at least 40 of today's active lessons, one of them in
-- the 14 days before. This is the count P3 step 2 uses.
SELECT COUNT(*) AS days, MIN(t.date) AS first, MAX(t.date) AS last
FROM training_features t
CROSS JOIN LATERAL (
  SELECT COUNT(*) AS available, MAX(l.source_date) AS newest
  FROM lessons l
  WHERE l.status = 'active'
    AND l.source_date < date_trunc('week', t.date)::date) a
WHERE t.vix IS NOT NULL
  AND a.available >= 40
  AND a.newest >= t.date - 14;

-- Q9. Where each active lesson's VIX comes from, and how often the review's
-- own value and the stored value disagree with the morning view on the bucket.
WITH l AS (
  SELECT l.id, t.vix AS morning_vix, a.vix AS review_vix,
         (l.market_conditions->>'vix')::numeric AS stored_vix
  FROM lessons l
  LEFT JOIN training_features t ON t.date = l.source_date
  LEFT JOIN analyses a ON a.id = l.source_analysis_id
  WHERE l.status = 'active'),
b AS (
  SELECT l.*,
    CASE WHEN morning_vix IS NULL THEN NULL WHEN morning_vix < 15 THEN 'low' WHEN morning_vix < 22 THEN 'normal'
         WHEN morning_vix < 30 THEN 'elevated' ELSE 'crisis' END AS morning_bucket,
    CASE WHEN review_vix IS NULL THEN NULL WHEN review_vix < 15 THEN 'low' WHEN review_vix < 22 THEN 'normal'
         WHEN review_vix < 30 THEN 'elevated' ELSE 'crisis' END AS review_bucket,
    CASE WHEN stored_vix IS NULL THEN NULL WHEN stored_vix < 15 THEN 'low' WHEN stored_vix < 22 THEN 'normal'
         WHEN stored_vix < 30 THEN 'elevated' ELSE 'crisis' END AS stored_bucket
  FROM l)
SELECT COUNT(*) AS active,
       COUNT(morning_vix) AS from_morning_view,
       COUNT(*) FILTER (WHERE morning_vix IS NULL AND review_vix IS NOT NULL) AS from_review,
       COUNT(*) FILTER (WHERE morning_vix IS NULL AND review_vix IS NULL AND stored_vix IS NOT NULL) AS from_stored,
       COUNT(*) FILTER (WHERE morning_vix IS NULL AND review_vix IS NULL AND stored_vix IS NULL) AS no_vix,
       COUNT(*) FILTER (WHERE morning_bucket <> review_bucket) AS review_bucket_differs,
       COUNT(*) FILTER (WHERE morning_bucket <> stored_bucket) AS stored_bucket_differs
FROM b;

-- Q10. Event names per date, as arm E and the judge read them: the distinct
-- union over the date's snapshot rows.
SELECT s.date::text AS date, COUNT(DISTINCT s.id) AS snapshot_rows,
       COALESCE(array_agg(DISTINCT n ORDER BY n) FILTER (WHERE n IS NOT NULL), '{}') AS names
FROM market_snapshots s LEFT JOIN LATERAL unnest(s.event_names) AS n ON true
WHERE s.date BETWEEN '2026-01-02' AND '2026-05-04'
GROUP BY s.date ORDER BY s.date;
```

All of these ran against production on 2027-01-01. Before that, each of the first nine ran on made-up rows in an in-memory Postgres (pglite, outside the repo) and returned what its comment says. Three were changed after their first production run and ran again the same day, and Q10 was added:

- **Q1** counted a row as live only when it was saved on its own ET date. Two reviews saved after midnight ET fell outside that.
- **Q7's** percent branch matched "31%" inside a three-digit percentage.
- **Q9** gained the source review's `vix`, after review 3 found lessons left with no VIX.
- **Q10** is new after review 3: the event names had not been read.

## P0 results (2027-01-01)

Production, read-only, repo at `ed005ddef`. Ids and counts only: lesson text stays out of git.

- **Q1, use.** 251 analyses, 148 of them live, as `docs/AI_SYSTEMS.md` says. All 74 rows dated in January or February are replays. The last live row: entry 2026-06-15, midday 2026-07-24, review 2026-04-20.
- **Q2, statuses.** Active 216 (dated 2026-01-02 to 2026-04-20, highest id 247), superseded 13, archived 10.
- **Q3, today's block** under `recency-v1`: L223 to L228 (2026-04-07), L230 to L232 (04-08), L233 and L234 (04-09), L237, L238 and L240 (04-10), L241, L242 and L244 (04-13), L245 to L247 (04-20). Nine lessons are dated 04-07 (L220 to L228) and six fit. Ids rise with `source_date` across the whole active set, so the `id` tie-break never disagrees with the date.
- **Q4, size.** 79,130 characters in all: 366 on average, 860 at most. 29 lessons run past the 500-character cap. With the cap applied, a block of every active lesson (approach 4) would be about 77,000 characters, against at most 10,000 today.
- **Q5, stored conditions.** 200 have a VIX; 181 have a zone, a term level and a weekday. Zones: caution 94, stop 36, go 34, danger 17. Term levels: elevated 114, extreme 67. All 181 stored weekdays equal the calendar weekday of `source_date`.
- **Q6, curator.** The eight newest weekly reports (weeks ending 2026-11-06 to 2026-12-25) each show 0 reviews and no error. The active lessons were filed on five days: 156 on 2026-03-22, then 33, 21, 3 and 3 on the Saturdays from 04-04 to 04-25.
- **Q7 and the readings.** Thirteen lessons are flagged: three by Q7, five by the full read, one by the third reviewer and four by the fourth (Open 6). "Data rules" says what the pattern and the full read missed.
- **Q8, replay days.** 35, from 2026-02-17 to 2026-05-04, in 11 weeks. By morning-VIX bucket: normal 24, elevated 11, low 0, crisis 0. Lessons available: 57 on the first day, 216 on the last. Of the 44 trading days from 2026-02-17 to 2026-04-20, 19 have no morning VIX and so are not replay days.
- **Q9, lesson VIX.** From the morning view 103, from the source review's own `vix` 113. None is left without one, and the stored value is never needed. Buckets: low 4, normal 118, elevated 77, crisis 17. Against the morning view, the review's value lands in another bucket for 4 of 103 lessons and the stored value for 8 of 97, which is why the review's value comes first.
- **Q10, event names.** 69 dates from 2026-01-02 to 2026-05-04 have snapshot rows, among them every replay day and every lesson date. An FOMC name sits on 2026-01-28, 03-18 and 04-29, the decision days in `FOMC_DECISION_DATES` (`api/_lib/fomc-schedule.ts`) for that span, and on no other day. Event class of the 35 replay days: none 25, release 8, fomc 2. Of the 45 lesson dates: none 30, release 14, fomc 1. No earnings, `CLOSED` or `EARLY CLOSE` name occurs.

**The three rules on the 35 days,** without labels (`rule_run.py`, beside `p0.md`):

| Of a block's 20, on average | A `recency-v1` | B `conditions-v1` | V `vix-v1` |
| --- | --- | --- | --- |
| in the day's VIX bucket | 13.7 | 17.9 | 18.1 |
| learned on the day's weekday | 4.3 | 15.1 | 4.5 |
| shared with A | 20 | 6.5 | 7.3 |
| distinct source dates | 5.0 | 5.1 | 5.0 |
| distinct blocks over the 35 days | 10 | 26 | 19 |

- These are the numbers after the lesson-VIX change that followed review 3. Before it the same rows read 13.3 / 18.5 / 18.5, 4.3 / 14.8 / 3.7, 20 / 6.3 / 6.1, 5.0 / 5.0 / 4.7 and 10 / 27 / 23.
- B and V share 9.4 lessons of 20 on average.
- B's block is made up wholly of same-weekday lessons on 14 of the 35 days.
- On 2026-04-08, the first normal replay day after the elevated stretch, A holds no lesson from the day's bucket and B and V hold 20. On 2026-03-05, the first elevated day, no available lesson is in the bucket, so all three hold none.

## Data rules and where they have run

A rule that picks, matches or compares data runs on the data before the review (owner rule, 2027-01-01). Each of these ran on 2027-01-01, on production or on the extracts P0 saved from it. The lesson-VIX rule changed after review 3 and the event rule was first run then; both ran the same afternoon, and the three selection rules ran again on the new lesson VIX.

| Rule | Ran on | Took | Took by chance | Missed |
| --- | --- | --- | --- | --- |
| Q7's text pattern | the 216 active lessons | 14 lessons, 3 of them conflicts (L71, L78, L89) | 11: a delta at or above the floor (5), a "100 points" that is not the old previous-day flag (4), and two other delta mentions (L91, L144). Before the fix, also L190, on a three-digit percentage | 10: five that the full read flagged and five more that two reviewers found (L142, L22, L11, L241, L215). Each states a ranking or an override in words, with no figure a pattern could name |
| A live row: saved on its ET date or the next day | the 251 analyses | 148 | can't be told from these columns: a replay of the current day looks live | none seen: every other row was saved 5 or more days late. Before the fix, 2 reviews saved after midnight ET |
| The full read for Open 6: one session reading all 216 lessons against the prompt | the 216 active lessons | 5 lessons | not known: the rulings are the owner's | at least 5 (L142, L22, L11, L241, L215). It read L215 and passed it. A second full read is a step of the P4 gate |
| Lesson VIX: the morning view, else the source review's `vix`, else the stored value | the 216 active lessons | 103 from the morning view, 113 from the review | the review's value is a later quote: where both exist, it lands in another bucket for 4 of 103 | none: every lesson has a VIX. Before the change, 10 had none |
| Event names: the union of `event_names` over a date's snapshot rows, classed by `eventClassOf` | the 69 dates with snapshot rows, 2026-01-02 to 2026-05-04 | an FOMC name on 3 dates; a release on 8 replay days and 14 lesson dates | FOMC: none, the 3 dates are the scheduled decision days. Releases: not checked against an outside calendar | FOMC: none. No replay day or lesson date lacks snapshot rows |
| Lesson weekday: the calendar day of `source_date` | the 216 active lessons | 216 | none: it equals the stored weekday on all 181 that have one | none |
| Available on a day; replay day | every `training_features` date | 35 days | 18 predate the curator's first run, so their blocks never existed | 19 trading days between 2026-02-17 and 2026-04-20, for want of a morning VIX |
| `recency-v1`, `conditions-v1`, `vix-v1` | the 35 replay days, without labels | the blocks summarised in "P0 results" | not knowable without labels | not knowable without labels; P3 measures it |
| A lesson number cited in lesson text: "Lesson N" or "Lessons N, N, N", in any case | the 216 active lessons | 18 lessons: 14 that cite others, with 21 numbers, and 4 by chance | 4: L166 to L169, where the number is a heading at the start of the lesson's own text. Until review 6 this doc counted them as citations (18 lessons, 24 numbers) | none found in three other forms (`#N`, `LN`, "lesson number N"). The one hit, in L179, is a rank |

Three rules added after review 3 ran on the extracts (`checks_check_rule.py`, beside `p0.md`):

- **`check`, as redesigned after review 4** (`checks_pick_compare.py`). It rebuilds the picks of arms A, R, B, V and E from the extract and compares them with a saved copy. Arm C needs embeddings and was left out.
  - Nothing changed: it passes. One lesson that no arm picked on any day is archived: it passes.
  - One picked lesson archived (L134): it fails, with 5 days touched and 8 new pairs to label.
  - All thirteen flagged lessons archived: it fails, with all 35 days touched and 113 new pairs, against 1,975 on the first run.
  - R moves only on the days where the removed lesson was one of its 20.
  - Not run: the 13 superseded and 10 archived rows are not in the extracts, so no real retirement has been replayed, and production can't be read before 05:00 CT. An earlier version of this check, and the doc's claim for it, built its "label-time" sets by filtering today's active lessons. Those sets could never contain a retired lesson, so they showed nothing about one. The fourth reviewer caught that.
- **The buckets a rule may run in, and the fit guard.** No judge labels exist, so these ran only on the third reviewer's proxy labels. Both buckets qualify for B and for V, and both rules clear the fit guard (A 0.11, B 0.09, V 0.07 against a floor of 0.06). This shows that the rules compute, not what the judge will say.
- **`toVix`.** The run of the three selection rules reads the extracts' string values through the same parse.

One rule added after review 5 ran on the extracts the same evening (`checks_frozen_days.py`, beside `p0.md`): **the study days are the ones the first `label` run saved.** The run adds one made-up week of reviews in January 2027, which makes 9 new replay days.

- **Days read from the saved list:** all 35 days keep their picks in arms A, R, B, V and E, and `check` passes.
- **Days rebuilt on every run, as the doc had it before:** there are 44, so the draw of 40 applies. It drops 3 of the saved days, and `check` fails.
- **The saved list doesn't hide a real change.** A review of 2026-04-09 filed late changes the picks on 14 days, and archiving L134 changes them on 5. `check` fails on both.
- **Not run:** arm C, which needs embeddings.

The second fit check, which the owner added the same evening (Open 19), ran in `checks_fit_guard.py`, beside `p0.md`. On review 3's proxy labels both buckets qualify for B and for V, so what ships is the rule on every day, and both rules pass both checks (A 0.111, B 0.094, V 0.066). On Open 19's made-up case the first check passes and the second fails (0.225 against a floor of 0.25). No judge labels exist, so this shows that the check computes, not what it will say.

Two more runs after review 6, in `checks_review6.py`, beside `p0.md`:

- **Which of two passing rules to build.** On made-up waste figures for 24 normal and 11 elevated days, B wastes 0.0500 over all the days and V 0.0509, but V would not run on the elevated days, so V would ship 0.0446. The old wording builds B and the new one V. On the proxy labels both rules run in both buckets, so the choice is the same either way (B 0.047, V 0.080).
- **The fit check over only the days the rule runs on (Open 20), which is now the second check.** On the proxy labels it gives the same loss as the check over all the days, for the same reason (B 0.017, V 0.046, both within 0.05). On three made-up cases it fails all three, and the check over all the days passes two of them. Open 20 has one.

One check on the "available" rule: on each of the 17 replay days after the curator's first run, it gives exactly the lessons whose `created_at` is on or before that day.

A change to any of these means it runs again, right before the next review.

## Files by phase

| Phase | Files |
| --- | --- |
| P0 | none in git; output in `docs/tmp/` (ignored), then an Edit to this spec |
| P1a | `api/_lib/lessons.ts`, `api/__tests__/lessons.test.ts`, `api/_lib/analyze-context.ts`, `api/__tests__/analyze-context.test.ts`, `api/__tests__/lessons-integration.test.ts` |
| P1b | `api/_lib/analyze-prompts.ts`, `api/__tests__/analyze-prompts.test.ts`, `api/_lib/analyze-precheck.ts`, `api/__tests__/analyze-precheck.test.ts` |
| P1c | `docs/AI_SYSTEMS.md`, `docs/FEATURES.md` |
| P1d | `api/_lib/analyze-calibration.ts`, `api/__tests__/analyze-calibration.test.ts` |
| P2a | `api/_lib/db-migrations.ts`, `api/__tests__/db.test.ts` |
| P2b | `api/_lib/db-analyses.ts`, `api/__tests__/db-analyses.test.ts` |
| P2c | `api/_lib/analyze-context.ts`, `api/__tests__/analyze-context.test.ts`, `api/analyze.ts`, `api/__tests__/analyze.test.ts` |
| P2d | `docs/AI_SYSTEMS.md` |
| P3a | `api/_lib/lesson-selection.ts`, `api/__tests__/lesson-selection.test.ts` |
| P3b | `scripts/study-lesson-selection.ts`, `scripts/_lib/lesson-selection-study.ts`, `scripts/_lib/lesson-selection-study.test.ts`, `tsconfig.scripts.json` |
| P4a | `api/_lib/lessons.ts`, `api/__tests__/lessons.test.ts` |
| P4b | `api/_lib/analyze-context.ts`, `api/__tests__/analyze-context.test.ts`, `api/__tests__/analyze.test.ts`, `api/__tests__/lessons-integration.test.ts` |
| P4c | `docs/AI_SYSTEMS.md`, `docs/FEATURES.md` |

## Data dependencies

- **Tables read:** `lessons`, `analyses`, `training_features`, `lesson_reports`; `market_snapshots` for event names only, in P3. P4a reads `lessons`, `training_features` and `analyses.vix`.
- **Migration:** one, in P2a (two nullable columns on `analyses`), applied before P2b deploys. `api/cron/backup-tables.ts` copies `analyses` with `SELECT *`, so the backup picks the columns up.
- **Env vars:** none new. No flag chooses the rule: the rule's name is saved on each row, a missing VIX, or a bucket the rule may not run in, falls back to `recency-v1`, and a bad P4 is reverted like any shipped change.
- **Outside calls:** P3's `label` command only (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`). P4 adds none.

## Tests

- **P1a.**
  - `getActiveLessons`: the SQL carries the date bound and the `id DESC` tie-break. For `''` and `'2026-13-40'`, the value bound into the query is today's ET date.
  - `formatLessonsBlock`: the label is the row's id, with a fixture whose ids aren't 1..n; the header no longer says "Reference by number", and it says to cite a lesson as `L` and its id and that a bare "Lesson N" is an older number and never an id; `GEX:` is absent and `VIX zone:` present.
  - `formatWinRateForClaude`: `VIX zone:`.
  - `buildAnalysisContext` passes `analysisDate` to `getActiveLessons`.
  - The integration test's expected block line changes with the label.
- **P1b.** `SYSTEM_PROMPT_PART1` and `SYSTEM_PROMPT_PART2` match no `/\bLessons?\s+\d+/`, and `<historical_base_rate>` says "VIX zone", not "GEX regime". The pre-check's user message says "VIX zone" and not "GEX Regime".
- **P1d.** `getCalibrationExample` for each of the three modes matches no `/\bLessons?\s+\d+/` and no `/GEX (stop|go|caution|danger)\b/`, and each example still parses.
- **P2a.** `db.test.ts` per `docs/LOCAL_DEV.md`.
- **P2b.** `saveAnalysis` writes both columns when given a selection and NULLs when not. A DB reject still surfaces as it does today.
- **P2c.** `lessonSelection` holds the block's ids in block order; a lessons fetch that rejects gives `{ ids: [], rule: 'error' }` and an empty block; `api/analyze.ts` passes it through.
- **P3a, the pure module (written test-first, as a table).**
  - The worked example above, in both orders (`conditions-v1` and `vix-v1`), with the weekday taken from each date.
  - Each bucket boundary (14.99 / 15, 21.99 / 22, 29.99 / 30).
  - A lesson with no VIX, and a today with none.
  - `toVix`: the string `'20.37'` gives 20.37 and buckets as normal; `null`, `undefined` and `''` give no value, not 0; `'abc'` gives no value.
  - Full ties broken by `source_date`, then `id`.
  - `eventClassOf`: `FOMC`, `FOMC + SEP`, a tracked release, `EARLY CLOSE`, `CLOSED`, an earnings name, an empty list, null.
  - The same input twice gives the same order.
- **P3b, the study rules.**
  - A lesson dated in the day's own week, or later, is not available. A day with fewer than 40 available lessons, or with none dated in the 14 days before, is not a replay day. Arm A is the 20 newest available.
  - The verdict function on hand-built label sets: VOID, STOP-INTRADAY, STOP-LOW, B passing alone, V passing alone, both passing (the one that would ship less waste wins, also when its waste over all the days is the higher one; V on a tie), a fail on the margin, a fail against R, a fail on the fit guard over all days, a fail on the fit where the rule would run alone (the made-up cases in Open 19 and in Open 20), a rule with no bucket it may run in, and VOID taking precedence when a stop would also fire.
  - The buckets a passing rule may run in: one with 5 days and lower waste than A is in; one with 4 days, and one where the rule's waste is not below A's, are out.
  - A lesson's VIX comes from the morning view, then the source review, then the stored value, with each read as a string and as NULL.
  - The bootstrap resamples weeks: the days of one week enter or leave a resample together.
  - The owner-check draw with fewer than 20 `not_today` pairs, and with fewer than 40 pairs in all.
  - The seeded draws and the bootstrap are reproducible.
  - A judge reply with a missing id, and one with an unknown label, is retried. A second failure drops a day that has no label, and a later run skips that day. On a day that has labels it drops nothing, leaves the new pairs unlabelled and lists them.
  - The study days: after a new review week makes more replay days, a second `label` run and `check` still use the saved `days.json`, and `check` passes. A null vector on the first run stops it before any judge call, with no file written. A first run that crashes partway through the judge calls leaves `days.json` in place, and the next run uses it even when there are more replay days by then.
  - `verdict` with 19 labelled days gives TOO FEW DAYS, whatever the labels say.
  - `owner-check.csv` carries the day's date, its morning state and the cut text, and not the judge's label. The judge's prompt does not give the day's date.
  - The judge's text is cut at `MAX_LESSON_CHARS_EACH`; arm C's sentence prints `n/a` for a missing VIX1D.
  - `label`: a second run sends the judge only the pairs with no saved label and leaves every saved label as it was. When a judge call throws on a later day, the earlier days' labels are saved and the next run carries on. `owner-check.csv` is written once and is in shuffled order.
  - `verdict` refuses an unmarked CSV, refuses a pick with no label on a day that isn't dropped, and calls no model. It reports agreement overall and per half, and is VOID when either half is under 80%.
  - `check` passes when the rebuilt picks equal the saved ones, including after a never-picked lesson is removed, and fails when a picked lesson is removed.
  - R is the same on a day after a lesson it did not pick is removed.
  - The five labels: a `not_shown` label counts toward neither waste nor fit nor the intraday stop.
  - No test calls a real model or database.
- **P4a.** The block follows the rule P3 chose, and each lesson in it prints the VIX and weekday the rule ranked on, including a lesson with no stored VIX, and no zone. A day in a bucket the rule may not run in gives the `getActiveLessons` order and the name `recency-v1`. A lesson's VIX is the morning view when present, then the source review's, then the stored one, and none when all are missing; the database's string values bucket correctly. A missing or non-finite `context.vix` gives the `getActiveLessons` order and the name `recency-v1`. The row cap warns. A DB reject surfaces to the caller.
- **P4b.** `buildAnalysisContext` uses the selector's lessons and rule; a selector that rejects gives an empty block and `rule: 'error'`; the existing "injects lessons_learned block" and "continues analysis when lessons fetch throws" cases in `analyze.test.ts` still test what their names say.
- **Fixtures are made up** (CLAUDE.md, Testing). No real lesson text goes into a test or into git; study output stays in `docs/tmp/`.

## Thresholds and constants

| Name | Value | Where it comes from |
| --- | --- | --- |
| Block size | 20 | `MAX_ACTIVE_LESSONS`, unchanged |
| Per-lesson cap | 500 chars | `MAX_LESSON_CHARS_EACH`, unchanged |
| Score weights | `conditions-v1`: bucket 2 / adjacent 1 / weekday 1. `vix-v1`: bucket 2 / adjacent 1. Arm E only: event class 2 | this spec; not tuned on the study days |
| Replay day | at least 40 available lessons, one dated in the 14 days before | this spec |
| Study days | every replay day when `label` first runs (35 at P0), then fixed; a seeded draw of 40 when there are more; at least 20, checked when the list is built and again by `verdict` | this spec; the 20 needs the owner's agreement (Open 9) |
| A bucket the rule may run in | at least 5 study days, and the rule's waste below A's there | this spec (P3, step 7) |
| Owner check | 40 pairs; 80% must agree overall and on each half | this spec. The per-half floor was added after review 4 and stands unless the owner strikes it (Open 14) |
| STOP-INTRADAY | `intraday` > 60% of labels | this spec |
| STOP-LOW | A's waste < 0.10 | this spec |
| Pass margin | 0.10 against A | this spec; fixed before review 3's proxy, and kept by the owner after seeing it (Open 14) |
| Fit guard | the rule's fit no more than 0.05 below A's, over all the days and again over only the days the rule would run on | this spec; the first was added after review 3's proxy and stands unless the owner strikes it before `label` runs (Open 14). The owner added the second on 2027-01-01 (Open 19) and set its days the same evening (Open 20) |
| Bootstrap | 10,000 resamples of weeks, seed 20261231, 97.5% interval | this spec; 97.5% because two rules are tested |
| P4 row cap | 2,000 | this spec |

## Open

**For the owner. Each open item has a default except 6, and nothing waits on 6 until P4.** 17, 18 and 19 were answered on 2027-01-01 at 20:36 CT, and 20 at 21:34 CT. The defaults on 3, 4, 5 and 11 were accepted with P1 and P2 on 2027-01-01.

1. **Answered 2027-01-01:** reviews will resume (see "Owner decisions").
2. **P3 costs you about 15 minutes** to mark the 40 pairs. Without it the labels rest on a model's reading alone. *Default: do it.*
3. **Relabel `GEX` as `VIX zone`** in the lessons block, the win-rate line, `<historical_base_rate>` and the pre-check's message (P1a, P1b)? P0 confirmed the values. *Default: yes.* **Accepted 2027-01-01.**
4. **The two numbered citations in the cached prompt (P1b).** "(Lesson 2)" is a bare pointer. "(Lessons 3, 33, 37, 53, and March 24 2026)" is the stated evidence for "confirmed across five sessions". *Default: delete both parentheticals, keep the sentence, and leave the five-sessions claim itself to the prompt rework.* **Accepted 2027-01-01.**
5. **The worked examples' lesson numbers** (`analyze-calibration.ts`, about 30 matches, with numbers from 1 to 125). Once labels are ids, an example's "Lesson 26" points at lesson 26 whenever that lesson is in the block, and a review that copies the example's style writes such numbers into new lessons. *Default: reword the examples to name no number, in the P1 push (P1d), with the analyze-prompt-reviewer. The other choice is to leave them until P4b and accept that a lesson written in between may carry a number that reads as the wrong id.* **Default accepted 2027-01-01.**
6. **Your ruling on each flagged lesson:** archive it or keep it. It is due before P4b, not before P3 (see the P4 gate). *No default: each is read and ruled on.*
   - The list is not complete. Three readers each found lessons the others missed, and the P4 gate asks for a second full read first. If P3 says stop, these rulings are no longer this spec's business, though L241 is in the block today either way, and once P1a ships a replay of a past date can show any of the thirteen.
   - Below the 8Δ floor, named by the floor spec and still active: **L71, L78, L89.**
   - Flagged by reading. These are readings, not verdicts:
     - **L129** treats SPX Net Flow as high conviction with no VIX condition. Rule 8 now rates it no better than chance below VIX 25.
     - **L134** puts SPX and SPY Net Flow agreement above Market Tide. Below VIX 25, Rule 8 now says the reverse.
     - **L22**, found by the fourth reviewer: calls an SPX and SPY flow combination high conviction with no VIX condition. Rule 8 says not to use SPY Net Flow for direction.
     - **L104** ranks Market Tide over single-ticker flow "always". The VIX 25+ override says the opposite.
     - **L142**, found by the third reviewer: on some VIX 25+ days it ranks Market Tide over instrument-level Net Flow. The VIX 25+ override says the opposite, as with L104.
     - **L56** gives a QQQ divergence 25% weight. Rule 2 gives a QQQ divergence 10%, while Rule 8's general ranking gives QQQ Net Flow 25%, so the prompt carries both figures.
     - **L209** counts "reliable" flow sources without naming them, and the re-score changed which those are.
     - **L11**, found by the fourth reviewer: puts gamma and charm ahead of flow even when all flow agrees the other way. Rule 1 applies only when flow is neutral or ambiguous.
     - **L241**, found by the fourth reviewer, and in today's block: teaches a hold to settlement on a flow threshold alone. The prompt allows it only when the VIX1D Extension conditions also hold.
     - **L215**, found by the fourth reviewer: says a VIX1D inversion overrides Rule 3F. The prompt says 3F applies in all VIX regimes. The first pass read this one and let it through.
   - Also seen, outside this check and left to the weekly curation:
     - L228 and L240 disagree on which Market Tide series to trust.
     - Six lessons propose rule changes the prompt has not made (L176, L180, L183, L199, L219, L231). Two of them, L180 and L199, argue against the VIX 25+ override it still states.
     - L91 advises going past the calculator's delta ceiling.
     - L63 and L116 size a big day as 100+ points. The prompt now sizes it in multiples of the VIX-implied move. Neither teaches the old previous-day flag.
7. **Register P3 in the research ledger?** It measures retrieval fit, not a market edge, and it is a Node script, not a wired Python study. It does keep the ledger's discipline: the rule is fixed here first, code prints the verdict, and every arm is reported. *Default: not registered.*
8. **Keep a few slots for the newest lessons** whatever the conditions? P3 tests a block chosen wholly by the rule, so reserved slots would ship something untested. *Default: none.*
9. **Twenty replay days as the least P3 will run on.** A sample size is the owner's to agree (owner rule, 2026-12-31). P0 found 35, so the floor doesn't bind now; it would if the count fell before `label` first runs, or if more than 15 days were dropped for bad judge replies. Twenty is a pick, not a calculation: `label` prints the day count before it calls a model, and `verdict` prints the interval's width, so a smaller number can be judged from those. *Default: 20.*
10. **Answered 2027-01-01:** a third review, yes. It ran after P0 (see "Review history").
11. **Lesson numbers inside lesson text.** 14 active lessons cite lesson numbers in their own text (18 as first counted; see "Data rules"). Of the 21 numbers, 19 are also the id of an active lesson, so under id labels a lesson's "Lesson 30" reads as L30, which may not be the lesson it meant. *Default: P1a's header says that in lessons up to the last one filed before P1a, such a number comes from an older numbering and is not an id; the texts stay as written. The other choice is to edit the texts.* **Default accepted 2027-01-01.** Review 5 then found lessons its bound misses, and the answer to 17 replaced the bound. The texts still stay as written.
12. **Two rules that can pass, B and V.** With two tested, each is held to a 97.5% interval instead of 95%, so B is slightly harder to pass than it was. The other choice is to test B alone at 95% and report V as a descriptive arm, which then cannot ship from this study. *Default: both.*
13. **Where a passing rule runs.** No replay day falls in the low or the crisis bucket, so P3 cannot test a rule there, and a rule can pass overall while losing to A in one of the two buckets it did see. *Default: P4 uses the rule only in a bucket with at least 5 study days where it beat A, and shows the `recency-v1` block elsewhere. The other choice is to apply the rule on every day.*
14. **Answered 2027-01-01, 18:35 CT:** run P3, with the bar as written (see "Owner decisions"). The question was whether P3 is worth running at all: a rough proxy from the third review (P3, "What a rough proxy already suggests") puts a fresh block's waste near 0.12 and the better rule's near 0.05, a real cut of about 1.5 lessons in 20 that still misses the 0.10 margin.
    - Two guards were added after that bar was accepted, and both make a usable pass harder, not easier: the fit guard (0.05, after review 3) and the 80% floor on each half of your 40 marks (after review 4). *Default: both stand. Strike either before `label` runs if you don't want it.*
    - What the floor on each half costs, if your 40 marks are independent of each other: a judge that truly agrees with you 85% of the time passes 69% of the time with it and 86% without. At 90% it is 92% and 98%; at 80%, 40% and 59%. A VOID ends the run after you have marked the pairs (P3, step 7).
15. **Answered 2027-01-01, 18:35 CT:** a fourth review, yes, before P1 and P2 are accepted (see "Review history").
16. **Should `not_shown` count toward the intraday stop?** The new label covers lessons that turn on a morning state the judge isn't shown, such as gamma. As written, the stop counts only what is seen later in the session, and a rough screen puts that near a third of a block. Counting both would put it near 70%, over the 60% line, and P3 would stop there. *Default: as written, `intraday` alone. The share of `not_shown` is reported either way.*
17. **Answered 2027-01-01, 20:36 CT: go by form.** How the block header tells an old lesson number from an id (P1a). As first approved, the header went by id: in lessons up to the last one filed before P1a, a "Lesson N" in the text is an older number and not an id. Review 5 found that this misses some lessons, because a lesson gets its id when the curator files it, not when the review writes it. Each of these would carry old numbers and still get an id above the bound:
    - a lesson from a review run on the Monday before P1a ships on a Wednesday: the curator files it that Saturday;
    - a lesson from any old review that has none yet, when the curator is called with `?backfill=true`. One kind of review gets its lessons filed in no other way: a Friday review saved after that night's curator run, which the next weekly run doesn't reach ("Not in scope");
    - a lesson from a replayed review, which is shown that day's stored entry or midday reasoning in full, old numbers included (`getPreviousRecommendation`).
    - Old numbers can also reach an entry call outside the lessons block: the similar-analyses block prints the first 200 characters of stored reasoning (`formatSimilarAnalysesBlock`). Whether any of that text cites a lesson number is `unverified`.
    - *Default: go by form instead. The header says to cite a lesson as `L245`, always with the L, and that a bare "Lesson N" anywhere in the prompt comes from an older numbering and is never an id. It stays true after ship day, and `LAST_POSITION_NUMBERED_LESSON_ID`, the production read and the ship-day timing all go. P1d still goes out with it. The other choice was P1a as first approved, which is wrong about the lessons above.* P1a now says this.
18. **Answered 2027-01-01, 20:36 CT: yes, all three.** Should P1d also correct "GEX zone" in the worked examples? P1 renames the VIX zone in four places (Open 3). The second readers found that the cached worked examples still use the old name: "GEX stop zone" twice in the entry example (`ENTRY_RAW` and the written steps in `CALIBRATION_ENTRY`) and "GEX caution" once in the review example (`REVIEW_RAW`). Left alone, an entry call would get a win-rate line that says `VIX zone: stop` next to a model answer that calls the same value a GEX zone. *Default: yes. P1d changes the three to "VIX zone", in the two files it already touches, and its test checks that no mode's example matches `/GEX (stop|go|caution|danger)\b/`. The other choice is to leave them to the prompt rework.*
19. **Answered 2027-01-01, 20:36 CT: add the second check.** Should the fit guard also hold for what would ship? The first guard compares the rule's fit with A's over all the days. P4 then runs the rule only in the buckets where it wasted less than A, so a gain in fit in a bucket it won't run in can hide a loss in the one it will. Made-up case: 10 normal and 10 elevated days; the rule cuts waste by 0.25 on normal days and ties on elevated ones; its fit is 0.15 lower on normal days and 0.15 higher on elevated ones. Overall the fit is level and the guard passes, but what ships loses 0.075, over the 0.05 limit. On review 3's proxy labels both buckets qualify, so there it makes no difference. The answer keeps the overall check and adds a second one, on the rule in the buckets where it may run with A elsewhere. It can only make a pass harder.
20. **Answered 2027-01-01, 21:34 CT: only the days it runs on.** Should that second fit check look at only the days the rule would run on? As first added it averaged over all the days, and a day that shows A's block counts as no loss. So the fewer days the rule runs on, the more fit it may lose there: 0.073 a day if it runs only on the 24 normal days, and 0.159 if only on the 11 elevated ones. Made-up case: the rule runs only on the 11 elevated days, where its fit is 0.15 against A's 0.30. Over all 35 days that is a loss of 0.047, so it passes and ships, with half the fitting lessons A shows on every day it runs. On review 3's proxy labels it makes no difference. *Default: yes. The second check compares the rule's fit with A's over only the days in the buckets where it may run, with the same 0.05 limit. The first check stays. It can only make a pass harder than the second check as written. The other choice is to keep the average over all the days.*

**For the builder:** the block header's wording (P1a) and the judge prompt's wording (P3), inside the facts fixed above.

## Not in scope

- A pre-check tool that searches lessons, and hybrid or semantic lesson search at request time.
- The term-stress level and the event class as part of the shipped rule. The 10:00 view on `training_features` carries no term level, and event class is measured in P3 only.
- `findSimilarAnalyses`, which embeds numbers as text and has no test of what it returns. It needs its own spec.
- The win-rate hint (`getHistoricalWinRate`): its self-graded input, its missing date bound and its `gexRegime` filter name.
- The curator, the embedding model and the `market_conditions` keys. That includes two side findings in "Why": `buildMarketConditions` leaves VIX NULL when no snapshot matched, though the review's own `vix` is at hand, and the two misnamed keys go into the curator's prompt and the analysis embedding text.
- A third side finding, in the curator: a Friday review saved after that night's run (03:00 UTC on Saturday, 21:00 CT on Friday in winter) is never filed by the weekly job. The next run reads `a.date >= CURRENT_DATE - INTERVAL '7 days'`, which starts on the Saturday. Only `?backfill=true` picks it up. This assumes Neon's session runs in UTC, as two code comments say. Whether a review has been lost this way is `unverified`. The owner asked for a fix on 2027-01-01, as a separate change. Once it lands, this item, the exception under "Available on a day" and the second case in Open 17 describe the old behavior.
- Reconstructing a past day's active set for backtests. P1's date bound drops later lessons, but a lesson superseded since then still reads as superseded.
- The lessons that disagree with each other or propose rule changes (Open 6, "also seen"). They are the curator's and the owner's.
- A code grader for analyze verdicts. Until one exists, no change to lessons can be judged by its effect on calls.

## Push

- Everything here is under `api/`, `scripts/` and `docs/`, except `tsconfig.scripts.json` at the repo root (P3b). It deploys to Vercel only: the Railway `nightly` service watches a fixed list of named files (`nightly/README.md`), and none of the new files is on it.
- P3b needs a full gate (`npm run review -- --full`) before its push, because `tsconfig.scripts.json` is a `global` file (`AREA_PATTERNS` in `scripts/_lib/gate-plan.mjs`). Vercel builds that push too, since `ignoreCommand` doesn't skip the file.
- Push the `api/` commits after the close or overnight before the open: an analyze call can run at any point in the session. P4b also needs `check` to pass first, inside that command's own hours (P4).
- P1a, P1b and P1d go in the same push (see P1).
- P2a is an owner read and waits on a worktree branch for a yes. P2b is not pushed until P2a's migration is applied and confirmed in production.

## Review history

- **Written 2026-12-31, outside the repo.** The spec-review gate asks for its own `spec-reviewer` run on a file that comes in this way. Review 5 is that run.
- **How the first four reviews ran.** A fresh agent ran the repo's `spec-reviewer` instructions on a clone, given only this file's path. It could not query production or run the repo's tests. The third was also told where P0's extracts sit on disk. Each finding was checked against the code, and for the third against the data, before it was accepted.
- **Adversarial review 1, 2026-12-31 (verdict "revise"; 2 blockers, 8 should-fix, 3 minor).** Changes:
  - **Blocker:** the `saveAnalysis` change could deploy before its migration. P2 is now four ordered steps, with the migration applied and confirmed first.
  - **Blocker:** P4's file list missed `analyze.test.ts`, whose mock of the lessons module the change breaks. P4 is split into P4a and P4b.
  - A second numbered citation in the cached prompt, and the `<historical_base_rate>` line that calls the zone "GEX regime", joined P1b. The P1b test now matches plurals and lists.
  - A lesson's stored conditions turned out to be its review call's, not the morning's. The weekday now comes from the date, and Q9 sizes the gap.
  - Q7 gained the three lessons the floor spec named and a wider pattern, and an empty result no longer clears the store.
  - P3 draws its days in proportion instead of balancing by VIX bucket, so the pass margin isn't carried by rare regimes.
  - P3 became two commands, so the owner's marks are scored against saved labels, with rules for a short sample and for the order of the stops.
  - The worked example's impossible weekday is fixed; the date check now needs a real calendar date; the docs edits moved to the phases that make them true.
- **Adversarial review 2, 2026-12-31 (verdict "revise"; 1 blocker, 3 should-fix, 4 minor). The last review the rule allows.** Changes:
  - **Blocker:** review 1's fix read each date's first snapshot row as its "opening state". That picks rows the trust spec rules out and skips replayed rows. Every per-date VIX now comes from `training_features`, the repo's trusted 10:00 view; today's comes from the request; nothing reads a snapshot row for a quote. The term-stress line left the rule, because that view carries none.
  - With the snapshot reads gone, the event arm is descriptive only, so one arm can ship and the interval is 95%.
  - Q3a lists the ids in today's block, and Open 5's rewording moves ahead of P1a when one of them is a number the examples cite.
  - The Q7 rulings moved ahead of P3, and a lesson archived after `label` now forces a rerun.
  - The claim that every call on a date gets one block is dropped; each call selects on its own VIX.
  - `getActiveLessons` keeps a caller as the `recency-v1` path; the judge sees the text cut as the prompt cuts it; the bootstrap's independence caveat is stated; "Why" says where else the misnamed keys go.
- **Owner answer and re-check, 2027-01-01 (no review).**
  - "They will eventually resume, yes." P3 had been comparing the rule with today's block, which is 20 lessons from April. Once reviews resume that block refreshes by itself, so the comparison said nothing about the state ahead. P3 now replays the weeks when reviews ran and compares the rule with each day's fresh block. Q8 counts those days.
  - The repo's rules changed on 2026-12-31 and 2027-01-01, and this spec follows them: a wait names its blocker (P0, under 20 replay days); the data rules are listed with where they run; at two reviews the owner is asked before a third (Open 10).
  - The next free migration id moved from 220 to 221.
  - The repo's second reader (Astra) has not read this. Its script runs in the repo.
- **P0 and what it changed, 2027-01-01.** The owner's "yes please" covered the run, the numbers and a third review.
  - The production statements in "Why" are now measured. What was not measured still says `unverified`.
  - Q1 and Q7 were corrected after their first run and ran again.
  - `vix-v1` (arm V) was added. The run of `conditions-v1` on the replay days showed that the weekday point fills most of its block (14.8 of 20 lessons on average then; 15.1 after the later lesson-VIX change), so inside a bucket it is the weekday that chooses, not the VIX gap. Two rules can now pass, so the interval went from 95% to 97.5%.
  - The bootstrap now resamples weeks: the 35 days hold only 10 distinct fresh blocks.
  - P4 falls back to `recency-v1` in a bucket the study could not test.
  - Open 11 to 13 were new, and Open 6 listed eight lessons (nine after review 3).
- **Adversarial review 3, 2027-01-01 (verdict "revise"; no blocker, 7 should-fix, 4 minor).** It reproduced P0's numbers from the extracts and checked the code claims. Each finding was checked against the code or the data before it was accepted. Changes:
  - **The pass margin may be out of reach** (owner's). The reviewer labelled 48 situation-specific lessons itself and ran the rules: a fresh block wastes about 0.12, so a 0.10 cut needs almost no waste left. The margin is unchanged. Open 14 put the choice to the owner, who answered the same evening: run P3 as written.
  - **Waste alone rewards generic lessons.** The `applies` label is split into `fits` and `general`, both are reported, and a pass now also needs the rule's fit to stay within 0.05 of A's.
  - **P3 needed a sixth file.** A script that imports from `api/` must be listed in `tsconfig.scripts.json`. P3 is now P3a and P3b.
  - **The header sentence on old lesson numbers would turn false** once reviews cite id labels. It is now bounded by the last lesson id filed before P1a.
  - **The event names had never been read.** Q10 ran: the FOMC names match the schedule, so the backfill the doc called `unverified` did run for these dates.
  - **A VIX from Postgres is a string,** and `vixBucketOf` gives no bucket for one. `toVix` and its tests are new.
  - **One overall pass could ship the rule in a bucket where it lost.** P4 now uses the rule only in a bucket with 5 or more study days where it beat A.
  - **L142** joins Open 6, and L56's entry names both figures the prompt gives.
  - **The P4 gate on hand edits could not be checked.** A `check` command was added. Review 4 changed how it works.
  - **Ten lessons had no VIX and sorted last under both rules,** four of them on a date whose other lessons had one. A lesson's VIX now falls back to its source review's own `vix`, which every lesson has and which sits closer to the morning view than the stored value (Q9). The three rules ran again on the new values.
  - **A crash partway through `label`** could leave it stuck. It now writes under temporary names and renames at the end.
- **Adversarial review 4, 2027-01-01, at the owner's request (verdict "revise"; no blocker, 6 should-fix, 4 minor).** It reproduced every saved script output and judged P1 and P2 sound in design once findings 1, 2, 7 and 9 were fixed. Each finding was checked against the code or the data. Changes:
  - **P1: the relabel missed the pre-check,** which sends the VIX zone to its model as "GEX Regime". P1b now covers it (4 files).
  - **P1: the header's bound on old lesson numbers was not safe** while the review example still cites lessons by number. The rewording of the worked examples moved from "before P4b" into the P1 push (P1d).
  - **P1: what the flagged lessons do meanwhile.** One of them, L241, is in today's block with or without P1. "Why" now says so.
  - **P2: P2c's rule name needs P1a first.** The order is stated.
  - **P3: the evidence for `check` was empty.** Its test sets were filtered from today's active lessons, so they could not contain a retired one. The claim is withdrawn. `check` now compares picks, `label` can run again and labels only new pairs, and the owner's marks are never redone. That also removed the dead end where `label` refused to run again.
  - **P3: no label fitted a lesson about gamma or another morning state the judge isn't shown.** `not_shown` is the fifth label (Open 16).
  - **P3: four more lessons conflict with the prompt** (L22, L11, L241, L215), so the list is at thirteen and known to be incomplete. The rulings moved from "before `label`" to the P4 gate, after a second full read.
  - **P3: the owner check could pass a judge that is wrong on 40% of its `not_today` labels.** The CSV is shuffled, agreement is reported per half, and each half has the 80% floor (Open 14).
  - **P4: the block printed the stored VIX, not the one the rule ranked on.** Under a conditions rule it now prints the rule's VIX and weekday.
- **Adversarial review 5, 2027-01-01, the first in the repo (verdict "revise"; 1 blocker, 2 should-fix, 6 minor).** The repo's `spec-reviewer` agent on Opus, given this file's path and the path of P0's extracts. Just before it, the five scripts beside `p0.md` ran again and gave their saved output; `checks_p0b.py` prints two citation forms in an order that varies from run to run. Production was not read again, because Neon sleeps from 18:00 CT, so P0's numbers are still that afternoon's. Each finding was checked against the code or the data. Changes:
  - **Blocker, P3: the study days could move under a verdict.** Every `label` run rebuilt the day list, and resumed reviews add replay days. The first run now saves the list and every later step reads it. The new rule ran on the extracts ("Data rules").
  - **P1a: the id bound on old lesson numbers misses some lessons** (owner's). It changes what P1 does, and P1 was approved as written, so P1a's text stands and Open 17 asks.
  - **P3: `check` could not rebuild arm C without calling a model.** The days' vectors are saved with the list, and a null vector stops the first run.
  - **P3: a failed reply on a later run could drop a day that already had labels.** Only a day with no label is dropped now, and it stays dropped.
  - **P3: the judge could read a lesson's own VIX figure as its situation.** It is told not to.
  - **P3: where the study runs,** and what happens to its module if the verdict is stop, were not said.
  - "Push" left P1d out of the P1 push. The repair plan's state and the source of the old lesson numbers were brought up to date.
  - No arm, metric, threshold or pass bar changed.
- **The second readers, 2027-01-01 (run `20270101-201424-b755`; OpenAI's Astra and a fresh Claude, once, on the version that settled review 5).** They saw this file, `CLAUDE.md` and the files it names, and not P0's extracts. They made 11 claims. A `verifier` checked each against the code and the extracts: 9 real, 1 true but not worth a change, 1 a repeat. The numbers used here ran again in `checks_second_readers.py`, beside `p0.md`. Changes:
  - **P1d: the worked examples still call the VIX zone a GEX zone** (owner's, Open 18).
  - **P3: the fit guard can pass on a bucket the rule won't run in** (owner's, Open 19). The bar is unchanged.
  - **P3: dropped days could take the sample under 20.** `verdict` now checks the floor first.
  - **P3: a crash in the first run could leave labels with no day list.** Both files are in place before the first judge call.
  - **P3: the owner's check did not show the morning state,** so the owner and the judge could answer different questions. Each row now carries it.
  - **P3: step 1 said the rulings on the flagged lessons were already applied,** against three other places. It no longer does.
  - **P4a: the printed VIX could contradict the stored zone beside it,** on 33 of 181 lessons. The zone is left out.
  - **"Why" said twelve flagged lessons stay out of the block until P4.** That is true of live calls only. A replay can show them once P1a ships.
  - **Open 17 named a Friday review that the weekly curator never files.** The example is corrected, and the curator's gap is under "Not in scope".
- **Adversarial review 6, 2027-01-01, the second in the repo, at the owner's request (verdict "ready"; no blocker, 3 should-fix, 6 minor).** The same agent on Opus, given the same two paths, on the version that records the answers to Open 17 to 19. Just before it, all eight scripts that have a saved output gave it again. Each finding was checked against the code or the data, and the numbers used here are in `checks_review6.py`, beside `p0.md`. P1 and P2 held. Changes:
  - **P3: the second fit check gets weaker the fewer days the rule runs on** (owner's, Open 20). The owner's answer the same evening limits it to the days the rule would run on.
  - **P3: a VOID had no next step.** It ends the run, and a changed judge prompt is a new study on the owner's yes. Open 14 now gives the odds that a good judge is thrown out.
  - **P2: the build-order note missed two specs.** The save-once spec and the review-chain spec are named, with the order, and with the test file P2b gains if the save-once change lands first.
  - **P3: of two passing rules, the one built is now the one that would ship less waste,** not the one with less waste over all the days. This changes which rule is chosen, not whether one passes.
  - **P3: the judge isn't given the day's date.** Step 6 said it was. The owner's sheet keeps it.
  - **P3b needs a full gate,** and `check` has the same hours as `label`.
  - **Four of the 18 lessons said to cite lesson numbers only open with one.** The count is 14 lessons and 21 numbers, and the match is listed in "Data rules". The examples also cite positions 10, 12 and 16.
  - **The curator's gap is about to be fixed,** so the places that describe it say so.
- **Still open:**
  - **For the owner:** nothing holds P1, P2 or P3's build. Open 12, 13, 14 and 16 are P3's, each with a default. Open 6 waits until P4.
  - **No review has read the fixes that settle review 6, or the text that records the answer to Open 20.** The owner chose to merge without a third review in the repo.
  - **Not checked by anyone:** whether a stale `training_features.vix` survives on a date outside the 13 checked; the release names against an outside calendar; whether the named tests fail as read; the judge's quality; arms C and E on real data; whether a second full read of the lessons would flag more.
