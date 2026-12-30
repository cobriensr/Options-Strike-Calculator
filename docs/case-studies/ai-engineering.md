# An LLM in a trading loop: look-ahead, caching and grading itself

I send Claude up to two chart screenshots and more than thirty blocks of market data, and get back a structured trading plan. The same endpoint replays past days, which is how you would test it, and that is where the two hard problems are: a replay must not see the future, and so far only Claude grades the answers. This page covers what guards against the first, how far it reaches, and why the second is still open, plus a smaller problem: scoring a Python-trained model in TypeScript as close to the training library's answer as JavaScript allows.

## The problem

This is a single-owner tool for trading same-day S&P 500 index options, and I trade with it. `POST /api/analyze` runs in three modes: `entry` in the morning, `midday`, and `review` after the close. The screenshots are usually Periscope charts, Unusual Whales' view of options dealers' positions by strike. It has answered 148 live calls, from March to July 2026, and 103 replays of earlier days. It has to give a plan I can act on during the trading day, be testable on past days, and learn from its own reviews.

## What made it hard

**A replay sees the future by default.** A query for a past date returns the whole day, close included, but a replay of 9:35 AM must see only what was known at 9:35.

**The prompt cache can break quietly.** The stable part of the prompt is large: the rules, a market-mechanics reference and one worked example per mode. If anything that changes per call lands inside the cached block, every call misses the cache. The answers look the same; only cost, latency and a cache-miss counter show it.

**The model's memory is built from its own grades.** Lessons come from Claude's reviews of its own days, and those grades feed back into how confident it is told to be.

**Code can't cut off a screenshot.** A chart image shows whatever the chart showed when it was captured.

## What I put in place, and why

Claude Code agent sessions made 149 of the 255 commits to the six source files this page links to.

**An entry-time cutoff** ([analyze-context.ts](../../api/_lib/analyze-context.ts)). `parseEntryTimeAsUtc` turns the entry time ("9:35 AM CT") into a cutoff. The options-flow, dealer-exposure, expected-move cone, futures and Periscope reads take it as `asOf` and return no later rows, and the pre-check's tools read nothing later. A test pins the parser and the cutoff on the cone and futures reads. The cost is that every reader has to take the cutoff, and several don't yet.

**One cache breakpoint, and a test that guards it.** The stable system block carries the only breakpoint, with a 1-hour TTL. Lessons and similar analyses go in later blocks with no breakpoint, so they never invalidate it. A test checks that the cached block is byte-identical whether the Periscope data comes from Unusual Whales or GEXBot. `prompt_hash`, the first 12 hex characters of a SHA-256 of that block, has been saved with each answer since April 6, 2026, so a later result records which version of the block produced it.

**A bounded tool loop and a fallback.** A Sonnet pre-check gets four read-only data tools, 3 turns and 90 seconds, and the analysis goes ahead without it if it fails. The main call streams from Opus and falls back to Sonnet on any error except 400, 401 and 403. A Zod schema mismatch is logged and the answer kept: mid-session, a long answer with one malformed field is worth more than a forced retry.

**Memory that adds but never edits** ([curate-lessons.ts](../../api/cron/curate-lessons.ts)). Once a week a cron embeds each lesson the reviews wrote, finds its five nearest active lessons in pgvector, and asks Opus to add it, supersede one, or skip it. The rules forbid editing or merging a lesson and say to add when in doubt. A superseded lesson is marked as replaced, not deleted, so a bad call can retire a lesson but can't rewrite one. In entry mode, the three nearest entry analyses from other days, by cosine distance, also go into the prompt.

**The evaluation, told straight.** Today the pipeline is graded only by Claude itself, and Claude has graded 56 of its 59 reviews correct. That grade is copied onto every lesson the review writes, and a win-rate hint counts lessons from similar conditions: at 75% or better it says the history supports raising confidence one level, and the prompt asks for 10 samples first. Recomputed at the conditions of 42 past reviews with the live code's filters, the hint appears in 40: 36 say raise, 4 are neutral, none says lower, and none draws on more than 6 reviews. So the model is mostly told to be more confident, on the strength of its own grades. It is second on the known-gaps list, after the missing code grader, and the fix is not yet chosen.

**Why the replays can't be graded.** The obvious fix is a code grader run over the 35 entry-mode replays, but none is clean enough. When they ran, from March 15 to 22, options flow reached the model only as screenshots, and a Market Tide or Net Flow chart opened for a past date shows that whole session. By the model's own report, every one of the 35 read at least one such chart. So a code grader has to rest on calls made at their own entry time, and what it needs is only partly stored: `prompt_hash` is on only 54 of the 148 live calls, every one since April 6, 2026. A code grader does exist for an earlier, retired playbook writer ([periscope-grader.ts](../../api/_lib/periscope-grader.ts)): a pure function with no LLM call, whose grades each store their rubric version. Version 1 graded every directional playbook wrong; the rubric is now at version 3.

**Scoring a Python-trained model in TypeScript.** Each Lottery Finder and Silent Boom alert carries a Take-It probability. The XGBoost models are trained in Python, but the live score is computed in TypeScript from the exported trees ([takeit-score.ts](../../api/_lib/takeit-score.ts)). The scorer used to add the trees in float64 where XGBoost uses float32, and ran its calibration step's float32 operations in a different order from scipy. The gap was small, but an alert that close to a badge threshold could land on the wrong side, and the parity test had to avoid the calibrator's steepest parts, so they were the least tested.

A probe on 400,000 made-up rows per model found, for both current models, the recipe that reproduces XGBoost's tree sum exactly: round each leaf to float32 and add in tree order from the base score. The raw probability can't match: XGBoost on Windows calls the C runtime's `expf`, which differs from a correctly rounded one on 33 to 36 of 400,000 inputs, and JavaScript can't call it. So the target became the tree sum and calibration bit for bit, and the raw probability within 2 float32 steps. A NumPy copy of the arithmetic matched XGBoost's tree sum on every row it checked, 200,082 per model, and the TypeScript is tested on an 82-row fixture of those rows: against the production models locally, and a small model kept in the repo in CI. I read the whole diff before it shipped on December 27, 2026.

## Evidence

- 148 live analyses from March 16 to July 24, 2026, and 103 replays (35 entry, 37 midday, 31 review) of days from January 2 to March 13, as of December 2026.
- No test calls a real model; in the app's test suites a guard fails a test that opens a connection to an outside host. [analyze.test.ts](../../api/__tests__/analyze.test.ts) covers fallback, refusal, corrupt output, the cache breakpoint's place and the pre-check timeout; [anthropic-sdk-contract.test.ts](../../api/__tests__/anthropic-sdk-contract.test.ts) checks the SDK's wire format against a local server.
- Take-It: the NumPy copy of the tree sum differed from XGBoost's on 0 of 200,082 rows per model ([design and as-built notes](../superpowers/specs/2026-12-26-takeit-float32-scoring-design.md)).

## What's still open

Most serious first; [AI_SYSTEMS.md](../AI_SYSTEMS.md), "Known gaps", has the full list.

- The calls are graded only by Claude, and those grades raise its confidence.
- A stored analysis doesn't record which model answered, so a Sonnet fallback looks the same as an Opus answer. `prompt_hash` covers only the cached block, not the user-message template or the pre-check prompt.
- In a replay, several blocks still read the whole day, among them dark pool, open-interest change and NYSE internals; a midday call's previous recommendation can be a review written after the close; the analog-day and range-forecast searches use the day's full summary; and the lessons, similar-analyses and win-rate blocks have no date bound. Screenshots aren't cut off at all: the prompt tells the model to ignore anything later, and nothing checks that it did.
- Token counts are logged for the main call, but nothing turns them into cost.
- Take-It's raw probability is held to 2 float32 steps of XGBoost's, not to an exact match, and XGBoost's result for the production models was measured on Windows only.

## Where to look

- [AI_SYSTEMS.md](../AI_SYSTEMS.md): the pipeline, memory and evaluation mapped to code.
- [api/analyze.ts](../../api/analyze.ts) and [analyze-context.ts](../../api/_lib/analyze-context.ts): the call, the cache breakpoint and the entry-time cutoff.
- [curate-lessons.ts](../../api/cron/curate-lessons.ts) and [lessons.ts](../../api/_lib/lessons.ts): the memory loop.
- [periscope-grader.ts](../../api/_lib/periscope-grader.ts): the code-only grader and its version history.
- [The Take-It float32 design](../superpowers/specs/2026-12-26-takeit-float32-scoring-design.md), "The probe" and "As built".
