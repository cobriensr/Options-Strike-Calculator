# Market internals: never store the run's own session

**Goal.** Stop `fetch-market-internals` from storing a same-day series Schwab has not settled. Today the run stores `$TRIN` at the wrong scale for about a day, and stores nothing for the other three symbols; analyses of that day read the wrong `$TRIN`.

Amends `docs/superpowers/specs/live-data-integrity-2026-11-06.md`, the 2026-11-11 bullet "Today's session is pending, an older one is not". Found 2026-12-06 while checking a coverage run; investigated read-only (Neon, Sentry logs, git log).

## Evidence

- **The run's own session is never final at 22:30 UTC.** The cron logged `today's settled series is not final yet, left for the next run` on 12-01, 12-02, 12-03 and 12-04 (Sentry logs). On 12-04 the pending list was `$TICK` `tick_clamped` (0 bars), `$ADD` `incomplete` (0 bars), `$VOLD` `incomplete` (0 bars). The 11-11 bullet records the same on 11-09 and 11-10.
- **`$TRIN` comes back complete but wrong.** 12-04 `$TRIN` has 390 bars stored as complete: close average 0.135, range 0.011 to 0.238, values at full float precision (`0.011486158706247807`). Settled sessions are 2-decimal values: 11-30 to 12-03 average 0.81 to 1.18, with no value past 2 decimals; all 390 of 12-04's bars have more (Neon, checked by the controller 2026-12-06). That is the live wrong-scale signature the settle module's header records (`0.0026` where the settled value was `0.83`). `planSymbol` has no scale check, so nothing refuses it.
- **Every session is in fact written by the next evening's run.** Each day's rows for all four symbols share one transaction id with the following run (12-03's four symbols and 12-04's `$TRIN` share 67534606–609). Friday's three missing symbols were written by Monday's run on 11-13, 11-20 and 11-27.
- **Who reads it.** Only `/api/analyze`: `getMarketInternalsToday` (`api/_lib/db-flow.ts`) for the analysis date, then `formatMarketInternalsForClaude`, whose regime classification uses those bars. Exposure: an analysis dated D, run after D's 22:30 UTC run and before the next one (a post-close review, or Friday's analysis over the weekend), sees `$TRIN` alone at the wrong scale.

## Decision

`settleSessions(now, count)` returns the `count` newest trading sessions **before the run's ET date**. The run's own date never counts, whatever the clock says. Each session is written by the next weekday evening's run (Friday's by Monday's), which is what already happens for three of the four symbols.

What follows from it:

1. **The pending path is dead, so it goes** (dead structure, removed rather than left untested). `splitPendingProblems` can only call a problem pending when the newest session is the run's own date, which no longer occurs. Delete `splitPendingProblems`, the cron's pending block, the `market_internals.session_pending` metric and the `pending` field of the run's metadata (it sits in Axiom's `meta`, not a top-level column). Every session problem is then an `unusable` problem: a Sentry error and a `partial` run. That is right for a session a night old, which is the 11-11 rule's own reasoning for older sessions.
2. **The backfill script follows the same window.** `resolveSessions` (`scripts/_lib/market-internals-backfill.ts`) takes its default window and its `--to` ceiling from `settleSessions`, so it also refuses the run's own date. Its error message (`--to X is after the newest settled session Y`) is right for every case the branch refuses (today, a future date, a weekend after the newest session) and stays. Only its doc comment and the test name that say "still being traded" change, to "not settled yet".
3. **A forced weekend run** (`?force=1`) settles the five sessions before Saturday's or Sunday's date, ending at Friday, as now.
4. **Analyze.** A post-close analysis of the same day shows no internals block (the formatter returns `null` on no rows) instead of a wrong `$TRIN` line. No prompt change.
5. **"Today" is the ET date** (`getETDateStr`, as now), not the UTC date. A forced run at 02:00 UTC is still the previous ET evening, and its own session must stay out.

**Known limit.** The rule follows the calendar, not elapsed time. After midnight ET the previous session counts as settled although it may be only 8 to 15 hours old; the evidence shows "not final" at about 2 hours and "final" at about 25 hours, nothing between. The cron never runs in that gap. A manual `backfill-market-internals.ts --apply` started after midnight ET could store a session Schwab hasn't finalized; the next evening's run overwrites it. Accepted, not guarded.

## Approaches considered

- **A. Exclude the run's own date from the window (chosen).** One rule in one function; the dead pending path goes with it.
- **B. Keep today in the window, write nothing for it.** Same result, but the run fetches a day only to discard it, and the pending path stays alive to report it.
- **C. A `$TRIN` scale check** (refuse a session whose median close is below some floor). A magic threshold on one symbol, and it buys nothing: the other three are never final at this hour, so a same-day `$TRIN` alone has no reader worth serving.
- **D. Run later** (overnight or next morning) to get the same day settled sooner. Nobody knows when Schwab finalizes, and no reader needs a session before the next evening.

## The 12-04 rows (backfill)

No manual run. Monday 12-07's 22:30 UTC run covers 12-04 either way: with this fix its window is 11-30 to 12-04, without it 12-01 to 12-07. Either way it inserts `$TICK`, `$ADD` and `$VOLD` for 12-04 and its upsert replaces the wrong `$TRIN` values. Older sessions are already correct: each was overwritten by its next run.

Check after Monday's run (Neon, read-only): 12-04 has 390 bars for each of the four symbols, and its `$TRIN` closes have no value past 2 decimals and average between 0.3 and 2. If the fix was live before that run, 12-07 has no rows; if not, 12-07 holds the wrong-scale `$TRIN` until Tuesday's run. After Tuesday's run (fix live): 12-07 has 4 × 390 with the same `$TRIN` check.

## Phase (one, two commits)

**Commit 1 — docs.** This spec, and a status note in `docs/superpowers/specs/live-data-integrity-2026-11-06.md` under the 2026-11-11 bullet saying this spec supersedes it.

**Commit 2 — the rule, atomic (7 files, over the 5-file guide on purpose).** `settleSessions` is shared by the cron and the backfill CLI, whose tests sit in two suites (app and scripts). A split would leave one commit whose gate fails, so all seven go together:

- `api/_lib/market-internals-settle.ts`:
  - the `settleSessions` rule and its doc comment;
  - delete `splitPendingProblems`;
  - update the module header (the "what a run does" list, and why the run's own session is skipped, citing the evidence above) and the `SETTLE_SESSIONS` doc, which still reasons about the same evening.
- `api/__tests__/market-internals-settle.test.ts`. These `settleSessions` rows fail first:
  - a 22:30 UTC weekday run ends at the prior trading day;
  - a forced run at 02:00 UTC (the previous ET evening, e.g. `2026-11-07T02:00Z` is Friday 21:00 ET) ends at the session before that ET date, which pins ET against UTC;
  - a half day, where the existing test at about line 116 asserts the same-evening rule and is rewritten;
  - a holiday;
  - a forced Saturday run ends at Friday;
  - the `count` argument.

  Rename the test at about line 68 if its name still reasons about the same evening. Delete the `splitPendingProblems` tests.

- `api/cron/fetch-market-internals.ts`: drop the pending block, the metric and the `pending` metadata field, and update the header comment.
- `api/__tests__/fetch-market-internals.test.ts`: the `session_pending` metric assertion goes. A problem on the newest session of the window is now a Sentry error and a `partial` run.
- `api/__tests__/fetch-market-internals-pglite.test.ts`: this test is built on a same-day session (`SETTLE_TIME` 2026-11-06T22:30Z, `SESSIONS` 11-02..11-06, candles only for those). Move it to the new window (10-30..11-05) so the happy path again stores 4 × 5 × 390. Then:
  - **The regression test, failing first:** Schwab's answer also carries 390 bars for each symbol on the run's own date, with `$TRIN` at the wrong scale. No row stamped on that date is stored (`count(*) WHERE ts >= that session's open` is 0). If `planSymbol` keeps a day that is outside the window, that is a second bug, fixed in the same commit.
  - The two tests that assert `pending` are replaced. The F9 test (about lines 343-383) asserts its problem on the window's newest session as unusable: a Sentry error and `partial`. The test "today's own clamped $TICK session is pending" (about lines 416-453) becomes the regression test above.
- `scripts/_lib/market-internals-backfill.ts`: the `resolveSessions` doc comment ("still being traded" → "not settled yet"). The error message stays (Decision 2).
- `scripts/_lib/market-internals-backfill.test.ts`:
  - "without --from: the cron's own window" (about lines 243-251) now expects 10-30..11-05 at 2026-11-06T22:30Z;
  - "--from alone runs up to the newest settled session" (about lines 269-274) now expects `['11-05']`;
  - one test that `--to` equal to the run's own ET date is refused;
  - rename the test name that says "still being traded".

Orphaned imports go with the change (lint names them): in the settle module `isTradingDay` (its only use is the old today check); in the cron `getETDateStr` and `metrics` (their only uses are the pending block). `sessionWindowIso` stays: `sessionSpan`, `planSymbol` and `sessionRowCounts` still use it.

## Data dependencies

None: no migration, no env var, no schedule change. The `market_internals.session_pending` metric stops (no alert or dashboard in the repo reads it; grep 2026-12-06).

## Open questions

None for the owner. Not checked: whether a Sentry-side alert or dashboard reads `market_internals.session_pending` (only the repo was searched); the builder checks Sentry before deleting the metric and names any it finds.
