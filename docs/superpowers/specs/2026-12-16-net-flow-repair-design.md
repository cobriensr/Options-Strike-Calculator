# Net-flow repair for `spy_flow` and `qqq_flow` after a websocket gap

Raw market readings in this document are illustrative; aggregate statistics are real.

**Status:** design, 2026-12-16; revised 2026-12-17 after spec reviews 1 and 2, and after the owner's answer to open question 6 (00:50 CT, "yes, re-check the previous trading day") and to open question 7 (08:46 CT, "yes, make it silent and stop after the first failure"; 12:06 CT, "yes, build it with yesterday's checks first"). Owner approved approach A on 2026-12-16 at 23:36 CT ("yes, go with the cron repair and the RUTW fix").
**Parent:** `docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md`. Its open question 2, "Gap repair", defaulted to no repair job; the owner reversed that on 2026-12-16.

## Goal

After each close, rebuild the `spy_flow` and `qqq_flow` labels in `flow_data` for that day and for the previous trading day. The rebuild uses the websocket ticks, plus UW's REST minute ticks for the minutes the websocket missed. It corrects the day's labels whenever a gap moved one of them by at least `REPAIR_FLOOR` (1% of the day's largest value in that column), so one uw-stream outage no longer leaves the rest of that session's net flow low for good. A gap below the floor is recorded in the run's metadata but not repaired.

## Why

Since the 2026-12-16 cutover, only the uw-stream net-flow pass (`_NetFlowPass` in `uw-stream/src/rollups.py`) writes these two sources. A verifier confirmed on 2026-12-16 that nothing repairs a gap today:

- **Losses compound.** A tick in `ws_net_flow_per_ticker` is a per-tick delta. A label is the sum of the day's ticks from ET midnight to `label + cutoff` (`NET_FLOW_INSERT_SQL`). Ticks lost in an outage understate that label and every later label of the day.
- **Short labels stay short.** `NET_FLOW_INSERT_SQL` writes `ON CONFLICT DO NOTHING`, so a label written short stays short.
- **Late labels are never written.** The pass covers today only and stops at 17:30 CT (`NET_FLOW_PASS_END_CT`), so a label still unwritten then never gets written.
- **No backfill path.** `scripts/backfill-netflow.mjs` refuses these two sources from `WS_ROLLUP_CUTOVER` (2026-12-16) on (`scripts/_lib/flow-data-backfill.mjs`). It has no override.
- **No REST fallback.** The old REST cron `fetch-net-flow` now fetches SPX only.

What reads these two sources:

- The analyze prompt: `getFlowData(date, 'spy_flow' | 'qqq_flow', asOf)`, defined in `api/_lib/db-flow.ts` and called from `api/_lib/analyze-context-fetchers.ts`.
- The prior-day block `formatPriorDayFlowForClaude` (`api/_lib/analyze-context-formatters.ts`). It takes each secondary source's terminal value as the row with the newest `created_at`.
- Build-features (`api/_lib/build-features-flow.ts`, which also holds `flowWasDirectional`, called from `api/_lib/build-features-labels.ts`). It writes as an upsert. Its 21:45 UTC run falls inside `isPostClose` (16:30–18:00 ET) in both seasons and comes after the repair, so it picks up a repair. In winter the 20:45 UTC run is skipped (15:45 ET).
- Tape confirmation (`api/_lib/tape-confirmation.ts`).

## Approaches

- **A (chosen): repair inside the existing `fetch-net-flow-history` cron.**
  - It already fetches UW REST `/stock/{ticker}/net-prem-ticks?date=` for SPY and QQQ every weekday after the close.
  - Reusing today's responses means no new cron and no new Sentry monitor. The previous-day re-check adds two UW calls a day (open question 6).
  - Cost: a TypeScript copy of the pass's label rules, pinned to the Python ones by a shared-fixture parity test.
- **B (rejected): repair inside uw-stream.** It would need a UW REST client and a new after-close job in the websocket daemon. It also fails when the daemon itself is down, which is exactly the case being repaired.
- **C (rejected): a manual script.** The owner wants automation (memory `feedback_automate_dont_operate`).

## Design

### When it runs

`fetch-net-flow-history` runs at 21:25 UTC on weekdays (`vercel.json`): 15:25 CT in winter, 16:25 CT under daylight time.

- On a healthy day, the pass has written the close label by about 15:05 CT. Its cutoff is 15:01:30 CT, and SPY and QQQ options trade until 15:15 CT, so readiness (a) in `ready()` holds within seconds.
- On an early-close day, the close label is 12:00 CT.
- So when the cron runs, every label of a healthy day is already present.

**Two days per run (owner, 2026-12-17, open question 6).** Each run repairs two days, each on its own:

- **Today.** That is the cron's ET date (`getETDateStr`).
- **The previous trading day.** That is `priorTradingDay(today)` in `src/data/marketHours.ts`, which skips weekends and full-day holidays and counts half days. On a Monday that is the Friday before. On a holiday's run it is the day before the holiday.

The previous day was already checked by its own run, so on a healthy day this second pass writes nothing and sends nothing. It catches a day whose own repair didn't happen:

- UW's REST fetch failed after its retries;
- the write was rejected;
- Vercel skipped the run.

Such a day is repaired the next afternoon, with no one acting. A day whose run and next-day re-check both fail stays wrong, but never unseen. The rule is to stay quiet while a retry is still coming, and to email when the last chance is lost:

- A Neon blip on a day's own check is silent, because the next run's re-check covers it.
- A re-check that can't run always emails: a failed fetch or read, or Neon (`net_flow_repair_unchecked`, see "Alerting"). So a day never stays unchecked unseen.

The previous day's checks run before today's, so a blip on a today check can't cost a previous-day check.

**Build-features after a next-day repair (author's call; memory `feedback_always_backfill`).** Build-features' daily run rebuilds today only (`build-features.ts`, `mode = 'daily'`), so by the time a next-day repair lands, the previous day's `training_features` and `day_labels` rows were already built from the short values. Phase 3 closes this in build-features:

- Its daily run also rebuilds the previous trading day when `flow_data_revisions` holds a row for that day with `writer = 'fetch-net-flow-history'` and `seen_at` on or after the ET midnight that ends that day.
  - The bound is that midnight, not today's: a repair made on a holiday's run (Thanksgiving re-checking the Wednesday) lands a day before the next build-features run, which still names the Wednesday as its previous trading day.
  - The day's own same-day repair, seen before that midnight, is left out, because build-features already ran after it that day.
  - Known limit, accepted: a repair made by a run after build-features' last daily run of that day (21:45 UTC) is also seen before that midnight, so it is not rebuilt. Rerun build-features with `?date=` for that day.
    - This is the normal case for the rerun that a `net_flow_repair_failed` or `net_flow_repair_unchecked` alert asks for (this cron runs at 21:25 UTC; the owner reads the alert later, and tomorrow's daily run asks about tomorrow's previous day, never this one). The alert says so: it ends "To retry, run fetch-net-flow-history again in Vercel before 23:00 CT today, then run build-features with ?date=<date> (its daily run has already passed)." (final-review fix wave; build-features' lookback is not widened).
    - A rerun made in the 20 minutes before the 21:45 UTC run is rebuilt by it; the extra `?date=` run is then redundant and harmless, since the rebuild is idempotent.
- It rebuilds through the same per-date path a `?date=` run takes (`buildFeaturesForDate`, `upsertFeatures`, `extractLabelsForDate`).
- Its 21:45 UTC run comes 20 minutes after this cron's 21:25 UTC run in both seasons.
- A day not repaired adds one small read and no rebuild.

The repair runs after the cron's per-ticker history work, and the two parts are independent:

- Today a rejected history insert rejects the whole run. `storeRows` sits outside the try in `fetchAndStore`, and `mapWithConcurrency` is a `Promise.all`. In that case the repair would never run.
- This spec changes that. A history write that fails is caught and recorded per ticker, without a Sentry capture per ticker.
- **A Neon outage stops early (plan review, 2026-12-17).** Each store retries for about 33 s (`withDbRetry(…, 2, 10_000)` in `storeRows`), so a hung Neon across the 86 tickers (`TICKERS` on 2026-12-17, the V3 and EXTENDED lottery universes joined) at concurrency 3, which is 29 rounds of up to three, would run about 950 s (29 x 33 s), past the function's 300 s limit, and nothing after it would run. So after the first store rejection that is a `TransientDbError`, later tickers don't try to store and are recorded as transient failures. The repair is then skipped for both days (`neon_unavailable`): its reads would only wait out the same outage. Today's skip is silent, because the next run's re-check covers today. The previous day's skip is not: that was its last look, so the run sends one `net_flow_repair_unchecked` message (see "Order of the checks").
- After the repair (or its skip):
  - if every recorded failure is a `TransientDbError`, the first one is rethrown, so the wrapper's db-timeout path (a warning plus `cron.db_timeout`) handles a Neon outage as it does today;
  - otherwise one Sentry capture names the failed tickers and the first error, and the status follows `deriveCronStatus` (`partial`, or `error` when every ticker failed).
- A repair failure leaves the history results alone.

**Too early to repair.** The cron runs with `{ marketHours: false }`, so a manual run (the Vercel "Run" button, or a curl with `CRON_SECRET`) passes the guard at any hour. Before the close, that would insert every later label holding the morning's running total, and the pass's `DO NOTHING` would then keep them.

- So today's repair runs only when `now ≥ the close label's cutoff + REPAIR_START_DELAY` (15 minutes: 15:16:30 CT on a full day, 12:16:30 CT on an early close).
- Earlier, today's repair is skipped. The metadata says `before close`, and no alert is sent. The history work runs as before.
- The previous day's repair runs at any hour, because all of its labels are already in the past.
- By the scheduled 15:25 CT run, the delay has passed, the pass's readiness wait (`MAX_WAIT_S`) is long over, and REST's last needed minute (15:01) is complete.

### Inputs

Each input is per day: today, or the previous trading day.

1. **REST minutes.**
   - **Today:** the SPY and QQQ responses the cron already fetches, taken before `isInSessionCT` drops the ticks outside 08:30–14:59 CT.
   - **The previous trading day:** two more fetches of the same endpoint, `/stock/{SPY,QQQ}/net-prem-ticks?date=<previous trading day>`. They go through the same UW client and the same in-flight cap of 3 (`mapWithConcurrency`), after the history fetches. These responses feed only the repair: the history table is not written for that day (see "Not in scope").
   - Each tick is one minute's delta, stamped at the minute's start (`tape_time`). Phase 0a matched these stamps to `date_trunc('minute', ts)` on the websocket ticks.
   - **Duplicates.** A repeated `tape_time` keeps its first tick, as the history insert's `ON CONFLICT DO NOTHING` does. The duplicates are counted in the metadata, never summed.
   - **Bad ticks.** A null or unparseable premium counts as 0, as in `parseRow`. A tick with an unparseable `tape_time` is dropped, as in `fetchAndStore`.
2. **Websocket ticks.** One read-only query per ticker, over `ws_net_flow_per_ticker`, from ET midnight to the end of the minute that holds the close label's cutoff (15:02:00 CT on a full day). It returns:
   - Sums of `net_call_prem`, `net_put_prem`, `net_call_vol` and `net_put_vol` per 30-second bucket. Every cutoff (label + 90 s or label + 300 s) lies on a 30-second boundary, so bucket sums give exact label values without moving about 30,000 ticks per ticker into the function. Two buckets add up to a minute's sums.
   - Every no-tick stretch of at least `SHORT_GAP_S` (below): its start and end. The query takes the stretches from the gaps between consecutive ticks; the read window's start and end count as ticks.
3. **Stored labels.** The `flow_data` rows for (day, source): `timestamp`, `ncp`, `npp`, `net_volume`, `created_at`.

**Precision.** Premium sums and comparisons are done in integer cents, parsed exactly from the NUMERIC strings Neon returns. Volumes stay integers. `ncp` and `npp` are `DECIMAL(14,2)` and the tick columns are `NUMERIC(18,2)`, so cents are exact. A day's sums stay far below 2^53 cents. "Differs" always means differs in cents.

### Label grid (ported from `_label_grid`)

- Labels run every 5 minutes, from 07:30 ET (`NET_FLOW_FIRST_LABEL`) through the close label. The close comes from the trading calendar, so a half day ends at its early close.
  - The calendar is `src/data/marketHours.ts` (`isTradingDay`, `getMarketCloseHourET`).
  - `uw-stream/tests/test_market_calendar.py` already pins uw-stream's copy of that calendar.
- The cutoff is 300 s when `label + 5 min ≤ 09:26 ET` (`NET_FLOW_FIRST_LIVE_RUN`), and 90 s otherwise (`NET_FLOW_CUTOFF`).
- A label's value sums the ticks with `ET midnight ≤ ts < label + cutoff`:
  - `ncp` = Σ `net_call_prem`;
  - `npp` = Σ `net_put_prem`;
  - `net_volume` = Σ (`net_call_vol` + `net_put_vol`).

**Parity.** One JSON fixture, `api/__tests__/fixtures/net-flow-label-grid.json`, is asserted by both languages.

- It is keyed by source. For each source it holds:
  - the ticker (`NET_FLOW_SOURCES`);
  - the session start (`NET_FLOW_SESSION_START`, today `et_midnight` for both);
  - the full (label, cutoff) grid for six days:
    - a normal standard-time day (2026-12-15);
    - an early close (2026-11-27);
    - the first trading day after the fall change (2026-11-02);
    - a daylight-time day, the last trading day before that change (2026-10-30);
    - the first trading day after the spring change (2027-03-15, also daylight time);
    - a holiday (2026-12-25, which gives an empty grid).
- Keying by source means a later per-source start or cutoff (Task 11 keeps the `rth_open` branch in reserve for SPX) fails the fixture until the TypeScript side follows.
- A vitest asserts the TypeScript grid and map. A pytest in `uw-stream/tests/` asserts `_label_grid` and `NET_FLOW_SOURCES`. If a rule changes on one side only, a test fails.
- The pytest reads the fixture across folders, the way `test_market_calendar.py` reads `marketHours.ts`. CI's `uw_stream` path filter (`.github/workflows/ci.yml`) gains the fixture's path, next to `api/__tests__/fixtures/futures-roll-cases.json` and `src/data/marketHours.ts`, so a change to the fixture alone still runs the pytest.
- When the parent plan's Task 11 adds SPX to `NET_FLOW_SOURCES`, the fixture fails until the repair follows. SPX may also get its own cutoff. Following means adding SPX to this cron's REST fetch, which today fetches SPXW, not SPX. Phase 1 adds that line to Task 11.

### Short minutes

Only minutes that start before the close label's cutoff are classified. A minute M is **short** when all three of these hold:

1. REST has a tick for M with a nonzero premium or volume.
2. The websocket's sums for M differ from REST's in at least one of the four fields.
3. A no-tick stretch of at least `SHORT_GAP_S = 10` seconds overlaps M. A stretch marks every minute it overlaps, so a 9 s + 9 s stretch across a minute edge marks both minutes. Condition 2 still has to hold in each.

**Neighbors.** A minute that meets condition 2 and sits next to a short minute is short too. This repeats until nothing changes.

- Why: suppose the websocket stamps a tick in m2 while REST stamps it in m1, and only m1 has a stretch. Replacing only m1 with REST counts that tick twice; replacing both counts it once.
- The same rule takes in the partly-missed minutes at each end of an outage.

**The day's first ticked minute.** The stretch from the read window's start (ET midnight) to the day's first tick overlaps the first ticked minute. So that minute always meets condition 3, and condition 2 alone decides it. That is intended: a uw-stream down at 06:30 CT is a gap.

Why the test needs the gap and not only the sums:

- **Small differences are normal.** Phase 0a (Q3b) found 1 to 11 minutes per ticker-session where full websocket minutes differ slightly from REST. 0a counted them but didn't establish the cause. Ticks shifted across a minute edge is the likely one, and Phase 0 checks it: an edge shift shows up as adjacent minutes with opposite differences. Those minutes must not count as missed.
- **Real gaps stand out.** Regular-session gaps on healthy sessions were at most 2 to 5 s (0a Q4, ten sessions). The only gap of 10 s or more was the 33 s feed gap on 12-07, which cost 410k of ncp in one minute.
- **Pre-open is the open risk.** Before 08:30 CT trading is thinner, at about 37 ticks a minute, so 10 s stretches are likely there. In those minutes the sums test does most of the work. Phase 0 bounds this, and Phase 2 measures it live before any write.

### Repaired value R

- **Replacement rule.** A short minute's websocket ticks are replaced by its REST value in every label whose cutoff is at or after the minute's end (M + 60 s).
- **The cutoff minute.** In the one label whose cutoff falls inside M, the websocket ticks before the cutoff count, as in the live pass. A label never takes in flow from after its cutoff (the parent spec's "No look-ahead" rule).
- **When R exists.** A label has an R when at least one of these lies in [ET midnight, cutoff): a websocket tick, or a short minute that ends at or before the cutoff.
  - The pass's inner join writes no label with no tick. This extends that rule to REST stand-ins.
  - Example: uw-stream down from 06:00 to 09:00 CT. The pre-open labels then get REST-backed values instead of staying missing.

### Which labels are written

Compute R for every grid label that has one, and compare it with the stored row S.

The day **trips** when either:

- a grid label with an R is missing from `flow_data`; or
- some label's R and S differ by at least `REPAIR_FLOOR` in `ncp` or in `npp`. The floor is per column: 1% of the day's largest absolute R `ncp` for the `ncp` comparison, and the same for `npp` (owner, 2026-12-17). The difference must also be nonzero, so a column whose largest value is 0 never trips on equal values.

When the day trips:

- every missing label with an R is inserted;
- every present label whose R differs from S at all is updated.

When it doesn't trip, nothing is written. The run's metadata records the short minutes and the largest difference.

Without short minutes, R is the plain websocket recompute, which matches what the pass wrote. A material difference there means ticks landed after their label was written. The repair fixes that too, and the alert says so, because it points at a rollup bug rather than a feed gap.

### The write

One statement per source, with batched arrays (R5; at most about 110 labels). It is an upsert on `(date, timestamp, source)`:

- **Insert.** Set `created_at = label + cutoff`, as `NET_FLOW_INSERT_SQL` stamps it. This matters because `formatPriorDayFlowForClaude` takes the newest `created_at` as the day's terminal value, so a mid-day label stamped `NOW()` would become the prior day's "close" in the analyze prompt.
- **Update.** Set `ncp`, `npp` and `net_volume` only where they are distinct from the new values. Never touch `created_at`. The pattern is `upsertClosedBuckets` (`api/_lib/flow-bucket-store.ts`).
- **Revisions.** In the same statement, as data-modifying CTEs, append rows to `flow_data_revisions` (migration #206). A rejected log insert then rejects the write (R4).
  1. **Seed the original.**
     - For each row this upsert actually updated, append its value as it was before the update. Take that value from the statement's own snapshot, joined to the upsert's `RETURNING` rows.
     - The seed row: `writer = 'uw-stream-rollup'`, `seen_at` = the old `created_at`, `is_first = true`. It is appended only when no revision exists yet for that `(date, timestamp, source)`.
     - Why seeding is needed: `spy_flow` and `qqq_flow` were first-write-wins and never seeded (migration #206's own note), so without this step the live value would be lost.
     - Why the seed joins the updated rows: a second run, which updates nothing, seeds nothing. And a value the pass writes between the repair's read and its write is the value that gets seeded.
  2. **Log the new row.** Append the row as written, with `writer = 'fetch-net-flow-history'`; `is_first` is true for an insert.

### Order of the checks, per source and day

**The order.** The previous trading day's checks run first, then today's: SPY previous, QQQ previous, SPY today, QQQ today (sources in `NET_FLOW_SOURCES` order within each pass). The metadata keeps its shape, `netFlowRepair[source] = { today, previous }`. Yesterday goes first because its check is that day's last look: tomorrow's run moves on a day, while tomorrow's run checks today again. So a blip on a today check can't cost a previous-day check.

Before these, for all four (both sources, both days): when a history store failed with a `TransientDbError`, the repair is skipped (`neon_unavailable`; see "A Neon outage stops early").

The same stop applies partway through the run, to the repair's own reads. When a read (`readWsNetFlow` or `readStoredLabels`) is rejected with a `TransientDbError`, a Neon blip that outlasted the read's retries:

- That check is `neon_unavailable`: no per-source alert, the REST counts recorded as usual, and one `logger.warn` naming the source, date, day and error.
- Every later check in the run is `neon_unavailable` without a read, and this test sits at the same place, first in the order. In the order above, a blip on the third check (SPY today) leaves the two previous-day checks as they were and makes the third and fourth `neon_unavailable`; a blip on the first makes all four `neon_unavailable`.
- A read rejected with anything else (a plain `Error`, a malformed row, an unreadable REST answer) is unchanged: `failed`, with its own per-source alert, and it does not stop the later checks.
- **A lost re-check emails once.** After the checks, every source whose previous-day check is `neon_unavailable`, whatever caused it (its own read blipped, an earlier check's blip stopped it, or the history store's `TransientDbError` skipped the whole repair), is a problem (`<source> <date> previous: not re-checked (Neon unavailable)`) and counts the repair `partial`. If there is at least one, the run sends ONE Sentry message, not one per source: kind `net_flow_repair_unchecked`, level `warning`, tags `component=rollups`, `alert=net_flow_repair_unchecked`, `repair_day=previous` and `source=<the lost sources joined with ",", in NET_FLOW_SOURCES order>`, fingerprint `['net-flow-repair', 'net_flow_repair_unchecked']`, and the text `net-flow repair: the next-day re-check of <date> did not run for <sources joined ", ">: Neon unavailable. <date> stays as its own run left it. To retry, run fetch-net-flow-history again in Vercel before 23:00 CT today, then run build-features with ?date=<date> (its daily run has already passed).` (As built: the sentence after "To retry" was added by the Phase 3 final-review fix wave; see "Build-features after a next-day repair".) A previous day that ends `failed` or `fetch_failed` already alerts through its own path and is not added to it. Today's `neon_unavailable` stays silent and is no problem.
- The run message: items are the problems, then `stopped early: Neon unavailable` as the last item when a blip stopped the repair: `net-flow repair: stopped early: Neon unavailable` on its own (a blip on a today check), `net-flow repair: <problems>, stopped early: Neon unavailable` after problems. The history-gate message, `net-flow repair skipped: Neon unavailable`, is unchanged, although the repair's status is now `partial` there (the lost re-checks are problems, and the message still goes out; the repair runs before the store failures' rethrow, so the rethrow can't cost it). The stop item also appears when the blip lands on the last check, with no check left to skip, so the run message always shows a check that went unevaluated. The status follows the problems alone, so a stop on a today check alone leaves the run `success`.
- The history part is untouched: its rows are already stored when the repair runs.

The owner decided the silent blip and the early stop on 2026-12-17, 08:46 CT ("yes, make it silent and stop after the first failure"), and the order and the lost-re-check email at 12:06 CT ("yes, build it with yesterday's checks first"). See open question 7.

0. **Empty grid (today only).** On a non-trading day, skip silently. This comes first, so a holiday whose `?date=` answer holds another day's ticks raises no alert, and because the next check needs the close label, which an empty grid lacks. The metadata still records the REST response's tick count and its first and last `tape_time` (see Alerting). The previous trading day never has an empty grid.
1. **Too early (today only).** Before the close label's cutoff plus `REPAIR_START_DELAY`, skip silently (see "When it runs").
   - **An answer the repair cannot read** (`summarizeRest` throws, e.g. an amount past `Number.MAX_SAFE_INTEGER` cents) fails the repair here, after the silent checks above: alert `net_flow_repair_failed` and count it `partial`. On a holiday, before the delay or while Neon is down it stays silent. Its REST counts are zeros, since no summary was read.
2. **REST fetch failed.**
   - **Today:** skip. The cron has already captured the failure through the history part.
   - **The previous day:** the history part never sees this fetch, so it fails the repair: alert `net_flow_repair_failed` and count it `partial`.
3. **No REST ticks.** Skip and alert (`net_flow_repair_skipped`).
4. **A REST tick dated another day than the one requested.** Skip and alert (`net_flow_repair_skipped`). This is a payload change.
5. **Otherwise,** read, classify, compute and decide.

### Alerting

The Vercel app and uw-stream share one Sentry project: the 2026-11-18 auth-alert test hit project 4511060900642816 from a Vercel cron path and from uw-stream. Workflow 6507899, "uw-stream: rollup alarms (every event)", was read back on 2026-12-17. It triggers on every event, has one filter (`tagged_event` `component eq rollups`, with no environment or service condition) and sends email. So no new rule is needed.

Every alert but one is one message per source and day, tagged `component=rollups`, `alert=<kind>`, `source=<spy_flow|qqq_flow>` and `repair_day=<today|previous>`. The exception is `net_flow_repair_unchecked`, which is one message per run (see its bullet):

- **`net_flow_repaired`**: the repair wrote rows. The message names:
  - the date, and for the previous day, that it was the next-day re-check;
  - the labels inserted and updated;
  - the short minutes: their count, and the first and last, in CT;
  - the largest change in `ncp` and in `npp`, each with its label;
  - whether any change came without a short minute.
- **`net_flow_repair_would_write`**: Phase 2 only. Same text, plus "report only; nothing written". As built (Phase 3, rulings P3-1 and P3-2): the kind stays for SHADOW checks (`spx_flow` before its start date), which never write: a shadow check that trips sends it, with "(shadow)" in the text and the `shadow` tag. A real check that trips writes and sends `net_flow_repaired` instead.
- **`net_flow_repair_failed`**: a read or a write was rejected, or the previous day's REST fetch failed (check 2). The cron returns `partial`, with a message that names the source and the day. A `TransientDbError` on a repair read never sends it, on either day: that is `neon_unavailable`. Today's is silent; a previous day's sends `net_flow_repair_unchecked` instead (see "Order of the checks"). As built: a real (non-shadow) previous-day failure's text ends with the same rerun sentence `net_flow_repair_unchecked` uses (`rerunNote(date)` in `api/cron/fetch-net-flow-history.ts`), since nothing else will look at that day again; today's, a skipped check's and a shadow check's do not. The sentence also names the build-features run (`?date=<that day>`) that the rerun needs (see "Build-features after a next-day repair"); an empty error message reads "unknown error".
- **`net_flow_repair_skipped`**: checks 3 and 4 above.
- **`net_flow_repair_unchecked`**: the previous day's re-check did not run because of Neon, for at least one source. The one alert that is per run, not per source and day: `source` joins the lost sources with `,`, `repair_day` is `previous`, the level is `warning`, and the fingerprint is `['net-flow-repair', 'net_flow_repair_unchecked']`, so one run's loss is one issue. The text names the date, the sources, that the date stays as its own run left it, and how to retry (run the cron again in Vercel before 23:00 CT, which is ET midnight, then run build-features with `?date=<date>`). The previous day is its last look, which is why this one emails while today's `neon_unavailable` does not.

An alert reports what the statement did. `net_flow_repaired` is built from the write's `RETURNING` rows, not from the decision. So a second run of the same day, which writes nothing, sends nothing.

**Status.** The run's status is the worse of the history part's and the repair's (`error` > `partial` > `success`).

- A repair that fails, or is skipped by check 3 or 4, counts as `partial`. So does the previous day's failed fetch (check 2). So does a previous-day check lost to Neon (`neon_unavailable`, whether its own read blipped, an earlier blip stopped it, or a history store's `TransientDbError` skipped the repair): it is a problem, with its own message item and the one `net_flow_repair_unchecked` alert.
- A skip by check 0 or 1 counts as `success` for the repair, and so does today's skip by check 2: that fetch failure is already `partial` through the history part. So does today's `neon_unavailable`, and the run message says so: `stopped early: Neon unavailable` as the last item of `net-flow repair: …` when a Neon blip hit one of the repair's own reads. When a history store failed with a `TransientDbError` (the repair never ran) the message is `net-flow repair skipped: Neon unavailable`, and the status is `partial` from the lost previous-day re-checks.
- The run's message names each part that wasn't `success`.

The cron's metadata gains, per source and day:

- the short-minute count;
- the pre-open short-minute count;
- how many short minutes have no row in REST's answer (`shortMinutesWithoutRest`, Phase 2): the minutes the neighbors rule fills with zeros, counted before anything writes;
- labels inserted and updated (or "would" counts in Phase 2);
- the largest difference;
- whether the day tripped;
- the REST tick count, duplicate count, first and last `tape_time`, and the first `date` on the answer that is not the requested day (`restOtherDay`, null when every tick has it). These are recorded on every run, holidays and skips included.

### Not in scope

- **Days before ship.** The cron repairs today and the previous trading day only, so its first run also covers the session before it. Phase 0 lists the short minutes on every session since the cutover (2026-12-16). If an earlier one has some, the owner decides.
- **The previous day's history rows.** The re-check fetches only SPY, QQQ and SPX for the previous day, so it doesn't re-store `net_flow_per_ticker_history`. When Vercel skips a run, no cron stores that day's history for any of the 87 tickers, as today; `scripts/backfill-net-prem-ticks.mjs --from --to` fills it by hand. Re-storing it automatically would take the full 87-call fetch a second time each day. That gap predates this spec.
- **A `?date=` override** for re-running an older day (see open question 6).
- **`spx_flow`** (see Parity).
  - _As decided (2026-12-21):_ the owner chose "SPX joins the repair" when the parent plan's Task 11 retired the SPX cron. It joins report-only, with its websocket read on `SPX` and `SPXW`, because REST's `SPX` is their sum. Until its rollup cutover the check runs in shadow, against the websocket-only rebuild instead of `flow_data` (owner, 2026-12-22). It writes only after 5 clean shadow sessions, Phase 0's replay has been run on SPX, and the owner says yes to that source. A clean shadow session also shows no websocket loss against REST inside its `SPX`-only quiet stretches, since a stall under the stale alarm's 120 s is neither repaired nor alarmed (owner, 2026-12-22). The parent plan's Task 11 (commit B1) and this plan's Phase 3 gate carry the details.

## Phases

The plan splits these into tasks of five files or fewer.

### Phase 0: measure before building

Read-only. It runs the exact live rule on history.

**REST minutes.** Fetch UW REST `/stock/{SPY,QQQ}/net-prem-ticks?date=` locally for each session: about 60 calls.

- The one-machine rule covers the websocket only. Memory `project_uw_ws_token_single_machine` says "REST calls are not affected", and `scripts/backfill-net-prem-ticks.mjs` already fetches past dates this way.
- Run one call at a time, outside 08:15–15:30 CT (that script's `marketHoursRefusal` window), and not between 20:55 and 21:55 UTC, so it doesn't compete with this cron's UW in-flight cap.
- Save each response unchanged under `docs/tmp/net-flow-repair/rest/`. This also records what UW's `date` field and the full-day coverage look like for past dates.

**Neon SQL.** Read-only, between 05:00 and 18:00 CT.

**Data.** Every session where `ws_net_flow_per_ticker` has SPY and QQQ and UW serves the date: at least the 30 sessions back from 2026-12-16, plus every session since then.

**The rule, whole day (classified from ET midnight through the close cutoff, as the shipped module does; minutes before 06:30 CT reported on their own line).**

- Run the short-minute rule, neighbors included, with the fetched REST minutes.
- Compare R with S, where S is:
  - **before the cutover:** the plain websocket recompute with the pass's grid. The stored rows came from the REST cron, so comparing with them would mix the REST-versus-websocket difference (measured in 0a Q2d) into every session;
  - **from the cutover on:** the stored row.
- Per ticker-session, report:
  - the number of short minutes, split into pre-open (before 08:30 CT), regular and the close minute;
  - whether the day trips, under the per-column floor (owner, 2026-12-17), plus the shared reading for reference;
  - the largest label change.
- **Edge shifts.** For the minutes where full websocket minutes differ from REST, report how many come in adjacent pairs with opposite differences. That pattern is what the neighbors rule assumes.

**Gate.**

- 12-07 trips for QQQ under the per-column floor, and SPY is reported.
- No other session trips unless a known uw-stream outage explains it. The ledger, memory or the Railway deploy log can show one.
- If a session other than an outage trips, pre-open included, the rule or `REPAIR_FLOOR` goes back to the owner with the numbers. The threshold is not loosened quietly.

**Output.** `docs/tmp/net-flow-repair/phase0-<date>.md`.

### Phase 1: the label grid and its parity fixture

- Create `api/_lib/net-flow-labels.ts`: the constants, the source map, and `netFlowLabelGrid(date: string)`, which returns (label ISO, cutoff seconds) pairs.
- Create the fixture, a vitest (`api/__tests__/net-flow-labels.test.ts`) and a pytest (`uw-stream/tests/test_net_flow_grid_parity.py`).
- Add the fixture to CI's `uw_stream` filter.
- In the parent plan, add the SPX follow-on line to Task 11.
- No behavior changes. The uw-stream test file triggers a uw-stream redeploy (the uw-stream Railway service's watch path is `/uw-stream/**`), so push it after 15:06 CT, once the pass has written the close label (its cutoff is 15:01:30 CT).

### Phase 2: the repair, report-only

The repair runs in full every day but writes nothing.

- What it does:
  - records what it would have written in the cron's metadata;
  - emails `net_flow_repair_would_write` on a day that trips.
- What it measures live, on top of Phase 0's history:
  - the rule on same-day REST answers fetched at 15:25 CT, not days later;
  - what UW's `date` field and holiday answers look like on the day itself (the metadata records them on every run: `restOtherDay` holds the first date that is not the requested day);
  - whether the REST minutes reach the close cutoff by run time;
  - how many short minutes REST has no row for (`shortMinutesWithoutRest`), which Phase 3 needs before anything writes;
  - that the previous-day re-check would write nothing on a day its own run already evaluated, so a fetch a day later doesn't restate enough to trip.

**Code:**

- `api/_lib/net-flow-repair.ts` holds the pure pieces: classify minutes, compute R, decide what trips and what would be written, and build the alert text.
- The two reads live in `api/_lib/net-flow-repair-store.ts`.
- `api/cron/fetch-net-flow-history.ts` changes:
  - it keeps the raw SPY and QQQ responses;
  - it fetches SPY and QQQ for the previous trading day;
  - it catches each ticker's history write (see "When it runs");
  - it runs the repair for each source on both days and folds the results into status, message and metadata.

**Tests:**

- `api/__tests__/net-flow-repair.test.ts`, table tests:
  - a no-tick minute;
  - a 33 s stretch inside a minute;
  - a 9 s + 9 s stretch across a minute edge;
  - an edge-shift minute that must not count;
  - the label whose cutoff falls inside a short minute;
  - REST-only labels before any websocket tick;
  - a missing label;
  - a day under the floor that writes nothing;
  - comparisons in cents;
  - the close minute (its REST tick runs past the cutoff) is not short on a healthy day;
  - the neighbors rule: an edge-shift pair next to a short minute is replaced as a pair, and counted once;
  - a duplicated `tape_time` keeps its first tick;
  - the label grid on each fixture day (the parity vitest from Phase 1).
- `api/__tests__/net-flow-repair-store-pglite.test.ts`: the read's buckets and its gap stretches on real SQL.
- `api/__tests__/fetch-net-flow-history.test.ts`:
  - the repair runs on both sources;
  - a failed SPY fetch skips `spy_flow` and still evaluates `qqq_flow`;
  - a REST tick dated another day, and a trading day with no REST ticks, each give `net_flow_repair_skipped`;
  - a holiday stays silent;
  - a repair read rejected with a plain (non-transient) error gives `partial` with `net_flow_repair_failed` (R4), and does not stop the later checks;
  - one ticker's rejected history insert gives `partial` while the repair still runs, with one Sentry capture for the run;
  - the reads go in the order SPY previous, QQQ previous, SPY today, QQQ today (asserted on the dates and tickers of the read mocks' calls);
  - a history insert that fails with `TransientDbError` stops the later stores, skips the repair for both days (`neon_unavailable`), sends the one `net_flow_repair_unchecked` message naming both sources and the previous date, and is rethrown (the message goes out before the rethrow); mixed with a plain store failure, the run message stays `net-flow repair skipped: Neon unavailable`;
  - a `TransientDbError` from a repair read stops the later checks, and whether it emails depends on the day: on the first check (SPY previous) all four are `neon_unavailable` with no read after it, one `net_flow_repair_unchecked` message names both sources, the run is `partial` and its message has both not-re-checked items, then `stopped early: Neon unavailable`; on the second (QQQ previous) the first stays `evaluated`, the message names `qqq_flow` only; on the third (SPY today) both previous checks stay `evaluated`, the two today checks are `neon_unavailable`, there is no alert and the run is `success` with the stop in its message; on the last (QQQ today) the first three stay `evaluated`, there is no alert and the run message still carries the stop; after a plain read failure on the first check (`failed`, its own alert), a blip on the second sends the unchecked message for `qqq_flow` only, and the run message reads `<failed item>, <not re-checked item>, stopped early: Neon unavailable`;
  - a run before the close cutoff plus `REPAIR_START_DELAY` skips today's repair, still runs the previous day's, and still stores history;
  - the previous trading day comes from `priorTradingDay`: a Monday run re-checks the Friday before, and a holiday's run re-checks the day before the holiday;
  - the previous day's fetches use `?date=<previous trading day>` and write no history rows;
  - a failed previous-day fetch gives `partial` with `net_flow_repair_failed` for that day only, and today's repair still runs;
  - a healthy previous day writes nothing and sends no alert;
  - alerts carry `repair_day` and name the date;
  - the run's status is the worse of the two parts.

**Push:** review tier Full; push after 15:00 CT.

### Phase 3: turn on the writes

Gate: at least 5 sessions of Phase 2 reports with no trip on a healthy day, plus the owner's yes (below).

- **Code.** Add the write (the upsert and the revisions CTE in `net-flow-repair-store.ts`) and call it from the cron. `net_flow_repair_would_write` becomes `net_flow_repaired`.
- **Build-features.** `api/cron/build-features.ts`: the daily run adds the previous trading day when a net-flow repair of it landed after that day ended (see "Build-features after a next-day repair"). Tests:
  - a revision of the previous day seen at or after the ET midnight that ends it adds that day, including one made on a holiday's run;
  - one seen before that midnight (its own same-day repair), or one by another writer, adds nothing;
  - a rejected revisions read still builds today, and the run reports it by name (R4).
- **Tests.** In `api/__tests__/net-flow-repair-store-pglite.test.ts`:
  - an insert stamps `created_at = label + cutoff`;
  - an update leaves `created_at` alone;
  - the seed is written once, joined to updated rows only;
  - a second run writes and seeds nothing;
  - an unchanged row writes no revision;
  - a rejected log insert rejects the write.
- **Cron tests.**
  - A rejected write gives `partial` with `net_flow_repair_failed`.
  - `net_flow_repaired` counts the rows the statement returned, and a run that writes nothing sends no alert.
- **Docs.**
  - The cron's header comment.
  - `uw-stream/README.md`: what happens after an outage. Railway watches `uw-stream/**`, so this commit is pushed after 15:06 CT.
  - The parent spec's open question 2, now answered by this spec.
  - Memory `project_cron_ws_audit_2026_12_13`, section "If uw-stream loses part of a session".
- **Owner read.** Phase 3 rewrites `spy_flow` and `qqq_flow` values that the analyze prompt and the charts show the owner. So it is treated as an owner read (CLAUDE.md, "Owner reads"), though the parent plan gave the live pass only a notice:
  - review tier Strict, re-reviewed until `pass`;
  - held on a worktree branch until the owner says yes;
  - before that yes, one message: what changes, one example, what goes wrong if it's mistaken, the diff, and the whole of `api/_lib/net-flow-repair.ts` with its rules in plain words. That module computes the values Phase 3 writes but ships in Phase 2 under a Full review, so the owner reads it here. What changes:
    - on an outage day, `spy_flow` and `qqq_flow` labels from the gap on are corrected at 15:25 CT (16:25 under daylight time), or the next afternoon if that run couldn't do it;
    - the first live run also corrects the session before it, if that session trips;
    - the original values stay in `flow_data_revisions`;
    - every correction emails.
- **Push.** After the yes, push after 15:06 CT (the README redeploys uw-stream).

### Phase 4: first live week with writes (read-only)

- Each run's metadata shows the repair evaluated for both sources.
- On a healthy day: 0 writes and no alerts.
- The first run that trips is checked by hand against the websocket ticks and the REST minutes for one label (memory `feedback_spot_check_backfill_output`).

## Data dependencies

- **Tables:** `flow_data` (written in Phase 3), `flow_data_revisions` (appended in Phase 3; read by build-features), `ws_net_flow_per_ticker` (read), `training_features` and `day_labels` (rebuilt for a repaired previous day in Phase 3).
- **Unchanged:** `vercel.json`.
- **Changed:** `.github/workflows/ci.yml`, one filter line.
- **None needed:** no migration and no new environment variable.
- **Constants:** `SHORT_GAP_S` and `REPAIR_FLOOR` are module constants (R7), confirmed by Phase 0 and Phase 2.
- **UW REST:** two more calls a day, SPY and QQQ for the previous trading day. They share the cron's in-flight cap of 3.

## Open questions

1. ~~**Owner: how the floor reads.**~~ **Settled 2026-12-17, 00:14 CT: one floor per column** ("yes, use a separate floor per column"). `ncp` is compared against 1% of the day's largest absolute R `ncp`, and `npp` against 1% of its own. On QQQ 12-07 the 33 s gap moved ncp by 410k against an ncp floor of at most 320k, so that day trips and is repaired. A shared floor would have been at least 600k (npp reached 60M), and the day would not have been repaired. Phase 0 still reports both readings, as evidence for the threshold.
   - This is not the parent spec's net-flow gate. That gate uses 1% of the largest |ncp| to pick which labels its sign test covers, not as a difference threshold.
2. **The label whose cutoff falls inside a short minute.** Author's default: the websocket ticks before the cutoff count, and the REST minute counts only from the next label on. No look-ahead, at the cost of understating that one label by at most the missed part of 30 s.
3. **Log the original value in `flow_data_revisions`.** Author's default: yes, seeded once, on the first change, as P0.7 intends for every rewritten source.
4. **Email a day whose short minutes stay under the floor.** Author's default: no; metadata only. Under the per-column floor, a gap whose effect stays below 1% of the day's largest value is never repaired and never emailed. For example, on QQQ 12-07 a one-minute crash costing 200k (floor ≤ 320k) would stay low for the rest of the session.
5. **Sessions between the cutover and ship.** Author's default: Phase 0 lists them; if one has short minutes, the owner decides.
6. ~~**Owner: a day whose 15:25 CT repair can't run stays wrong.**~~ **Settled 2026-12-17, 00:50 CT: (b), each run also re-checks the previous trading day** ("yes, re-check the previous trading day"). See "Two days per run". The options were:
   - (a) accept it: the owner can press "Run" in Vercel before ET midnight;
   - (b) each run also re-checks the previous trading day: 2 more UW calls and 2 more reads a day. It is idempotent, so a correct day writes nothing, and a failed day is repaired the next afternoon with no one acting;
   - (c) a second daily slot. It doubles the history cron's 86 UW calls and needs a second Sentry schedule;
   - (d) a `?date=` override, which still needs someone to act.
7. ~~**Owner: a Neon blip on the repair's own reads.**~~ **Settled 2026-12-17, 08:46 CT: silent, and the first one stops the rest of the run's checks** ("yes, make it silent and stop after the first failure"). Plan review 1, finding 6, had offered (c), no email for a `TransientDbError` on either day, and the whole-branch review had recommended the early stop. See "Order of the checks".
   - **Follow-up, 2026-12-17, 12:06 CT: yesterday's checks run first, and a re-check lost to Neon emails once per run** ("yes, build it with yesterday's checks first"). Why: the previous day's check is that day's last look (tomorrow's run moves on a day), so a silent `neon_unavailable` there would leave the day unchecked for good, with no one told. Today's blip stays silent, because tomorrow's run re-checks today.

## Constants

| Name                 | Value                                                                                                   | Source                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHORT_GAP_S`        | 10 s                                                                                                    | 0a Q4: healthy regular-session gaps 2 to 5 s; the one outage was 33 s                                                                                               |
| `REPAIR_FLOOR`       | 1% of the day's largest absolute R, per column                                                          | owner, 2026-12-17; Phase 0 reports both readings                                                                                                                    |
| `REPAIR_START_DELAY` | 15 min after the close label's cutoff                                                                   | keeps a manual run before the close from inserting future labels; the scheduled run comes 8.5 min later in winter (15:25 CT) and 68.5 min later under daylight time |
| Bucket width         | 30 s                                                                                                    | every cutoff lies on a 30-second boundary                                                                                                                           |
| Grid constants       | 07:30 ET first label, 5-minute step, 09:26 ET first live run, 90 s and 300 s cutoffs, ET-midnight start | `uw-stream/src/rollups.py`, pinned by the parity fixture                                                                                                            |
