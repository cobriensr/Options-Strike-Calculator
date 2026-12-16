# Strike IV: alert when a cash-index ticker keeps failing

**Status:** draft, 2026-12-15. Owner asked for it on 2026-12-15 ("yeah lets do that").

**Goal:** email the owner the same day when SPXW, NDXP or RUTW fails in `fetch-strike-iv` three runs in a row.

## Why

- From 11-10 to 12-08, on at least 10 weekdays, SPXW and/or NDXP chain calls failed with Schwab's `502 "Body buffer overflow"`. The 11:00 ET sample in `strike_iv_snapshots` (checked 2026-12-15) shows:
  - NDXP storing nothing on 11-10, 11-16, 11-17, 11-23, 11-24, 11-30, 12-01, 12-02, 12-07 and 12-08;
  - SPXW storing nothing on 11-23, 11-30 and 12-01.

  Nobody noticed for weeks.
- As far as we know, Schwab's `/chains` returns only the current chain, so the lost days can't be refilled. That makes a same-day alert the only protection.
- The cron's own Sentry messages (`Schwab chain fetch failed`, `chain has no usable spot`) fire only when the run's status is `error`, meaning every attempted ticker failed. See the `schwabErrors` and `badSpots` blocks at the end of the handler in `api/cron/fetch-strike-iv.ts`.
- With 2 of 17 tickers failing, the run is `partial` (`deriveCronStatus` in `api/_lib/cron-instrumentation.ts`). The wrapper files nothing for `partial` (the `'partial' and 'skipped' are not failures` comment in `withCronInstrumentation`).
- The commit "Fetch each kept expiry on its own for the cash-index chains" and its fix round, on branch `fix/strike-iv-429-retry`, remove that cause. They leave the next silent gap just as silent.

## Design

### 1. A per-part, per-day failure streak in `api/_lib/cron-state.ts`

- New export `endCronPart(job: string, part: string, day: string, outcome: 'ok' | 'failed'): Promise<number | null>`. `day` is the run's trading date, `YYYY-MM-DD`.
- Key `cron:part-streak:<job>:<part>:<day>`, kept `PART_STREAK_TTL_S` = 2 days: long enough to outlive its trading day, short enough that the keys don't pile up.
- **Why the date is in the key.** A streak that ran across days would alert only once in an outage lasting several days. Example: SPXW fails all of Monday, so the streak reaches about 400. On Tuesday the first failure makes it 401, which never equals 3, so Tuesday files nothing. That is the 11-16 to 12-08 pattern. A per-day key starts every trading day at 0. So:
  - each bad day's first 3 failures alert;
  - a streak of 2 left at Friday's close can't turn Monday's first failure into an alert.
- `'failed'`: `INCR` then `EXPIRE`, in one pipeline and one attempt, like `endFailedRun`. It resolves the new streak, or `null` if the attempt errors. `INCR` is never retried.
- `'ok'`: `DEL`, retried up to `STATE_ATTEMPTS`. It always resolves `null`.
- Outside production (`inProduction()`) it does nothing and resolves `null`, like the other writers.
- A failed write is reported the way `endCronRun`'s is (`reportStateFailure`), with a new `StateOp`, `'part'`. Like every writer here, it always resolves and never throws.
- The module doc gains the key and its life (R6):
  - **renew:** every failed run `INCR`s and resets the TTL. A new trading day starts a new key.
  - **fail:** a failed `INCR` gives an unknown streak, and the caller alerts (the loud side). A failed `DEL` leaves the day's streak in place:
    - below the threshold, the next failure alerts early;
    - at or above it, later failures that day climb past the threshold and stay quiet. That day's issue has already emailed, so nothing is lost.
  - **expire:** `PART_STREAK_TTL_S` after the day's last failure.

### 2. Counting index-ticker outcomes in `api/cron/fetch-strike-iv.ts`

- **Only during regular hours.** The counting runs only while `isPastCashOpen()` (`api/_lib/cron-helpers.ts`) is true: from 09:30 ET to the close, which is 13:00 ET on a half day, and never on a holiday. The cron's own gate, `isMarketHours`, also runs from 09:25 ET and until 5 minutes after the close. In those edge minutes quotes can be zero and a spot can be missing, and the 0DTE has expired after the close. A run in those minutes makes no call, so the streak is unchanged.
- `TickerResult` gains `noContractExpiries?: string[]`: the expiries whose leg came back with no contracts (the fix round's `no_contracts` leg outcome). Only cash-index tickers set it.
- **Today's expiry is expected every trading day.** SPX, NDX and RUT list a same-day expiry every trading day. Checked 2026-12-15 against `strike_iv_snapshots` at 11:00 ET on every weekday from 11-10 to 12-15. SPXW, NDXP and RUTW each stored rows for that day's expiry on every day they stored anything.
  - So a today leg with no contracts during regular hours means data didn't come back.
  - The header comment "NDXP in particular may legitimately have no 0DTE listed on some sessions" is stale, and this task corrects it.
  - A Friday leg with no contracts can be legitimate and doesn't count. As built: since "fix(strike-iv): Ask for the trading day before a holiday Friday" (2026-12-15), `buildExpirySet` asks for the trading day before a holiday Friday (12-24 for 12-25, 12-31 for 01-01), so this now covers only a Friday in a year `MARKET_CLOSED_DATES` doesn't list yet.
- After `mapWithConcurrency`, for each result whose ticker is SPXW, NDXP or RUTW (`isCashIndexWeekly`), call `endCronPart('fetch-strike-iv', ticker, today, …)`:

| Ticker result, during regular hours | Outcome |
| --- | --- |
| `schwab_error`, `bad_spot`, `exception` or `leg_time_budget`, including a ticker that stored rows from its other legs | `'failed'` |
| `empty_chain` of any kind. Either every leg had no contracts, or contracts came back and the filters dropped every strike. During regular hours both mean no IV landed, and the second is how a Schwab payload change would show up (for example, symbols that stop matching `matchesRoot`). | `'failed'` |
| rows stored, but `noContractExpiries` includes `today` | `'failed'` |
| rows stored, no failed leg, and today's expiry present | `'ok'` |
| `schwab_logged_out` | no call, so the streak is unchanged |
| any result outside regular hours | no call, so the streak is unchanged |

- **A today leg whose strikes all fall to the filters counts as present.** Near the close, far 0DTE strikes can lose their bids, so counting it would email for nothing. A Schwab payload change empties every leg, which row 2 catches (author's call, 2026-12-15).
- The calls run together. Each has its own `.catch(() => null)`, so one rejected call can't discard the others' results. A rejected `'failed'` call counts as an unknown streak.
- They are awaited before the handler returns. That adds up to 3 calls per run. In the worst case, an `'ok'` `DEL` retries up to `STATE_ATTEMPTS`, and a failed write adds `reportStateFailure`'s 2 s flush. `limiterRedis` gives each Upstash call 1.5 s (`AbortSignal.timeout` in `api/_lib/redis.ts`), so the worst `'ok'` `DEL` is 3 × 1.5 s + 2 × 0.25 s + the 2 s flush, about 7 s. The calls run together, so a run costs at most about 279 + 7 = 286 s, still under the 295 s alarm.
- They happen after the all-logged-out early return. When that return fires, every result is `schwab_logged_out`, so there is nothing to count.
- **How often it should fire.** Measured over the 5 normal trading days 12-09 to 12-15, from 09:30 to 16:00 ET in `strike_iv_snapshots`:
  - each index ticker missed 5 to 16 single minutes a day;
  - none missed more than 2 in a row;
  - at a threshold of 3, the old single-call fetch would never have alerted.

  The per-expiry fetch makes 4 calls per index ticker instead of 1, with the 429 retry on each. So the first week after deploy is the real test: count the `index-ticker-failed` events.

### 3. The alert

- It fires only for a `'failed'` call, when the streak it returns equals `cronAlertThreshold('fetch-strike-iv')` or is `null`. An `'ok'` call never alerts, although it also resolves `null`.
  - The threshold is 3 for an every-minute job (`FREQUENT_JOB_THRESHOLD` in `api/_lib/cron-jobs.ts`), the same count the job's own incidents use. A failure that clears on the next minute's run stays quiet.
  - `null` is the loud side, as `alertFor` in `cron-instrumentation.ts` treats an unknown streak.
- `Sentry.captureMessage(title, …)`, where the title is:
  - `fetch-strike-iv: <ticker> failed <n> runs in a row` when `rowsInserted` is 0;
  - `fetch-strike-iv: <ticker> partly failed <n> runs in a row (some expiries stored)` when rows were stored. If today's expiry is the one missing, add `, today's expiry missing`. This is the author's call: the owner asked to hear whenever one of these tickers fails, and a missing expiry is a gap too;
  - `fetch-strike-iv: <ticker> failing (failure count unavailable)` when the streak is `null`.
- The capture carries:
  - `level: 'error'`;
  - `fingerprint: ['fetch-strike-iv', 'index-ticker-failed', ticker, today]`, where `today` is the run's trading date (the handler's `today`);
  - `tags: { 'cron.anomaly': 'index-ticker-failed', 'strike_iv.ticker': ticker, 'strike_iv.reason': reason }`. `reason` is the ticker result's own reason (`schwab_error`, `empty_chain` and so on). When the result stored rows and only today's leg had no contracts, the result carries no failure reason, so the tag is `today_expiry_missing`;
  - `extra: { streak, code, failedExpiries, rowsInserted }`.
- **How it reaches the owner.** Rule 3176627, "Send a notification for high priority issues", emails on a new or escalating high-priority issue. Its action filter skips events tagged `component: cron_health` (read 2026-12-15). This event carries no `component` tag, so it passes.
- **Why a new error-level issue is high priority.** Checked 2026-12-15 over 90 days of handled `level:error` issues in this project. Message issues created at error level opened as high priority, for example:
  - "GEXBot EOD reports lost…" (KW);
  - "GEXBot EOD capture had failures" (MV);
  - "fetch-market-internals: settled series unusable" (KJ);
  - the 12-11 test of the index-candle outage alert (N7).

  The one error-level message issue that isn't high, "uw-stream reconnect storm" (D6), was first filed while it was a warning, and an issue keeps the priority it opened with. Every issue here is new on its day, so each opens at error and therefore high.
- **Once per ticker per bad day.** Because the date is in the fingerprint, a ticker's first incident each trading day opens a new issue and sends one email. Later incidents that day add events to that issue without emailing. One issue per ticker for all time would email only once, until someone resolved it, and would then hide the next day's outage.
- **The Sentry flush.** The wrapper's end task (`runEndTask` in `cron-instrumentation.ts`) flushes Sentry on every authenticated end path, a `partial` return included.

### Not in scope

- Alerting on the 14 stock and ETF tickers.
- Changing what the wrapper files for `partial` runs.
- The Phase 2 `cron_health` rule of `2026-12-12-cron-monitor-trim.md`. This alert is separate from it and doesn't need it.

## Files (one phase, one commit)

- `api/_lib/cron-state.ts`: `endCronPart`, its key, `PART_STREAK_TTL_S`, `StateOp` `'part'`, and the module doc.
- `api/__tests__/cron-state.test.ts`:
  - `'failed'` resolves the `INCR` reply;
  - the `EXPIRE` carries `PART_STREAK_TTL_S`;
  - the key carries the day, so two days use two keys;
  - `'ok'` deletes the key;
  - a failed `'ok'` `DEL` is retried `STATE_ATTEMPTS` times, then reported;
  - an `INCR` reply that isn't a count resolves `null`;
  - outside production it resolves `null` and writes nothing;
  - a pipeline error resolves `null` and reports the state failure.
- `api/cron/fetch-strike-iv.ts`:
  - `noContractExpiries`, the regular-hours gate, the outcome table and the alert;
  - correct the stale NDXP 0DTE header comment.
- `api/__tests__/cron-fetch-strike-iv.test.ts`.
  - **Mocking.** Mock `../_lib/cron-state.js` partly, through `importOriginal`, replacing only `endCronPart`. The wrapper imports `startCronRun`, `endCronRun` and `countCronFailure` from the same module (R3).
  - **The mock's default.** `endCronPart` resolves `1` by default: a first failure, which never alerts. The file's quiet NDXP and RUTW fixtures are strike-less chains (`QUIET_CHAINS`, `quietExpansionChains`), so every existing test now makes `'failed'` calls. A default of `null` would make those tests file the "count unavailable" alert, and break their `captureMessage`-not-called assertions.
  - **The clock.** The tests that exercise the table set the clock inside regular hours, and one test sets it in the 09:25–09:29 ET pre-open (no calls).
  - Tests:
  - one call per index ticker, with `today` and the right outcome, for each row of the table, including:
    - an `empty_chain` with every leg having no contracts gives `'failed'`;
    - a filtered-out `empty_chain` gives `'failed'`;
    - rows stored with today's expiry missing gives `'failed'`;
    - rows stored with only a Friday expiry missing gives `'ok'`;
  - no call before 09:30 ET or after the close;
  - no call for a logged-out ticker;
  - no call for SPY;
  - the alert fires at streak 3, with fingerprint, level, tags and title asserted by name;
  - the "partly failed" title when rows were stored;
  - the "today's expiry missing" title suffix and the `today_expiry_missing` reason tag when rows were stored but today's leg had no contracts;
  - no alert at streak 2 or 4;
  - a `'failed'` call resolving `null` alerts, with the "count unavailable" title;
  - an `'ok'` call resolving `null` files nothing;
  - one rejected `endCronPart` doesn't change the run's status or response, and another ticker at streak 3 still alerts (R4).

No migration, env var, `vercel.json` or alert-rule change.

**Acceptance after deploy.** The delivery path rests on two things checked only against past issues: the priority Sentry gives a new error-level issue, and rule 3176627's filter. So the first real issue is not trusted blind:

- After the push, send one test event by hand, as the index-candle alert's test was sent on 12-11 (issue N7). Give it the same level and tags, a fingerprint dated with a `TEST` marker, and a title that says it is a test.
- Confirm the issue opened at high priority.
- The owner confirms the email arrived.
- Then resolve the test issue.

**`cron.state_failed`.** A failed part write counts in the `cron.state_failed` metric with op `part`. The cron-monitor-trim Phase 2 gate (`2026-12-12-cron-monitor-trim.md`) requires that count to stay at zero or be explained. A count from op `part` is explained here: it is this alert's streak write, and it doesn't touch the wrapper's own run state.

## Dependencies

- Upstash Redis through the existing `limiterRedis` client in `cron-state.ts`.
- Lands after the fix round on `fix/strike-iv-429-retry`, on the same branch.

## Open questions (default picks)

1. **Threshold.** Default: 3 runs in a row (3 minutes), the job's own incident threshold. The alternative is every single failure, which would also email for one-off failures that clear by themselves.
2. **How often to email.** Default: once per ticker per trading day, through rule 3176627. The alternative is one email per incident, which needs a new Sentry rule set to email on every event, filtered on `cron.anomaly: index-ticker-failed`. Creating that rule needs the owner's OK.
3. **Nothing stored during regular hours.** Default: counts as a failure (row 2 of the table). That covers both "no contracts at all" and "every strike filtered out", because during regular hours either one means no IV landed.
4. **A ticker that lost only some expiries.** Default: counts as a failure, under the "partly failed" title. Example: a 429 that its one retry doesn't clear, on the same far-dated Friday leg, 3 minutes running. If that turns out to be noisy, the fix is to count only tickers that stored no rows.
5. **Today's expiry missing while other expiries stored.** Default: counts as a failure (row 3), under the "today's expiry missing" title, since the 0DTE is the expiry the owner trades.

## Review log

- 2026-12-15, spec-reviewer (opus): revise. Settled in this revision:
  - the streak key is per day (the blocker: an outage lasting several days alerted only on day 1, and a streak carried over from the day before could alert early);
  - `noContracts` tells the "no data at all" empty case apart from the filtered-out one;
  - the high-priority premise was checked against existing issues;
  - added the `'ok'`/`null` test;
  - each call has its own `.catch`;
  - the cron-state mock is partial;
  - added the "partly failed" and "count unavailable" titles;
  - removed an impossible logged-out sentence.
- 2026-12-15, spec-reviewer (opus), second and last pass: revise, no blockers. Settled in this revision:
  - counting only during regular hours (`isPastCashOpen`), so the pre-open and post-close minutes can't alert;
  - a filtered-out `empty_chain` now counts, which catches a payload change (open question 3);
  - a missing today expiry counts. Its premise was checked against `strike_iv_snapshots`: SPX, NDX and RUT list a same-day expiry every trading day (open question 5);
  - a fire-rate estimate from 5 normal days;
  - the mock's default and the fixture note;
  - a live acceptance step for the email;
  - the `cron.state_failed` note;
  - three more `cron-state` tests;
  - the corrected Upstash-call cost;
  - the commit cited by subject;
  - the outage dates corrected from the snapshot sample.
  - Rule 3176627's triggers and filter were read live on 2026-12-15 (`get_alert_rule`), which the reviewer couldn't do.
