# Net-flow repair for `spy_flow` and `qqq_flow` after a websocket gap

Raw market readings in this document are illustrative; aggregate statistics are real.

**Status:** design, 2026-12-16; revised 2026-12-17 after spec reviews 1 and 2, and after the owner's answer to open question 6 (00:50 CT, "yes, re-check the previous trading day") and to open question 7 (08:46 CT, "yes, make it silent and stop after the first failure"; 12:06 CT, "yes, build it with yesterday's checks first"). Owner approved approach A on 2026-12-16 at 23:36 CT ("yes, go with the cron repair and the RUTW fix"). Amended 2026-12-24 after open question 8 (owner, ~13:55 CT, "A: look back 3 days"): each run re-checks the three trading days before today, a failed write stops the run's checks, and build-features rebuilds every repaired day by itself, so no failure asks for a manual rerun (sections marked 2026-12-24; Phase 3b). Amended 2026-12-25 after open question 9 (owner, 22:31 CT "Skip incomplete REST", refined at 23:05 CT "Skip only when it would zero"): a check writes nothing when the repair would replace websocket flow with zeros for lack of REST flow (check 5; sections marked 2026-12-25; Phase 3c). Amended 2026-12-31 (owner, 23:43 CT, "fix the net-flow bug next"; 23:53 CT, "Fix what it can"): once a day's labels hold a correction, a REST answer with no flow for a trading minute the websocket was silent in changes nothing; a day not yet corrected gets what REST covers, and the email says what is still missing (check 6; sections marked 2026-12-31; Phase 3d).
**Parent:** `docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md`. Its open question 2, "Gap repair", defaulted to no repair job; the owner reversed that on 2026-12-16.

## Goal

After each close, rebuild the `spy_flow` and `qqq_flow` labels in `flow_data` for that day and for the three trading days before it (2026-12-24; the previous trading day only before that). The rebuild uses the websocket ticks, plus UW's REST minute ticks for the minutes the websocket missed. It corrects the day's labels whenever a gap moved one of them by at least `REPAIR_FLOOR` (1% of the day's largest value in that column), so one uw-stream outage no longer leaves the rest of that session's net flow low for good. A gap below the floor is recorded in the run's metadata but not repaired.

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

**Four days per run (owner, 2026-12-24, open question 8; it replaces "two days per run", owner 2026-12-17, open question 6).** Each run checks four days, each on its own:

- **Today.** That is the cron's ET date (`getETDateStr`).
- **The three trading days before it,** called looks 1, 2 and 3. Look 1 is `priorTradingDay(today)` in `src/data/marketHours.ts`, which skips weekends and full-day holidays and counts half days; look 2 is `priorTradingDay` of look 1, and look 3 of look 2. On a Monday, look 1 is the Friday before. On a holiday's run, look 1 is the day before the holiday. `REPAIR_LOOKBACK_DAYS = 3` (see Constants).
- **Shadow checks.** Shadow is decided per check, by its date: a check whose date is before its source's `checkFrom` (`isBeforeCheckFrom`; `spx_flow` is `not_yet` today, see "Not in scope") is a shadow check. Shadow checks run on today and look 1 only: a shadow check writes nothing, so a later look would only repeat its report and its alert. On looks 2 and 3 a date before `checkFrom` is not checked (no fetch, no report entry).
- **The last look.** A check is its day's last look when today is a trading day, the run is at or after today's close cutoff plus `REPAIR_START_DELAY` (the point from which today's own check runs), and it is a real check on look 3 or a shadow check on look 1. A manual run before that point has no last look: the scheduled run checks the same days after it (spec review 2, finding 5). On a holiday's run (today not a trading day) no check is a last look: the next trading day's run checks the same three days (on 2026-12-25 and 2026-12-28 both, 12-22 to 12-24).

An earlier day was already checked by its own run, so on a healthy day these passes write nothing and send nothing. The check is idempotent: after a write that landed, the stored labels match the rebuild and nothing trips; after a write that failed, the same labels still differ and the next look trips again. So the lookback is the retry. A later look trips a healthy day only if REST's answer restates past the floor after the session; Phase 0 fetched REST on 2026-12-17 for at least 30 sessions back and found no trip that an outage did not explain (see Phase 0), so looks 2 and 3 do not restate enough to trip. If one did, it would write REST's value, which is the repair's own source of truth, and email. It catches a day whose own repair, or an earlier look's, didn't happen:

- UW's REST fetch failed after its retries;
- a read or the write was rejected, or the write ran past its 60 s abort;
- Neon was unavailable;
- Vercel skipped the run.

Such a day is repaired by the next run that reaches it, with no one acting. Why (owner, 2026-12-24): the two-day design left a failed previous-day write to a manual rerun before 23:00 CT; the owner asked that it happen on its own ("make sure this is automated and not manual"). A day whose own run and all three later looks fail stays wrong, but never unseen. The rule is to stay quiet while a retry is still coming, and to email when the last chance is lost:

- A check that could not run (the REST fetch failed, REST had no flow in a minute the repair would fill with zeros (2026-12-25, check 5), neither feed has an answer for a trading minute and the labels already hold a correction or need none (2026-12-31, check 6), Neon was unavailable, or the run ran out of time, see "Order of the checks") is silent when a later look covers it. On its day's last look (see above) it emails (`net_flow_repair_unchecked`, see "A lost last look emails once").
- A check that ran and failed for a reason that does not pass by itself emails on every look: a read rejected with anything but a `TransientDbError`, an answer the repair cannot read, a REST answer with no ticks or another day's ticks, or a write rejected outright. So does a save Neon did not answer (`net_flow_repair_write_uncertain`, a warning), since it may have landed. The text says whether a later look comes.

Last looks run first, then the other earlier days oldest first, then today, so a stop seldom costs a last look, and one that does emails (see "Order of the checks").

**Build-features after a later repair (author's call, memory `feedback_always_backfill`; widened 2026-12-24).** Build-features' daily run rebuilds today only (`build-features.ts`, `mode = 'daily'`), so by the time a later look's repair lands, that day's `training_features` and `day_labels` rows were already built from the short values. Build-features closes this itself:

- Its daily run also rebuilds every day D before today for which `flow_data_revisions` holds a row with `writer = 'fetch-net-flow-history'`, `source` in `NET_FLOW_SOURCES`, and `seen_at` on or after the ET midnight that ends look 3 (the third trading day before today). D has no lower bound of its own (spec review 2026-12-24, finding 1): a day repaired on its own last look, by a run two days ago, is still rebuilt today.
  - That bound takes in the repair runs of the last two trading days, of today, and of any holiday between them (Thanksgiving's run re-checking the Wednesday lands a day before the next build-features run). Each repair is therefore seen by up to three daily runs whatever its look. The rebuild is idempotent, and a repaired day is rare (Phase 0), so the repeat costs a few seconds on those days only: the 2026-12-23 21:45 UTC daily run, one date, logged "build-features: completed" about 2 s after it started (Vercel runtime log).
  - Why repeat: a daily run whose check or rebuild failed is made good by the next daily run, with no one acting. The two-day design asked the owner to rerun build-features with `?date=`.
  - A repair made after the last daily run of its day is rebuilt by the next day's daily run. So no rerun of build-features is ever needed for a repair.
  - At most five earlier days can qualify (the oldest, look 3 of the run two trading days ago); they are built oldest first, then today, so `completeness` is today's.
- It rebuilds through the same per-date path a `?date=` run takes (`buildFeaturesForDate`, `upsertFeatures`, `extractLabelsForDate`).
- Its 21:45 UTC run comes 20 minutes after this cron's 21:25 UTC run in both seasons.
- A run with no repaired day adds one small read and no rebuild. If that read fails, today still builds, the run is `partial`, and a warning says the next daily run checks again; it names no manual step.

The repair runs after the cron's per-ticker history work, and the two parts are independent:

- Today a rejected history insert rejects the whole run. `storeRows` sits outside the try in `fetchAndStore`, and `mapWithConcurrency` is a `Promise.all`. In that case the repair would never run.
- This spec changes that. A history write that fails is caught and recorded per ticker, without a Sentry capture per ticker.
- **A Neon outage stops early (plan review, 2026-12-17).** Each store retries for about 33 s (`withDbRetry(…, 2, 10_000)` in `storeRows`), so a hung Neon across the 86 tickers (`TICKERS` on 2026-12-17, the V3 and EXTENDED lottery universes joined) at concurrency 3, which is 29 rounds of up to three, would run about 950 s (29 x 33 s), past the function's 300 s limit, and nothing after it would run. So after the first store rejection that is a `TransientDbError`, later tickers don't try to store and are recorded as transient failures. The repair is then skipped for every day (`neon_unavailable`): its reads would only wait out the same outage. The skip is silent where a later look covers the day. On each source's last look it is not, so the run sends one `net_flow_repair_unchecked` message (see "A lost last look emails once").
- After the repair (or its skip):
  - if every recorded failure is a `TransientDbError`, the first one is rethrown, so the wrapper's db-timeout path (a warning plus `cron.db_timeout`) handles a Neon outage as it does today;
  - otherwise one Sentry capture names the failed tickers and the first error, and the status follows `deriveCronStatus` (`partial`, or `error` when every ticker failed).
- A repair failure leaves the history results alone.

**Too early to repair.** The cron runs with `{ marketHours: false }`, so a manual run (the Vercel "Run" button, or a curl with `CRON_SECRET`) passes the guard at any hour. Before the close, that would insert every later label holding the morning's running total, and the pass's `DO NOTHING` would then keep them.

- So today's repair runs only when `now ≥ the close label's cutoff + REPAIR_START_DELAY` (15 minutes: 15:16:30 CT on a full day, 12:16:30 CT on an early close).
- Earlier, today's repair is skipped. The metadata says `before close`, and no alert is sent. The history work runs as before.
- An earlier day's repair (looks 1 to 3) runs at any hour, because all of its labels are already in the past.
- By the scheduled 15:25 CT run, the delay has passed, the pass's readiness wait (`MAX_WAIT_S`) is long over, and REST's last needed minute (15:01) is complete.

### Inputs

Each input is per day: today, or one of the three trading days before it (looks 1 to 3).

1. **REST minutes.**
   - **Today:** the SPY and QQQ responses the cron already fetches, taken before `isInSessionCT` drops the ticks outside 08:30–14:59 CT.
   - **Looks 1 to 3:** one more fetch of the same endpoint per source and earlier day, `/stock/<restTicker>/net-prem-ticks?date=<that day>`: SPY and QQQ for all three looks, a shadow source (SPX) for look 1 only, so seven a run while SPX is in shadow (three before 2026-12-24). They go through the same UW client and the same in-flight cap of 3 (`mapWithConcurrency`), after the history fetches. These responses feed only the repair: the history table is not written for those days (see "Not in scope"). UW serves older days on this endpoint: Phase 0 fetched 2026-11-17 and 2026-12-07 on 2026-12-17.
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
- **From 2026-12-25 (check 5),** a check whose short minutes include one where REST has no flow writes nothing. Such a minute would be replaced with zeros (all but the close-cutoff minute, which is never written but still counts; check 5), so the zero-filling this rule allows is never written.
- **From 2026-12-31 (check 6),** a minute that meets condition 3 and has no REST flow is a **hole**. Condition 1 already kept it from being short by itself; now the neighbors rule doesn't take it in either.
  - Why: otherwise an outage whose first or last minute REST lacks is never repaired. The websocket has part of that minute, so it differs, the neighbors rule takes it in, and check 5 skips the whole day.
  - The cost: when the two feeds stamped a tick on opposite sides of that one edge, it counts twice or not at all.
  - One exception (2027-01-01): the minute right after REST's last minute with flow can still be taken in, hole or not. "Last" means the last one that starts before the close cutoff. A REST answer that ends inside a minute holds that minute only in part, and nothing after it. Without the exception, a silence running into the next minute would leave that minute out, check 5 would not fire, and the partial value would be written.
  - It replaces the earlier exception for the minute that holds the close cutoff and covers what that one did: when REST stops at the minute before, check 5 still fires on the close minute (owner's rule of 2026-12-25, and the ruling in `zeroFilledMinutes`).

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

**The order (2026-12-24, spec review finding 5).** The checks that are a last look on a trading day run first: every real look-3 check and every shadow look-1 check, sources in `NET_FLOW_SOURCES` order. Then the other earlier-day checks, oldest first (look 2, then look 1), and then today's; sources in `NET_FLOW_SOURCES` order within each. With SPX in shadow: SPY look 3, QQQ look 3, SPX look 1 (shadow), SPY look 2, QQQ look 2, SPY look 1, QQQ look 1, SPY today, QQQ today, SPX today. A holiday's run keeps the same order. So a stop can cost a last look only when the stop comes from another last-look check (its read blip or uncertain write, or the history store's skip) or from the time budget, and that loss emails (see "A lost last look emails once").

**The metadata (2026-12-24).** `netFlowRepair[source] = { today, previous }`, where `previous` becomes an array of the earlier days' reports, look 1 first, each with its `date` and `look` (1, 2 or 3). A shadow source's array holds look 1 only.

Before these, for every check: when a history store failed with a `TransientDbError`, the repair is skipped (`neon_unavailable`; see "A Neon outage stops early").

The same stop applies partway through the run, to the repair's own reads. When a read (`readWsNetFlow` or `readStoredLabels`) is rejected with a `TransientDbError`, a Neon blip that outlasted the read's retries:

- That check is `neon_unavailable`: no per-source alert, the REST counts recorded as usual, and one `logger.warn` naming the source, date, day and error.
- Every later check in the run is `neon_unavailable` without a read, and this test sits at the same place, first in the order. In the order above, a blip on the eighth check (SPY today) leaves the seven earlier checks as they were and makes the last three `neon_unavailable`; a blip on the first makes all ten `neon_unavailable`, and the two other last looks (QQQ look 3, SPX look 1) email.
- A read rejected with anything else (a plain `Error`, a malformed row, an unreadable REST answer) is unchanged: `failed`, with its own per-source alert, and it does not stop the later checks.

**A failed write, split as a read's failure is (2026-12-24; owner, 14:30 CT "Split like reads", 15:45 CT "Warn on a timed-out save").** The reason the write was rejected sets what follows:

- **No answer from Neon.** A write rejected with an error `isRetryableDbError` (`api/_lib/db.ts`) accepts: the 60 s abort ("Error connecting to database: TimeoutError…", checked against `@neondatabase/serverless` 1.2.2 and a probe in spec review 2), or a connection cut mid-request. Such a write may still have landed on the server. Its check ends `write_uncertain`, and:
  - It sends ONE warning for that source and day, kind `net_flow_repair_write_uncertain`, level `warning`, the usual tags, fingerprint `['net-flow-repair', 'net_flow_repair_write_uncertain', <source>]`, text `net-flow repair: <source> <date> (<today | look n>): the save did not answer (<error>); it may have landed.` plus the ending (see "Alerting"). Why (owner, 15:45 CT): a save that landed anyway would otherwise go unannounced, because the next look then finds nothing to change, and every other correction emails.
  - It is a problem (`partial`) only on a last look; elsewhere the next look covers it.
  - Every later check in the run is `neon_unavailable` without a read, the same stop as a read's `TransientDbError`, and the run message ends `stopped early: Neon unavailable`. Why: Neon is unwell, and up to eight writing checks a run (SPY and QQQ on today and looks 1 to 3) at 60 s each would pass the function's 300 s limit; with the stop, a run waits out at most one abort.
- **Rejected outright.** Any other rejection (a constraint, a type, a bug) is that check's `failed`, with `net_flow_repair_failed` on every look, since a retry will not fix it. As a read's plain failure, it does not stop the later checks: it costs no time, and a stop would cost QQQ's check of the same day at every look (spec review 2, finding 2; settled by the main session as part of "split like reads").

**A time budget (2026-12-24, spec reviews 1 and 2).** Repair reads per run go from about 10 to about 18 (two per check), so a slow Neon that never fails outright could carry the run past 300 s, and a run killed at the limit sends no `net_flow_repair_unchecked`. So a check starts only while the run is under `REPAIR_TIME_BUDGET_MS` (150 s from the handler's start, the earlier-day REST fetches and the history part included). The budget test comes first, before the Neon stop and before every check that needs no database: every check after it ends `out_of_time`, silent unless it is a last look, and the run message ends `stopped early: out of time`. 150 s leaves room for the check already running: two reads that each still succeed on `withDbRetry`'s third attempt (about 33 s each: three 10 s attempts plus 1 s and 2 s of backoff) and a 60 s write abort, about 126 s, so the run ends by about 276 s plus its alerts. Last looks run first, so the budget costs them only when the history part has used most of it. The history part's own run time was not measured on 2026-12-24; each run's metadata records when the repair started (`repairStartMs`, milliseconds after the handler's start), so Phase 4 reads it.

- **A lost last look emails once.** A last look is as defined in "Four days per run" (none on a holiday's run, none on a run before today's close cutoff plus `REPAIR_START_DELAY`). After the checks, every source whose last-look check could not run is a problem and counts the repair `partial`: it ended `neon_unavailable` (its own read blipped, an earlier check's blip or uncertain write stopped it, or the history store's `TransientDbError` skipped the whole repair), `out_of_time`, `fetch_failed`, or `rest_incomplete` (2026-12-25, check 5). The problem item is `<source> <date> look <n>: not re-checked (<reason>)`, the reason `Neon unavailable`, `out of time`, `REST fetch failed` or `REST incomplete`. If there is at least one, the run sends ONE Sentry message, not one per source: kind `net_flow_repair_unchecked`, level `warning`, tags `component=rollups`, `alert=net_flow_repair_unchecked`, `repair_day=previous` and `source=<the lost sources joined with ",", in NET_FLOW_SOURCES order>`, fingerprint `['net-flow-repair', 'net_flow_repair_unchecked']`, and the text `net-flow repair: the last re-check did not run for <items joined ", ">.` with each item `<source> <date> (<reason>)` (a shadow source as `<source> (shadow) <date> (<reason>)`). From 2026-12-26 a `REST incomplete` item also gives check 5's counts inside its parentheses: `(REST incomplete: <shortMinutes> short minutes, <restMissingMinutes> without REST flow, first <HH:MM> CT)`, the first such minute in Central time. So the email shows whether a real outage went unrepaired (many more short minutes than minutes without REST flow) or only an edge, with no log to open (owner, 2026-12-26). From 2026-12-31 an item that check 6 ended has its own wording (see "Check 6 in the emails"). The text goes on with ` Labels of <real sources' dates> stay as their last check left them; no later run looks at them.` when a real source is lost, and the existing shadow note (`A shadow check reads and writes no flow_data, so for <shadow sources> only the report is missing.`) when a shadow source is. It names no manual step. A last-look check that ends `failed`, `write_uncertain` or skipped by check 3 or 4 already alerts through its own path and is not added to it. The same outcomes on a check that is not a last look stay silent and are no problems.
- **Check 6 in the emails (2026-12-31).** `<gap>` is `1 minute with a websocket gap and no REST flow, first 09:12 CT`, or `30 minutes with a websocket gap and no REST flow, first 09:00 CT`.
  - In `net_flow_repair_unchecked`, the item's parentheses read:
    - when the labels already held a correction: `(REST incomplete: <gap>; the labels already differ from the websocket's totals, most likely from an earlier repair, so nothing was changed)`;
    - otherwise `(REST incomplete: <gap>)`, and when the day also has short minutes `(REST incomplete: <gap>; 29 other short minutes, all under the floor)`, or `1 other short minute, under the floor`.

    An item check 5 ended keeps check 5's wording.

  - In `net_flow_repaired` and `net_flow_repair_would_write`: `; still missing: <gap>`, after the largest changes and before `report only; nothing written`. So a partial repair never reads as a whole one. The phrase `some changes came without a short minute (a rollup bug, not a feed gap)` is left out of such a text, because there a feed gap is the cause. The metadata's `changedWithoutShort` is unchanged.
- **Problem items** name the day as `today` or `look <n>`: `<source> <date> today: <problem>`, `<source> <date> look <n>: <problem>`.
- The run message: items are the problems, then `stopped early: Neon unavailable` or `stopped early: out of time` as the last item when a stop cut the checks short: on its own when there is no problem, after the problems otherwise. The history-gate message, `net-flow repair skipped: Neon unavailable`, is unchanged, and its status is `partial` from the lost last looks. The stop item also appears when the stop lands on the last check, with no check left to skip, so the run message always shows a check that went unevaluated. The status follows the problems alone.
- The history part is untouched: its rows are already stored when the repair runs.

The owner decided the silent blip and the early stop on 2026-12-17, 08:46 CT ("yes, make it silent and stop after the first failure"), the order and the lost-re-check email at 12:06 CT ("yes, build it with yesterday's checks first"), and the three-day lookback on 2026-12-24 ("A: look back 3 days"). The 2026-12-24 rules apply the 12-17 rule (quiet while a retry is coming, email when the last chance is lost) to three looks. See open questions 7 and 8.

0. **Empty grid (today only).** On a non-trading day, skip silently. This comes first, so a holiday whose `?date=` answer holds another day's ticks raises no alert, and because the next check needs the close label, which an empty grid lacks. The metadata still records the REST response's tick count and its first and last `tape_time` (see Alerting). The previous trading day never has an empty grid.
1. **Too early (today only).** Before the close label's cutoff plus `REPAIR_START_DELAY`, skip silently (see "When it runs").
   - **An answer the repair cannot read** (`summarizeRest` throws, e.g. an amount past `Number.MAX_SAFE_INTEGER` cents) fails the repair here, after the silent checks above: alert `net_flow_repair_failed` and count it `partial`. On a holiday, before the delay or while Neon is down it stays silent. Its REST counts are zeros, since no summary was read.
2. **REST fetch failed.**
   - **Today:** skip. The cron has already captured the failure through the history part.
   - **Looks 1 to 3 (2026-12-24):** the history part never sees this fetch. It is `fetch_failed` with a `logger.warn`, silent and no problem when a later look comes; on a source's last look it joins `net_flow_repair_unchecked` (see "A lost last look emails once"). Before 2026-12-24 a failed previous-day fetch alerted `net_flow_repair_failed` itself; a later look now retries it.
3. **No REST ticks.** Skip and alert (`net_flow_repair_skipped`).
4. **A REST tick dated another day than the one requested.** Skip and alert (`net_flow_repair_skipped`). This is a payload change.
5. **A minute the repair would fill with zeros (owner, 2026-12-25; Phase 3c).** This check runs after `classifyShortMinutes` and before the stored read. When a short minute has no flow in REST's answer, the check writes nothing and ends `rest_incomplete`. "No flow" means no tick in that minute (`summarizeRest`'s `minutes` has no entry), or ticks that sum to zero in all four fields.
   - **What it catches.** Such a minute can be short only through the neighbors rule ("Short minutes"), and `repairedValues` then replaces it with zeros. The one exception is the minute holding the close cutoff (15:01 CT on a full day): `repairedValues` replaces only minutes that end by the cutoff, so it never writes that minute. Check 5 still counts it (second spec review 2026-12-25, finding 2), because the owner's rule names any short minute without REST flow, and a missing close minute is also the sign that REST's answer ended inside the minute before. The minute differs from REST, so the websocket has flow in it, and the write would store zeros in its place. That is the one case where the repair writes a value REST does not support, so it is the one check 5 skips. Owner, 23:05 CT: "Skip only when it would zero", over a skip on any REST gap and over the first answer's session-minutes-only rule. An answer that ends inside a minute is caught even when the websocket was silent from that minute into the next, if it has flow again in that next minute: the next minute is a hole, and the exception in "Short minutes" takes it in (2027-01-01). If it has none, see "Known limits".
   - **Every minute of the read window counts,** the minutes before the open included: a zeroed early minute lowers every later label of the day.
   - **What it does not stop.** A REST gap away from every short minute does not stop the check, and from 2026-12-31 neither does a hole next to one, unless it is the minute right after REST's last one with flow ("Short minutes"; check 6). Those minutes cannot be short, so the repair keeps the websocket's flow in them and still repairs the day's other short minutes.
   - **It is a check that could not run.** It is silent, and no problem, while a later look comes. On a last look it is a problem with the reason `REST incomplete`, named in `net_flow_repair_unchecked` (see "A lost last look emails once"). Today is never a last look, so today's `rest_incomplete` is silent: the next run re-checks the day as look 1, with a fresh REST answer.
   - **Why silent on looks 1 and 2** (owner, 22:31 CT; spec review 2026-12-25, finding 6). It is a retry, as a failed fetch is: UW can still fill a past day's answer, and the next look reads it fresh. A hole UW never fills emails on the day's last look, two runs later. Each skip logs a warning and records its count in the metadata.
   - **Logging.** One `logger.warn` names the source, date and day, how many short minutes REST has no flow for, and the first of them. The report carries `restMissingMinutes` (that count) and `restFirstMissing` (ISO), on this outcome only, plus the existing `shortMinutes` (second spec review, finding 3). Together they show whether a skipped day lost a real outage's repair (a `shortMinutes` well above `restMissingMinutes`) or only an edge.
   - **A shadow check** follows the same rule.
   - **The neighbors rule's own case is now skipped too.** That case is REST stamping a tick one minute before the websocket does, in a minute REST has no row for (the `fetch-net-flow-history` test "counts the short minutes REST has no row for"). It now ends in this skip. It was not seen in the 68 sessions below.
   - **Why the check exists.** The neighbors rule makes a differing minute next to a short minute short too. Every minute where REST has no flow and the websocket has some differs, so one short minute at the edge of such a stretch turns the whole stretch short, and it is replaced with zeros. A probe on 2026-12-25 used the shipped functions (`docs/tmp/net-flow-repair/probe-rest-ends-early.ts`, untracked):
     - REST ending at 14:50 CT on 12-23, plus a 12 s websocket gap in that minute, gave 12 short minutes and 3 updated labels;
     - the close label's `ncp` fell from 3,920,000.00 to 3,815,000.00;
     - the next look with a complete answer writes it back (`probe-rest-ends-early-heal.ts`), but a hole REST never fills would stay.

     The Phases 1–2 ship review raised the case on 2026-12-17 (recommendation 1). The main session deferred it to the Phase 3 gate, and it was not put to the owner there.

   - **Evidence that it skips no healthy day.** The 68 REST answers saved since 2026-12-17 (`docs/tmp/net-flow-repair/rest/`, untracked) were checked against the websocket files beside them (`ws/`). They cover SPY and QQQ for 30 sessions each, 11-04 to 12-16, and SPX for 8 sessions, 12-15 to 12-24; three of them fall on the two half days (SPY and QQQ on 11-27, SPX on 12-24).
     - No minute, before the open or in session, has websocket flow and REST no tick or an all-zero tick, so check 5 would have skipped none of them. (In one minute, SPY 11-27 at 08:25 CT, both feeds have ticks that sum to zero, so they agree.)
     - Phase 2's live runs read `shortMinutesWithoutRest` 0 on every session.
6. **A trading minute neither feed has an answer for (2026-12-31; Phase 3d).** Owner, 23:53 CT: "Fix what it can".

   **The bug it fixes.** A minute is short only when REST has flow for it. So when the websocket missed a minute and REST's answer lacks it too, the feeds agree on nothing, the minute isn't short, and R holds the websocket's low total. Two things follow:
   1. **A later look undoes a repair.** The websocket is down from 09:00 to 09:30 CT, and today's look repairs the day from a full answer. Look 1 gets an answer without those 30 minutes. R is the low total again, the day trips, and the low values are written back.
   2. **An outage no answer covers goes unnoticed.** Each look ends `evaluated` with 0 short minutes, and not even the last one emails.

   **The rule:**
   1. After check 5, `unansweredMinutes` lists every **trading minute** that is a hole ("Short minutes"): a no-tick stretch of at least `SHORT_GAP_S` overlaps it, and REST has no flow for it, as check 5 defines that. A partly silent minute counts: with a 33 s gap inside one minute, REST's missing minute would undo the repair just the same. The silence counts only up to the end of the trading span (2027-01-01): no label reads past the close label's cutoff, so a stretch wholly after it doesn't list the close minute. `SHORT_GAP_S` is measured on the whole stretch, not on the part before the cutoff. The close minute itself stays a trading minute: dropping it would let a later answer undo a repair.

      Trading minutes are those that start from 08:30 CT up to (not including) the close label's cutoff, so the last one is 15:01 CT on a full day. For a source whose options trade before the open (`spy_flow`, `qqq_flow`) they also run from 06:30 up to (not including) 08:25 CT. SPY and QQQ options pause between the 08:25 CT minute and 08:30, and `SPX` has no flow before 08:30.

   2. **No such minute:** go on to check 7, as before.
   3. **At least one:** read the stored rows and compare them with the plain websocket recompute, before any decision. The labels **hold a correction** when some stored row differs from its plain value in `ncp`, `npp` or `net_volume`, or has no plain value. A grid label with no stored row doesn't count: the repair would have inserted it.

      | Labels hold a correction | Day trips    | Outcome                                                             |
      | ------------------------ | ------------ | ------------------------------------------------------------------- |
      | yes                      | not computed | `rest_incomplete`: nothing written                                  |
      | no                       | yes          | `evaluated`: written, and the email names the minutes still missing |
      | no                       | no           | `rest_incomplete`: nothing written                                  |

   **Worked example.** The websocket is down from 09:00 to 09:30 CT. Today's answer covers 29 of the 30 minutes: the 29 are written, and the email ends `still missing: 1 minute with a websocket gap and no REST flow, first 09:12 CT`. If tomorrow's answer lacks that minute again, or all 30, nothing changes. When an answer covers all 30, the day has no hole, so it runs as usual and the last minute is filled in if it is at or over the floor.

   - **Why compare stored rows with the recompute.** They are equal unless something corrected them: in 18 saved SPY and QQQ sessions (12-16 to 12-29) all 1,782 live labels equal it. So no lookup in `flow_data_revisions` is needed, the check reads nothing it didn't read before, and the time budget is unchanged. One other thing makes a label differ: the rollup wrote it a tick too early, which a uw-stream redeploy can cause (`rollups.ready`'s docstring). Then a day never repaired is left alone too. That errs on the safe side: nothing wrong is written, the next full answer repairs the day, and the last look emails.
   - **A shadow check** follows the same rule. Its stored side is the plain recompute, so it never holds a correction.
   - **When it ends `rest_incomplete`, it is a check that could not finish,** on check 5's terms: silent and no problem while a later look comes, a problem with the reason `REST incomplete` on a last look, named in `net_flow_repair_unchecked`. It never stops the run's later checks. So a minute still missing on the last look always emails, after a partial repair too. Check 5 comes first and is unchanged: when it fires, check 6 doesn't run.
   - **Logging.** One `logger.warn` whenever a minute is listed, with the source, date, day and the report fields (see the metadata list under "Alerting").
   - **Evidence** (2026-12-31 and 2027-01-01; local files only, scripts in `docs/tmp/net-flow-undo/`, untracked). 88 saved answers with their websocket files: SPY and QQQ for 38 sessions each, 11-04 to 12-29, and SPX (websocket `SPX` and `SPXW` together) for 12, 12-15 to 12-31; half days included.
     - **As saved** (`rest-holes.mjs`, `keep-replay.ts`): no trading minute is a hole, and every short-minute list is the same with the new neighbors rule, so nothing changes. Before the open, SPY's and QQQ's REST starts at 06:30 CT every time and lacks only minutes from 08:25 to 08:29 CT.
     - **With a 30-minute outage cut into each session** (`keep-replay.ts`), repaired from the full answer: a second answer that lacks the outage makes today's code undo the repair in 88 of 88.
     - **Random outages** (`simple-sweep.ts`): 1,232 made-up outages, 1 to 45 minutes long, each with one or two answers full of holes and then a complete one; some with labels missing or one written too early. The new rule never changed a repaired day on an answer with a hole, no minute went unreported, and the complete answer always finished the repair. The second answer left the day further from its true labels in 570 runs with today's code and in 11 with the new rule. All 11 are a day's first, partial repair (see the limits).
     - **Why the no-tick stretch alone can't be the test:** on every day it overlaps the 08:30 CT minute, because the quiet before the open runs into it.
   - **Known limits.**
     - A partial repair can leave a label further from the truth than the outage did, when the minutes still missing run the other way. The email names them, and today's code does the same with no such word. The owner chose it over skipping the day.
     - An answer that fills an old hole but has a new one is refused once the labels hold a correction, and so is one that covers a second outage but lacks the first. The next look tries again. After the last look the day stays as it was, with the email.
     - After a complete answer, a minute that was missing is written only when the day trips, so a remainder under the 1% floor stays. The floor is the owner's (2026-12-17).
     - A later answer that has a minute but with less flow still replaces the value, as today. No saved file shows whether that happens.
     - When the websocket died before the close and REST lacks the rest of the day, the missing labels are inserted with the last known total, as today. Such rows equal the recompute, so a better answer still updates them.
     - The 08:25 CT minute isn't counted. REST had flow in it on 46 of 78 SPY and QQQ days, so a hole there can't be told from a quiet minute. So a later answer that lacks the 08:25 CT minute can still lower a repaired day by what that minute held. Where the websocket has part of it and a minute next to it is short, this is new: check 5 used to skip such a day. That minute held at least 1% of the day's largest value on 1 of the 78 days (SPY 2026-12-24, 2.7%).
     - Check 5 still skips a day when REST lacks a minute right next to an outage that the websocket has whole, or the closing minute (owner, 2026-12-25; open question 11).
     - An outage that ends in the minute just after REST's last one is skipped whole, not partly repaired: check 5 takes it for a cut-off answer. In 440 made-up first answers that happened 3 times, all three cut off inside a minute. The skip keeps that part value out, at a price: after that first answer each of the three days was further from its true labels than it would have been without this exception. The code before this branch skips all three too. After a complete later answer all three were as close or closer.
     - When REST is cut off inside a minute and the websocket has no flow in the next minute either, a day with no correction gets the cut-off value, as it did before this branch. A day that holds one is left alone when the websocket was silent in that next minute too (check 6).
     - A trading halt in options silences both feeds rightly. Its minutes are listed, so its day may email although nothing is wrong. No halt is in the saved sessions.
     - Every saved session is on standard time. The window is fixed on the exchange's clock, so daylight time should not move it; no saved session shows it.

7. **Otherwise,** read the stored rows (unless check 6 did), compute and decide.

### Alerting

The Vercel app and uw-stream share one Sentry project: the 2026-11-18 auth-alert test hit project 4511060900642816 from a Vercel cron path and from uw-stream. Workflow 6507899, "uw-stream: rollup alarms (every event)", was read back on 2026-12-17. It triggers on every event, has one filter (`tagged_event` `component eq rollups`, with no environment or service condition) and sends email. So no new rule is needed.

Every alert but one is one message per source and day, tagged `component=rollups`, `alert=<kind>`, `source=<spy_flow|qqq_flow>` and `repair_day=<today|previous>`; an earlier day's (2026-12-24) also carries `repair_look=<1|2|3>`, and its text names the date and the look. The exception is `net_flow_repair_unchecked`, which is one message per run (see its bullet):

- **`net_flow_repaired`**: the repair wrote rows. The message names:
  - the date, and for an earlier day, its look (2026-12-24: "re-check, look <n> of 3");
  - the labels inserted and updated;
  - the short minutes: their count, and the first and last, in CT;
  - the largest change in `ncp` and in `npp`, each with its label;
  - whether any change came without a short minute;
  - from 2026-12-31, the minutes still missing (check 6, "Check 6 in the emails").
- **`net_flow_repair_would_write`**: Phase 2 only. Same text, plus "report only; nothing written". As built (Phase 3, rulings P3-1 and P3-2): the kind stays for SHADOW checks (`spx_flow` before its start date), which never write: a shadow check that trips sends it, with "(shadow)" in the text and the `shadow` tag. A real check that trips writes and sends `net_flow_repaired` instead.
- **`net_flow_repair_failed`**: a read was rejected, a write was rejected outright (not `isRetryableDbError`, see "A failed write, split as a read's failure is"), or REST's answer could not be read. The cron returns `partial`, with a message that names the source and the day. A `TransientDbError` on a repair read never sends it, on any day: that is `neon_unavailable` (see "Order of the checks"). An earlier day's failed REST fetch no longer sends it (2026-12-24; check 2). An empty error message reads "unknown error". Its text (2026-12-24) ends with what happens next, and never with a manual step:
  - when the check is not a last look: `The next run re-checks <date>.`;
  - on a last look: `This was the last re-check of <date>; no later run looks at it.`
  - The rerun sentence of the two-day design ("To retry, run fetch-net-flow-history again in Vercel before 23:00 CT today, then run build-features with ?date=…", `rerunNote` in `api/cron/fetch-net-flow-history.ts`) is removed, from this alert and from `net_flow_repair_unchecked`.
- **`net_flow_repair_skipped`**: checks 3 and 4 above. Its text ends as `net_flow_repair_failed`'s does (2026-12-24).
- **`net_flow_repair_write_uncertain`** (2026-12-24, owner 15:45 CT): a write Neon did not answer; it may have landed. Level `warning`, one per source and day, text and ending as in "A failed write, split as a read's failure is". A `partial` problem only on a last look.
- **`net_flow_repair_unchecked`** (2026-12-24): at least one last-look check could not run (Neon unavailable, out of time, its REST fetch failed, or, from 2026-12-25, REST had no flow in a minute the repair would fill with zeros, or, from 2026-12-31, neither feed has an answer for a trading minute and the labels already hold a correction or need none). The one alert that is per run, not per source and day: `source` joins the lost sources with `,`, `repair_day` is `previous`, the level is `warning`, and the fingerprint is `['net-flow-repair', 'net_flow_repair_unchecked']`, so one run's loss is one issue. The text names each lost source with its date and reason (a `REST incomplete` reason with check 5's counts, 2026-12-26, or check 6's, 2026-12-31), and that the day stays as its last check left it; it names no manual step (see "A lost last look emails once"). The last look is why this one emails while the same outcome on an earlier look does not.

An alert reports what the statement did. `net_flow_repaired` is built from the write's `RETURNING` rows, not from the decision. So a second run of the same day, which writes nothing, sends nothing.

**Status.** The run's status is the worse of the history part's and the repair's (`error` > `partial` > `success`).

- A repair that fails, or is skipped by check 3 or 4, counts as `partial`. So does a last-look check that could not run (2026-12-24: `neon_unavailable`, `out_of_time` or `fetch_failed` on a last look; 2026-12-25: `rest_incomplete`), and a last-look `write_uncertain`: it is a problem, with its own message item and the one `net_flow_repair_unchecked` alert.
- A skip by check 0 or 1 counts as `success` for the repair, and so does today's skip by check 2: that fetch failure is already `partial` through the history part. So does `neon_unavailable`, `out_of_time`, `fetch_failed`, `rest_incomplete` (2026-12-25) or `write_uncertain` on a check that is not a last look (2026-12-24), and the run message says so: `stopped early: Neon unavailable` or `stopped early: out of time` as the last item of `net-flow repair: …` when a stop cut the checks short. When a history store failed with a `TransientDbError` (the repair never ran) the message is `net-flow repair skipped: Neon unavailable`, and the status is `partial` from the lost last looks.
- The run's message names each part that wasn't `success`.

The cron's metadata gains, per source and day:

- the short-minute count;
- the pre-open short-minute count;
- how many short minutes have no row in REST's answer (`shortMinutesWithoutRest`, Phase 2): the minutes the neighbors rule fills with zeros, counted before anything writes;
- labels inserted and updated (or "would" counts in Phase 2);
- the largest difference;
- whether the day tripped;
- the REST tick count, duplicate count, first and last `tape_time`, and the first `date` on the answer that is not the requested day (`restOtherDay`, null when every tick has it). These are recorded on every run, holidays and skips included;
- on a `rest_incomplete` check only (2026-12-25): how many short minutes REST has no flow for (`restMissingMinutes`), and the first of them (`restFirstMissing`, ISO); `shortMinutes` is set on this outcome too. On an `evaluated` check `shortMinutesWithoutRest` is now always 0, since a short minute REST has no row for ends the check at check 5. From 2026-12-31 a `rest_incomplete` from check 6 has neither of the pair;
- from 2026-12-31, whenever check 6 lists a minute, whatever the outcome: how many (`unansweredMinutes`), the first of them (`firstUnanswered`, ISO), `shortMinutes`, and `heldCorrection: true` when the labels already held one.

### Not in scope

- **Days before ship.** The cron repairs today and the three trading days before it (2026-12-24), so its first run with writes also covers the three sessions before it. Phase 0 lists the short minutes on every session since the cutover (2026-12-16). If an earlier one has some, the owner decides.
- **The earlier days' history rows.** The re-checks fetch only SPY, QQQ and SPX for the earlier days, so it doesn't re-store `net_flow_per_ticker_history`. When Vercel skips a run, no cron stores that day's history for any of the 87 tickers, as today; `scripts/backfill-net-prem-ticks.mjs --from --to` fills it by hand. Re-storing it automatically would take the full 87-call fetch a second time each day. That gap predates this spec.
- **A `?date=` override** for re-running an older day (see open question 6).
- **`spx_flow`** (see Parity).
  - _As decided (2026-12-21):_ the owner chose "SPX joins the repair" when the parent plan's Task 11 retired the SPX cron. It joins report-only, with its websocket read on `SPX` and `SPXW`, because REST's `SPX` is their sum. Until its rollup cutover the check runs in shadow, against the websocket-only rebuild instead of `flow_data` (owner, 2026-12-22). It writes only after 5 clean shadow sessions, Phase 0's replay has been run on SPX, and the owner says yes to that source. A clean shadow session also shows no websocket loss against REST inside its `SPX`-only quiet stretches, since a stall under the stale alarm's 120 s is neither repaired nor alarmed (owner, 2026-12-22). _Superseded 2026-12-29 (owner: "Show all mismatches"):_ that test is dropped, since mismatches turned out not to cluster in quiet stretches; a shadow session counts when its repair check is clean, and the write question shows every `SPX` minute where the websocket differs from REST, in either direction. The parent plan's Task 11 (commit B1) and this plan's Phase 3 gate carry the details.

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
- **Build-features.** `api/cron/build-features.ts`: the daily run adds the previous trading day when a net-flow repair of it landed after that day ended (see "Build-features after a later repair"; Phase 3b widens it). Tests:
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
    - the first live run also corrects the session before it, if that session trips (three sessions with Phase 3b);
    - the original values stay in `flow_data_revisions`;
    - every correction emails.
- **Push.** After the yes, push in the uw-stream window (16:00–16:45 CT on a weekday, or Friday 16:00 to Sunday 16:45 CT; CLAUDE.md, owner rule 2026-12-22, which supersedes the older 15:06 CT bound; the README redeploys uw-stream).

### Phase 3b: look back three days (owner, 2026-12-24; owner read)

Gate: the owner's yes to this diff, asked again because it changes code the owner had read. It ships with Phase 3, in one push.

- **Cron.** `api/cron/fetch-net-flow-history.ts`: the checks run last looks first, then the other earlier days oldest first, then today ("Order of the checks"); the write-failure split (`write_uncertain` with its warning and stop; an outright rejection does not stop); the time budget and `repairStartMs`; the last look's trading-day and after-close condition; one REST fetch per source and earlier day (a shadow source, look 1 only); a write Neon did not answer stops the later checks (`write_uncertain`; a write rejected outright does not); the silent-unless-last-look rule for checks that could not run; the `net_flow_repair_failed` endings; `net_flow_repair_unchecked` for lost last looks; `rerunNote` removed. `REPAIR_LOOKBACK_DAYS = 3` beside `NET_FLOW_SOURCES` in `api/_lib/net-flow-labels.ts`. Tests: the order and the fetched dates (the 2026-12-28 run checks 12-24, 12-23 and 12-22; a run after a holiday skips it); a holiday's run has no last look; a look-1 or look-2 `neon_unavailable`, `out_of_time` or `fetch_failed` is silent and no problem; the same on look 3 is one `net_flow_repair_unchecked` naming the source, date and reason; a write rejected outright is `failed` and the later checks still run, while a write Neon did not answer (the 60 s abort) is `write_uncertain` and makes every later check `neon_unavailable`; the `failed` endings on today, look 1 and look 3; a shadow source checks today and look 1 only, and its lost look 1 emails; no alert text contains "23:00" or "?date=".
- **Build-features.** `api/cron/build-features.ts` and `api/_lib/net-flow-repair-store.ts`: `previousDayRepairedAfterIt` becomes a read of the repaired days ("Build-features after a later repair"), returning the dates oldest first; the daily run builds them, then today. Tests (pglite, `SET TimeZone = 'America/Chicago'`): a revision seen on or after the ET midnight ending look 3 adds its day when the day is look 3 or later and before today; one for a day before look 3 seen after that midnight is added too (finding 1); one seen before that midnight, one for today, and one by another writer add nothing; a holiday's run's revision (Thanksgiving re-checking the Wednesday) is still seen by the Friday run. Cron tests: two repaired days are built oldest first, then today; a rejected read still builds today, is `partial`, and its warning names no manual step.
- **Stale text.** `writeNetFlowRepair`'s doc comment (a timeout is no longer `failed`), and the plan's Architecture paragraph, change with it.
- **Tests that change.** The Phase 2 and 3 tests that pin the two-day rules change with it: a failed previous-day fetch alerting `net_flow_repair_failed` (now silent on looks 1 and 2, `net_flow_repair_unchecked` on look 3), the rerun sentence in both alerts, the four-check order and stop examples, `previousDayRebuilt` and the previous-day lookup.
- **Docs.** The cron's header and the store's header, the uw-stream README's "After an outage." bullet and `docs/ARCHITECTURE.md`'s two rows say three earlier days and no rerun.

### Phase 3c: skip an incomplete REST answer (owner, 2026-12-25; owner read)

Gate: the owner's yes to this diff, because it changes code the owner read for Phase 3. Aim: ship before Mon 2026-12-28 15:25 CT, the first scheduled run that can write after it is built. A Monday push must land by about 15:10 CT so CI's Deploy Gate clears first. Missing that run does no lasting harm: a day the old code zero-fills is written back by the next look on the new code once REST is complete (heal probe, `docs/tmp/net-flow-repair/probe-rest-ends-early-heal.ts`). So a late yes waits for the next run instead of rushing a push.

- **Repair module.** `api/_lib/net-flow-repair.ts` gains a pure function for check 5: of the short minutes, the ones where REST has no flow (no tick, or ticks summing to zero in all four fields), sorted. Tests, as an input/output table:
  - no short minutes gives none;
  - short minutes that all have REST flow give none;
  - a short minute REST has no tick for is listed;
  - a short minute whose REST ticks are all zero is listed;
  - a mix lists only those, sorted;
  - a short minute before the open is listed as any other (there is no time window);
  - fed `classifyShortMinutes`' result on the probe's case, it lists 14:51 to 15:01 CT (11 minutes; the cutoff is 15:01:30 CT, and 15:01 is listed though `repairedValues` never writes it, so 10 of the 11 would be zeroed).
- **Cron.** `api/cron/fetch-net-flow-history.ts` runs check 5 between `classifyShortMinutes` and the stored read. `RepairOutcome` gains `'rest_incomplete'`, `LostReason` gains `'REST incomplete'`, and `RepairReport` gains `restMissingMinutes` and `restFirstMissing`, and the outcome carries `shortMinutes`. The check never stops the run. Tests:
  - Today's check, on the probe's case, ends `rest_incomplete`. It reads no stored rows and calls no write, sends no alert, logs one warning, and the status is `success`.
  - Look 1 (2026-12-24, a half day, close cutoff 12:01:30 CT), with REST ending at 11:50 CT and a 12 s gap in that minute, ends `rest_incomplete` and is silent.
  - The probe's case on look 3 is `partial`, with one `net_flow_repair_unchecked` naming `spy_flow <date> (REST incomplete)`. The run's later checks still run and end `evaluated`, and the run message has no `stopped early`.
  - A shadow look 1 (`spx_flow`, 12-24 as above) behaves the same, with the shadow note.
  - A pre-open case skips: REST has no tick at 08:10 CT where the websocket has flow, and 08:09 CT has a 12 s gap and differs.
  - An all-zero case skips: REST rows of all zeros from 14:51 CT, with the probe's half-size 14:50 CT minute and its 12 s gap. The half-size minute matters, because a 14:50 equal to the websocket's makes no minute short.
  - These still evaluate:
    - a complete answer with the same gap: the check does not fire on a gap alone;
    - a REST hole at 13:00 CT away from any gap, plus a websocket outage at 09:00 CT that REST covers. The outage is repaired, and the hole does not stop it.
  - On a holiday's run, a look-3 `rest_incomplete` is silent.
  - The existing test "counts the short minutes REST has no row for, and nothing else changes" now expects `rest_incomplete`, because its case is exactly the one check 5 skips.
- **Docs.** The cron's header and the comments that list the three old reasons or say the neighbors rule writes zeros, `docs/ARCHITECTURE.md`'s `fetch-net-flow-history` row, and the uw-stream README's repair paragraph ("A check that could not run"). The README edit redeploys uw-stream, so it goes in its own commit and is pushed in the uw-stream window.

### Phase 3d: an answer with a hole can't undo a repair (owner, 2026-12-31; owner read)

**As built, 2027-01-01.** Owner's yes at 17:33 CT, pushed at 17:43 CT (80cb76437 to 360bb539d), live at 17:56 CT with CI green. uw-stream restarted on the README commits and came back healthy. The first run with this code is Monday 2027-01-04, 15:25 CT. It checks that day and 12-29 to 12-31.

Gate: the owner's yes to this diff, because it changes code the owner read for Phases 3 and 3c. There is no history to repair: on 2026-12-31 `flow_data_revisions` held no row for the three sources, so the repair had never written and nothing had been undone.

Two tasks, in this order, each with its tests in the same commit, pushed together.

**Task 1: the pure modules.**

- `api/_lib/net-flow-labels.ts`:
  - `NetFlowSource` gains `tradesPreOpen: boolean`: true for `spy_flow` and `qqq_flow`, false for `spx_flow`. The parity fixture pins only the keys and the websocket tickers, so it doesn't change.
  - `netFlowTradingSpans(date, tradesPreOpen)` returns check 6's trading minutes as `{ startMs, endMs }` spans, from the module's own ET helpers and the grid. Tests: a full day, a half day, with and without `tradesPreOpen`, a day on each side of a DST change, and a date that is no trading day throws as `netFlowSessionStartIso` does.
- `api/_lib/net-flow-repair.ts`. `hasFlow` and the silence test have one copy each, shared by `classifyShortMinutes` and `unansweredMinutes`.
  - `classifyShortMinutes`: the neighbors rule doesn't take in a hole, except the minute right after REST's last one with flow before the close cutoff. Its signature stays. Tests: with REST flow later in the day, a hole at the first, the last and an inner minute of an outage leaves the other minutes short and itself out; REST-less minutes the websocket has whole still join; the minute right after REST's last one joins, whether REST has no row there, a row of zeros, or flow again only after the cutoff, so a cut-off answer reaches check 5; the close minute joins when REST stops at the minute before.
  - `unansweredMinutes` takes REST's minutes, the gaps and the spans, and returns the listed minutes, sorted. Tests:
    - no gap gives none, whatever REST lacks, and a gap REST covers gives none;
    - a 30-minute gap REST lacks gives all 30;
    - a 33 s gap inside one minute REST lacks gives that minute, though the websocket has flow in it;
    - a 9 s gap gives none, and a 12 s gap across a minute edge gives both minutes when REST lacks both;
    - a REST row of all zeros counts as no flow;
    - for SPY, 06:30 and 08:24 CT can be listed, and 06:29 and 08:25 to 08:29 CT can't; for SPX, nothing before 08:30 CT can;
    - the minute that holds the close cutoff can be listed and the next one can't, on a full day and on a half day;
    - a silence wholly after the close cutoff isn't listed and one that starts before it and runs past it is, on a full day and on a half day.
  - `holdsCorrection` takes the grid, the plain values and the stored rows. Tests: equal rows give false; a difference in each column alone gives true; a stored row with no plain value gives true; a grid label with no stored row, and a stored row off the grid, give false; `valuesAsStored(plain)` gives false.
  - `repairAlertText` takes the listed minutes and adds `still missing: <gap>` as "Check 6 in the emails" has it, without the rollup-bug phrase. `<gap>` comes from one exported function, which the cron uses for the other email. Tests: one and many minutes, with and without `report only`, and no minute leaves today's text as it is.

**Task 2: the cron and the docs.**

- `api/cron/fetch-net-flow-history.ts`: checks 6 and 7 as written in "Order of the checks". `LostCause`'s `REST incomplete` becomes one of two shapes, check 5's counts or check 6's. Tests:
  - **The bug, end to end:** the day was repaired and look 1's answer lacks the outage. The check ends `rest_incomplete` with `heldCorrection`, writes nothing, sends no alert, and the status is `success`. On today's code this test writes.
  - The same for an outage at 07:10 CT, and for a repaired day whose next answer covers a second outage but lacks the first.
  - **A partial repair:** REST lacks one minute of a 30-minute outage, once inside it, once at its start and once at its end. The others are written, the outcome is `evaluated`, and the email names the missing minute.
  - After that partial repair: a look with the same hole writes nothing, and on look 3 emails; a look with a complete answer fills the minute in.
  - **The outage nobody answers:** `rest_incomplete`, silent on today and looks 1 and 2; on look 3 `partial` with one `net_flow_repair_unchecked`, and the run's later checks still run.
  - **The websocket dead from 14:30 CT and REST ending at 14:29:** the seven missing labels are inserted, the email names the missing minutes, and a next answer that lacks one minute still updates them.
  - **A label written too early on a day never repaired, and a hole:** nothing is written; a complete answer on the next look repairs the day.
  - Each wording in "Check 6 in the emails", the singular ones included.
  - Check 5 and a hole on the same day: check 5's outcome, wording and report, with no stored read.
  - A shadow check (`spx_flow`): `would_write` with the missing minute when it trips, and `rest_incomplete` with the shadow note on its last look when it doesn't.
  - The stored read rejected on a day with a hole: a `TransientDbError` ends `neon_unavailable` and stops the later checks, anything else is `failed`.
  - A normal SPY day, with both feeds silent before 06:30 CT and from 08:26 to 08:29 CT, is `evaluated` with none of the new fields.
  - **Existing tests.** Every assertion stays. Two fixtures have a gap wider than the one minute their REST answer covers, so the new text would name the rest: "today's repair gets the raw REST answer, before the in-session filter" (14:59:50 to 15:02:00 CT) and "counts a short minute before the open apart, writes the repair and reports what the statement did" (06:59:40 to 07:01:20 CT). Narrow the gap or add REST rows for the neighbors. A fixture elsewhere with the same shape gets the same treatment; the rule is never loosened to fit one.
- **Docs.** The headers of the cron and the repair module, `RepairReport`'s comment, and `docs/ARCHITECTURE.md`'s `fetch-net-flow-history` row if its wording no longer holds.

**After the review:** the shipped functions over the 88 saved sessions, as saved and with random outages, give the results under "Evidence" (read-only, local files).

Run 2027-01-01 with the branch's own functions (`shipped-as-saved.ts`, `shipped-sweep.ts`): 88 of 88 short-minute lists as before, no unanswered minute, check 5 never; over 1,232 made-up outages the second answer made the day worse 570 times with the old code and 11 with the new, no repaired day changed on an answer with a hole, and a complete answer always finished the repair. After the second answer the new code was closer to the truth in 536 runs, the old in 312, equal in 384. Run again after the two rule changes of 2027-01-01 (the minute after REST's last one, and silence only up to the close cutoff): the same figures. Neither shape is in the saved sessions, and the sweep drops whole minutes, so it makes no answer that ends inside a minute; the unit tests cover that.

**A separate commit:** the uw-stream README's sentence "REST incomplete: a short minute REST has no flow for…". It is pushed in the uw-stream window, because a README edit redeploys uw-stream.

### Phase 4: first live week with writes (read-only)

- Each run's metadata shows the repair evaluated for both sources.
- On a healthy day: 0 writes and no alerts.
- The first run that trips is checked by hand against the websocket ticks and the REST minutes for one label (memory `feedback_spot_check_backfill_output`).
- From Phase 3c on, a `rest_incomplete` check (2026-12-25, finding 6):
  - On today or looks 1–2 it is silent and is recorded. It passes if a later look of the same day ends `evaluated`.
  - On a last look it emails. The owner hears the same day, with `shortMinutes`, `restMissingMinutes` and `restFirstMissing`.
  - A `shortMinutes` well above `restMissingMinutes`, or any `unansweredMinutes` (2026-12-31), means some real flow is still missing, unless options were halted. Then REST for that day is read again, outside 08:15–15:30 CT.

## Data dependencies

- **Tables:** `flow_data` (written in Phase 3), `flow_data_revisions` (appended in Phase 3; read by build-features), `ws_net_flow_per_ticker` (read), `training_features` and `day_labels` (rebuilt for a repaired previous day in Phase 3; for every recently repaired day from Phase 3b).
- **Unchanged:** `vercel.json`.
- **Changed:** `.github/workflows/ci.yml`, one filter line.
- **None needed:** no migration and no new environment variable.
- **Constants:** `SHORT_GAP_S` and `REPAIR_FLOOR` are module constants (R7), confirmed by Phase 0 and Phase 2.
- **UW REST:** seven more calls a day (2026-12-24): SPY and QQQ for each of the three earlier days, and SPX for look 1 while it is in shadow (nine once SPX writes). They share the cron's in-flight cap of 3. Before 2026-12-24 it was three.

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
8. ~~**Owner: a failed previous-day write needs a manual rerun before 23:00 CT.**~~ **Settled 2026-12-24, ~13:55 CT: (A) look back three trading days** ("make sure this is automated and not manual"; dialog "A: look back 3 days"). The Phase 3 final review had found that following the rerun alert left the day's features stale, and the fix wave had put the build-features rerun into the alert's text; a side agent's note to the owner pointed out that this made the retry a manual chore. The options were: (A) each run re-checks the previous three trading days, so a failed day is retried by the next runs, and build-features rebuilds every repaired day by itself; (B) a second evening run of the repair and of build-features, one extra try; (C) a table of failed days retried until they succeed, which needs a migration. See "Four days per run".
9. ~~**Owner: a REST answer that ends early or has a hole.**~~ **Settled 2026-12-25: skip the check, only where the repair would write zeros.** See check 5.
   - **22:31 CT:** "Skip incomplete REST (Recommended)". The options were:
     - skip when REST lacks any session minute where the websocket has flow (chosen);
     - skip only when REST's last tick is before the close minute, the 2026-12-17 review's rule, which leaves a mid-session hole writing zeros;
     - leave it, relying on the `net_flow_repaired` warning and the next look's re-check.
   - **23:05 CT, after spec review 2026-12-25:** "Skip only when it would zero (Recommended)". The review found three gaps in the first rule. A missing REST minute before the open, and an all-zero REST row, still wrote zeros. And an unrelated REST gap threw away a correct repair. The options were:
     - skip only when a short minute has no REST flow, at any time of day (chosen);
     - skip on any REST gap or zero row in a minute with websocket flow, at any time of day;
     - keep the first rule.

     None of the three would have skipped any of the 68 saved sessions.
10. ~~**Owner: a gap REST can only partly fill.**~~ **Settled 2026-12-31, 23:53 CT: "Fix what it can (Recommended)".** The options were:
    - fill what REST covers when the day isn't repaired yet, say what is still missing, and let no answer with a hole change a repaired day, at the price of one small extra lookup (chosen);
    - skip the whole day until an answer covers every missed minute. Simpler, but a minute that never arrives costs the day every other minute too.

    As designed it needs no lookup: the stored rows show a correction by themselves (check 6). Two other designs were tried and dropped on 2027-01-01. The lookup's extra read didn't fit the time budget, and a save that only filled missing labels with the last total counted as a repair. Protecting each five-minute piece by itself allowed more repairs, but it took a label written too early for a repair and could spread that error (spec reviews 2 and 3).

    Not offered: keeping each answer's minutes to fill a later answer's holes. It needs a store for the minutes before 08:30 CT, which `net_flow_per_ticker_history` doesn't hold, for a case not seen in 88 sessions.

11. **Owner: a REST hole right next to an outage, in a minute the websocket has whole** (spec review 3, finding 5). Default: **leave it**, as decided on 2026-12-25 (open question 9). The websocket misses 09:00 to 09:30 CT, and REST has those 30 minutes but lacks 09:30. Check 5 then skips the day on that look, although the repair needs nothing from REST for 09:30. The next look asks again, and the last one emails. The same happens when REST lacks only the closing minute. The alternative: the neighbors rule never takes in a minute REST has no flow for, so check 5 has nothing left to catch and goes away. Neither case was seen in 88 sessions.

## Constants

| Name                     | Value                                                                                                   | Source                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHORT_GAP_S`            | 10 s                                                                                                    | 0a Q4: healthy regular-session gaps 2 to 5 s; the one outage was 33 s                                                                                               |
| `REPAIR_FLOOR`           | 1% of the day's largest absolute R, per column                                                          | owner, 2026-12-17; Phase 0 reports both readings                                                                                                                    |
| `REPAIR_START_DELAY`     | 15 min after the close label's cutoff                                                                   | keeps a manual run before the close from inserting future labels; the scheduled run comes 8.5 min later in winter (15:25 CT) and 68.5 min later under daylight time |
| `REPAIR_LOOKBACK_DAYS`   | 3 trading days before today                                                                             | owner, 2026-12-24 (open question 8); a shadow check runs on look 1 only                                                                                             |
| `REPAIR_TIME_BUDGET_MS`  | 150 s from the handler's start                                                                          | the function's 300 s limit, less one slow check (two reads at about 33 s each, a 60 s write abort) and the alerts (spec reviews 1 and 2, 2026-12-24)                |
| Pre-open trading minutes | 06:30 up to 08:25 CT, `spy_flow` and `qqq_flow` only                                                    | 76 saved SPY and QQQ sessions, 2026-12-31 (check 6)                                                                                                                 |
| Bucket width             | 30 s                                                                                                    | every cutoff lies on a 30-second boundary                                                                                                                           |
| Grid constants           | 07:30 ET first label, 5-minute step, 09:26 ET first live run, 90 s and 300 s cutoffs, ET-midnight start | `uw-stream/src/rollups.py`, pinned by the parity fixture                                                                                                            |
