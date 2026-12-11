# Neon overnight sleep: hourly futures writes at night

**Status:** live since 2026-12-09, checked on the first two nights (see "As built")
**Owner decisions (2026-12-07):** the database should sleep at night; futures may reach Neon in hourly batches overnight (option "a"); build it as approach A below. The 2 CU compute floor stays. A hole left by a night crash is repaired by a morning run (option (b) under "Crash and failed-drain exposure").

## Goal

Let the Neon compute suspend on weeknights. From 18:00 to 05:00 CT, write futures data to Neon once an hour (at minute 3) instead of every ~20 seconds, and make the overnight snapshot cron land in the same hourly wake. That cuts roughly $30–35 a month of compute without lowering the 2 CU floor the owner keeps for the open.

## Why: the evidence

- **The compute floor is billed for every awake hour.** Endpoint `ep-fancy-sky-ajficv2h` runs at min 2 / max 8 CU (owner, 2026-11-15, uw-stream open-drain fix). Neon bills $0.106 per CU-hour on Launch, so every awake hour costs at least $0.212.
- **Weeknights never suspend.** Neon's hourly `compute_unit_seconds` for 2026-12-03 and 12-04 is exactly 7,200 (2 CU × 3,600 s) for every hour from 18:00 to 07:00 CT. The endpoint suspends after 300 s idle (`suspend_timeout_seconds` 300; Launch can only switch suspension on or off, not change the 300 s).
- **Only futures write overnight.** From Sun 12-06 16:00 CT to Mon 12-07 08:00 CT:
  - `futures_bars` received ~6 rows a minute all night, and `futures_blocks` 1 to 45 rows an hour.
  - `ws_gex_strike_expiry` started in the 05:00 CT hour, `ws_net_flow_per_ticker` and `ws_flow_alerts` at 06:00 CT, and `ws_option_trades` at 06:30 CT.
  - `dark_pool_prints` and `interval_ba_alerts` received nothing.
  - A weeknight looks the same. From Wed 12-02 18:00 to Thu 12-03 05:00 CT only `futures_bars` (346–360 rows an hour) and `futures_blocks` (1–22 an hour) were written; `ws_net_flow_per_ticker`, `ws_flow_alerts`, `dark_pool_prints` and `interval_ba_alerts` wrote nothing. (`ws_option_trades` and `ws_gex_strike_expiry` keep no rows that old to check.)
- **The futures work is tiny; its timing is the cost.** `pg_stat_statements` from 16:55 to 19:14 CT on 12-07 (139 min) recorded:
  - 443 `futures_bars` inserts, one every ~19 s;
  - 449 `futures_contract_volume` tally saves;
  - 157 `futures_snapshots` upserts.
  All futures statements together took 7.5 s of database time and wrote under 1 MB of WAL. Neon needs 300 quiet seconds, and these writes never leave them.
- **A Vercel cron keeps it awake too.** `fetch-futures-snapshot` (`*/5 * * * 0-5`) queries Neon every 5 minutes whenever futures trade. On its own it is enough to keep the compute awake.

## Goals

- On Sunday–Thursday nights, the compute is suspended for most of 18:00–05:00 CT.
- Overnight futures data in Neon is at most about an hour behind.
- A clean deploy (SIGTERM) loses no more futures bars or order flow than it does today, because shutdown writes everything held and retries a connect that meets a waking compute. (Tally volume is the exception; see `futures_trades` point 7.) A crash, or a shutdown write that fails, can lose up to an hour of bars at night instead of about two minutes: see "Crash and failed-drain exposure".
- During the day (05:00–18:00 CT) futures bars are still written every minute, as now.

## Non-goals

- Changing the 2 CU floor, the 7-day history window, or storage retention. Those are separate topics.
- Batching any other uw-stream channel. They are silent overnight (evidence above).
- Moving the nightly Railway run (07:15 UTC), which does real work.

## Anti-goals: failure even if it works

- Anything that slows uw-stream at the 08:30 CT open. The option-trade write path must behave exactly as today.
- Writing a partial bar. "Completed minutes only, `ON CONFLICT DO NOTHING`" stays.
- An empty futures panel overnight because the snapshot cron ran while bars were held. `computeSnapshot` drops a symbol whose newest bar is more than 15 minutes old (`MAX_BAR_AGE_MS` in `api/_lib/futures-derive.ts`).
- A database wake when there is nothing to write, for example an hourly write during a CME halt.
  - One exception, accepted: on a CME holiday night (Globex shut, for example Thu 12-24 until 12-25 17:00 CT) the :05 snapshot run still wakes Neon each hour, because `isFuturesMarketOpen` knows only the weekly schedule (`timezone.ts:200-208`). That is about 11 wakes on a few nights a year, still far fewer than today. uw-stream holds nothing those nights, so it makes no call. *(Author's call.)*

## Approaches (owner picked A on 2026-12-07)

- **A. Hold in the two futures handlers, and land the snapshot cron in the same hourly wake.** At night `futures_trades` keeps finished bars and the volume tally in memory, and `futures_blocks` keeps its rows. Both write once an hour on the clock, and on shutdown. The snapshot cron runs only in the first slot after each hourly write. **Chosen:** the change is confined to the only two writers that are active at night.
- **B. A general night mode in the shared `Handler` base for every channel.** This would cover a channel that starts writing at night later. But it changes the write path of the option-trade feed, which must keep up at the open. And holding at the queue level would keep up to an hour of raw futures prints, which UW re-delivers 2–11 times each, instead of folded bars. Rejected.
- **C. Buffer overnight bars in Upstash Redis and merge them into Neon in the morning.** Fresher overnight, but it needs two stores, a merge job, and readers that know about both. The owner said hourly is enough. Dropped.

## Design

### The night window

- Night is **18:00 up to 05:00 America/Chicago local time**, DST-aware, every day. Futures don't trade Friday 16:00 CT to Sunday 17:00 CT, so the window matters only on Sunday–Thursday nights.
- **Why 18:00:** the post-close crons keep Neon awake until about 17:55 CT in winter (`refit-lottery-ticker-stats` runs at 23:55 UTC). The futures session opens at 17:00 CT and makes its front-month calls then, so that hour stays in day mode. In summer (CDT) those UTC-scheduled crons run until 18:55 CT, so from 18:00 to 19:00 CDT bars are held while Neon is awake anyway: an hour of less-fresh data for no saving. Accepted, to keep one window all year. *(Author's call.)*
- **Why 05:00:** the first non-futures writes start around 05:30 CT, so premarket gets per-minute bars again.
- **The window exists twice: in uw-stream (Python) and in the snapshot cron (TypeScript).** Each copy's comment names the other, the way `_LOTTERY_TICKERS` mirrors `LOTTERY_V3_TICKERS`.
- CT hour boundaries are UTC hour boundaries, so "the top of the hour" is the same instant in both clocks all year.

### uw-stream: `futures_trades`

Today `_flush` folds a batch of prints into bars, emits every minute older than each root's newest minute (`_collect_completed`), saves the tally when minutes were emitted, and inserts the bars. In the night window:

1. **Folding and emitting stay the same.** Every flush still folds prints, dedups, counts the tally, and emits completed minutes. The emitted rows go to a held list instead of the INSERT, and the tally is not saved. Memory stays bounded: at most about 60 minutes × 6 roots of finished bars, plus the in-progress minute.
2. **The hourly write is driven by the clock, not by traffic.** Held rows come due at **minute 3 of each CT hour**. The trigger is that slot (or a row retry, point 4), never the held state itself: at night the tally has unsaved volume within seconds of every save, so writing whenever something is unsaved would save every 2 s and Neon would never sleep. On the first tick at or after the slot, if rows are held or the tally has unsaved volume:
   - insert every held row in one `bulk_insert_ignore_conflict` call (it chunks under the parameter limit);
   - then save the tally (`_save_tally()`).
   It must happen even when no print arrives, for example while the feed is down.
   - **Why minute 3, not 0:** the snapshot cron runs at :05 and `cleanup-ws-option-trades` at :05, so a :03 write shares their wake (awake about :03–:10 instead of :00–:10), and the bars it writes are 3 minutes fresher for the :05 snapshot. *(Author's call.)*
   - **Any tick writes rows that are due, in either mode.** Leaving the night window at 05:00 CT makes everything held due at once, so the last night write is at 05:00, not 05:03, and premarket is back to per-minute writes from 05:00. Rows still held after a failed write (point 4) are written by the next tick that finds them due, day or night.
3. **Nothing held means no database call.** A tick with no held rows and no unsaved tally does nothing (CME halts, a dead feed).
4. **Failed writes.** The split is `db.is_transient_db_error`, applied after the db layer's own transient retries, with one exception checked first: a `ValueError` or `TypeError` is always non-transient. asyncpg's client-side `DataError` (a value it can't encode) subclasses both `InterfaceError` and `ValueError`, so `is_transient_db_error` would call it transient, and one bad row would then retry all night and keep Neon awake. *(Author's call, from the plan review.)*
   - **Transient error:** the rows stay held and come due again **60 s** later, in either mode. The retry time is kept apart from the :03 slot: a pending slot is pulled forward at the 05:00 crossing, but a pending retry still waits its 60 s by day, so a day-mode outage is retried once a minute, not on every 2 s tick. Nothing is lost yet, so it is **not** counted in `lost_rows` and sends no Sentry exception. A rate-limited warning log and a held-retry counter in `/metrics` record it. If rows are still held **30 minutes** after they first came due, one Sentry warning is sent. `ON CONFLICT DO NOTHING` makes every retry idempotent. A 60 s retry keeps Neon awake while writes fail, which is fine for an error state.
   - **Non-transient error:** the batch is dropped, so one bad row can't block every later write. That is reported as today: `lost_rows`, a Sentry exception, an error log. The gap repair refills those minutes (see "Crash and failed-drain exposure").
   - **A failed tally save** (`_save_tally()` never raises; it logs and cools itself for 30–120 s) does not make the write due again. It rides along with the next row retry if there is one, otherwise it waits for the next :03 slot.
   - *Author's call.* Today a failed flush loses about 6 bars; an hourly write can lose about 360, so a transient Neon blip shouldn't cost an hour.
5. **Shutdown writes everything.** `drain()` / `_drain_inner` must write the held rows and save the tally inside `DRAIN_DEADLINE_S` (30 s), day or night.
   - The final flush's bars must reach Neon at shutdown. Today it goes through `_safe_flush` → `_flush`, which would hold them at night. So the drain writes the held rows after the base drain's final flush, and that write includes those bars. *(Author's call, made while planning.)*
   - **The held write may retry connection-class errors, within the deadline.** Today the drain runs in `single_attempt()` (`base.py:461-471`), because a retry after a 30 s `command_timeout` only runs past the deadline. At night the drain usually meets a suspended compute: the pool keeps no idle connections, so its first connect wakes Neon, and a Neon that is starting up rejects a connect with a bare `ConnectionError` or `CannotConnectNowError` (`db.py:62-75`). Those fail fast, so the held-row write and the tally save retry them, backing off 0.5, 1, 2, then 4 s for up to about 20 s of waiting in all (7 retries, 19.5 s), which leaves room inside the 30 s deadline. A `TimeoutError` (the `command_timeout`) is still not retried, and neither is a `ValueError` or `TypeError` (point 4). `run_bounded` cancels at the deadline and reports what was left, so the retry can't run past it. *(Author's call.)* Without this, one failed connect on an evening deploy would lose up to an hour of bars.
   - The wake itself takes about 0.5 s, well inside the deadline.
   - The drain deadline event (`base.py:380-389`) counts `_batch`, running flush tasks and the queue only. It must also report the held rows, as a `held_rows` figure that is added to its `lost_rows`, or a drain that times out at night under-reports what it lost.
   - The in-progress newest minute is still not written at shutdown, as today.
6. **Front-month calls are unchanged.** `_load_missing`, `_decide` → `_save_tally` + `ensure_front` run when a (root, trade date) is first seen. That is the 17:00 CT session open, which is day mode, or the first prints after a restart.
   - A restart at night therefore wakes Neon for each root's first print. Those arrive within seconds of each other, so it is usually one wake. Accepted.
   - A session that stays undecided retries every 30–120 s (`_RETRY_AFTER_S`) and keeps Neon awake until it decides. That is already an error state and is reported as today. Accepted.
7. **A crash at night loses up to an hour of bars and tally volume.** See "Crash and failed-drain exposure" below. The lost tally volume only feeds the next session's front-month decision, and overnight volume is a small share of a session.
   - **A clean deploy at night can lose up to an hour of tally volume too.** Shutdown releases the WS lease (`main.py:577`) before it drains the handlers (`main.py:581`). The new generation can load `futures_contract_volume` (`_load_missing`) before the old drain's `_save_tally()` lands. The save keeps the larger value (`GREATEST`, `futures_front_month.py:520`), not the sum, so the old generation's unsaved hour drops out. Today the same race costs under a minute of volume. Accepted, for the same reason as the crash case; the README says so. *(Author's call.)*
8. **Accounting.** The hourly write is not a `_safe_flush` call (`_flush` folds prints), so it keeps its own accounting with these units:
   - `write_count` adds the bars it wrote, as today (`write_count` already counts bars for this handler).
   - `write_attempted` and the flush stats keep counting prints at `_safe_flush`, unchanged.
   - `lost_rows` adds the bars of a held write that is dropped (non-transient error, or a failed drain write). The `state.py` docstring that says `lost_rows` counts prints for `futures_trades` (lines 70-74) must say it can now hold either.
   - **Cancellation:** like `_safe_flush` (`base.py:520-521`), the hourly write must re-raise `CancelledError` when its task is being cancelled, and count nothing lost itself. Otherwise a drain-deadline cancel counts the held rows lost twice: once in the deadline event, once in the write.
   - **New metrics:** `/metrics` shows the held-row count (`held_rows`), when the oldest held row was held (`held_since`, ISO UTC) and the held-retry counter (`held_retries`), so held is never mistaken for lost.
   - **Logging:** one info line per hourly write (rows, seconds, transient retry held or not).

### uw-stream: `futures_blocks`

- In the night window, `_flush` appends its rows to a held list instead of calling `bulk_upsert_if_newer`. The hourly tick writes them with the same rules as above: clock-driven, nothing held means no call, the transient/non-transient failure split, the cancellation rule, and a full write on shutdown with the same connection-class retry inside the drain deadline. `lost_rows` counts block rows, as today.
- A block can be re-reported (`update`, `delete`) within the hour, so the held list can contain one key twice. `bulk_upsert_if_newer` already collapses a batch to the newest row per key (`_collapse_to_newest`), so no new handling is needed. A test must cover it.

### Crash and failed-drain exposure (owner picked (b), 2026-12-07)

- **What is lost.** Today a crash loses only the bars not yet flushed, about two minutes. At night it loses everything held: up to about an hour of bars for all six roots, plus that hour's tally volume. A drain that fails or passes its deadline loses the same.
- **Without a second run, the repair comes a day late.** `backfill-futures-gaps` runs once a day at 06:00 UTC (00:00 CST), and its window ends at 00:00 UTC that day (`backfill-futures-gaps.ts:966`).
  - Example: a crash at 03:01 CT on Tuesday, just before the 03:03 write, loses about 02:02–03:01 CT (08:02–09:01 UTC Tuesday): everything held since the 02:03 write.
  - Tuesday's 06:00 UTC run is already over. Without a second run, the hole falls inside Wednesday's run, which repairs it about 21 hours later.
- **Held blocks are lost the same way.** `repair-futures-blocks` (22:15 UTC, 3-day lookback) refills them the next afternoon. Nothing in the morning reads blocks, so that is accepted.
- **Who reads the hole first.** `auto-prefill-premarket` (13:30 and 14:30 UTC on weekdays) computes the Globex high, low, close and VWAP from overnight ES `futures_bars`, 17:00 CT through 08:30 CT. A missing hour can move all four.
- **Options:**
  - **(a) Accept it.** Crashes are rare, and the morning numbers are wrong only after a crash night.
  - **(b) Add a morning repair run.** **Chosen by the owner.** Run `backfill-futures-gaps` a second time at 12:00 UTC (06:00 CST / 07:00 CDT) on weekdays, with a window from 00:00 UTC to the end of the night window (05:00 CT that morning).
    - Every held row is due by 05:00 CT, so the run doesn't race a held minute. If one is still held after a failed write, the repair fills it from REST, and the live retry's `ON CONFLICT DO NOTHING` keeps the repaired row.
    - It lands before `auto-prefill-premarket`.
    - Neon is already awake at that hour (non-futures writes start about 05:30 CT), so it adds no wake. The cost is one more Vercel run each weekday.
    - **Shape:** one schedule, `0 6,12 * * 1-6`, the way `auto-prefill-premarket` keeps two slots under one `SCHEDULE_MAP` entry. The handler picks the window by the run's UTC hour: before 12:00 is today's run (window unchanged); 12:00 or later is the morning run. A late or manual run follows the same rule. The Saturday 12:00 run covers a night with no trading, finds no gaps, and is accepted. `SCHEDULE_MAP` and the Sentry monitor take the new schedule. *(Author's call.)*
    - **The morning run ages nothing out.** The flow pass counts a deferred NULL-flow minute as `agedOut` when it falls before the next run's window start (`backfill-futures-gaps.ts:815-826`), and `agedOut > 0` turns `success` into `partial`. That arithmetic assumes one run a day. For the morning run, the next 06:00 UTC run's window still covers its whole window, so it must count nothing as aged out, and a test pins that.

### uw-stream: the shared base `Handler`

- `Handler.run` today calls `_flush_batch` on a batch-interval timeout only when the batch is non-empty. Both futures handlers need a call on every tick: every batch interval (default 2 s) and after each flush.
- Add a hook, a no-op by default, that `run` calls on the consumer task between flushes. It must never raise into the loop, the same contract as `_safe_flush`.
- Every other handler's behavior must be unchanged, including the option-trade handlers with `flush_concurrency` 2. A test pins that.

### Vercel: `fetch-futures-snapshot`

- `vercel.json` stays `*/5 * * * 0-5`, so `SCHEDULE_MAP` and the Sentry cron monitor are unchanged.
- At runtime the cron's night window is **18:00 up to 05:05 CT**. Inside it, only a run whose CT minute is in [5, 10) goes on. Every other run returns 200 `{ skipped: true, reason: … }` **before `getDb()`**, like the existing closed-market path, so it never wakes Neon.
- The :05 run lands about 2 minutes after uw-stream's :03 write, while Neon is still awake. For ES, NQ and RTY its newest bars are about 3–5 minutes old, within the 15-minute `MAX_BAR_AGE_MS`.
- The cron's window ends at 05:05, not 05:00, so the 05:00 run is skipped: it would race uw-stream's last night write, which comes due at 05:00 (`futures_trades` point 2). From 05:05 every run goes on, as now.
- **Thin roots can drop out for the hour.** CL and ZN go quiet overnight: `futures-derive.ts:51-61` counts CL 16 and ZN 31 gaps of 15–55 minutes in a month, about 80% of them overnight, and says the UW-era rate is somewhat higher. When the :05 run finds such a root's newest bar more than 15 minutes old, the root is missing from the panel until the next hour's snapshot, instead of only until the next 5-minute run. Accepted. *(Author's call.)*
- Outside the window, nothing changes.

### What stays as it is

These jobs already fall inside an hourly wake, or do real work worth a wake of their own. Times are winter CT (UTC):

| Job | When | Why it stays |
| --- | --- | --- |
| `cleanup-ws-option-trades` | :05 every hour (`5 0-12,22-23`) | Lands in the same wake as the :03 write and the :05 snapshot. Its 05:05 and 06:05 UTC runs do most of the nightly ~8.5M-row delete (see "How we'll know it worked" for the vacuum check). |
| `archive-gexbot-eod` | 20:00 (02:00) | Top of an hour, so it shares the wake. |
| `curate-periscope-lessons` | Sun 21:00 (Mon 03:00) | Weekly, top of an hour, so it shares the 21:03 wake. |
| `backfill-futures-gaps` | 00:00 (06:00) | Top of an hour. Its window ends at 00:00 UTC (18:00 CST / 19:00 CDT), so it never sees held minutes. It also repairs order flow from REST prints. A second weekday run at 12:00 UTC repairs a crash's lost hour after 00:00 UTC (see "Crash and failed-drain exposure"). |
| `embed-yesterday` | 01:00 (07:00) | Top of an hour. |
| nightly (Railway) | 01:15 (07:15) | Real work. |
| `refresh-vix1d` | 05:00 (11:00) | End of the window. |
| `schwab-reauth-reminder` | :07 every hour | Touches Neon only through `api/_lib/push.ts:131`, and only when a reminder is due. A due reminder is rare and worth its wake. *(Settled in review.)* |

**Readers stay as they are.** What each one sees at night:

- **The futures panel.** `useFuturesData` polls only while `marketOpen`, so at night it fetches once on mount and shows the latest `futures_snapshots` set: written at :05 each hour, so up to about an hour old.
- **`/api/futures/snapshot?at=`** for a minute in the current night hour finds no bar and omits the symbol, the same as during a feed outage.
- **Analyze's futures context.** `futures-context.ts` drops a symbol whose price is more than 15 minutes older than the analysis time (`MAX_PRICE_AGE_MS`, line 77; the check at line 631) and names it in an "Omitted (stale >15m)" note. An analyze run between 18:00 and 05:05 CT more than about 15 minutes after the :05 snapshot therefore gets every future omitted, and `futures_context.stale_snapshot` counts it. The owner trades 9:00–15:00 CT, and premarket runs after 05:05 are back to fresh data. Accepted. *(Author's call.)*

## Phases

1. **Vercel.**
   - **1a. Snapshot cron night gate.** Small. Safe on its own: the panel is just up to an hour behind while uw-stream still writes every minute.
   - **1b. Morning repair run** (option (b) under "Crash and failed-drain exposure"). Small. Safe on its own.
2. **uw-stream night batching.** Push after 15:00 CT and outside market hours (owner rule for Railway services).
   - **2a.** The base hook, the shared night-window helper and `futures_trades`: holding, the minute-3 write, the failure split, the cancellation rule, the drain with its connection-class retry, and the drain deadline's `held_rows`. Logging only; no new `/metrics` fields yet.
   - **2b.** `futures_blocks` with the same rules, the held gauges and held-retry counter in `state.py` / `/metrics` for both handlers, the `state.py` `lost_rows` docstring, and the README.
   - 2a and 2b are pushed together: 2a alone still wakes Neon for every block, and has no gauges.
3. **Verify on the first weeknight after both are live**, then add an "As built" note here.

Ship phases 1 and 2 the same evening. Until both are live, nothing is saved.

## Files

- **Phase 1a:**
  - `api/cron/fetch-futures-snapshot.ts`;
  - a night-window helper, either in `src/utils/timezone.ts` (already imported by the cron with `.js`; on the `API_COMPILED_SRC` list) or in `api/_lib/` (builder's call);
  - `api/__tests__/fetch-futures-snapshot.test.ts`, plus the helper's test.
- **Phase 1b:**
  - `api/cron/backfill-futures-gaps.ts` and its test;
  - `vercel.json` and `api/_lib/cron-schedules.ts` (the schedule becomes `0 6,12 * * 1-6`).
- **Phase 2a** (three source files and three test files):
  - `uw-stream/src/handlers/base.py` and `uw-stream/src/handlers/futures_trades.py`;
  - a shared night-window helper (a new module, or `uw-stream/src/futures_front_month.py`, which already has `_CT` and `_now()`);
  - tests in `uw-stream/tests/test_futures_trades_handler.py`, `test_handlers.py` (the base hook and the drain deadline), and the helper's test.
- **Phase 2b** (four source files and two test files):
  - `uw-stream/src/handlers/futures_blocks.py` and `uw-stream/tests/test_futures_blocks_handler.py`;
  - `uw-stream/src/state.py` and `uw-stream/src/health.py` for the held gauges, with `uw-stream/tests/test_health.py`;
  - `uw-stream/README.md`: the night mode, the crash and night-deploy exposure, and a fix to line 43, which wrongly says `futures_blocks` is not in `WS_CHANNELS`.

## Data dependencies

None. No migration, no table, no env var. The window and slot are constants, not deploy-time knobs (R7).

## Constants

| Name | Value | Why |
| --- | --- | --- |
| Night window (uw-stream) | 18:00 up to 05:00 America/Chicago | See "The night window". |
| Hourly write | the first tick at or after minute 3 of each CT hour | Shares the :05 wake; see `futures_trades` point 2. |
| Transient retry | 60 s after a failed write | See `futures_trades` point 4. |
| Stuck-held warning | rows still held 30 min after they came due | One Sentry warning. |
| Night window (snapshot cron) | 18:00 up to 05:05 America/Chicago | Skips the 05:00 run, which would race the last night write. |
| Snapshot night slot | CT minute in [5, 10) | After the :03 write, within `MAX_BAR_AGE_MS` (15 min). |
| Morning repair run | 12:00 UTC weekdays, window 00:00 UTC to 05:00 CT | Owner picked (b), 2026-12-07. Lands before `auto-prefill-premarket`. |
| Neon suspend timeout | 300 s (fixed on Launch) | Sets how long each wake lasts. |

## Tests (minimum)

- **uw-stream, night (clock pinned):**
  - Bars are folded but not inserted.
  - Exactly one insert and one tally save at the first tick at or after minute 3, including when no print arrives; none at minutes 0–2.
  - No database call on a tick with nothing held.
  - A transient write failure keeps the rows held, adds nothing to `lost_rows`, sends no Sentry exception, and the rows are written 60 s later.
  - Rows still held 30 min after they came due send exactly one Sentry warning.
  - A non-transient failure drops the rows, adds them to `lost_rows`, and reports to Sentry.
  - Rows held but not yet due are written by the first day-mode tick at 05:00. Rows left held by a failed write are retried 60 s later in day mode too, not on every tick.
  - A `ValueError` or `TypeError`, including asyncpg's client-side `DataError`, drops the rows as non-transient.
  - A failed tally save at :03 does not trigger another write before the next slot.
  - `drain()` writes held rows and the tally, day or night.
  - A drain whose first connect fails with a connection-class error retries and writes the held rows; a `TimeoutError` is not retried.
  - Day mode writes every completed minute, as today.
  - Crossing 18:00 starts holding; crossing 05:00 writes everything held at once and returns to per-minute.
- **Night-window helper (Python):** 17:59 and 05:00 are day, 18:00 and 04:59 are night, with one CST and one CDT case each, including a DST-change night.
- **`futures_blocks`:**
  - Held at night; the hourly write collapses a `new` and an `update` for one key to the newest.
  - A transient hourly failure keeps the rows held; a non-transient one drops them into `lost_rows` and reports to Sentry.
  - `drain()` writes held blocks, day or night.
- **Base hook:** called on timeouts and after flushes. A handler that doesn't override it behaves as before, and that includes the option-trade handlers.
- **Snapshot cron:**
  - Night minutes 0–4 and 10–59 skip before `getDb`.
  - Night minutes 5–9 run.
  - 05:00–05:04 CT skip; 05:05 runs.
  - Day minutes run.
  - DST: one CDT and one CST night case.
- **Morning repair run:**
  - The 12:00 UTC run's window is 00:00 UTC to 05:00 CT, in CST and CDT; the 06:00 UTC run's window is unchanged.
  - A late run (for example 12:20 UTC) or a manual one picks its window by the same hour rule.
  - The morning run counts no deferred NULL-flow minute as `agedOut` and reports `success`, not `partial`, for deferred minutes alone.
- **Failure-mode tests per R4:**
  - The hourly write's DB reject, both kinds.
  - A drain whose held-row write fails (not the deadline) adds the bars to `lost_rows` and reports to Sentry.
  - A drain that hits its deadline with held rows reports them in `held_rows` and `lost_rows`, and the cancelled write counts nothing a second time.

## How we'll know it worked

On the first Sunday–Thursday night with both phases live:

- **Compute:** Neon's hourly `compute_unit_seconds` for 00:00–11:00 UTC (18:00–05:00 CST) sums to about 30,000 or less, down from ~79,200 (11 × 7,200). `list_operations` shows suspend/start pairs.
- **No lost bars:** `futures_bars` has no more missing Globex minutes 18:00–05:00 CT than recent nights did.
- **Snapshots:** `futures_snapshots` has one set per night hour.
- **Errors:** no new uw-stream futures Sentry issues.
- **Vacuum keeps up on `ws_option_trades`.** The retention sweep (`cleanup-ws-option-trades`) deletes a session of about 8.5M rows a night, mostly in its 05:05 and 06:05 UTC runs (23:05 and 00:05 CST). The autovacuum that cleans up after it now runs in a compute that can suspend 300 s after the sweep's run ends, possibly mid-vacuum.
  - On the first two weekday mornings, before 08:30 CT, check `pg_stat_user_tables` for `ws_option_trades`: `n_dead_tup` near zero and `last_autovacuum` later than the sweep's last heavy run.
  - Neon's docs say cumulative statistics, autovacuum's dead-tuple counts among them, are lost when a compute suspends. Live evidence disagrees: the compute restarted at 16:55 CT on 12-07 and kept `last_autovacuum` (13:36 CT) and `autovacuum_count` (734) from before it. Weekend nights already run the sweep in a suspending compute.
  - If vacuum is behind, the fix is a separate owner decision, for example moving the sweep's heavy runs to 05:05 CT and later, when the compute stays awake.

Expected saving: about 14 CU-hours a night × $0.106 ≈ $1.50 a night, about $30–35 a month.

## Open questions (defaults taken)

1. After a crash or a failed drain at night, accept a hole of up to an hour of bars until the next day's gap repair (a), or add a 12:00 UTC weekday repair run (b)? **(b)**, owner, 2026-12-07. See "Crash and failed-drain exposure".
2. Hold `futures_blocks` too? **Yes**, any write wakes Neon. *(Author's call.)*
3. Retry policy for a failed write: transient → stay held and retry 60 s later, not counted as lost; non-transient → drop and let the gap repair refill. *(Author's call, see `futures_trades` point 4.)*

## Left to the builder

- The tick mechanism in `Handler.run`.
- Where each language's window helper lives.
- The metric names.
- The README wording.

## As built (2026-12-11)

Pushed to main 2026-12-09 at 16:39 CT, in time for that night. Both first nights (Wed 12-09 and Thu 12-10) passed every check except the compute target.

### Commits

| Phase | Commits |
| --- | --- |
| 1a, snapshot cron night gate | `70521174c` |
| 1b, morning repair run | `2881676c4` |
| 2a, night window, held bars, drain retry | `a9634c601`, `d71a8ee46`, `d413239b6`, `eee1341de` |
| 2b, held blocks, `/metrics`, README | `d06995f3e` |
| Review fixes | `75b991723`, `e261f676b`, `c656e9423` |

Both futures handlers extend `NightHoldHandler` (`uw-stream/src/handlers/night_hold.py`). The window helpers are `uw-stream/src/night_window.py` and `api/_lib/futures-night.ts`.

### Compute, 18:00–05:00 CT, in CU-seconds

| Night | Total | Of it, the 23:00 CT hour | Against 12-03 |
| --- | --- | --- | --- |
| Before: Thu 12-03, the closest match | 90,206 | 18,206 | - |
| Wed 12-09 | 36,280 | 11,710 | -60% |
| Thu 12-10 | 33,102 | 11,518 | -63% |

- **The 30,000 target was missed on both nights.** It left out the retention delete: on Wednesday through Sunday nights (CT) `cleanup-ws-option-trades` removes about 9M rows at 23:05 CT, and autovacuum then keeps Neon up until about 23:35. The ~79,200 baseline left it out too. Monday and Tuesday nights have no delete, so they should land near 26,000; none has been measured yet.
- **The saving is about $1.60 a night, or $34 a month,** which is what the design expected.
- **What else wakes Neon at night.** A production deploy wakes it once when it goes Ready, because a headless browser loads the app and `/api/vix-ohlc` reads Neon. Short wakes around 03:00 and 04:00 CT on both nights are unexplained; each costs about 3 cents. Neither is worth a change.

### The other checks, both nights

- **Bars:** no lost hour. ES, NQ and GC have all 660 minutes; the longest gap in any root is 5 minutes (ZN).
- **Snapshots:** one set in each of the 11 night hours.
- **Held writes:** every one on time, none retried, none over 2 seconds. No Sentry issue.
- **Vacuum:** `ws_option_trades` had 0 dead tuples each morning, vacuumed at 23:27 and 23:31 CT. The heavy delete is the 05:05 UTC run alone, so "later than the sweep's last heavy run" means after 23:05 CT in winter.
- **Morning repair run:** ran at 06:00 CT both days, window "morning", and found nothing to fill.

### Where the code differs from `futures_trades` point 4

A night tally save that fails doesn't always go out at the next :03. A slot is set only when a print arrives, so if none does, the save waits for the next print's slot, the first day flush that completes a minute, or a clean shutdown (`_after_held_write`).
