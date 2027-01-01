# Sentry December cleanup: stop the floods, fix what's broken (design)

**Date:** 2026-12-28. **Status:** Approved by the owner 12-28 (20:02 CT), after adversarial
reviews 1 and 2 the same day. The build plan is next.
**As built (2026-12-29):** built and live 12-28 to 12-29 (plan
`docs/superpowers/plans/2026-12-28-sentry-december-cleanup.md`), except Phase 4 (plan Tasks 7a/7b,
uw-stream), which goes on its own branch in a uw-stream push window.

**Source:** the 2026-12-28 triage of the 49 Sentry issues with activity from 12-01 to 12-28
(project `sentry-emerald-desert`, org `no-org-jc`). Five read-only agents traced each issue
through Sentry, the code and `origin/main`. The main session re-read the symbols this spec cites
and pulled each alert's group history. Issue IDs drop the `SENTRY-EMERALD-DESERT-` prefix. All
times are CT.

## Goal

Make a Sentry email mean "act on this": stop the December emails that reported nothing to act
on, and fix the real problems the triage found, without losing any signal the owner acts on.

## What emailed in December

Each alert's group history, read on 2026-12-28 with
`sentry api /api/0/organizations/no-org-jc/workflows/<id>/group-history/?statsPeriod=30d`.
About 70 emails, not counting the three hand-sent tests:

| Alert | Emails | Issues |
| --- | --- | --- |
| 3396289 "Volume spike" (50 or more events an hour, any issue, any level) | 40 | N4 24, MG 8, NH 8 |
| 6345239 "uw-stream: reconnect storm" (every event, at most hourly) | 9 | D6, every one on a Saturday or Sunday |
| 6262822 "Cron monitors" (first seen, regression, reappeared) | 8 | MT 5, MG 2, MC 1 |
| 6262727 "nightly: any new issue" (first seen, regression, reappeared; any level) | 8 | N5 4, NK, N9, N8, N3 |
| 3176627 "high priority issues" | 5 | NM, NJ, NF, NE, N1, each the issue's first event |

What it shows:

- **Floods are the biggest source.** 40 of about 70 emails came from per-minute repeats of one
  condition:
  - N4 is a malformed UW candle that `fetch-spx-candles-1m` re-reports every minute.
  - MG and NH are two views of that same cron failing every minute; the spike rule's last
    trigger was 12-23 12:58, during the Schwab logout.
- **3176627 fired only on new issues.** No regression of an app error emailed in December, so
  the daily resolve-regress flap of CK, JN, N6, MP, C0 and KJ cost no email. This matches the
  trim spec's reading of its triggers (`new_high_priority_issue`,
  `existing_high_priority_issue`; "a plain repeat does neither").
- **D6's storm emails all came when no feed was expected.**

## Settled: the 12-hour auto-resolve stays

On 11-24 the owner set `resolveAge` to 12 hours, so that a nightly loss on a later night, or a
cron monitor failing again, comes back as a regression and mails again. 6262727 and 6262822 both
trigger on regressions (memory, `sentry-cron-alert-routing`); `nightly/README.md` describes the
design. This spec doesn't change it.

The cost is known: in the issue list "resolved" means quiet for 12 hours, not fixed. Judge a fix
by the issue's last event against the fix's commit date. An earlier draft of this spec raised the
setting to 14 days; review 1 caught that it would stop the nightly re-mails the owner chose.

## What this spec changes

An alert changes here only when it does one of these:

1. **Emails about nothing to act on**, such as a storm when no feed is expected.
2. **Floods:** one condition reported every minute, enough to trip the volume-spike rule.
3. **Says something false:** the wrong calendar or the wrong cause.

An alert that emailed nobody in December and isn't false stays as it is. The list is under "Not
doing".

## Non-goals

- **D6's root cause** (UW socket resets). The `ws-canary` service was removed 12-13 without a
  verdict. Phase 4 only stops storm emails while no feed is expected.
- **The cron monitor trim** (`2026-12-12-cron-monitor-trim.md`). Its Phase 2 is held for the
  owner's go, and nothing here depends on its order.
- **Any trade number.** `GATE_DEEP_NEG`, Take-It scoring, lottery scoring and the ticker list
  stay as they are. Where an alert points at one, this spec names the owner's decision and stops
  there.
- **Data repair**, apart from NE's two training days (Phase 6a).

## Anti-goals (a failure even if it works)

- Removing an alert whose condition the owner would act on. Every change below names what still
  reports the condition.
- Removing a Sentry capture without keeping its log line and metric.
- An env var or flag to toggle any of this (R7).
- A step the owner has to remember to do by hand (owner rule, `automate-dont-operate`).

## Approaches

| | Approach | Trade-off |
| --- | --- | --- |
| A (chosen) | Fix each December email source at its cause: a rule filter where a flood already has its own alert route, and code where the capture repeats or is wrong | Rule edits need the owner's OK. |
| B | Raise auto-resolve and dedupe every repeating alert in code | It removes the re-mails the owner chose on 11-24, and the flap it targets cost no email. |
| C | Archive the noisy issues in Sentry ("ignore until escalating") | It hides real recurrences and leaves wrong captures in the code. |

A is my call. The emails come from a few routes, so fixing those routes removes most of them
without touching alerts that work.

## Phase 1: the Take-It health check skips market holidays

**Why:** it says something false.
- `audit-takeit-health` runs at 23:30 UTC and judges "yesterday" by UTC date.
- On 12-26 it judged Christmas and warned "rows_scored=0 on a weekday (possible scoring outage
  or holiday)" for both feeds (F8 lottery, F7 silent boom). The Saturday 01-02 run will judge New
  Year's Day the same way.
- It's a warning that emailed nobody. The point is a health metric that doesn't cry wolf.

**Change.**
- In `applyAlerts` (`api/cron/audit-takeit-health.ts`), replace `isWeekday(dateStr)` with
  `isTradingDay(dateStr)` from `src/data/marketHours.ts`. Import it with the `.js` extension, as
  `audit-gexbot-eod.ts` does. `2027-01-01` is already in `MARKET_CLOSED_DATES`.
- Delete `isWeekday` once nothing else uses it.
- Correct the header comment that accepts holiday false positives.

**Tests (TDD):** a market holiday with 0 rows raises no alert; an ordinary weekday with 0 rows
still alerts; a weekend raises none.

**Files:** `api/cron/audit-takeit-health.ts`, `api/__tests__/audit-takeit-health.test.ts`.
**Review:** Full. **Ships:** any time (Vercel).

## Phase 2: alert settings (owner's OK, no code)

**2a. The volume-spike rule stops counting cron failures that have their own route.** Rule
3396289 sent MG 8 and NH 8 emails on top of the cron monitor's own.

- Exclude both of these from it:
  - events tagged `component:cron_health`;
  - cron monitor check-in failure issues (issue type `monitor_check_in_failure`, per memory). The
    exact filter condition is `unverified`; read it from `get_alert_options` first.
- Build the exclusion as a `none`-logic filter group that holds the action, as 3176627's filter
  7336300 does. Never use a lone "not equal" in an `all` group: for an event without the tag it
  is false, which would switch the rule off for most issues (trim spec, Phase 1, step 6).
- **How to write it safely.** Today the rule has one `actionFilters` group (`logicType: all`, no
  conditions) holding its only email action (review 2 read it). A write that replaces
  `actionFilters` without carrying that action over stops the rule emailing anything.
  1. Save the rule's JSON first: `GET /api/0/organizations/no-org-jc/workflows/3396289/`, as the
     trim saved `rehearsal-2026-12-15-backup.json`.
  2. `PUT` the same workflow with that group turned into one `none` group that holds both
     exclusions and the same action.
  3. Read the rule back and compare it with the backup: only the filter group should differ.
- **As built (12-28, 21:20 CT, owner's go).** Group `7915943` is now `logicType: none` with two
  conditions: `tagged_event` `component eq cron_health` and `issue_type`
  `monitor_check_in_failure` (include). The read-back matched the backup in everything else: the
  trigger (50 per 1 h), frequency 30, detector `6809981`, enabled, and email action `10959757`
  still `active`. The backup and the read-back are in `docs/tmp/sentry-cleanup/`.
- **What still reports the condition:**
  - 6262822 emails a monitor's first failure and each regression.
  - The cron_health events stay (they are the trim's designed signal). After the trim's Phase 2,
    its every-event rule on `cron.alert: open` emails once per incident
    (`docs/tmp/cron-monitor-ship/phase2-rule.json`).

**2b. The "Consecutive HTTP" detector stays on (changed after review 2).** An earlier draft
turned it off as a source of false entries. Review 2 showed that premise was wrong:
- **5C is not one cron's designed shape.** Its events over 90 days span nine transactions
  (`sentry issue tags SENTRY-EMERALD-DESERT-5C transaction`):

  | Events | Transaction |
  | --- | --- |
  | 106 | evaluate-round-trip |
  | 37 | detect-periscope-put-lottery |
  | 21 | detect-lottery-fires |
  | 17 | enrich-silent-boom-outcomes |
  | 12 | cleanup-ws-gex-strike-expiry |
  | 9 | `GET /api/opening-flow-signal` (last 12-14) |
  | 8 | rollup-ws-gex-strike-expiry |
  | 7 | capture-opening-flow-signal |
  | 6 | cleanup-ws-option-trades |

  The triage looked only at the silent-boom shape, where each chunk's read feeds that chunk's
  `UPDATE` in `option-outcome-aggregate.ts`.
- **At least one case can be batched.** `evaluateOpeningFlow` (`api/_lib/opening-flow-evaluator.ts`)
  awaits two independent `ws_option_trades` reads per ticker, one after the other (review 2; a
  verifier confirmed it). Phase 6d covers it.
- **The detector has driven a fix before.** The `STRIKE_IV_TICKER_CONCURRENCY` comment in
  `api/_lib/constants.ts` records 4D/4F firing "on every run" in May, which raised the
  concurrency from 4 to 8.
- **4D** was first seen 05-04, before the per-expiry Schwab calls (`bf92e361c`, authored 12-14,
  and `46aee3662`). Its later events are those deliberate per-expiry calls; it stays open.

Turning the detector off would hide every future case, against anti-goal 1. Neither issue
emailed in December, so leaving it on costs two open entries. If the owner later wants it
quieter, the settings are under `projects/no-org-jc/sentry-emerald-desert/performance-issues/configure/`:
`consecutive_http_spans_detection_enabled` and thresholds such as
`consecutive_http_spans_min_time_saved_threshold` (2,000 ms today).

## Phase 3: report a malformed UW candle once per symbol per session

**Why:** it floods, and it was the largest single December source: 24 emails.
- In `fetch-spx-candles-1m`, the "malformed UW candles dropped" warning repeats every run while
  UW serves the bad candle.
- Daily events: 92 on 12-16, 161 on 12-17, 349 on 12-18 and 278 on 12-22. On 12-22 the run went
  from 10:29 to 15:06, about 60 events an hour.

**Change.**
- Route the capture through `alertOncePerSession` (`api/_lib/index-candle-alerts.ts`), which
  already claims `SET … NX EX` on a key built from kind, symbol and session date, with
  `limiterRedis`. One claim implementation, not a second hand-written copy (review 2).
- Add a kind for it, such as `malformed_uw_candle`, with a 2-day TTL: it's a live-cron kind, and
  `ALERT_TTL_SEC`'s own reasoning gives live kinds 2 days.
- Let a kind carry its own level and tags, in a per-kind table beside `ALERT_TTL_SEC`. Today the
  helper hard-codes `level: 'error'` and `component: 'index_candles'`, and rule 6474579 emails
  every event with that tag. The new kind sends a **warning without that tag**, so it still
  emails nobody. The existing kinds keep error and the tag.
- If `StoredSymbol` doesn't cover the symbols this warning names, widen the parameter's type.
- Add the field that failed (start time, price or volume) to `extra`. Today it holds only the
  symbol and a count.
- Keep the `logger.warn` and the metric on every run, so every dropped candle is still counted.
- **If Redis can't be read,** the helper already sends anyway (fail open), and logs it.
- Only the Sentry call changes; stored candles don't.

**Tests (TDD):**
- The first malformed candle of a session captures, and a second in that session doesn't.
- A new session captures again.
- The new kind sends a warning without `component: 'index_candles'`; an existing kind still
  sends an error with it.
- The failed field is named.
- A Redis error still captures.
- The log and the metric fire every time.

**Files:** `api/cron/fetch-spx-candles-1m.ts`, `api/_lib/index-candle-alerts.ts` and their tests
in `api/__tests__/`. **Review:** Full.

## Phase 4: uw-stream (one redeploy, in the CME break)

**D6, storms while no feed is expected.** `_maybe_alert_storm` (`uw-stream/src/connector.py`)
sends "uw-stream reconnect storm" at error, at most hourly, with no calendar check. All nine
December events, and all nine emails through 6345239, fell on a Saturday or Sunday.

- Send the Sentry event only while a feed is expected; otherwise log at warning through
  `rate_limited_log.warning` (`logger_setup`, which `connector.py` already imports), so a
  weekend storm writes one line per window, not one per reconnect. Check that the warning
  doesn't itself reach Sentry.
- **When not sending, don't stamp `storm_alerted_at`.** Otherwise a storm that runs through the
  Sunday 17:00 reopen waits out the hourly throttle before it alerts.
- **Count only reconnects since the feed window opened.** `reconnects_last_hour()`
  (`uw-stream/src/state.py`) counts a trailing hour, so without this a weekend storm that ended
  at 16:55 Sunday, plus one routine reconnect at 17:05, would email about an incident that is
  over (review 2). Count the reconnects at or after `max(now − 1 h, window start)`.
- **Feed expected:**
  - Use the Globex session of CME trade date `D = (now + 7 h).date()`, the rule
    `futures_front_month.trade_date` already uses (`_TRADE_DATE_OFFSET`).
  - The session runs from 17:00 on `D − 1` to 16:00 on `D`, for a weekday `D` not in
    `MARKET_CLOSED_DATES`.
  - When `D` is in `EARLY_CLOSE_DATES`, the session ends at 12:15, CME's equity half-day halt
    (`unverified`; check CME's holiday calendar).
  - That leaves out the daily 16:00–17:00 break, Friday 16:00 to Sunday 17:00, and the evening
    before a closed trade date, such as Thursday 12-31 after 16:00.
- **Calendar caveat:** `MARKET_CLOSED_DATES` is NYSE's list. On a day NYSE closes but CME runs a
  short session (MLK Day, for example), a storm logs without emailing. That's accepted.
- **Where the helper lives:** in `uw-stream/src/market_calendar.py`, standard library only,
  because `scripts/enrich_interval_ba_outcomes.py` loads that file by path. A test checks it
  agrees with `futures_front_month.trade_date`.
- The storm threshold (45 reconnects an hour) is unchanged.

**Tests (TDD).**
- Feed not expected (logs once per window; doesn't capture or stamp): Saturday 12:00, Tuesday
  16:30 (the break), Thursday 12-31 20:00 (trade date 01-01 is closed), Friday 16:30, and 12-24
  at 14:00 (half day).
- Feed expected (captures): Sunday 17:30 and Tuesday 10:00.
- Reopen: a weekend storm that ended at 16:55 plus one reconnect at 17:05 doesn't capture; a
  storm that keeps going past 17:00 captures once its reconnects since 17:00 reach the threshold.

**Files:** `connector.py` and `market_calendar.py` in `uw-stream/src`, plus `test_connector.py`
and `test_market_calendar.py` in `uw-stream/tests`. If the commit holds a file in
`scripts/_lib/gate-plan.mjs`'s `guarded` list (`futures_front_month.py` is one, for example), it
needs the gate's seal. **Review:** Full.

**Ships:**
- Any file under `uw-stream/` redeploys it. Push in a weekday 16:00–16:45 window or between
  Friday 16:00 and Sunday 16:45; the pre-push hook enforces this.
- Another session owns `fix/uw-stream-tier2b`, with pushes planned Tue 12-29 and Wed 12-30. That
  branch's diff touches none of these files (review 2 checked). Rebase onto those pushes and take
  a later window.
- No deadline.

## Phase 4b: the futures gap filler skips CME closures (NM)

**Why:** it says something false, and it emailed once through 3176627 (a new issue).

**What happened (read 12-28).**
- `futures_front_month` holds six rows for 2026-12-25, one per root, all `source = 'cron'` and
  decided 12-25 06:00 UTC. That is `backfill-futures-gaps`'s daily run. The 12-24 and 12-28 rows
  are `live`, decided by uw-stream at 17:00 the evening before.
- At the 12-27 17:00 reopen, `_decide_and_store` (`uw-stream/src/futures_front_month.py`) found
  that 12-25 incumbent with no volume rows and reported `front_month_stale_volume` at error, six
  times. Its comment assumes "uw-stream was down for it".

**Cause** (a verifier agent confirmed it on 12-28).
- `scanOpenMinutes` (`api/cron/backfill-futures-gaps.ts`) counts a minute as open when
  `isFuturesMarketOpen` (`src/utils/timezone.ts`) does. That function models the week and the
  daily 16:00 break; its comment says "CME holidays are NOT modeled here".
- The 12-25 06:00 UTC run's window ends at 12-25 00:00 UTC, so its last 60 minutes (12-24 17:00
  to 18:00 CT) counted as open and `cmeTradeDate` dated them 12-25. `fetchFrontMonthSchedule(root,
  dates, 'cron')` then decided a front month for that closed date. `ensureFrontMonth` refuses
  only future dates.
- **Two passes call `scanOpenMinutes`:** the OHLC gap pass and the short-bar pass (`const dates =
  scanOpenMinutes(startMs - MINUTE_MS, endMs).tradeDates`). The short-bar pass decides a front
  month every run, gap or not; its header says so. On 12-25 the rows' `decided_at` order (CL,
  ES, GC, NQ, RTY, ZN) matches the gap pass. Either pass would have written them.
- It's the only writer with `source = 'cron'`: the other inserts are `insertFrontMonthRows`
  (`'candles'`) and uw-stream (`'live'`). Scripts pass `'script'`.
- An earlier ruling already covers the shape: `2026-11-06-futures-session-front-month.md`, open
  question 7, writes no row for a weekend trade date because "a decision row for a date with no
  session would read as a stale incumbent on the next session". This extends that to CME
  closures.

**Constraint: NYSE's list is the wrong one here.** `MARKET_CLOSED_DATES` holds Thanksgiving
(11-26), but CME traded that morning: the 11-26 rows are `live`, decided from a real session.
CME closes fully on far fewer days: Christmas and New Year's Day, and Good Friday in most years.

**Change.**
- `scanOpenMinutes` treats a CME full-closure day as closed. One check there covers both passes:
  no gap minutes, no decision row, and no front-month volume refresh. That refresh costs 3 daily
  candle calls per root, 18 in all, the first time an undecided date shows up.
- How is the builder's call. Default: a short CME full-closure list beside the gap scan, with a
  comment saying why it isn't `MARKET_CLOSED_DATES`. The other choice is to write no decision for
  a trade date UW has no candles for.
- If the builder changes `isFuturesMarketOpen` itself, check its other callers first.
- uw-stream's report stays at error. Once closed dates get no row, a stale incumbent again means
  an outage. The six 12-25 rows stay (data repair is a non-goal): 12-28 and later have their own.

**Next case: Friday 01-01 at 00:00 CT.** The schedule is `0 6,12 * * 1-6`, so the Friday 06:00
UTC run sees 12-31 17:00–18:00 CT as trade date 2027-01-01 and writes six rows. (12-25 happened
on its Friday run the same way.) The 01-03 reopen would then raise NM again, as a regression
that emails nobody. **Ship by Thursday 12-31**, or accept one more NM event.

**Tests (TDD):**
- The 12-25 06:00 UTC run's window yields no 12-25 trade date, in either pass, and writes no
  decision.
- The 01-01 06:00 UTC run's window yields no 01-01 trade date.
- A weekday window still yields its date and decision.
- Thanksgiving-morning minutes still count.

**Files:** `api/cron/backfill-futures-gaps.ts` and its test, plus the list's home if it's new.
**Review:** Full. **Ships:** Vercel, by Thursday 12-31.

## Phase 5: nightly, NK on half days

**Why:** it says something false, and it emailed once through 6262727.
- `plausibility_warnings` (`nightly/src/tape_convert.py`) warns when a day lands fewer than
  `PLAUSIBLE_MIN_ROW_RATIO` (0.65) × the trailing median rows.
- 12-24's early close landed 7.0M rows against an 11.9M median. A comment in
  `nightly/src/constants.py` says half days run about 4–5M; 12-24 ran well above that.
- `nightly/README.md` ("Row and day checks") says the half days 11-27 and 12-24 "will trip the
  row-ratio warning", and calls that expected. NK's first event was 12-25, so whether 11-27
  tripped it is `unverified`.
- nightly has no early-close table: a search of `nightly/src` found only that comment.

**Change.**
- Add `EARLY_CLOSE_DATES` to `nightly/src/calendar_nyse.py` as a copy of
  `src/data/marketHours.ts`.
- Add a sync test like `uw-stream/tests/test_market_calendar.py`, which reads the TS file and
  fails when the copies differ.
- **On an early-close day, scale the row-ratio bar by session length** (owner, 12-28; open
  question 5): 0.65 × 210/390 ≈ 0.35 of the trailing median, about 4.2M rows against today's median.
  12-24's 7.0M would have passed, and a truncated half-day tape still warns: a 2M-row half day
  clears the 1M `MIN_TAPE_ROWS` floor but not this bar. Skipping the check, an earlier default,
  would let that tape land silently (review 2).
- Update the `constants.py` comment and the README passage to match.
- **CI:** add `src/data/marketHours.ts` to the `nightly` paths filter in
  `.github/workflows/ci.yml`. The `uw_stream` filter already lists it, for the same kind of sync
  test. The local gate runs no pytest (`gate-plan.mjs` puts `nightly/**` in the seal-only
  `python` area), so this filter is what runs the sync test. `ci.yml` is a guarded file, so its
  commit needs the gate's seal.

**Tests (TDD):** an early-close day at 50% of the median doesn't warn; one at 20% does; an
ordinary day below 0.65 still warns; the sync test fails when one copy changes.

**Files**, in two commits:
1. The calendar copy: `nightly/src/calendar_nyse.py`, `nightly/tests/test_calendar_nyse.py`,
   `.github/workflows/ci.yml`.
2. The check: `nightly/src/tape_convert.py`, `nightly/src/constants.py`,
   `nightly/tests/test_tape_convert.py`, `nightly/README.md`.

**Review:** Full.

**Ships:** nightly watch paths. Push after 15:00 and outside 07:15–12:30 UTC; the pre-push hook
enforces only the UTC window.

## Phase 6: four real problems

**6a. NE: two training days to rebuild.**
- build-features found no trusted 09:00–10:00 snapshot on 12-16 and 12-23, because the browser
  tab only began saving at 11:28 and 13:06. The alert worked as designed, and 3176627 emailed it
  as a new issue.
- The owner saved 10:00 snapshots from the backtest those evenings (triage). `training_features`
  still shows `feature_completeness = 0.00` for both days (read 12-28 at about 17:35; 12-22, for
  comparison, is 1.00).
- **Steps:**
  1. Read the snapshot rows `build-features` would pick for each day, and check them against
     its trusted-row filter. A reliable backtest save skips the saved-time tests,
     and a 10:00 slot passes (review 1). `?date=` has no dry run.
  2. If they pass, rebuild each day with `?date=`. The upsert is idempotent. Then hand-check one
     rebuilt row.
  3. If they don't pass, tell the owner the days stay out of training.
- Run the reads and the rebuild before 18:00, when Neon sleeps.

**6b. NJ: plot analysis retries once on bad JSON.**
- `analyzePlot` (`api/ml/analyze-plots.ts`) runs `JSON.parse` on the model's reply after
  `extractJson` strips the code fences. It failed twice (12-24 and 12-25, both hand runs) with no
  retry and no plot name on the event. A failed nightly run leaves a stale write-up, so it stays
  an error.
- **Change:**
  - Retry the call once on a parse error, but only if the time left in the function covers the
    failed call's duration plus a 60 s margin. The function has `maxDuration: 780`, each call
    runs with `max_tokens: 64000`, and the first plot runs alone.
  - Tag the plot name on the capture.
- **Tests (TDD):**
  - A bad reply then a good one succeeds.
  - Two bad replies capture once, with the plot name.
  - With too little time left, it captures without retrying.
- **Files:** `api/ml/analyze-plots.ts`, `api/__tests__/analyze-plots.test.ts`.
  **Review:** Full.

**6c. JN: find out first, then propose.**
- The 5,000 ms Take-It prefetch in `loadTakeitDetectContext` (`api/_lib/takeit-detect.ts`,
  `withDeadline(..., 'Take-It prefetch')`) misses its deadline on detect-lottery-fires' 08:25
  run. That run is about the first tick of the day, against a cold win-rate cache.
- It happened on 12-21, 22, 23, 24 and 28. The 11-15 win-rate day cache (`0c75242a0`,
  `a358c517e`, `1814a7e3d`) held for five weeks before that, and no commit explains the return.
- It's a warning that emails nobody, so it would stay quiet even if fires lose their score.
- **Read-only questions:**
  1. Does the 08:25 run write fires, and do any end with `takeit_prob` NULL?
  2. What changed on 12-21: the cache, the table size, or the run timing?
- Then propose a fix. Any change to `takeit-detect.ts` is an owner read (`takeit-*` under
  `api/_lib/`).

**6d. 5C: the sequential reads behind it.** 5C stays open whatever happens here, because several
crons feed it.
- **evaluate-round-trip (read-only, then propose).** It accounts for 106 of 5C's events and was
  never examined. It also runs out of its `RUN_BUDGET_MS` (20 s) budget and defers work, which
  is JD. Read whether its sequential reads can run together, and whether that would cut the
  deferrals.
- **The opening-flow evaluator (owner's call, open question 9).** A verifier confirmed:
  - Its reads are independent. For each of `SPY` and `QQQ`, the slice-2 read doesn't use the
    slice-1 rows, and nothing writes between them, so that's up to four reads in sequence after
    09:35 ET.
  - It serves `GET /api/opening-flow-signal`, the `capture-opening-flow-signal` cron and
    `scripts/backfill-opening-flow-signal.ts`.
  - It computes the V4 signal, including the contract and its `entryPrice`. That makes any change
    an **owner read** (trade math; a refactor counts).
  - **With `Promise.all`,** completed windows give the same result. During slice 2 a live read
    issues its slice-2 query a little earlier, so it can miss a late print that the next poll
    picks up.
  - **As one query,** it would need `now` as the upper bound during slice 1, and the tests' call
    counts would change.
  - The gain: the GET flagged 9 times in 90 days, the last on 12-14. Default: leave it.
- **Files, if the owner says yes:** `api/_lib/opening-flow-evaluator.ts` and its test.
  **Review:** Full, plus the owner read.

## Phase 7: three alerts found on 12-29 (owner decisions 12-29, 16:25 CT)

Tonight's nightly run (07:22 UTC 12-29) raised two new errors, and two read-only investigations
also found that Neon has not slept since 12-17. A verifier checked the refit and Neon claims. The
owner picked the recommended option for each.

**7a. NP, `nightly refit rejected`: quiet the expected refit outcomes.**
- **What happened:** the shadow `refit-2026-12-04` failed only `rho_below_active` (candidate
  ρ −0.13729 against live −0.13498 over 23,452 eval rows, a tie). The live model is still
  `seed-2026-06-17`, and nothing live changed. This was the first rejection; the step ran on all
  21 scheduled nights in December.
- **What comes next without a fix:** about 18 nights of `nightly refit candidate rejected`, one
  per new session until the training window holds enough sessions. Those are creation
  rejections for `too_few_train_rows`, then `too_few_train_sessions` (`check_creation` in
  `ml/src/lottery_refit_gates.py`).
  - Training reads only rows from `NEW_RULE_FROM = "2026-12-11"` on (`ml/src/lottery_scoring.py`),
    which gives 12 sessions through 12-29.
  - `MIN_TRAIN_SESSIONS = 30` is reached with the 01-26 session, on the 01-27 UTC run.
  - Tonight's run has no shadow left, so it goes through `_build_candidate`. Only the thin-data
    change below stops tonight's email.
  - `report_refit` (`nightly/src/monitoring.py`) groups a creation rejection by its first
    reason, so its docstring and the README say a thin-data streak mails once per new reason
    (accepted by the owner on 2026-11-06).
  - That is wrong. The 12-hour auto-resolve lets each night's event regress the issue, and alert
    rule 6262727 mails on regression. Issue N5 mailed on 4 of 4 nights.
- **Owner decision (12-29), "quiet the expected ones":** it replaces the 11-06 acceptance for
  the two cases below.
  1. **Young, complete data builds nothing (7a-1, Task 12a, tonight).** After `fetch_frame`,
     `_build_candidate` (`nightly/src/refit_step.py`) stops before it trains when both hold:
     - the frame's distinct sessions are fewer than `MIN_TRAIN_SESSIONS`;
     - they are exactly the set of trading days from `max(window_start + 1 day, NEW_RULE_FROM)`
       through `trained_through`, both ends included. That is the range `fetch_frame` reads
       (`date > window_start`, `date >= NEW_RULE_FROM`), so every session since the rule
       began has rows. Tonight that is 12 sessions, 12-11 through 12-29.

     It then writes no candidate row and sends no Sentry event. It counts the night under a new
     count key and logs one line.

     Anything else takes today's path:
     - thin data with a missing session, and 30 or more sessions with too few rows, still end in
       a creation rejection that raises;
     - zero rows still fails the step: `train_weights` raises `ValueError` before
       `check_creation`, and `run_steps` captures it.

     Those can mean a broken input, such as enrich no longer filling `realized_*`.
     (Settled by the author from the review: the owner chose to quiet the *expected* ones.)
     - One consequence: a single missing session, such as a detect outage on 01-08, leaves every
       later young window incomplete. Then `candidate rejected` mails nightly until the window
       reaches 30 sessions (the 01-27 run), about 12 nights for one past gap.
  2. **A shadow that only loses to live by a near-tie sends no Sentry event (7a-2, Task 12b).** At
     the shadow verdict, a rejection whose reasons are exactly `("rho_below_active",)` and whose
     `rho_active - rho_candidate <= 0.01` (`ShadowVerdict` in `ml/src/lottery_refit_gates.py`) is
     recorded as today (the row's status and report, the research report), but no Sentry event
     is sent.
     - **As built (2026-12-29):** the reject path writes no research report. `_DECIDE_SQL`
       (`nightly/src/weights_store.py`) sets only `status`, `decided_at` and `gate_report`, and a
       near-tie writes exactly those, plus one info log line with both ρ values.
     - **Owner decision (12-29, after the second review): near-ties only.** A clear loss, such as
       −0.30 against −0.10, still raises the error. 0.01 is about 1.5 standard errors of ρ at
       the 12-29 verdict's 23,452 rows; that verdict's gap was 0.0023.
     - The 0.01 is written inline at the one place it is read, as the other floors are.
     - Any other reason, alone or alongside it, still raises the error: `too_few_eval_rows`,
       `rho_undefined`, and every `*_out_of_band`.
     - `check_creation` has no rho gate, so creation is unaffected.
     - The case can't come up before a new shadow has 10 judged sessions (about mid-February),
       so it doesn't ship tonight.
     - `promoted`, `passed`, `off_version` and `deferred` are unchanged.
- **Also fixed (Task 12b, no decision needed):**
  - The Python SDK keeps only 10 keys in `extra`: `MAX_DATABAG_BREADTH = 10` in
    `sentry_sdk/serializer.py`, the same in 2.73.0 and 2.78.0. `_is_databag` covers `extra` but
    not `contexts`.
  - Tonight's event lost `reasons`, `feed_tier2_after`, `ticker_weights_changed` and
    `flipped_signs`.
  - `report_step` also puts the step's `counts` in `extra`, where refit's 14 count names (15 after
    12a) are cut too.
  - Every key a refit event or a refit step event sends must reach Sentry.
- **Docs (Task 12a):** correct the text that becomes false.
  - `report_refit`'s and `report_step`'s docstrings say these mail "once … until resolved". In
    fact a nightly streak mails every night (12-hour auto-resolve, then rule 6262727 on the
    regression).
  - `refit_step`'s module docstring says every rejection gets a notice, and it lists the no-op
    checks without the new skip.
  - The README's counts table needs the new key.
  - 12b corrects the same docstring again for the quiet shadow rejection.
- `ml/src/lottery_refit_gates.py` and `ml/src/lottery_scoring.py` don't change: they are trade
  math (owner reads). 12a only imports their constants.
- **Files:** `nightly/src/refit_step.py`, `nightly/src/monitoring.py`, `nightly/README.md` and
  their tests. **Push:** 12a is a nightly watch path. It must push after 15:00 CT and by
  00:45 CT, so Railway's image build and redeploy finish before tonight's 01:15 CT run. The
  pre-push hook checks only the UTC window, so it would let a later push through. 12b follows in
  any nightly window. **Review:** Full.

**7b. Neon has not suspended since 12-17 16:52 CT: the sidecar's `/health` stops touching Neon.**
- **What happened:** `/health` (`sidecar/src/health.py`) runs a `SELECT 1` through `db.py` on
  a fresh connection. Something has called it every 30 s around the clock since the sidecar
  redeploy at 12-17 16:51 CT (a `sentry-sdk` bump).
  - Neon's 300 s suspend timeout is never reached, so the overnight sleep (live since 12-09) has
    stopped.
  - Nights cost 79–93k CU-s against 33–36k, and weekend days 182k against 66k: about $60 a
    month.
  - The caller is unproven. `sidecar/README.md` (its health-check section) says Railway uses
    `healthcheckPath`, that the Dockerfile `HEALTHCHECK` matters only for a local `docker run`,
    and that Railway's Liveness Checks would run the Neon probe continuously and keep Neon awake.
    Those Liveness Checks are the likely caller.
  - The public `api/health.ts` also queries Neon. An outside monitor pinging it would keep Neon
    awake too. The "Verify after" step catches that.
- **Owner decision (12-29):** drop the probe in code.
  - The sidecar reads nothing from Neon (`db.py`'s docstring: "Neon serves no route here"), so
    `/health` stops connecting to it, whatever polls it.
  - **13a (code):** remove the `/health` probe and the startup probe in `main.py`, and delete
    `db.py` and its tests.
    - Also drop `Settings.database_url` (`sidecar/src/config.py`) and `main.py`'s
      `required = ["DATABASE_URL"]` boot check, with `tests/test_main.py`'s assertion. Then the
      owner's later removal of the Railway variable can't make the sidecar exit at boot.
    - Before removing anything, find every reader of `/health`'s response fields (`api/`,
      `src/`, `uw-stream/`, `scripts/`, `nightly/`, `.github/`, `e2e/`) and keep the fields they
      read.
  - **13b (orphaned dependencies):** `psycopg2` in `requirements.in` and `requirements.txt` (per
    the README's compile steps), `libpq` in `sidecar/Dockerfile`, the `libpq-dev` step in
    `.github/workflows/ci.yml`'s sidecar job, and `sidecar/.env.example`'s `DATABASE_URL` line.
  - **The no-database test guard stays.** `sidecar/conftest.py` and
    `tests/test_no_database_guard.py` are an owner rule (CLAUDE.md, Testing). Only the guard's
    self-test and docstring change, because they import `db`.
  - **Owner follow-ups:**
    - remove `DATABASE_URL` from the sidecar's Railway variables;
    - look at the sidecar's Liveness Checks toggle in Railway.
- **Also update** the text that would still describe the sidecar's `DATABASE_URL` or its
  database check:
  - `sidecar/README.md`, its health-check section;
  - `CLAUDE.md`'s architecture line ("psycopg2, health check only");
  - `docs/ARCHITECTURE.md`, `docs/LOCAL_DEV.md` and `docs/ONBOARDING.md`;
  - the commented-out sidecar service in `docker-compose.dev.yml`;
  - `sidecar/conftest.py`'s line "Both packages are in requirements.txt", which 13b makes false.
- **Note:** the Dockerfile's `HEALTHCHECK --interval=30s` matches the observed 30 s cadence
  exactly, so the README's claim that Railway ignores it may be wrong. 13a works whoever the
  caller is.
- **13b's image check:** removing the build packages from the Dockerfile relies on every pin in
  `requirements.txt` having a Linux wheel for Python 3.12. Check it before the push, with
  `docker build` or `pip download --only-binary=:all:` for that platform. A failed Railway build
  would leave the old sidecar running, Neon probe included.
- **Verify after:** on the first night after the deploy, `suspend_compute` operations show up
  again in Neon's operation list. Check with consumption and operations only, never with SQL at
  night.
- **Files:**
  - 13a: `sidecar/src/health.py`, `main.py`, `config.py`, `db.py` (deleted), the tests
    (`test_main.py`, the db tests, `test_no_database_guard.py`), `sidecar/conftest.py`,
    `sidecar/README.md` and `CLAUDE.md`.
  - 13b: the dependency files above.
- **Push:** after 15:00 CT (a redeploy briefly pauses Take-It scoring), 13a and 13b together.
  **Review:** Full.

**7c. NN, Interval B/A live health: a 5-row floor on the value check.**
- **What happened:** on 12-28, 2 of 34 matched rows differed from the tape in value. That is
  5.9%, over the 5% bar, which applies once at least 20 rows match.
  - Since 10-29, 28 of 5,177 rows have differed (0.54%), never more than 4 on a day.
  - The likely cause is prints in the same millisecond ordered differently on the socket and the
    tape (unverified). The rebuild spec already accepts that.
  - The stored values are the live ones, which the app showed.
- **Owner decision (12-29):** `_health_phrase` (`nightly/src/interval_ba_step.py`) flags value
  mismatches only when at least 5 rows differ and the share is over the bar, like the floors on
  its other two clauses. Those floors are inline literals in `_health_phrase`, so the 5 is
  written the same way. The alert also names the differing rows (ids) and fields, so the next
  one can be checked without a tape replay.
  - **As built (2026-12-29):** the row id is `(option_chain, bucket_start)`, the key the replay
    day file and the live table's `ON CONFLICT` share, not `interval_ba_alerts.id`, which would
    find only the live side.
  - **Where the rows come from:** `_plan_day` (`nightly/src/interval_ba_replay.py`) sums the
    mismatches and throws the rows away. `DayPlan` carries only the count.
    - The new field must stay out of `to_json`, `from_json`, the plan's sha and equality.
      - Put it in `_PLAN_COUNTS`'s exclusion set.
      - Declare it `field(default=(), compare=False)`. Then `DayPlan.from_json(stored) == plan`
        in `test_interval_ba_heal.py` (`test_dayplan_json_round_trips`,
        `test_acknowledged_stale_replay_row_is_kept_and_counted`) still holds when the fresh
        plan has mismatches.
    - That keeps `scripts/interval_ba_tape.py` reading stored plan files, and the `DayPlan(...)`
      helper in `nightly/tests/test_interval_ba_step.py` working.
  - **Where they go:** the day's `contexts` entry, which `_report_health` already uses because the
    SDK doesn't trim contexts. Ids and field names only, never the UW values.
    - Sentry's server may still cut a large context (unverified, likely about 8 KB).
    - So list at most 50 rows, and give the total count beside them. A day with 50 or more
      differing rows is a rule change, not noise, and the count says so.
- **Files:** `nightly/src/interval_ba_step.py`, `nightly/src/interval_ba_replay.py`,
  `nightly/README.md`, `nightly/tests/test_interval_ba_step.py` and the replay's tests (and
  `scripts/test_interval_ba_tape.py` if its helpers need the default). **Push:** a nightly watch
  path (after 15:00 CT, outside 01:15–06:30 CT). **Review:** Full.

## Owner decisions this spec does not make

- **CK, `lottery_ticker_stats stale`** (true, emails nobody).
  - The live ticker list has been frozen since about 06-17. `refit-lottery-ticker-stats` runs
    in shadow (`PROMOTE_TO_LIVE = false`).
  - Switching it on is Phase 3 of `2026-12-09-lottery-exit-fix-design.md`. That spec says Phase
    3 "is asked again before it runs", because Phase 1 found hiding tickers didn't help.
  - If Phase 3 ships, CK stops by itself. If the owner keeps the list frozen for good, remove the
    staleness check from `refresh-vix1d`: an alert nobody will act on only adds clutter.
- **N6, `GATE_DEEP_NEG` drift** (true, info level, emails nobody).
  - `checkGateDeepNegDrift` (`api/cron/capture-regime-0dte.ts`) compares the constant (−1.5e10,
    `api/_lib/regime-0dte.ts`) with the 12th percentile of the last 30 open-minute GEX values.
    That percentile is now about −5.9e9, so "lean_down" days run about 3% of days against the
    intended 12% (triage).
  - **Options:**
    - A: recalibrate the constant. That's trade math and needs its own study.
    - B: make the drift check weekly.
    - C: leave it as is.
  - Default: C.
- **Phase 2 of the cron monitor trim** (its own spec). It deletes 73 of 83 billed monitors,
  about $56 a month, and among them the monitors behind MT (5 December emails) and MC (1).

## Not doing

- **Warning level for vendor blips** (MP, C0, N1, JV; D5's code is retired), an earlier draft's
  Phase 3.
  - **It saves almost no email.** In December only N1 emailed, once, as a new issue; 3176627
    doesn't fire on a regression.
  - **Review 1 found its premise wrong:**
    - `uwFetch` doesn't retry on its own.
    - `api/iv-term-structure.ts`, `api/_lib/darkpool.ts`, `api/_lib/max-pain.ts` and
      `api/_lib/analyze-context-fetchers.ts` call it with no `withRetry`.
    - A `partial` run files no cron_health event (`cron-instrumentation.ts`: "'partial' and
      'skipped' are not failures and file nothing").
  - So a warning could hide a lasting UW outage.
- **KJ:** a true report (one settled bar missing on 12-16), five events, no email.
- **KP:** socket closes at subscribe; four events, no email in December.
- **N9:** one email per research-derive version bump.
  - Waiting three nights would need new per-step state, which research-derive doesn't keep
    (refit keeps its count on the shadow record).
  - `report_step` also serves `tracking dates dropped`, which must mail on its first night.
- **Warnings that email nobody and fire a few times a month:**
  - **H8:** `checkService` in `api/health.ts`, one event per Schwab lapse.
    `schwab-reauth-reminder` pushes to the phone.
  - **HA:** FRED 5xx in `market-events.ts`, 4 in December.
  - **HH:** the Upstash fail-open captures in `uw-rate-limit.ts` and `uw-concurrency.ts`. They
    have fired 3 times since 09-30, and their comment says they exist to fold one Upstash outage
    into a single issue.
  - **JD:** `evaluate-round-trip`'s budget deferral. Corrected 12-31 (Task 11): December's worst was 190 minutes (12-10 11:40 CT), and none after 12-16. The 10-29 and 11-06 events reached 1,440, when 1,174 (10-28) and 497 (11-05) lottery alerts aged out; those were backfilled 12-30 (`a8e246a40`).
  - **JP:** a candle-fetch failure leaving the research-only `range_pos` null.
  - **ND:** a 1.5 s shutdown-step overrun on two redeploys.
  - **N2 and ME:** BotID's script failing inside bot traffic.
  - **MQ:** retries exhausted on a UW 429, quiet since 12-08.
  - **N0:** hand `?date=` rebuilds with no trusted snapshot, expected.
- **JQ stays.**
  - `repairNullFlow` fills in the missing flow after the close but leaves Take-It values as they
    were. Its header says, for lottery rows, that Take-It "are left as they were".
  - JQ marks the alerts whose inputs lacked flow. `unverified`: whether silent-boom Take-It reads
    flow features.
- **KH:** a Schwab token-refresh 403 page, 3 events on 12-15, no email. The code is `schwab.ts`
  (owner read: login and tokens), and a lasting Schwab failure still pages through MG.
- **NF:** one sidecar 502 burst on 12-18. It's a warning, and it emailed once as a new issue.
- **N3:** the only prompt that a shadow refit passed and is waiting on the owner. Keep it.
- **N8:** a re-land after UW moved its storage; about none a month, by design.
- **4D:** its later events are the deliberate per-expiry Schwab calls; the detector stays on
  (2b).
- **The 12-hour auto-resolve:** the owner's 11-24 decision (see "Settled").
- **The ~2,790 dropped error events, 11-28 to 12-14** (`client_discard`, `network_error`). They
  almost stopped after 12-14 (21 on 12-16, 6 on 12-23); the cause is unknown. Revisit if they
  return.

## Where every December issue lands

Each issue appears once.

| Where | Issues |
| --- | --- |
| Fixed before this spec | N5 (`b0b95fd27`), 8Y (`a97895baa`), NG (`49fc25b98`, `a5f497a3b`), HV (`6fe2eabb0`); MT, NB and JJ probably by `78d209e0b` (see below) |
| Retired code | D5 (`fetch-strike-trade-volume` removed 12-16, `1ec67b32f`) |
| Phase 1 | F7, F8 |
| Phase 2a | MG (its 12-09 part was fixed by `f5104684a` and `530d42e65`), NH |
| Phase 3 | N4 |
| Phase 4 | D6 |
| Phase 4b | NM |
| Phase 5 | NK |
| Phase 6 | NE, NJ, JN, 5C (6d) |
| Owner decision | CK, N6, MC (via the trim) |
| Not doing | MP, C0, N1, JV, KJ, KP, N9, H8, HA, HH, JD, JP, ND, N2, ME, MQ, N0, JQ, KH, NF, N3, N8, 4D |
| Done | N7, NA, NC (hand-sent tests) |

**Why `78d209e0b` probably fixed MT, NB and JJ:** they fired because `enrich-lottery-outcomes`
found holes in `ws_option_trades` after an entry. That commit makes uw-stream hold its batches
through a Neon outage instead of losing them. It landed 12-21 17:42, two minutes after the last
event, and none has fired since. The causal link is `unverified`.

## Data dependencies

- No migration, no new table and no env var.
- Sentry: one rule filter (2a). No detector setting changes.
- Redis: one new marker kind in Phase 3, through the existing `alertOncePerSession` keys.
- Neon: reads, then up to two `?date=` rebuilds, in 6a. Phase 4b writes fewer decision rows.
- A CME full-closure list in Phase 4b (default), separate from NYSE's `MARKET_CLOSED_DATES`.

## Thresholds and constants

- N4: one capture per symbol per session; the marker lives 2 days, like the other live kinds.
- D6:
  - The storm threshold stays at 45 reconnects an hour, counted only since the feed window
    opened.
  - The feed is expected during the Globex session of trade date `(now + 7 h).date()`, from
    17:00 on `D − 1` to 16:00 on `D` (12:15 on an early-close `D`), for a weekday `D` not in
    `MARKET_CLOSED_DATES`.
- NK: on an `EARLY_CLOSE_DATES` day the row-ratio bar is 0.65 × 210/390 ≈ 0.35 of the trailing
  median.
- NJ: at most one retry, only with the failed call's duration plus 60 s still left.

## Open questions (default picks)

1. **2a:** exclude cron monitor failures as well as cron_health events (default), or cron_health
   only, which keeps MG's spike emails.
2. **2b, the Consecutive HTTP detector. Decided by the owner, 12-28: keep it on.** The other
   choices were raising its time-saved threshold or turning it off.
3. **4b, how to know CME is closed:** a short CME full-closure list (default), or no decision for
   a trade date UW has no candles for.
4. **D6 window:** Globex sessions (default), or the options trade window only. The second would
   also silence storms during overnight futures hours.
5. **NK. Decided by the owner, 12-28: scale the ratio by session length on early-close days.**
   The other choice was skipping the check, which would let a truncated half-day tape land
   silently.
6. **N6:** leave it (default), recalibrate (a study), or check weekly.
7. **NJ:** a bounded single retry (default), or switch the call to structured output.
8. **Order:** Phase 4b first, because it must ship by Thursday 12-31 to keep 01-01's phantom rows
   out. Then 1, 2a and 3, which together remove 40 of December's roughly 70 emails. Then 4
   (after the tier2b pushes), 5 and 6.
9. **6d, the opening-flow evaluator:** leave it (default), or run its reads together (an owner
   read, for a path the detector flagged 9 times in 90 days).

## Review tiers and owner reads

- Phases 1, 3, 4, 4b, 5, 6b and 6d: Full.
- Phase 2a: no code, but the rule change needs the owner's OK.
- Phase 6a: a data rebuild. Check the picked snapshot first, and one rebuilt row after.
- Phase 6c, and any later change to `takeit-detect.ts`: owner read.
- Phase 6d: any change to `opening-flow-evaluator.ts` is an owner read, since it computes the V4
  signal's contract and entry price. The evaluate-round-trip part is read-only.
- No other phase touches an owner-read path. Phase 3 edits `fetch-spx-candles-1m.ts` only at its
  Sentry call; stored candles don't change.
