---
status: Approved by the owner on 2026-12-13 ("let's just fix everything"), after spec review 1 (14 findings) and spec review 2 (2 blockers, 9 should-fix, minors). Scope is "option 2" (retire four crons, park two), plus the websocket ticker-label fixes in Phase 1a, which the approval brought into scope. The owner-read defaults stand (Owner reads and methodology changes). Next: the implementation plan.
date: 2026-12-13
relates-to: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md (shares SCHEDULE_MAP and cron-schedules.test.ts edits; see "Sequencing with the cron-monitor trim")
---

# Retire four UW REST crons that the websocket already covers

Raw market readings in this document are illustrative; aggregate statistics are real.

## Goal

Stop polling four Unusual Whales REST endpoints whose data uw-stream already receives over the websocket, without changing what any reader sees except where this spec says so: `fetch-gex-strike-expiry-etfs`, `fetch-flow-alerts`, `fetch-net-flow` and `fetch-strike-trade-volume`.

## Why

The owner rule in CLAUDE.md ("Unusual Whales: websocket over REST", 2026-10-28): when a websocket channel carries the same data as a REST endpoint, ingest it in `uw-stream/` and retire the cron once the websocket writer has been checked against it. The reasons are that every cron costs Vercel compute plus its own Sentry and Axiom monitoring, and that the websocket is fresher.

The cron audit of 2026-12-13 found six crons whose data uw-stream already writes. Read-only checks against production (below) showed that only four can be replaced now. The other two depend on data the websocket does not send, so they are parked (see "Parked").

## Scope

| Cron                           | Today's schedule (UTC) | This spec                                                                                                                                      |
| ------------------------------ | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetch-gex-strike-expiry-etfs` | every minute, 13–21    | Phase 1: delete                                                                                                                                |
| `fetch-flow-alerts`            | every minute, 13–21    | Phase 2: delete; its one reader moves to `ws_flow_alerts`                                                                                      |
| `fetch-net-flow`               | `1,6,…,56`, 13–21      | Phase 3: SPY and QQQ move to a uw-stream rollup. Phase 4: SPX moves too if `net_flow:SPX` passes its check; otherwise the cron stays, SPX only |
| `fetch-strike-trade-volume`    | every minute, 13–21    | Phase 5: delete; a uw-stream rollup fills the table after each close                                                                           |
| `fetch-strike-exposure`        | `3,8,…,58`, 13–21      | Parked                                                                                                                                         |
| `fetch-gex-0dte`               | every minute           | Parked                                                                                                                                         |

**Also in scope (owner, 2026-12-13):** the ticker-label bugs in the websocket table readers. See "Ticker labels in the websocket tables" (Phase 1a).

**Not in scope:**

- The seven crons that would need a new uw-stream handler (cron audit 2026-12-13): `fetch-greek-flow`, `fetch-greek-flow-etf`, `fetch-spot-gex`, `fetch-strike-all`, `fetch-flow`, part of `fetch-vol-surface`, and `fetch-etf-candles-1m`.
- A REST gap-repair job (see Open questions).
- Repointing ML research loaders.
- The Δ% columns of `/api/gex-strike-expiry`. Nothing in `src/` reads them (spec review 1).

## What the data shows

These were measured with read-only SQL against production on 2026-12-13, for the 12-11 session unless a row says otherwise.

| Check                                                          | Result                                                                                                                                                                                                                                                |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ws_gex_strike_expiry`: who writes SPY, QQQ, NDX rows          | 91% of SPY rows, 94% of QQQ and 92% of NDX have the websocket payload shape (key `call_gamma_ask_vol`). The rest have the REST shape (`call_gamma_ask`), written by `fetch-gex-strike-expiry-etfs`                                                    |
| Websocket coverage of the same-day expiry (SPY, QQQ, NDX, SPX) | All 390 regular-session minutes, for each of the four                                                                                                                                                                                                 |
| Strikes per minute in websocket rows (p10 / p50 / p90)         | SPX 67 / 118 / 333 of 336; SPY 20 / 46 / 181 of 189; QQQ 26 / 230 / 251 of 255. UW sends only the strikes that changed                                                                                                                                |
| Delta in websocket `gex_strike_expiry` frames                  | `raw_payload` carries the `call_delta_oi` and `put_delta_oi` keys, but the value is 0 on every websocket row (about 400k rows across SPX, SPY, QQQ and NDX). REST-shaped rows have real delta                                                         |
| Ticker label of websocket SPX rows in `ws_gex_strike_expiry`   | 99,987 rows labeled `SPX`, none labeled `SPXW`                                                                                                                                                                                                        |
| `flow_alerts` (REST) vs `ws_flow_alerts`, 12-08 to 12-12       | REST 5,152 rows; websocket SPXW 0–1 DTE 5,183. 5,149 (99.9%) of the REST alerts match a websocket alert on the same contract within 120 s. The websocket `created_at` is earlier: median 7.7 s (p10 9.5 s, p90 0.2 s)                                 |
| `ws_flow_alerts.underlying_price` for SPXW                     | NULL on all 5,183 rows                                                                                                                                                                                                                                |
| `flow_data` net flow vs the websocket running sum              | `spy_flow` correlation 0.9946 and `qqq_flow` 0.9980 against the `ws_net_flow_per_ticker` running sum at each label. End-of-day sums agree to within 0.4% (SPY, QQQ)                                                                                   |
| `spx_flow` vs websocket `net_flow:SPXW`                        | Correlation 0.0076. End of day: REST −9.00M, websocket +24.40M. They measure different things, and production subscribes no `net_flow:SPX` channel. The `ws_net_flow_per_ticker.ticker` value this query filtered on wasn't recorded; 0d re-checks it |
| `strike_trade_volume` (REST) vs `ws_option_trades`, SPY        | Over the same strikes and sides, REST totals are 24% of the websocket 0DTE volume and 17% of the all-expiry volume (correlation 0.75 and 0.80). REST rows sit 23–45 s into their minute (p10–p90), with at most 2 rows per strike, side and minute    |

The `net_flow` values were already shown to be per-tick deltas, not running totals (migration #121's description; the SQL sums above).

Not measured on 12-13: the ticker label stored on SPXW flow alerts and on `net_flow:SPXW` ticks. Phase 0 records both.

## Approaches considered

1. **Repoint every reader to the `ws_*` tables.** Rejected. `flow_data` alone has five production readers. One is the Take-It input `spx_flow_diff` (`api/cron/detect-lottery-fires.ts` `fetchMacroSnapshot`); the others are the analyze prompt's net-flow block and two ML feature builders. Each would have to read `flow_data` for history and the websocket table after the cutover, which mixes two sources and two label conventions in every reader. It also opens owner-read files that the data change doesn't otherwise touch.
2. **Keep the legacy tables, filled from the `ws_*` tables by SQL rollups that uw-stream runs on a timer.** Picked for `flow_data` and `strike_trade_volume`. Readers and their tests don't change. No Vercel compute replaces the crons. Each rollup computes from rows already in Neon, so a uw-stream restart loses no running state, and a missed pass is filled on the next one.
3. **DB-only Vercel crons that roll the `ws_*` tables up** (the `rollup-ws-gex-strike-expiry` pattern). Rejected for net flow: a cron every five minutes is the cost this spec removes, and it brings its own monitor. For the once-a-day trade-volume rollup a Vercel cron would also work. uw-stream is picked so both rollups live in one module.

Two crons don't need a rollup:

- **`fetch-flow-alerts`**: its one production reader moves to `ws_flow_alerts`. Keeping `flow_alerts` filled would need a Python port of `computeDerived` (`api/_lib/flow-alert-derive.ts`) or a migration, which is poor value for a single reader.
- **`fetch-gex-strike-expiry-etfs`**: the websocket already writes the same table under the same key, so the cron is simply deleted.

## Design

### Shared: `uw-stream/src/rollups.py`

A new module with one long-running task, `run_rollups()`. It is added to the `background_tasks` list in `_run` (`uw-stream/src/main.py`), next to `run_pipeline_stats`, and `_stub_pipeline` in `uw-stream/tests/test_main.py` stubs it like the others.

- **Wake-ups.** The loop wakes on each UTC minute boundary the same way `pipeline_stats._run_reporter` does: it sleeps the remainder after an early wake. While a net-flow label is waiting to become ready (from `L + $cutoff` until it is written), it wakes every 5 s instead, so a ready label is written within seconds.
- **Heartbeat.** `run_rollups` runs the passes and a heartbeat watcher as sibling tasks in one `TaskGroup`.
  - Each pass records its last successful run (`rollup_last_success`, per pass) in uw-stream's shared state.
  - `/health` reports it, and the pipeline-stats minute line logs it.
  - The watcher sends a Sentry warning if a pass that should be running has not succeeded for `ROLLUP_STUCK_S`. That catches a loop stuck on an await that no statement timeout bounds.

Each pass:

- runs only in its own hours (below), so Neon is never woken in its 18:00–05:00 CT sleep window (memory `project_neon_overnight_sleep`). `market_calendar.in_trade_window` is not the right gate: it ends one minute before the close;
- writes with `INSERT … SELECT … ON CONFLICT … DO NOTHING` on each table's existing unique key. During a Railway deploy handoff two daemon generations can run a pass at once, and the second writes nothing;
- uses the existing asyncpg pool (`uw-stream/src/db.py`, `command_timeout` 30 s, with retries on `TimeoutError`). Every statement has to finish well under that (Phase 5's bar is below);
- keeps its SQL text in module constants. uw-stream's test guard blocks any database, so the unit tests assert parameters and statement order. Phase 0 runs the `SELECT` body of the same text, read-only, against production.

**Failure alarms.** A pass that raises is logged and sends a Sentry event. The loop goes on to the next minute. The net-flow pass also has the two alarms below.

- **Grouping.** Each alarm has its own fixed message template, such as `"rollup pass net_flow failed: %s"`, with the source, date and numbers passed in `params`. `sentry_setup.capture_message` already sends the template and arguments apart, so Sentry groups by template (its docstring). Each alarm type is then one Sentry issue across days, not a new issue per session. No change to `sentry_setup.py` is needed.
- **Rate limit.** Each alarm fires at most once per (alarm, source, session date). The in-process set of fired keys drops keys older than today ET − 3 days, so it stays bounded (R1). It isn't cleared on a session change: the trade-volume passes work on two session dates in the same minute, so clearing on each change would fire the same alarm again.

### Net flow → `flow_data` (Phases 3 and 4)

For each source in a fixed map (`SPY → spy_flow`, `QQQ → qqq_flow`, and in Phase 4 `{SPX, SPXW} → spx_flow`: 4b found that REST `spx_flow` is the two tickers summed), each pass writes, in one statement, every 5-minute label L of the current session that is ready (below) and not yet in `flow_data`:

```sql
INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume, created_at)
SELECT $date, l.label, $source,
       SUM(t.net_call_prem), SUM(t.net_put_prem), SUM(t.net_call_vol + t.net_put_vol),
       l.label + $cutoff
FROM unnest($labels::timestamptz[]) AS l(label)
JOIN ws_net_flow_per_ticker t
  ON t.ticker = ANY($tickers)
 AND t.ts >= $session_start
 AND t.ts <  l.label + $cutoff
GROUP BY l.label
ON CONFLICT (date, timestamp, source) DO NOTHING
```

The inner join leaves out a label with no ticks, as `HAVING COUNT(*) > 0` would. A live pass usually writes one label; after a restart it writes every missing one in the same statement (R5).

- **What the value means today** (confirmed by the verifier, 2026-12-13).
  - `fetch-net-flow` runs at minute 1 of each 5-minute window, with no jitter. It sums the day's ticks, floors each tick to its window start with `roundTo5Min` (`api/_lib/uw-fetch.ts`, a floor), and inserts first-write-wins.
  - So the live row labeled L holds the running total through about L+1 minute, and no later run updates it.
  - Two exceptions. If the L+1 run fails, the L+6 run writes L with the whole window. `cronGuard`'s default market-hours gate runs from 09:25 ET to 5 minutes after the close, so the cron writes a close label, and that label keeps only its first minute.
  - Whether UW's `net-prem-ticks` includes the minute in progress is UW behavior and is unchecked.
  - The rollup reproduces the common case with `$cutoff`. Phase 0a picks `$cutoff` (0 or 60 s) and `$session_start` (ET midnight or 09:30 ET) by fit against the REST rows. Phase 4b fits both again for SPX; SPX may not share SPY's values.
  - Picked on 2026-12-14: `$session_start` = ET midnight, and `$cutoff` = 90 s. The fit's minimum was 90 s, outside the 0/60 s pair, matching the cron's `created_at` of L + 89.5 s. At 60 s one gate missed. The owner chose 90 s (Phase 0 results).
- **When a label is ready.** Rows land late. `uw-stream/src/pipeline_stats.py` and `docs/superpowers/specs/uw-stream-pipeline-diagnostics-2026-11-13.md` record rows landing 24–44 s late at every :x0 and :x5 minute, which are exactly the label boundaries. Handlers also flush on a 2 s batch, with retries. Since `DO NOTHING` keeps the first value for good, the wall clock alone isn't enough. Label L is ready when either:
  - (a) the source's newest stored tick has `ts ≥ L + $cutoff + SETTLE_S`. For a source summed from more than one ticker (`spx_flow`, Phase 4b), that is the oldest of its tickers' newest ticks, and none if any of them has no tick, so a label waits for the slower ticker. The net-flow handler flushes in order (`flush_concurrency` defaults to 1 in `uw-stream/src/handlers/base.py`). So if UW sends ticks in `ts` order, a stored tick past the cutoff means every earlier tick has been stored too. Phase 0a measures how often ticks arrive out of `ts` order, which `SETTLE_S` has to cover.
  - (b) the wall clock has passed `L + $cutoff + MAX_WAIT_S`, **and** either the net-flow handler has written a row, for any ticker, stamped at or past `L + $cutoff`, or it is past 17:00 CT. This covers a quiet ticker, the close label (after which ticks may stop), and one ticker's socket being down.
    - The handler keeps that mark in memory: `flushed_through`, the newest `ts` of a row it has written. It writes in arrival order, so a written row past the cutoff means nothing that arrived earlier is still waiting.
    - The second condition stops (b) from freezing a low value while a backlog is still draining, which is when (a) is late.
    - It replaces an earlier "handler idle" condition. With 87 tickers on one handler, the queue is almost never empty during the session, so that condition would rarely hold.
    - After 17:00 CT only the wall clock counts. Any backlog has drained or been lost by then, so a full outage still gets whatever landed before the pass ends at 17:30 CT. The stale alarm has already fired by then.
- **No look-ahead.** A label's value never includes a tick at or after `L + $cutoff`. A label written late (after a restart) can hold ticks that landed too late for a live pass. That is closer to the truth, and it is the same value the 0a backtest computes.
- **`created_at` is set, not defaulted.** Each row gets `created_at = L + $cutoff`, the moment its value is complete.
  - The prior-day reader in `formatPriorDayFlowForClaude` (`api/_lib/analyze-context-formatters.ts`) takes `DISTINCT ON (source) … ORDER BY source, created_at DESC`. With a defaulted `created_at`, labels written in one statement would tie, and a label filled late would sort after the close label. Either way the "close" row would be the wrong one.
  - The other `flow_data` readers of `created_at` (grep of `FROM flow_data` across `api/`, `scripts/`, `ml/src/`) are `findMiddayRow`, which reads only `market_tide`, and the same `DISTINCT ON`.
- **Label range and pass hours.**
  - Labels cover the span the REST rows cover today, measured in 0a. The default is the first regular-session label through the close label, from the trading calendar, so half days end early.
  - The first label comes from 0a (`NET_FLOW_FIRST_LABEL`). The cron's gate opens at 09:25 ET, so its first run (09:26 ET) also writes any earlier label UW returns, such as 09:25 or pre-open windows.
  - A label whose window closed before that first run (`L + 5 min ≤ 09:26 ET`) holds the whole window in the REST rows. The rollup writes those labels with a cutoff of `L + 5 min`, in a second statement of the same shape, if 0a confirms it on the REST rows.
  - The net-flow pass runs from the session open until 17:30 CT. After the close it only fills labels that are still missing, so a close label that a restart or a failed statement skipped is written later that evening, at its own `created_at`.
- **Columns left alone.** `otm_ncp` and `otm_npp` stay NULL, as the cron leaves them. These sources are first-write-wins and are not in `flow_data_revisions` (that migration's description), so the rollup writes no revision rows.
- **Stale-source alarm.** This replaces the cron's `checkDataQuality`. From `open + STALE_TICK_S` until the close, if a source's newest tick (as in rule (a), so one stalled ticker of `spx_flow` is enough) is more than `STALE_TICK_S` old at pass time, the pass sends one Sentry warning per source per session. It starts late so that it doesn't fire at every open, before the first tick has had time to arrive.
- **Falling-behind alarm.** This replaces the cron's per-source `captureException`. From the moment the first label is due (`first label + $cutoff + MAX_WAIT_S`) until the close, if a source's newest written label is more than `BEHIND_S` older than the latest label that should be ready, the pass sends one Sentry warning per source per session.
  - _Since Phase 4b (2026-12-21):_ the alarm waits while the net-flow handler has no mark. Then nothing can resolve through rule (b), and `spx_flow`'s pre-open labels resolve only through rule (b), because their newest tick is the previous session's. So a restart before 08:30 CT would raise a false alarm. A handler that never writes is the stale alarm's case.
  - This catches an INSERT that fails on every pass.
  - Nothing else would: `api/system-status.ts` checks `MAX(timestamp)` across every `flow_data` source, so `market_tide` keeps it green. Today nothing alarms when the non-trade sockets go quiet (`uw-stream/README.md`).

### Trade volume → `strike_trade_volume` (Phase 5)

```sql
INSERT INTO strike_trade_volume (ticker, strike, side, ts, bid_side_vol, ask_side_vol, mid_vol, total_vol)
SELECT $label_ticker, strike,
       CASE option_type WHEN 'C' THEN 'call' ELSE 'put' END,
       date_trunc('minute', executed_at),
       COALESCE(SUM(size) FILTER (WHERE side = 'bid'), 0),
       COALESCE(SUM(size) FILTER (WHERE side = 'ask'), 0),
       SUM(size) - COALESCE(SUM(size) FILTER (WHERE side = 'ask'), 0)
                 - COALESCE(SUM(size) FILTER (WHERE side = 'bid'), 0),
       SUM(size)
FROM ws_option_trades
WHERE ticker = ANY($underlyings)
  AND executed_at >= $session_open AND executed_at < $session_close
  AND canceled = FALSE
  AND left(option_chain, length(option_chain) - 15) = ANY($roots)   -- the OCC root
GROUP BY 2, 3, 4
ON CONFLICT (ticker, strike, side, ts) DO NOTHING
```

- **Ticker label and roots.** `ws_option_trades` has no root column. The root is the OCC symbol less its last 15 characters, the way `occ_parser` reads it.
  - The REST cron called UW with `uwSymbol` (`api/cron/fetch-strike-trade-volume.ts`), which maps SPXW→SPX, NDXP→NDX and RUTW→RUT. Those REST paths cover all of the underlying's options, monthly roots included.
  - So the rollup folds both roots into today's label: `$roots` = {SPX, SPXW} → label `SPXW`, {NDX, NDXP} → `NDXP`, {RUT, RUTW} → `RUTW`. Every other ticker is its own single root.
- **The `ticker` filter.** `ws_option_trades.ticker` holds the payload's underlying symbol (`underlying_symbol`, else `ticker`, else the root: `OptionTradesHandler._transform`). For SPXW trades that is `SPX` (comment in `uw-stream/src/handlers/interval_ba.py` `_observe`).
  - `$underlyings` is the root set itself: {SPX, SPXW} for the `SPXW` label, {NDX, NDXP} and {RUT, RUTW} for the other two, and the ticker alone for the rest. That stays right whichever of the two UW stores.
  - The filter lets `ws_option_trades_ticker_executed_idx` find the rows. Without it, each of the 17 statements would scan the whole session, about 8.5M rows (the cleanup cron's header).
  - The root filter then drops anything else under the same underlying.
  - `canceled = FALSE` matches every other reader of the table. The websocket sends no cancels today (memory `project_ws_option_trades_cancel_drop`), so it filters nothing yet.
  - Whether the `option_trades:SPXW` channel carries SPX-root trades is unchecked; Phase 0e counts them. If it doesn't, the `SPXW` label covers SPXW-root trades only, and the Phase 5 notice says so.
- **The ticker list.** `STRIKE_TRADE_VOLUME_ROOTS` in `rollups.py` maps each of the 17 `STRIKE_IV_TICKERS` (`api/_lib/constants.ts`, which stays because `fetch-strike-iv` uses it) to its root set. A test fails if the label set drifts from `STRIKE_IV_TICKERS`. All 17 are in uw-stream's `_LOTTERY_TICKERS` (`uw-stream/src/config.py`), so production already subscribes their `option_trades` channels (checked 2026-12-13).
- **Columns.** `mid_vol` keeps the cron's definition, total − ask − bid, so it includes `no_side`. Expiries are combined, as UW's endpoint combines them (migration #87's description). The `COALESCE`s are needed because an explicit NULL into a `NOT NULL DEFAULT 0` column raises an error; it doesn't take the default.
- **Statement size.** There is one statement per label ticker. On the largest root, the `SELECT` body must run in under `TRADE_VOLUME_STATEMENT_BAR` by `EXPLAIN ANALYZE` (Phase 0e), so a 30 s `command_timeout` and its retries never come into play.
  - _As built (2026-12-21):_ live runs disproved this. 0e's EXPLAIN gave about 3 s a statement, but the 15:30 CT attempt timed out at 30 s on 12-17, 12-18 and 12-21, and a committed run of the 17 statements took 107–161 s. The insert now has its own 120 s limit a statement (`TRADE_VOLUME_STATEMENT_TIMEOUT_S` in `rollups.py`, passed through `db.execute_in_transaction`'s `timeout`); every other uw-stream statement keeps the pool's 30 s.
- **When it runs and how it retries.**
  - **Evening pass.** On a trading day, it runs from 30 minutes after the close, then every 5 minutes until 17:30 CT, until the session is written. A uw-stream deploy in the 15:00 CT push window can kill one attempt; the next attempt picks up.
  - **Catch-up pass.** Every day at 07:00 CT, weekends included, before the open and so never against market-hours inserts. It writes any session that is inside the retention window, has no rows, and whose close + 30 minutes has passed. That last condition keeps it from ever writing a session still in progress, which `DO NOTHING` would then freeze half full.
  - **Retention.** The cleanup cron deletes trades before ET midnight of (today ET − `WS_OPTION_TRADES_RETENTION_DAYS` calendar days) (`CUTOFF_SQL` in `api/cron/cleanup-ws-option-trades.ts`; N = 2). So a session dated D is whole while D ≥ today ET − N, and is being pruned only after that.
  - The rollup uses the same formula to decide which sessions it may write. A Friday session can then be written on Saturday and Sunday, but not on Monday.
  - Because the rollup never reads a session the sweep has started on, it can't write one partly. `rollups.py` mirrors N as a constant, and a test fails if it drifts from `WS_OPTION_TRADES_RETENTION_DAYS`.
- **Safety rules.**
  - One transaction per session date, covering all 17 statements.
  - A session date that already has any `strike_trade_volume` row, for any label ticker in a regular-session minute, is skipped whole. `idx_strike_trade_volume_ticker_ts (ticker, ts DESC)` serves the check, with one probe per label ticker.
  - The skip keeps the cutover day's REST rows and makes a re-run harmless. Because a session's rows are written all at once or not at all, a ticker with no trades that day doesn't make the pass run again every 5 minutes.

### Flow alerts reader (Phase 2)

`computeWhaleFlowPositioning` (`api/_lib/uw-deltas.ts`) moves from `flow_alerts` to `ws_flow_alerts`:

- `type = 'call'/'put'` becomes `option_type = 'C'/'P'`.
- It adds `ticker = <the label 0b finds on SPXW-chain rows>`.
  - The handler stores `payload.get("ticker") or parsed.root`, and UW labels the SPXW chain `SPX` in other channels.
  - If the wrong label were used, the sum would be 0 and the function would return null with no error.
  - `issue_type` is not used. `ticker_classify.classify` computes it locally, as `'Index'` for both SPX and SPXW, so it filters nothing.
- It keeps `created_at` from the regular-session open through `now`, and `expiry >= ET date`.
- It adds an upper expiry bound matching the REST cron's DTE 0–1 request. Phase 0b decides between "≤ ET date + 1 calendar day" and "≤ next trading day" by which one matches `flow_alerts` better on Fridays.
- If 0b shows that the stored ticker is `SPX` for both chains, the filter is on the root instead: `option_chain LIKE 'SPXW%'`, together with the ticker. The builder checks the plan with EXPLAIN.

The index `ws_flow_alerts_ticker_created_idx (ticker, created_at DESC)` serves it. It reads only `created_at`, `option_type`, `total_premium` and `expiry`, so the NULL `underlying_price` doesn't matter.

**uw-stream guard first.** `_ms_epoch_to_dt` (`uw-stream/src/handlers/flow_alerts.py`) turns `executed_at` 0 (or "0", or 0.0) into 1970-01-01. `FlowAlertsHandler._transform` stores that as `created_at`, because its only guard is `created_at is None`, and nothing later filters it (verifier, 2026-12-13). `start_time` and `end_time` go through the same function. No test covers 0. Such an alert falls outside the reader's window and silently drops out of the sum; in `ws_flow_alerts_enriched` it also gets a nonsense `dte_at_alert` and `minute_of_day`. D13 in `docs/superpowers/specs/uw-api-ws-alignment-2026-10-23.md` recorded 298 such rows as of 2026-10-23.

The guard reuses `uw-stream/src/utils/timestamps.py`, which the futures and Periscope handlers already use. Its plausibility window starts at `MIN_PLAUSIBLE_MS` (2000-01-01) and ends at now + `MAX_FUTURE_SKEW_MS`.

- An `executed_at` outside that window is treated as missing.
- In that case `end_time` is used, if it is inside the window.
- Otherwise the alert is rejected through the existing `missing_executed_at` rate-limited log.
- `start_time` and `end_time` go through the same parser and become NULL when out of the window.

Both `_ms_epoch_to_dt` copies (`flow_alerts.py`, `net_flow.py`) are replaced by the shared parser, because `net_flow.py`'s copy has the same hole (owner, "fix everything", 2026-12-13). A net-flow tick with an implausible timestamp is then rejected through that handler's existing rate-limited log, and it can't land as a 1970 tick inside a rollup sum.

If Phase 0b finds 1970 rows in production, the owner runs a one-off UPDATE that sets their `created_at` from `raw_payload` `end_time`.

`flow_alerts` and `api/_lib/flow-alert-derive.ts` stay. The table is history; `scripts/backfill-flow-alerts.mjs` and `api/_lib/periscope-lottery-outcome.ts` import the module.

### GEX strike-expiry readers (Phase 1)

With the REST rows gone, `ws_gex_strike_expiry` holds only websocket rows for SPY, QQQ and NDX.

- **The bars change too.** Today, a strike near spot whose latest row is REST-shaped draws its Battle Map bars from that row. Afterwards they come from the strike's latest websocket row, which can be minutes older. Phase 0c measures how far apart the two are, and its gate holds Phase 1b if they disagree.
- **NDX reads the requested date** (`resolveStoredExpiry`, `api/_lib/db-gex-strike-expiry.ts`).
  - Today NDX is sent to the front monthly expiry (`getPrimaryExpiry` → `getFrontNdxExpiry`), and only the etfs cron writes that expiry. `scripts/backfill-gex-strike-expiry.mjs` writes NDX only when run with `TICKERS=NDX`, and then with `expiry = date`.
  - uw-stream writes NDX's same-day expiry: 466 strikes on 12-11, which is not a third Friday. `GexStrikeExpiryHandler` admits only `expiry == today ET`.
  - So NDX passes through like SPY and QQQ. This also fixes a third-Friday gap the verifier found: on that day `getFrontNdxExpiry` already returns next month's expiry, so the same-day rows are not read today.
  - The code of `getPrimaryExpiry` (`api/_lib/zero-gamma-tickers.ts`, an owner-read file) does not change, and its now-unused NDX branch stays. Only that file's header comment, which names this module and the etfs cron as its NDX callers, is updated; a comment-only edit is exempt from the owner read.
- **Spot from the newest row** (`buildTickerView`, `src/components/StrikeBattleMap/index.tsx`).
  - It takes spot from the first row with a price, `all.find((r) => r.price != null)?.price`. Its own comment says "the latest row", but the rows arrive strike-ascending, with nothing re-sorting them on the way. The endpoint, the `useGexStrikeExpiry` hook and the component all pass them through.
  - So spot is the lowest strike's latest row, which can be up to 35 minutes older than the ticker's newest row. The REST cron's ±20-point band doesn't refresh that far strike.
  - This is live today (verifier, 2026-12-13); how often it happens in production is unmeasured. The panel's `asOf` is the newest `ts_minute`, so the header's spot and its time label can disagree. No test pins the current behavior.
  - Spot becomes the price on the row with the newest `ts_minute`, with a component test whose rows carry different prices.
- **Quiet strikes stay on the ladder, only if 0c shows they drop.** `getLatestGexPerStrikeWithDeltas` takes each strike's latest row from a 35-minute window, so a strike UW hasn't resent in 35 minutes drops off.
  - If 0c finds a strike within ±20 points of spot missing at more than `QUIET_STRIKE_DROP_MAX` of minutes, the latest-row window widens to the session, and its Δ% lookups keep their 35-minute window.
  - Otherwise this reader is left alone. The table holds only the current session (`cleanup-ws-gex-strike-expiry`), so widening costs little.
  - A widened window is tested with pglite: the endpoint test mocks SQL and can't exercise it.

### Ticker labels in the websocket tables (Phase 1a)

UW stores the 0DTE SPX chain in `ws_gex_strike_expiry` as `SPX`, on both the `gex_strike_expiry:SPX` and `:SPXW` channels. `GexStrikeExpiryHandler` keeps the payload ticker. On 12-11 the table had 99,987 `SPX` rows and no `SPXW` rows (prod SQL). Two readers ask for the wrong label.

- **Greek heatmap, live bug.**
  - `getGreekHeatmapSnapshot` (`api/_lib/db-greek-heatmap.ts`) reads today from `ws_gex_strike_expiry` with the panel's ticker unchanged, both for the per-strike rows and for the range probe. For `SPXW`, which the panel offers (`api/_lib/validation/greek-heatmap.ts`), that finds no rows, so the today view is empty during every session.
  - Past days work: `rollup-ws-gex-strike-expiry` copies the `SPX` rows into `strike_exposures` as `SPXW`.
  - Fix: a local map from the panel's ticker to the stored one, `SPXW → SPX`, applied in the two today-branch queries. The rows the panel then shows are the same rows the nightly copy files under `SPXW`.
  - NDXP and RUTW may have the same split. Production joins both `gex_strike_expiry:NDX` and `:NDXP` (`uw-stream/README.md`), and the stored labels are unmeasured. The Phase 0f census adds them to the map if it shows `NDX` or `RUT` rows and no `NDXP` or `RUTW` rows.
  - The panel's net-flow row, `getGreekHeatmapNetFlow`, reads `ws_net_flow_per_ticker` the same way. Phase 0d shows whether `SPXW` ticks are stored as `SPX`; if they are, the map applies there too.
- **`resolveStoredTicker`, latent.**
  - `resolveStoredTicker` (`api/_lib/db-gex-strike-expiry.ts`) sends `SPX` to the label `SPXW`, which has no rows. So an SPX request finds no websocket rows and falls through to `gex_strike_0dte`.
  - Nothing reaches this today. `/api/gex-strike-expiry`'s only caller in `src/` is `StrikeBattleMap`, which asks for SPY and QQQ (`TICKERS`). The GEX Landscape reads `/api/gex-landscape`, which GEXBot feeds. Searched: `src/`, `scripts/`, `ml/src/`, `nightly/`, `sidecar/` (2026-12-13).
  - Fix: delete `resolveStoredTicker`, and read SPX under its stored label. Today's SPX rows then come from the websocket, and past days still fall back to `gex_strike_0dte`.
  - Its docstring's claim, that uw-stream subscribes `gex_strike_expiry:SPXW` and not `:SPX`, is wrong; production joins both. The comment in `db-greek-heatmap.ts` that points at it goes too.
- **Tests.** The heatmap test asserts that an `SPXW` request binds `SPX` in the today branch, and `SPXW` in the history branch. The `db-gex-strike-expiry` test that pins the `SPXW` bind is flipped to `SPX`.

## Phases

Each phase ships on its own. One implementer works at a time. Phase 4a is a configuration change and may go out with any earlier uw-stream deploy.

### Phase 0: read-only checks (no code shipped)

These are SQL checks against production, run between 05:00 and 18:00 CT through the read-only Neon MCP. Scratch SQL goes in `docs/tmp/retire-ws-crons/`. Where a phase's statement exists in this spec, 0 runs its `SELECT` body verbatim. The results go into this spec's Verification log and decide each phase's gate (thresholds below).

- **0a, net flow SPY and QQQ.** Over the last 10 sessions in both tables, compare each REST `flow_data` row with the rollup query.
  - Run it for both `$cutoff` values and both `$session_start` values, and pick the pair with the smaller median absolute error.
  - Measure per-session correlation of ncp and of npp, sign agreement of ncp and of ncp − npp, and label coverage in both directions.
  - Record which labels the REST rows cover (first and last per session).
  - **Build the reference that outlives the cutover.** After Phase 3, `fetch-net-flow` stops writing SPY and QQQ, so there is no live REST row left to compare against. `fetch-net-flow-history` keeps storing REST per-minute ticks for SPY, QQQ and SPXW in `net_flow_per_ticker_history` after each close.
    - Rebuild 5-minute labels from those ticks with the same `$cutoff` and `$session_start`, and compare them with the REST `flow_data` rows.
    - If they pass the net-flow gate, they become the reference for Phase 3's first-sessions check. If not, record by how much: that check then judges the live rows against the rebuilt labels with the gap measured here as its allowance, and the owner sees both numbers. (4b needs no such reference: `fetch-net-flow` keeps writing `spx_flow` until 4b passes.)
  - Count regular-session gaps of `STALE_TICK_S` or more with no tick, for SPY and for QQQ.
  - For the last 3 sessions, at the label boundaries (ticks within 60 s after each L + `$cutoff`):
    - measure the landing lag, `received_at − ts`;
    - count ticks stored after a tick with a later `ts` (out-of-order receipt), and by how many seconds of `ts`;
    - compute when each label would have been written under the readiness rules, and compare it with the REST row's `created_at`.
  - Those three set `SETTLE_S` and `MAX_WAIT_S`, and give the write-time difference that Phase 3's owner notice states (likely about a minute later than the cron).
- **0b, flow alerts.** Over the last 10 sessions:
  - At every 5-minute checkpoint from 08:30 to 15:00 CT, compute `computeWhaleFlowPositioning`'s call and put premium both ways, plus its `classifyWhaleFlow` result.
  - Record the stored `ticker` on rows whose `option_chain` starts with `SPXW` and with `SPX` followed by a digit.
  - Compare the two expiry bounds on Fridays.
  - Count `ws_flow_alerts` rows with `created_at` before 2000-01-01, grouped by `received_at` date.
- **0c, GEX strike-expiry.** Run on 3 separate sessions, each between 15:00 and 18:00 CT, because the table holds only the current session. This needs at least one Monday-to-Thursday session, to show that NDX has a same-day expiry on non-Fridays.
  - For SPY, QQQ and NDX, measure the websocket-shaped minutes over the regular session and the median `received_at − ts_minute`.
  - Measure the share of minutes at which a strike within ±20 points of spot has no websocket row in the trailing 35 minutes.
  - Pair each REST-shaped row with the same strike's nearest earlier websocket row, and correlate the gamma OI values and the ask and bid volume values across the pairs.
- **0d, net-flow ticker labels.** On the latest session, `SELECT ticker, count(*) FROM ws_net_flow_per_ticker GROUP BY ticker`. This shows which label `net_flow:SPXW` ticks carry.
  - If it is `SPX`, then 4a's `net_flow:SPX` would collide with it on `(ticker, ts)` and mix two series under one label. In that case 4a stops, and this spec comes back to the owner.
- **0e, trade volume.** On the latest session in `ws_option_trades`:
  - count, per label ticker, the rows the Phase 5 statement would write;
  - count SPX-root, NDX-root and RUT-root trades, and the `ticker` value each root is stored under;
  - run `EXPLAIN ANALYZE` on the largest root's `SELECT` body, and confirm it uses `ws_option_trades_ticker_executed_idx`.
- **0f, label census.** On a session day after the open: `SELECT ticker, count(*) FROM ws_gex_strike_expiry GROUP BY ticker`. It shows whether the `NDXP` and `RUTW` channels are stored under their own labels or as `NDX` and `RUT`, which decides their entries in the heatmap's label map (Phase 1a).

### Phase 1: delete `fetch-gex-strike-expiry-etfs`

- **1a, reader fixes (Vercel). No gate: each is right whether or not the cron runs, so 1a can ship first.**
  - NDX pass-through in `resolveStoredExpiry`, with a unit test.
  - The `StrikeBattleMap` spot from the newest row, with a component test. Held for the owner's read (see Owner reads and methodology changes), so it ships apart from the rest of 1a.
  - The ticker-label fixes: the heatmap's `SPXW → SPX` map and the deletion of `resolveStoredTicker`, with their tests. NDXP and RUTW join the map in a follow-up commit once 0f has run.
  - The `zero-gamma-tickers.ts` header comment.
- **1b, delete the cron. Gate: 0c passes.**
  - Delete `api/cron/fetch-gex-strike-expiry-etfs.ts` and `api/__tests__/fetch-gex-strike-expiry-etfs.test.ts`. Remove its `vercel.json` `crons` entry and its `functions` `maxDuration` entry, and `SCHEDULE_MAP['fetch-gex-strike-expiry-etfs']` (`api/_lib/cron-schedules.ts`).
  - Drop its line from the sample list in `api/__tests__/cron-schedules.test.ts`.
  - Remove `isFuturesRthCt`. The etfs cron is its only caller (grep across `api/`, `src/`, `scripts/`, 2026-12-13), so Phase 1b orphans it. Remove:
    - the function in `api/_lib/cron-helpers.ts` (`api/_lib/api-helpers.ts` re-exports the module with `export *`, so nothing to edit there);
    - its `describe` block in `api/__tests__/api-helpers.test.ts`;
    - its entry in `NAMED_GATES` and its import in `api/__tests__/cron-schedules.test.ts`;
    - the two comments in `cron-helpers.ts` and the one in `api/__tests__/cron-helpers-gexbot-live.test.ts` that compare against it.
  - The widened latest-row window, only if 0c calls for it, with a pglite test.
  - Fix the comments that name the cron (grep `fetch-gex-strike-expiry-etfs` across `api/`, `src/`, `uw-stream/`, `docs/ARCHITECTURE.md`).
  - Delete the job's Sentry monitor the same evening (see Sequencing).
- Review tier: Full for each.

### Phase 2: move whale-flow positioning to `ws_flow_alerts`, then delete `fetch-flow-alerts`

Gate: 0b passes.

- **2a (uw-stream).** Add the timestamp guard in `FlowAlertsHandler._transform`, with tests for 0, "0", a negative value, a value before 2000, the `end_time` fallback, and rejection. Push after 15:00 CT.
- **2b (Vercel), at least one session after 2a.**
  - Repoint `computeWhaleFlowPositioning` and update `api/__tests__/uw-deltas.test.ts`, which routes its mock on the SQL text `FROM flow_alerts`. Add a test that the wrong ticker label gives null, so a mislabel is caught in review, not in production.
  - Delete `api/cron/fetch-flow-alerts.ts`, `api/__tests__/fetch-flow-alerts.test.ts`, its `vercel.json` entry and `SCHEDULE_MAP['fetch-flow-alerts']`.
  - Add `ws_flow_alerts` beside `flow_alerts` in `api/journal/status.ts`'s row-count list.
  - Fix the comments that name the cron: `api/_lib/uw-rate-limit.ts`, the `flow-alert-derive.ts` header, `uw-stream/README.md` and `docs/ARCHITECTURE.md`.
  - In `api/_lib/analyze-context.ts`, change `flow_alerts` to `ws_flow_alerts` in the "UW Deltas" block header, which lists its source tables. That header is built in the per-request context, outside the cached system block (read 2026-12-13), so the cache is unaffected.
  - Delete the monitor.
- Review tier: Full. Owner notice: the "UW Deltas" whale-flow numbers change slightly (see Owner reads and methodology changes).

### Phase 3: fill `flow_data` for SPY and QQQ from uw-stream

Gate: 0a passes for both.

- **3a (uw-stream).**
  - Add `uw-stream/src/rollups.py` with `run_rollups()`, its heartbeat watcher, and the net-flow pass for `SPY → spy_flow` and `QQQ → qqq_flow`, using the `$cutoff`, `$session_start` and label range from 0a.
  - Wire it into `_run`, add the stub to `_stub_pipeline` in `uw-stream/tests/test_main.py`, and add `rollup_last_success` to `/health` and the pipeline-stats minute line.
  - Add `uw-stream/tests/test_rollups.py`, following uw-stream's existing DB test doubles. It covers:
    - readiness by stream progress, and by `MAX_WAIT_S` only once the handler has written a row past the cutoff, or after 17:00 CT;
    - pre-open labels written with the whole window, if 0a confirms them;
    - no tick at or after the cutoff;
    - several labels in one statement, each with `created_at = L + $cutoff`;
    - a late fill after a restart, and a missing close label filled after the close;
    - no alarm at the open: the stale alarm silent until `open + STALE_TICK_S`, the falling-behind alarm silent until the first label is due;
    - the stale and falling-behind alarms firing once per source per session, and neither firing after the close;
    - the failed-pass Sentry event, and the heartbeat warning after `ROLLUP_STUCK_S`;
    - no pass outside its hours or on a holiday.
  - Add a README section.
- **3b (Vercel).**
  - Cut `fetch-net-flow`'s `TICKERS` (`api/cron/fetch-net-flow.ts`) to SPX alone, and update its header and `api/__tests__/fetch-net-flow.test.ts`.
  - Fence `scripts/backfill-netflow.mjs`: it refuses `spy_flow` and `qqq_flow` for dates on or after the cutover, and its header says why. Otherwise a run would fill holes with REST values on days the websocket feeds. Put the check in `scripts/_lib/flow-data-backfill.mjs` and test it in `scripts/_lib/flow-data-backfill.test.mjs` (run with `npm run test:scripts`). Check `nightly/README.md`'s watch paths before pushing a `scripts/` change.
- **Deploy.** 3a and 3b go out the same evening after 15:00 CT, in either order: the rollup writes only during its hours, and the cron no longer writes SPY or QQQ.
- **Afterwards.** On the first two sessions, compare the live rows with the labels rebuilt from `net_flow_per_ticker_history` (0a), against the 0a thresholds.
- Review tier: Full. Owner notice: see Owner reads and methodology changes.

### Phase 4: SPX net flow

- **4a (configuration).** Gate: 0d shows that `net_flow:SPXW` ticks are not stored as `SPX`.
  - Append `net_flow:SPX` to production `WS_CHANNELS` on Railway, right after `net_flow_lottery`, using the Railway CLI with stdin (memory `feedback_railway_cli_sets_secrets`), after 15:00 CT.
  - The registry accepts any `net_flow:<X>` (`uw-stream/src/channel_registry.py`). It lands last in the `net_flow` family, so `conn5` goes from 41 to 42 channels and the socket count stays at 9 (86 → 87 `net_flow` channels, split 45 + 42; checked in spec review 1). The builder confirms this with `Settings.channel_shards` before the change.
  - Update `PRODUCTION` in `uw-stream/tests/test_channel_shards.py` and any count it pins, and the production list and shard table in `uw-stream/README.md`, in a commit that goes out the same evening. The builder confirms whether a Railway variable change redeploys on its own, so the env change and the code don't run apart for a session.
  - Confirm the join ack and `SPX` ticks in `ws_net_flow_per_ticker` on the next session. Whether UW accepts the channel is unverified.
- **4b, after at least 5 sessions of SPX ticks.** Run 0a's comparison against `spx_flow`, fitting `$cutoff` and `$session_start` for SPX again rather than reusing SPY's.
  - **If it passes:** the owner signs off first, because `spx_flow` feeds the Take-It input `spx_flow_diff`. Then:
    - add `{SPX, SPXW} → spx_flow` to the rollup (see the result below);
    - delete `api/cron/fetch-net-flow.ts` and its test, its `vercel.json` entry and `SCHEDULE_MAP['fetch-net-flow']`;
    - extend the backfill fence to `spx_flow`;
    - fix the mentions in `docs/ARCHITECTURE.md` and `ml/docs/ROADMAP.md`;
    - delete the monitor.
  - **If it fails or UW refuses the channel:** `fetch-net-flow` stays, SPX only. Record the result here. Keep capturing `net_flow:SPX` (memory `feedback_keep_unread_data_collectors`).
  - _Result (2026-12-21): passed, on the sum of two tickers._ Full numbers: `docs/tmp/retire-ws-crons/task11-step1-spx-2026-12-21.md`.
    - UW serves `net_flow:SPX`. Ticks exist on all 5 sessions (12-15 to 12-18, 12-21), 08:30:02 to about 15:59 CT.
    - REST `spx_flow` (`/stock/SPX/net-prem-ticks`) is the websocket's `SPX` and `SPXW` ticks summed. `SPX` alone misses the gate on 3 of 5 sessions at every cutoff. For example, at the 15:00 CT close label on 12-21, `ncp` for `SPX` alone is 58.70M against REST's 45.00M; the sum is 45.10M.
    - With the sum, the gate passes on every session and every test at 90 s (`NET_FLOW_CUTOFF`, unchanged) and at the 89 s best fit; at 60 s, 12-21 misses one sign test (96.15%). `$session_start` is ET midnight; 09:30 ET gives identical values, because neither ticker has a tick before 08:30 CT. `SETTLE_S` (5 s) and `MAX_WAIT_S` (180 s) hold: with both tickers required, labels are ready a median 7.6 s after the cutoff and at most 30.7 s.
    - REST has no pre-open SPX rows, so the labels before 08:30 CT hold no ticks and get no row. REST also writes 11 labels after the close (15:05–15:55 CT), the next morning at 08:26:29 CT. The rollup's grid ends at the close label, so those stop. The owner accepted that on 2026-12-21, together with the sum and the cron's deletion. The one reader they reach is the analyze prompt's prior-day block (`formatPriorDayFlowForClaude`, newest `created_at`): its SPX row moves from the 15:55 label to the 15:00 close label, where SPY and QQQ already sit.
    - Each live row also lands later: the cron wrote it at L + 89 s; the rollup writes it once both tickers have settled, a median 8 s later and at most about 35 s later, counting the pass's 5-second wake. `fetchMacroSnapshot` (`api/cron/detect-lottery-fires.ts`) takes the newest `spx_flow` row at or before a fire's trigger time. So a fire detected in that window reads label L − 5 where the cron would have given L. SPY and QQQ have done the same since Phase 3.
    - The net-flow repair (`docs/superpowers/specs/2026-12-16-net-flow-repair-design.md`) follows `spx_flow`, as its Parity section planned; the owner confirmed it on 2026-12-21 ("SPX joins the repair").
      - Its websocket read takes the source's tickers (`SPX` and `SPXW`), and its REST fetch takes `SPX`.
      - Until the rollup cutover it checks `spx_flow` in shadow (owner, 2026-12-22: live SPX checks first). The stored rows are REST's until then, and comparing them with websocket sums would trip on the normal gap between the two series, so the shadow check compares with the websocket-only rebuild instead. It tests SPX short-minute detection on live days, reads nothing from `flow_data` and writes nothing. From the cutover on, it checks the stored rows as it does for SPY and QQQ.
      - It writes nothing for `spx_flow` until 5 shadow sessions are clean, the repair's Phase 0 replay has been run on SPX, and the owner says yes (owner, 2026-12-22: "5 sessions"), because its rule was measured on SPY and QQQ only. The replay must include a stall on `SPX` alone: the summed websocket read can't see it while `SPXW` still ticks. The rollup's stale alarm catches such a stall only after 120 s (`STALE_TICK_S`), so a 10–120 s one is neither repaired nor alarmed. A shadow session therefore counts as clean only if its check also counts the in-session `SPX`-only quiet stretches (`SPX` silent 10 s or more while `SPXW` ticks) and finds the websocket never below REST in the minutes they overlap (owner, 2026-12-22). The replay passed that test on 2026-12-15 through 12-22. _Superseded 2026-12-29 (owner: "Show all mismatches"):_ the quiet-stretch test is dropped, because websocket-vs-REST mismatches hit quiet and ordinary minutes at the same rate; a shadow session counts when its repair check is clean, and the write question lists every `SPX` minute where the websocket differs from REST, in either direction (repair plan, Phase 3 gate).
    - The cron is deleted only once the repair can write `spx_flow` (owner, 2026-12-21 17:40 CT: "Keep it until repair can"). Until then it runs beside the rollup and writes each label first. Without it, nothing could refill an `spx_flow` session the websocket lost part of.

### Phase 5: fill `strike_trade_volume` after each close, then delete `fetch-strike-trade-volume`

Gate: the 0e `EXPLAIN ANALYZE` is under `TRADE_VOLUME_STATEMENT_BAR`, and the owner accepts the 0e row count if it is over `TRADE_VOLUME_ROWS_PER_DAY_ASK`.

- **5a (uw-stream).** Add the trade-volume passes (evening and catch-up), `STRIKE_TRADE_VOLUME_ROOTS` and the retention constant with their drift tests, a README note, and tests for:
  - the root folding and the `$underlyings` sets;
  - the retention bound, matching the cleanup cron's cutoff on a Friday session read Saturday, Sunday and Monday;
  - the catch-up pass never writing today's session, even when it runs during the session;
  - the per-date skip, and one transaction per date;
  - retry until 17:30 CT;
  - the failed-pass Sentry event.
- **5b (Vercel).**
  - Delete `api/cron/fetch-strike-trade-volume.ts`, `api/__tests__/cron-fetch-strike-trade-volume.test.ts`, its `vercel.json` entry and `SCHEDULE_MAP['fetch-strike-trade-volume']`.
  - Update the docstring of `api/strike-trade-volume.ts` to name the new source and the change in totals, and fix the comments in `api/_lib/uw-rate-limit.ts` and `docs/ARCHITECTURE.md`.
  - The endpoint, its botid entry and `api/__tests__/endpoint-strike-trade-volume.test.ts` stay.
- **Deploy.** 5a and 5b go out the same evening after 15:00 CT. While the cron still runs, the rollup skips every (date, ticker) it wrote, so the first rollup rows are the next session's.
- **First-day check.** On the first session after the push, from its close + 30 min, compare each label ticker's row count with 0e's (within ±25%), and spot-check one strike's minute against `ws_option_trades` (memory `feedback_spot_check_backfill_output`). The push evening itself has no rollup rows yet: the cron wrote that day, and the pass skips a date that has rows.
  - If the pass failed, the evening retries and the next morning's catch-up still have the session.
  - If the rollup turns out to be wrong, revert 5b. The days in between may be recoverable from REST: the cron's endpoint, `flow-per-strike-intraday`, takes a `date` parameter. Whether UW serves past dates on it is unchecked.
- Delete the monitor.
- Review tier: Full.

## Files by phase

| Phase | Create                                                        | Modify                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Delete                                               |
| ----- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 0     | `docs/tmp/retire-ws-crons/*.sql`                              | this spec (Verification log)                                                                                                                                                                                                                                                                                                                                                                                                                                                       | —                                                    |
| 1a    | —                                                             | `api/_lib/db-gex-strike-expiry.ts` and its tests, `api/_lib/db-greek-heatmap.ts` and its tests, `src/components/StrikeBattleMap/index.tsx` and its test, the `zero-gamma-tickers.ts` header comment                                                                                                                                                                                                                                                                                | —                                                    |
| 1b    | —                                                             | `api/_lib/cron-schedules.ts`, `api/__tests__/cron-schedules.test.ts`, `vercel.json`, `api/_lib/cron-helpers.ts`, `api/__tests__/api-helpers.test.ts`, the `cron-helpers-gexbot-live.test.ts` comment, other comments, `docs/ARCHITECTURE.md`; `api/_lib/db-gex-strike-expiry.ts` only if 0c calls for the widened window                                                                                                                                                           | `api/cron/fetch-gex-strike-expiry-etfs.ts`, its test |
| 2a    | —                                                             | `uw-stream/src/handlers/flow_alerts.py`, `uw-stream/src/handlers/net_flow.py`, their tests                                                                                                                                                                                                                                                                                                                                                                                         | —                                                    |
| 2b    | —                                                             | `api/_lib/uw-deltas.ts`, `api/__tests__/uw-deltas.test.ts`, `api/_lib/analyze-context.ts` (header text), `api/journal/status.ts`, `api/_lib/cron-schedules.ts`, `vercel.json`, comments                                                                                                                                                                                                                                                                                            | `api/cron/fetch-flow-alerts.ts`, its test            |
| 3a    | `uw-stream/src/rollups.py`, `uw-stream/tests/test_rollups.py` | `uw-stream/src/main.py`, `uw-stream/tests/test_main.py`, `uw-stream/src/health.py`, `uw-stream/src/pipeline_stats.py`, `uw-stream/README.md`                                                                                                                                                                                                                                                                                                                                       | —                                                    |
| 3b    | —                                                             | `api/cron/fetch-net-flow.ts` and its test, `scripts/backfill-netflow.mjs`, `scripts/_lib/flow-data-backfill.mjs` and its test                                                                                                                                                                                                                                                                                                                                                      | —                                                    |
| 4a    | —                                                             | Railway `WS_CHANNELS`, `uw-stream/tests/test_channel_shards.py`, `uw-stream/README.md`                                                                                                                                                                                                                                                                                                                                                                                             | —                                                    |
| 4b    | —                                                             | `uw-stream/src/rollups.py` and its tests, `uw-stream/tests/test_net_flow_grid_parity.py`, `api/__tests__/fixtures/net-flow-label-grid.json`, `api/_lib/net-flow-labels.ts` and its test, `api/_lib/net-flow-repair-store.ts` and its test, `api/cron/fetch-net-flow-history.ts` and its test, `scripts/_lib/flow-data-backfill.mjs` and its test, `scripts/backfill-netflow.mjs`, `uw-stream/README.md`, `api/_lib/cron-schedules.ts`, `vercel.json`, the pinned cron counts, docs | `api/cron/fetch-net-flow.ts`, its test               |
| 5a    | —                                                             | `uw-stream/src/rollups.py` and its tests, `uw-stream/README.md`                                                                                                                                                                                                                                                                                                                                                                                                                    | —                                                    |
| 5b    | —                                                             | `api/strike-trade-volume.ts`, `api/_lib/cron-schedules.ts`, `vercel.json`, comments                                                                                                                                                                                                                                                                                                                                                                                                | `api/cron/fetch-strike-trade-volume.ts`, its test    |

No phase adds a migration or an env var. Phase 4a changes the value of an existing one.

## Data dependencies

| Table                           | Role here                                                                                                                                       | Retention                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `ws_gex_strike_expiry` (#111)   | Phase 1 readers; already the etfs cron's target                                                                                                 | Current session only (`cleanup-ws-gex-strike-expiry`)                           |
| `ws_flow_alerts` (#108)         | Phase 2 reader's new source                                                                                                                     | No cleanup job                                                                  |
| `ws_net_flow_per_ticker` (#121) | Phase 3/4 rollup input                                                                                                                          | No cleanup job, so Phase 0a has history                                         |
| `net_flow_per_ticker_history`   | Phase 0a second reference (REST per-minute, SPY, QQQ, SPXW)                                                                                     | —                                                                               |
| `ws_option_trades` (#109)       | Phase 5 rollup input                                                                                                                            | `WS_OPTION_TRADES_RETENTION_DAYS` = 2 (until ET midnight 3 calendar days later) |
| `flow_data`                     | Phase 3/4 rollup target; readers unchanged                                                                                                      | —                                                                               |
| `strike_trade_volume` (#87)     | Phase 5 rollup target; keys `uniq_strike_trade_volume_key (ticker, strike, side, ts)` and `idx_strike_trade_volume_ticker_ts (ticker, ts DESC)` | None                                                                            |
| `flow_alerts` (#59)             | Frozen history after Phase 2                                                                                                                    | —                                                                               |

## Thresholds and constants

| Name                            | Value                                                                                                                                                                                                                                           | Used for                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Net-flow gate (0a, 4b)          | Every session: correlation ≥ 0.99 for ncp and for npp; sign of ncp and sign of ncp − npp agree on ≥ 97% of labels whose REST ncp is at least 1% of that session's largest absolute ncp; the websocket has ≥ 99% of the REST labels              | Phases 3 and 4                                                              |
| Flow-alerts gate (0b)           | `classifyWhaleFlow` result equal at ≥ 98% of checkpoints; call and put premium each within 2% at the 15:00 CT checkpoint on every session                                                                                                       | Phase 2                                                                     |
| GEX gate (0c)                   | Websocket rows on ≥ 385 of 390 regular-session minutes for SPY, QQQ and NDX same-day, on each of 3 sessions; median receive lag < 120 s; across the REST/websocket row pairs, correlation ≥ 0.99 for gamma OI and ≥ 0.95 for ask and bid volume | Phase 1b                                                                    |
| `QUIET_STRIKE_DROP_MAX`         | 2% of minutes                                                                                                                                                                                                                                   | Whether Phase 1b widens the latest-row window                               |
| `SETTLE_S`                      | 5 s past the cutoff, in stream time, unless 0a's out-of-order count needs more                                                                                                                                                                  | Net-flow readiness (a)                                                      |
| `MAX_WAIT_S`                    | 180 s past the cutoff, in wall time                                                                                                                                                                                                             | Net-flow readiness (b)                                                      |
| `STALE_TICK_S`                  | 120 s                                                                                                                                                                                                                                           | Net-flow stale alarm, from `open + STALE_TICK_S` to the close               |
| `BEHIND_S`                      | 600 s (two labels)                                                                                                                                                                                                                              | Net-flow falling-behind alarm, from the first label's due time to the close |
| `ROLLUP_STUCK_S`                | 900 s                                                                                                                                                                                                                                           | Heartbeat warning for a pass that should be running                         |
| `TRADE_VOLUME_STATEMENT_BAR`    | 10 s per statement                                                                                                                                                                                                                              | Phase 5 gate (a third of `command_timeout`)                                 |
| `TRADE_VOLUME_ROWS_PER_DAY_ASK` | 500,000                                                                                                                                                                                                                                         | Above it, the owner decides before Phase 5                                  |
| First-day trade-volume check    | Row count within ±25% of 0e per label ticker                                                                                                                                                                                                    | Phase 5                                                                     |
| `$cutoff`, `$session_start`     | Picked in 0a                                                                                                                                                                                                                                    | Net-flow rollup                                                             |

The numeric gates are first picks. If a check misses by a little, it comes back to the owner with the numbers. The threshold is not loosened quietly. If 0a's landing-lag or out-of-order measurements go beyond `SETTLE_S` or `MAX_WAIT_S`, those two are raised in the spec before Phase 3 builds.

## Owner reads and methodology changes

No phase edits a file on CLAUDE.md's owner-read list by path. The only touch on a listed file is Phase 1a's comment-only edit to `zero-gamma-tickers.ts`, which is exempt.

**Open, for the owner (spec review 2):** CLAUDE.md's trade-math rule also covers "code that computes a number the owner trades on", wherever it lives. Two changes here may fall under it:

- Phase 1a's `StrikeBattleMap` spot. Spot picks which strikes the ladder shows (`nearestOtmStrikes`), and the concentration label and magnet strike are computed over those strikes (`buildTickerView`).
- Phase 2b's whale-flow positioning. Its call/put sums feed `classifyWhaleFlow`, whose label reaches the analyze prompt.

Default pick: treat both as owner reads. Each is held on a worktree branch, with the plain-words notice and the diff, until the owner says yes. The rest of its phase waits with it.

Five phases change numbers the owner sees. Each phase's report states the change with the measured size before it ships:

- **Phase 1:** the Strike Battle Map's spot line and centre come from the newest row, not the lowest strike's. Its bars near spot come from websocket rows only, which 0c measures against the REST rows they replace. The greek heatmap's SPXW today view, empty until now, shows the websocket rows.
- **Phase 2:** the analyze prompt's "UW Deltas" whale-flow block. `ws_flow_alerts` keeps alerts that `flow_alerts` collapsed under its `(option_chain, created_at)` key (migration #108's description; 5,183 vs 5,152 alerts in the 12-08 to 12-12 window).
- **Phase 3:** `spy_flow` and `qqq_flow` come from the websocket sum, and each label is written about as late as 0a measures (likely about a minute later than the cron).
  - They feed the analyze prompt's net-flow block and prior-day flow block.
  - They feed the ML features `flow_agreement` and `etf_tide_divergence`, plus the `spy_*` and `qqq_*` checkpoint features (`spy_ncp_<checkpoint>`, `spy_dir_<checkpoint>` and the like; `FLOW_SOURCES` in `api/_lib/build-features-types.ts`, built in `api/_lib/build-features-flow.ts`).
- **Phase 4b:** `spx_flow` feeds `lottery_finder_fires.spx_flow_diff`, a Take-It model input (`ml/data/takeit/lottery_classifier.json` `feature_cols`). The code that computes it doesn't change, but its input does, so the owner signs off before the switch.
- **Phase 5:** `strike_trade_volume` totals rise about 4–6× from the cutover date. On 12-11, REST captured 17–24% of the tape's volume (measured on SPY only).
  - The likely cause is in the code (verifier, 2026-12-13). Each run (every minute, up to 8 s of `cronJitter`) keeps only the newest bucket per strike from `extractRows`, stores it under UW's row timestamp, and inserts with `ON CONFLICT … DO NOTHING`. A bucket read while still filling is never corrected, and nothing else writes the table.
  - Whether UW's newest bucket is still filling at read time is UW behavior and is unchecked.
  - If SPX-root trades don't arrive on the websocket (0e), the `SPXW` label covers SPXW-root trades only.
  - Nothing on screen reads this table.

## Sequencing with the cron-monitor trim

`docs/superpowers/specs/2026-12-12-cron-monitor-trim.md` (Phases 1a and 1b built, 1c next) also edits `SCHEDULE_MAP` and `cron-schedules.test.ts`, and pins job counts.

- Each retirement removes the job from whatever job registry exists when it lands: `SCHEDULE_MAP` and `vercel.json` today, plus the job table that trim Phase 1c adds if it has landed. It also updates any test there that pins a job count.
- A retired job's Sentry monitor is deleted the evening the job is removed, with `sentry-cli` or by the owner in the Sentry UI. Otherwise it reports missed check-ins.
- A one-line note in the trim spec's status records that its counts were taken on 2026-12-12, before these removals.

## Sequencing with the UW IV capture spec (socket cap)

`docs/superpowers/specs/2026-12-11-uw-iv-capture-and-gexbot-strike-reader.md`, another session's draft, also adds channels to `conn5` (`net_flow`, 41 → 44).

- Phase 4a adds one more: together they put `conn5` at 45 of `PER_CONN_MAX` = 45.
- Any later channel in that family would need a tenth socket. That is UW's connection cap, which the sharding already leans on (`unusual-whales-websocket` skill).
- Whichever lands second re-checks `Settings.channel_shards` and the shard table first. This spec doesn't edit the other one; the owner is told.

## Push windows

- **uw-stream (2a, 3a, 4a, 5a):** after 15:00 CT (CLAUDE.md "Deployment").
- **Vercel-only phases (1b, 2b, 3b, 4b, 5b):** after 15:00 CT, so no session is half REST and half websocket. Phase 1a can go out at any time.
- **`nightly/` watch paths:** check `nightly/README.md` before pushing the `scripts/` changes in Phases 3b and 4b.

## Open questions (default picks)

1. **NDX's monthly expiry stops being stored.** Default: accept. Nothing renders NDX (`StrikeBattleMap` shows SPY and QQQ), and the endpoint serves NDX's same-day expiry instead.
2. **Gap repair.** The websocket has no replay. A long uw-stream outage leaves `flow_data` low for the rest of that session, and the flow-alerts sum short by the alerts missed. CLAUDE.md allows an after-close or on-gap REST repair, and `net_flow_per_ticker_history` already holds REST per-minute ticks for SPY and QQQ as a source. Default: none in this spec. The stale and falling-behind alarms make a bad session visible, and a repair job is added only if one actually happens. **Answered (2026-12-16):** the owner reversed the default. The after-close repair in `fetch-net-flow-history` is specified in `docs/superpowers/specs/2026-12-16-net-flow-repair-design.md`.
3. **ML and audit readers of `flow_alerts`** (`ml/src/load_flow_alerts.py`, `scripts/audit-periscope-confidence-gating.mjs`). Default: leave them. Their history stops at the cutover, the alerts keep landing in `ws_flow_alerts`, and they get repointed when next used.
4. **SPX net flow if 4b fails.** Default: `fetch-net-flow` stays, SPX only.
5. **Trade-volume row count over 500k a day.** Default: the owner decides at 0e. The fallback is to keep the 17 tickers but drop strikes whose daily total is under a floor.

## Left to the builder

- The inner structure of `rollups.py`, and the exact SQL within the rules above.
- Trading-day, session-open and close detection, reusing what uw-stream already has. `market_calendar.in_trade_window` ends a minute early, so it doesn't fit the pass hours as is.
- How the `STRIKE_TRADE_VOLUME_ROOTS` and retention drift tests read `STRIKE_IV_TICKERS` and `WS_OPTION_TRADES_RETENTION_DAYS`.
- How the rollup reads the net-flow handler's queue depth, in-flight flush and socket state, in process. If `uw-stream/src/state.py` doesn't expose all three yet, the builder adds them there.
- Splitting a Phase 5 statement further if one root misses the bar.

## Parked: `fetch-strike-exposure` and `fetch-gex-0dte`

These stay on REST until the delta question is settled. What a later spec has to solve:

- **Delta.** The websocket's delta values are always 0. REST delta feeds the analyze prompt's per-strike net-delta column (`formatNetGexHeatmapForClaude`), the GEX Target strike box's `deltaNet` (`src/utils/gex-target/features.ts` `computeDeltaNet`; displayed, not scored), and `ml/src/pin_analysis.py`. Next step: ask UW whether the zeros in `gex_strike_expiry` frames are intended.
- **The GEX Target scorer.** `fetch-gex-0dte` is the only live writer of `gex_target_features` (`api/_lib/gex-target-features.ts` → `src/utils/gex-target/`, owner-read). The scorer is TypeScript, so retiring the cron means either a smaller cron that scores from websocket rows or a Python port.
- **SPX 1DTE.** `fetch-strike-exposure` writes tomorrow's SPX expiry, which `api/bwb-anchor.ts` reads. uw-stream keeps only today's expiry, in `GexStrikeExpiryHandler`'s enqueue gate and its `_transform` backstop.
  - **Status 2026-12-25:** `api/bwb-anchor.ts` no longer reads tomorrow's expiry. The owner chose the 0DTE centroid alone, and `getStrikeExposuresByExpiry` is deleted. `ml/src/pin_analysis.py` still reads those rows for the pin research. A cron retirement must keep that writer, or the research loses its 1DTE book.
- **Readers.** `api/cron/compute-zero-gamma.ts`, `api/bwb-anchor.ts`, `api/_lib/regime-0dte-queries.ts`, `api/_lib/db-pin-setup.ts` and `api/_lib/gex-target-features.ts` read the REST tables at their cadence and labels. A websocket ladder needs each strike carried forward (frames are sparse), and the purge leaves only the current session.
- **The SPX label mismatch** is fixed in Phase 1a ("Ticker labels in the websocket tables"). An earlier draft said the SPX GEX Landscape ran on `gex_strike_0dte` because of it. That was wrong: the Landscape reads `/api/gex-landscape` (GEXBot), and nothing in `src/` asks `/api/gex-strike-expiry` for SPX.

## Verification log

Claims this spec rests on, and how each was checked.

| Claim                                                                                                                                                | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Websocket delta is 0; REST-shaped rows carry delta                                                                                                   | Measured (prod SQL, 2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| REST share of `ws_gex_strike_expiry` rows; websocket minute coverage; sparse frames                                                                  | Measured (prod SQL, 2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `_ms_epoch_to_dt(0)` returns 1970-01-01 and is stored as `created_at`; no test covers it                                                             | Confirmed (verifier, with a probe of the function's logic)                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `fetch-strike-trade-volume` keeps only the newest bucket per strike and never updates it                                                             | Confirmed in code (verifier). Whether UW's newest bucket is still filling: unchecked (UW behavior)                                                                                                                                                                                                                                                                                                                                                                                    |
| `resolveStoredExpiry` sends NDX to the monthly expiry, which only the etfs cron writes; the uw-stream handler admits only today's expiry             | Confirmed (verifier), plus the third-Friday gap                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Live `flow_data` label L holds the total through about L+1 min                                                                                       | Confirmed for the steady state (verifier); exceptions in Design                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `resolveStoredTicker` SPX → SPXW mismatches stored `SPX` rows                                                                                        | Confirmed: code path (verifier), data (prod SQL, 12-11)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `formatPriorDayFlowForClaude` picks the latest row by `created_at`                                                                                   | Read this session (`DISTINCT ON (source) … ORDER BY source, created_at DESC`); spec review 1 agreed                                                                                                                                                                                                                                                                                                                                                                                   |
| Rows land 24–44 s late at :x0/:x5                                                                                                                    | From `pipeline_stats.py` and the 11-13 diagnostics spec (spec review 1); re-measured in 0a                                                                                                                                                                                                                                                                                                                                                                                            |
| `strike_trade_volume` has a `(ticker, ts DESC)` index                                                                                                | Read this session (migration #87, `idx_strike_trade_volume_ticker_ts`). Spec review 1 said it had none                                                                                                                                                                                                                                                                                                                                                                                |
| `StrikeBattleMap` takes spot from the lowest strike's row, up to 35 min older than the newest                                                        | Confirmed in code (verifier, 2026-12-13). Production frequency unmeasured                                                                                                                                                                                                                                                                                                                                                                                                             |
| Only `findMiddayRow` (market_tide only) and the prior-day `DISTINCT ON` read `flow_data.created_at`, so setting it to `L + $cutoff` breaks no reader | Grep of `FROM flow_data` across `api/`, `scripts/`, `ml/src/` (2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                            |
| `spy_flow`, `qqq_flow`, `spx_flow` are not in `flow_data_revisions`                                                                                  | Read in that migration's description (2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| All 17 `STRIKE_IV_TICKERS` are in uw-stream's `_LOTTERY_TICKERS`                                                                                     | Read `uw-stream/src/config.py` (2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ws_option_trades` has `canceled` and `ws_option_trades_ticker_executed_idx`; the cleanup cutoff is ET midnight of today − N days                    | Read migration #109 and `CUTOFF_SQL` (2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| The net-flow handler flushes in order                                                                                                                | `flush_concurrency` defaults to 1 (`uw-stream/src/handlers/base.py`). Whether UW sends ticks in `ts` order: measured in 0a                                                                                                                                                                                                                                                                                                                                                            |
| `isFuturesRthCt`'s only production caller is the etfs cron                                                                                           | Grep across `api/`, `src/`, `scripts/` (2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sentry_setup.capture_message` groups by template when given `params`                                                                                | Read its docstring (2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| The "UW Deltas" header is built outside the cached system block                                                                                      | Read `api/_lib/analyze-context.ts` (2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `/api/gex-strike-expiry`'s only `src/` caller is `StrikeBattleMap` (SPY, QQQ); the GEX Landscape reads `/api/gex-landscape`                          | Grep of `src/`, `scripts/`, `ml/src/`, `nightly/`, `sidecar/` (2026-12-13). Corrects an earlier draft                                                                                                                                                                                                                                                                                                                                                                                 |
| `getGreekHeatmapSnapshot`'s today branch binds the panel ticker unchanged, and the panel offers `SPXW`                                               | Read `api/_lib/db-greek-heatmap.ts` and `api/_lib/validation/greek-heatmap.ts` (2026-12-13); verifier, 2026-12-13                                                                                                                                                                                                                                                                                                                                                                     |
| `net_flow.py` rejects a tick with no parsable `ts` through a rate-limited log                                                                        | Read `NetFlowHandler._transform` (2026-12-13)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Stored ticker on SPXW flow alerts and on `net_flow:SPXW` ticks; stored labels of the NDXP and RUTW channels                                          | Measured (prod SQL, 2026-12-14). SPXW flow alerts are stored as `SPXW`, so Phase 2's reader filters `ticker = 'SPXW'` (0b). `net_flow` ticks keep their channel label (`SPXW`, `NDXP`, `RUTW`) in `ws_net_flow_per_ticker` (0d) and in `net_flow_per_ticker_history`. `ws_gex_strike_expiry` and `strike_exposures` hold `NDX` and never `NDXP`, `RUTW` or `RUT` (0f), so the NDXP heatmap read nothing until Task 14 mapped it to `NDX`. RUTW GEX has no rows under any label (open) |
| Whether UW accepts `net_flow:SPX`; whether `option_trades:SPXW` carries SPX-root trades                                                              | `net_flow:SPX` accepted: Railway deploy fab51578 acked all 42 joins on conn5 (2026-12-14 16:43 CT, 4a); the first `SPX` rows are due after the 12-15 open. `option_trades:SPXW` carries no SPX-root trades: 0 SPX-, NDX- or RUT-root rows, and the weekly roots are stored as `SPXW`, `NDXP`, `RUTW` (0e, 2026-12-14)                                                                                                                                                                 |

### Phase 0 results

Day 1 ran on 2026-12-14. The full result files are in `docs/tmp/retire-ws-crons/` in the main checkout (not tracked).

- **0a, net flow (Phases 3 and 4).** At the spec's `$cutoff` of 60 s with an ET-midnight start, over 20 ticker-sessions:
  - correlation passes (lowest 0.99613 for ncp, 0.99281 for npp), the sign of ncp − npp passes (lowest 97.50%) and coverage passes (100%);
  - the sign of ncp misses on SPY 12-14: 94.94% against 97%. Four opening labels (08:30–09:25 CT) had a cumulative ncp near zero.
  - The fit is sharply best at 90 s, which is when the cron's rows are stamped (`created_at` = L + 89.5 s). Its median error is about 15 times smaller, and at 90 s every gate passes (lowest correlation 0.99894, lowest sign 97.06%). The owner picks 60 s or 90 s before Task 8.
  - Rebuilding from `net_flow_per_ticker_history` fails the gate, because that table has no pre-open or close ticks. Phase 3's first-sessions check takes the allowance path.
  - No gap of 120 s or more (largest 34 s). Landing lag p50 1.3 s, p99 2.8 s, largest about 10.5 s. 0.7% of ticks arrive out of `ts` order, by at most 1.3 s, so `SETTLE_S` = 5 s holds. Every label became ready through rule (a), the slowest 13.2 s after its cutoff. The rollup would write about when REST does (23 s earlier at 60 s, 7 s later at 90 s), not a minute later.
  - Not yet run: rule (b)'s close-label check, and the 12-14 labels after 15:00 (checkable after 12-15 08:26 CT).
- **0b, flow alerts (Phase 2).** Passes with the upper bound "≤ ET date + 1 calendar day". Classification agrees on 99.75% of checkpoints (worst session 98.7%); on the 45 of 790 that are not BALANCED, 43 agree. 15:00 gaps are at most 1.10%. The reader filters `ticker = 'SPXW'`, and EXPLAIN uses `ws_flow_alerts_ticker_created_idx`. 1970-dated rows: 408 (05-05 to 12-11), none SPX or SPXW, all repairable from `end_time`. The repair SQL for the owner is `docs/tmp/retire-ws-crons/flow-alerts-1970-backfill.sql` (Task 3 Step 6).
- **0c, GEX (Phase 1b), session 1 of 3.**
  - Websocket rows on 390 of 390 minutes for SPY, QQQ and NDX; median receive lag 16, 24 and 28 s.
  - Gamma-OI correlation: SPY 0.9958 call, 0.9951 put; QQQ 0.9925 call, 0.9776 put, a miss against 0.99. The QQQ miss comes from the pairing: each REST row pairs with the nearest earlier websocket row, a median 3 minutes older, and at a 1-minute gap the ratio is about 1.0.
  - NDX cannot be paired: REST writes the front monthly expiry (12-18), the websocket today's.
  - Ask and bid volume pass (lowest QQQ put 0.954).
  - Minutes with a strike within ±20 points of spot missing: SPY 46.92%, QQQ 10.51%, both over `QUIET_STRIKE_DROP_MAX` as the spec words it (as a share of strike-minutes they are 1.87% and 0.62%). Ruling 15 takes the spec's reading, so Phase 1b widens the latest-row window to the session.
- **0c, sessions 2 (12-15) and 3 (12-16).** Files `0c-session2-2026-12-15.md` and `0c-session3-2026-12-16.md`.
  - Websocket rows on 389–390 of 390 minutes for all three tickers; median receive lag 15–33 s. Both pass.
  - Gamma-OI correlation: SPY passes both sessions (lowest 0.99034). QQQ misses one side each session: the put at 0.98691 on 12-15, the call at 0.98226 on 12-16 (put 0.99200).
  - A control on 12-16 (QQQ, the same 53 strikes, 1,711 pairs per group) shows timing explains part of the miss, not all of it. Pairs within 1 minute give put 0.99450 and call 0.98387; longer gaps give 0.98346 and 0.96282.
  - NDX: 0 pairs both sessions. REST writes the 12-18 monthly and the websocket the same-day expiry. An NDX same-day expiry existed on each of the three sessions (Mon–Wed).
  - Ask and bid volume pass both sessions (lowest 0.9927, on 12-15).
  - Quiet-strike share of minutes is over 2% on every ticker and session (12-16: SPY 43.85%, QQQ 27.44%, NDX ±500 6.67%), so Task 5 Step 2 widened the window.
- **0e, trade volume (Phase 5).** 496,242 rows in 08:30–15:00 CT, under `TRADE_VOLUME_ROWS_PER_DAY_ASK` (523,853 over the whole UTC day). EXPLAIN: SPXW 2.91 s, SPY 2.93 s and QQQ 2.57 s run a parallel sequential scan of the 13 GB heap and do not use `ws_option_trades_ticker_executed_idx`; NVDA and SMH use it. All are under `TRADE_VOLUME_STATEMENT_BAR`; without parallel workers the estimate is 8–9 s. REST wrote 41,908 rows that day.

Open after day 1:

- ~~The 0a cutoff, 60 s or 90 s.~~ Settled 2026-12-14: the owner chose 90 s.
- Whether Phase 5 runs one statement over all 17 labels instead of one per label, given the sequential scans (before Task 12).
- ~~The QQQ put correlation goes to the owner with sessions 2 and 3's numbers if it still misses. NDX needs an exemption from the pairing test.~~ Settled 2026-12-16, 18:48 CT: the owner accepted the QQQ misses and the NDX exemption and retired the ETF cron (Task 5).
- RUTW GEX: no rows under any label. Likely cause (2026-12-16): UW files RUTW under the root `RUT`, and nothing joins `gex_strike_expiry:RUT`. Plan Task 15 joins it and reads RUTW under `RUT`.
- NDXP heatmap history on a third Friday: the read takes the newest `NDX` row per strike for that expiry. Since 12-08 only the rollup writes `NDX` rows, each with its own day's expiry, and expiry 2026-11-20 has rows from 11-20 only, so nothing older mixes in. A rerun of `scripts/backfill-strike-exposure.mjs` (NDX monthly) would bring earlier-day rows back.
