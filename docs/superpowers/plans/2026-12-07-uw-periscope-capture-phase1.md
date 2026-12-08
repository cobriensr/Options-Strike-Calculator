# UW Periscope Capture, Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Capture SPX's front two expiries of UW's Periscope (gamma, charm, vanna per strike) every minute 08:00–15:15 CT on trading days into Neon, from the `periscope:SPX` websocket channel, before the 2026-12-08 open.

**Architecture:** Migration #217 adds a header table and a per-expiry array table. uw-stream gains a tick hook on `Handler` (timeouts and after flushes) and explicit reporting of bare UW error frames in the router, then a stateful `PeriscopeHandler` that assembles multi-frame snapshots, finalizes them (closed, superseded, stale, drain), and writes gated snapshots through one guarded transaction. Phase 2 (R2 raw archive) is a later plan.

**Tech Stack:** TypeScript migrations (Neon, vitest); Python 3.12 asyncio + asyncpg + orjson (uw-stream, pytest with `asyncio_mode = "auto"`, ruff).

**Spec:** `docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md` (read it whole; section names below refer to it). Background: `docs/superpowers/specs/uw-periscope-ws-capture-2026-10-29.md`.

## Global Constraints

- Work in the worktree `f:\dev\strike-calculator\.worktrees\periscope-capture`, branch `periscope-capture`.
- Migration id **217**; main's newest is 216.
- Docs that live outside the worktree (the local `unusual-whales-websocket` skill) are the main session's job, in Task 6.
- `PERISCOPE_TICKERS = frozenset({"SPX"})`; channel token `periscope:SPX` (prefix `periscope:`).
- `NEON_WINDOW_CT` = 08:00 to 15:15 inclusive on trading days, by `snapshot_ts` in `America/Chicago`. A trading day is a weekday not in `market_calendar.MARKET_CLOSED_DATES`; on a day in `market_calendar.EARLY_CLOSE_DATES` (value = close hour ET) the window ends 15 minutes after the close (13 ET → 12:15 CT).
- `FRONT_EXPIRY_RANKS = 2`; all-zero rows (gamma = charm = vanna = 0) never stored.
- Constants exactly as the spec's "Thresholds and constants" table: `PERISCOPE_QUEUE_SIZE = 64`, `INFLIGHT_STALE_S = 180`, `RECENT_FINALIZED_PER_TICKER = 4` (no `MAX_INFLIGHT_PER_TICKER`: the frame rules keep at most one snapshot in flight per ticker), `STALE_ALERT_MIN = 5` (no snapshot *closed*; drives the self-heal around the clock and the alert in its hours), `RECONNECT_COOLDOWN_S = 900`, stale-alert hours 07:00 CT to the window's end + 5 min on trading days, `STALE_ALERT_REPEAT_S = 1800`, `INCOMPLETE_ALERT_WINDOW_S = 900`; both Periscope alerts at level `error` with tags `alert=periscope_stale` / `alert=periscope_incomplete`; router error texts: cache 100 keys, one Sentry event per text per hour, at most 5 per hour in all.
- Sentry tags follow the repo's convention: `component`, `channel`, `stage` (as `_safe_flush` does).
- No env vars (R7). No change to `/metrics` fields. No behaviour or test change for existing handlers.
- No test touches a database, R2 or the network (uw-stream's conftest blocks non-loopback sockets). Never open a UW websocket.
- uw-stream gates, from `uw-stream/`: `python -m pytest`, `python -m ruff check src/ tests/ conftest.py`, `python -m ruff format --check src/ tests/ conftest.py`. The migration task's gate is `npm run review` (from PowerShell at `F:\`, per memory `gate-lowercase-drive-coverage`).
- Commits: conventional (`type(scope): Capitalized subject`), staged by explicit path. Never push (the main session pushes).

## Review Focus

1. **A snapshot split across two `_flush` batches** (the 2 s timer fires mid-snapshot): assembly state persists across calls, so the snapshot still finalizes once, complete. Test in Task 4.
2. **A reconnect at the turn of the minute:** late frames of snapshot T interleaved with the first frames of T+1. The newest-key rule (spec, "Which frames are taken") drops T's late frames once T+1 is the newest key, so T is written once and T+1 is never finalized early. Test in Task 4.
3. **`total_rows` that differs between frames of one snapshot:** keep the first frame's value, count it as a frame problem in the log line; never crash. Test in Task 4.
4. **Window edges in CT across DST and the calendar:** 08:00 and 15:15 CT both in, 07:59 and 15:16 out, computed with `zoneinfo` from `snapshot_ts` (not the server clock). Test with a date in CST (2026-12-08) and one in CDT (2026-06-09), a `MARKET_CLOSED_DATES` holiday (out all day), and an `EARLY_CLOSE_DATES` day (12:15 CT in, 12:16 out). Task 4.
5. **An expiry dated before the snapshot's CT date** (a stale listing) never takes a front-two slot. Test in Task 4.

---

### Task 1: Migration #217

**Files:**
- Modify: `api/_lib/db-migrations.ts` (append id 217 after id 216)
- Test: `api/__tests__/db.test.ts`

**Interfaces:**
- Produces: tables `ws_periscope_snapshots` and `ws_periscope_expiries`, DDL exactly as the spec's "Phase 1a" block (column names, types, comments as SQL comments optional).

- [ ] **Step 1:** Update `api/__tests__/db.test.ts` per CLAUDE.md "DB Migrations": `{ id: 217 }` in the applied-ids mock; `#217: <description>` in the expected-output list; raise the `mockSql` total by 3 (2 statements, no `SET LOCAL`, + 1 tracking INSERT); raise the `mockSql.transaction` total by 1; extend both breakdown comments (the transaction one names 217 as the top id).
- [ ] **Step 2:** Run `npx vitest run api/__tests__/db.test.ts`. Expected: FAIL (217 missing).
- [ ] **Step 3:** Add migration `{ id: 217, description: 'Add ws_periscope_snapshots and ws_periscope_expiries: UW Periscope (periscope:SPX websocket) front-two-expiry arrays, 08:00-15:15 CT weekdays (spec docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md).', statements: (sql) => [ <the two CREATE TABLE IF NOT EXISTS> ] }`, following id 216's shape.
- [ ] **Step 4:** Run `npx vitest run api/__tests__/db.test.ts`. Expected: PASS.
- [ ] **Step 5:** Run `npm run review` (PowerShell, `F:\dev\strike-calculator\.worktrees\periscope-capture`). Expected: green and sealed.
- [ ] **Step 6:** Commit `feat(db): Add the UW Periscope capture tables (#217)`.

Skills: `postgres-pro`, `test-master`.

### Task 2: Idle tick and UW error frames

**Files:**
- Modify: `uw-stream/src/handlers/base.py` (`run()`: the timeout branch and after each flush it performs; new `_on_tick`; a guarded caller)
- Modify: `uw-stream/src/router.py` (`dispatch`)
- Test: `uw-stream/tests/test_handlers.py`, `uw-stream/tests/test_router.py`
- Unchanged: `uw-stream/src/handlers/futures_blocks.py` (it keeps its own enveloped-error alert).

**Interfaces:**
- Produces: `async def _on_tick(self) -> None` on `Handler` (default no-op), awaited on the consumer task on **every** batch-interval timeout in `run()` after the existing time-based flush (whether or not the batch was empty), and after the size-triggered flush. Wrapped like `_safe_flush`: any `Exception` is logged and sent with `capture_exception(exc, tags={"component": "handler", "channel": self.name, "stage": "on_tick"})`, and `run()` continues. `CancelledError` propagates, and so does any exception raised while `asyncio.current_task().cancelling()` (asyncpg raises `InterfaceError` when a cancel lands mid-query), as `_safe_flush` does at `base.py` 520–521. The Neon-sleep design reuses this hook, so keep it generic.
- Produces: router handling of a **bare** `{"error": ...}` dict only, checked before the `malformed_envelope` branch: `rate_limited_log.warning(scope="router", kind="uw_error_frame", ...)` with the text cut to 200 characters; `capture_message(..., level="error", tags={"component": "router"})` once per distinct text per hour and at most 5 per hour in all; texts kept in a dict capped at 100 keys (evict oldest); not counted as `malformed_envelope`. An **enveloped** `[channel, {"error": ...}]` keeps today's path: dispatched to the channel's handler.

- [ ] **Step 1: Write failing tests**
  - `test_on_tick_fires_on_timeout_with_empty_queue`: a handler subclass counting ticks, batch interval patched small; after ~3 intervals, count ≥ 2 and no flush happened.
  - `test_on_tick_fires_after_size_triggered_flush`: batch size patched to 2, two payloads queued → the flush runs and a tick follows it before the next timeout.
  - `test_on_tick_exception_is_captured_and_run_continues`: `_on_tick` raises `RuntimeError`; `capture_exception` called with `stage="on_tick"` and `component="handler"`; a payload queued afterwards is still flushed.
  - `test_on_tick_exception_while_cancelling_propagates`: the consumer task is cancelled while `_on_tick` is awaiting, and `_on_tick` then raises `RuntimeError` → `run()` ends with that exception or `CancelledError`, and no `capture_exception`.
  - `test_bare_error_frame_is_reported_not_malformed`: no handler receives anything; `capture_message` called once with `level="error"`; no `malformed_envelope` log.
  - `test_enveloped_error_frame_still_dispatched`: `["futures_blocks", {"error": "x"}]` reaches the registered handler's `enqueue`; the router sends no `capture_message`.
  - `test_same_error_text_reported_once_per_hour`: two frames with the same text within an hour → one `capture_message`; after patching time + 3601 s → a second.
  - `test_error_reports_capped_at_5_per_hour`: 7 distinct texts within an hour → 5 `capture_message` calls.
  - `test_error_text_cache_is_capped_at_100`.
  - The existing `test_non_array_envelope_is_dropped` and the `futures_blocks` error-frame tests keep passing unchanged.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3:** Implement per Interfaces.
- [ ] **Step 4:** Run the full uw-stream gates (Global Constraints). Expected: all pass.
- [ ] **Step 5:** Commit `feat(uw-stream): Add a handler tick hook and report bare UW error frames`.

Skills: `unusual-whales-websocket`, `test-master` (pytest patterns as in the existing files).

### Task 3: Guarded snapshot write helper

**Files:**
- Modify: `uw-stream/src/db.py`
- Test: `uw-stream/tests/test_db_bulk.py` (reuse `_mock_pool_with_conn`)

**Interfaces:**
- Produces, in `db.py`:
  - `PERISCOPE_HEADER_COLUMNS: tuple[str, ...]` = `("ticker", "snapshot_ts", "total_rows", "received_rows", "invalid_rows", "repeated_rows", "nonzero_rows", "stored_rows", "expiries_total", "frames", "complete", "finalize_reason", "first_frame_at", "received_at")`.
  - `PERISCOPE_EXPIRY_COLUMNS: tuple[str, ...]` = `("ticker", "snapshot_ts", "expiry", "strikes", "gamma", "charm", "vanna")`.
  - `async def upsert_periscope_snapshot(header: tuple[Any, ...], expiry_rows: Sequence[tuple[Any, ...]]) -> bool`. One `_with_db_retry("periscope_snapshot", attempt)`; `attempt` opens `pool.acquire()` + `conn.transaction()`, runs the header `INSERT ... ON CONFLICT (ticker, snapshot_ts) DO UPDATE SET <every non-key column> = EXCLUDED.<col> WHERE (EXCLUDED.complete AND NOT ws_periscope_snapshots.complete) OR (EXCLUDED.complete = ws_periscope_snapshots.complete AND EXCLUDED.received_rows > ws_periscope_snapshots.received_rows) RETURNING 1` via `fetchval`; when it returns `None`, returns `False` and touches nothing else; otherwise `DELETE FROM ws_periscope_expiries WHERE ticker = $1 AND snapshot_ts = $2`, then one multi-row `INSERT` of `expiry_rows` (skipped when empty), and returns `True`. Arrays are passed as Python `list[float]`.

- [ ] **Step 1: Write failing tests**
  - `test_periscope_upsert_writes_header_then_children`: `fetchval` returns 1 → `execute` called for the DELETE then the INSERT, in that order, inside one transaction; returns `True`.
  - `test_periscope_upsert_guard_rejects_equal_or_smaller`: `fetchval` returns `None` → no DELETE, no INSERT; returns `False`. Assert the header SQL contains both guard clauses verbatim as in Interfaces (the row-count comparison strict).
  - `test_periscope_upsert_header_only_when_no_expiry_rows`: empty `expiry_rows` → DELETE runs, no INSERT.
  - `test_periscope_upsert_retries_transient_error`: first attempt raises a transient error (as the existing retry tests do), second succeeds → `True`.
  - `test_periscope_upsert_non_transient_error_propagates`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement per Interfaces.
- [ ] **Step 4:** Run the full uw-stream gates. Expected: all pass.
- [ ] **Step 5:** Commit `feat(uw-stream): Add the guarded Periscope snapshot write`.

Skills: `postgres-pro`, `test-master`.

### Task 4: `PeriscopeHandler` and its registry entry

**Files:**
- Create: `uw-stream/src/handlers/periscope.py`
- Modify: `uw-stream/src/channel_registry.py` (`PREFIX_CHANNEL_NAMES` gets `"periscope:"`; the prefix map gets `"periscope:": PeriscopeHandler`) **in the same commit**
- Create: `uw-stream/tests/test_periscope.py`
- Modify: `uw-stream/src/main.py` (bind each `PeriscopeHandler` to its shard's `Connector.force_reconnect` after the connectors are built)
- Modify: `uw-stream/tests/test_main.py` (the wiring test; six files in one task, above the soft five-file limit, because the handler, its registry entry and its binding only work together)
- Modify: `uw-stream/tests/test_channel_shards.py` (`PRODUCTION` gains `futures_blocks`, dated 2026-12-07, and the expectations that change with it, e.g. `test_off_gives_todays_six_shards_exactly` from `[45, 44, …]` to `[45, 45, …]`; plus one new test)

**Interfaces:**
- Consumes: `Handler._on_tick` (Task 2); `db.upsert_periscope_snapshot`, `PERISCOPE_HEADER_COLUMNS`, `PERISCOPE_EXPIRY_COLUMNS` (Task 3); `db.single_attempt`; `market_calendar.MARKET_CLOSED_DATES`, `market_calendar.EARLY_CLOSE_DATES`; `memory_stats.register_gauge`; `capture_message` / `capture_exception` from `sentry_setup`; `rate_limited_log`.
- Produces: `class PeriscopeHandler(Handler)` with `queue_size = PERISCOPE_QUEUE_SIZE`; module-level `_now() -> datetime` (UTC) that tests monkeypatch; module constants named as in Global Constraints; a pure `in_neon_window(snapshot_ts: datetime) -> bool`.

Behaviour is the spec's "Phase 1c" section, point by point. The decisions the implementer cannot infer:
- **`enqueue` override:** only a payload whose `ticker` is a **string not in** `PERISCOPE_TICKERS` is filtered: `state.handler(name).filtered` + 1, a `rate_limited_log` line naming the ticker value (so a `$SPX`-style surprise shows at enable time), never queued. Everything else, including an `{"error": ...}` payload or one with no `ticker` (UW's refused join is `["periscope:SPX", {"error": ...}]`; README line 398), goes to `await super().enqueue(payload)` so `_transform` reports it. Same shape as `gex_strike_expiry.py` `enqueue` (lines 130–141).
- **`_transform`** returns `(ticker, snapshot_ms, total_rows, has_more, rows, received_at)` and does **no** row parsing (rows are parsed in `_flush`, so a bad row never rejects the frame). An `{"error": ...}` payload returns `None` after a rate-limited warning and, once per process, `capture_message(..., level="error", tags={"component": "handler", "channel": self.name, "stage": "error_frame"})` (the `futures_blocks._reject_error_frame` pattern). `timestamp` goes through `utils.timestamps.parse_timestamp` (epoch ms inside [2000-01-01, now + 5 min]); `None` from it returns `None` with a rate-limited log: one far-future key would otherwise become the newest and make rule 4 drop every real frame until a restart. A missing or non-string `ticker`, or one not in the set, also returns `None` with a log.
- **`_flush(frames)`** first runs the reaper, then folds frames in order by the spec's four rules ("Which frames are taken"): in flight → add; newer than the newest seen → new snapshot, supersede every older in-flight one; equal to the newest, finalized incomplete, not in flight → re-open it with the rows it already held (kept for the newest key only, until a newer key arrives) and add the new ones; anything else → drop, `dupes_dropped` + 1, rate-limited log. It returns the number of snapshots written to Neon (so `write_count` counts snapshots).
- **Repeats** of an `(expiry, strike)` within one delivery: last wins, `repeated_rows` + 1. `received_rows` = unique valid `(expiry, strike)` count; `complete` = last frame seen AND `received_rows == total_rows`.
- **`received_at`** = the receipt time of the snapshot's latest frame.
- **Front-two:** distinct expiries `>= snapshot_ts.astimezone(America/Chicago).date()`, ascending, first two; build each expiry's arrays from its non-zero rows sorted by strike.
- `expiries_total` counts every distinct valid expiry in the snapshot; `nonzero_rows` counts every non-zero row in the snapshot; `stored_rows` counts the non-zero rows in the written arrays.
- **Gate:** `in_neon_window` per Global Constraints. Outside the gate: log line only; no DB call.
- **One write method** used by `_flush`, the reaper in `_on_tick` and the drain: it returns 1 when the helper returns `True` and 0 when it returns `False` (the guard kept the stored version; the log line says `written=no (guard)`). `_flush` sums these for `_safe_flush`; the reaper and the drain add them to `state.handler(name).write_count` themselves; on a DB exception it re-raises if `asyncio.current_task().cancelling()`, otherwise logs, sends `capture_exception` with `stage="periscope_write"`, adds 1 to `lost_rows`, returns 0, and the caller goes on to the next snapshot.
- **Drain:** override `_drain_inner`, not `drain`: `flushed = await super()._drain_inner()`, then log the number of in-flight snapshots, finalize them with reason `drain` and write the gated ones inside `with db.single_attempt():`, then `return flushed`. No incomplete alert for `drain`.
- **Stale alert:** keyed on the last *closed* SPX snapshot (`has_more = false` seen), not the last complete one. Baseline = handler construction time (so a boot inside the hours waits `STALE_ALERT_MIN`); reset by each closed snapshot. Hours per Global Constraints, trading days only. `capture_message("uw-stream periscope stale", level="error", tags={"component": "handler", "channel": self.name, "alert": "periscope_stale"})`; the incomplete alert is the same with `"alert": "periscope_incomplete"`.
- **Self-heal:** attribute `reconnect: Callable[[str], bool] | None = None` on the handler, set by `main.py` to the `force_reconnect` of the connector whose shard holds the handler's channel, right after the connectors are built. In `_on_tick`, around the clock: no SPX snapshot closed for `STALE_ALERT_MIN` (from the later of construction, the last closed snapshot and the last forced reconnect) and `RECONNECT_COOLDOWN_S` since the last attempt → call `reconnect("periscope_silent")`, log one line with its return value, reset the baseline. `None` (not bound) → log once, no call.
- **Memory gauge:** in `__init__`, `memory_stats.register_gauge(f"{self.name}.inflight_rows", <rows held in flight>)`.
- Stale alert state and incomplete alert state are instance attributes (bounded: one timestamp each).

- [ ] **Step 1: Write failing tests** in `test_periscope.py` (fixtures built inline from the spec's frame shape; a helper makes N frames for one snapshot from a row list):
  - `test_complete_snapshot_written_with_front_two_sorted_arrays`: 17 frames, `total_rows` matching, zero rows mixed in, three expiries → one `upsert_periscope_snapshot` call; header `complete=True`, `finalize_reason="closed"`, `received_at` = the last frame's patched time; two expiry rows, strikes ascending, zeros absent, arrays equal length.
  - `test_snapshot_split_across_two_flushes_finalizes_once` (Review Focus 1).
  - `test_newer_timestamp_supersedes_older_in_flight`.
  - `test_reaper_finalizes_stale_on_tick` (patched `_now()` + 181 s, call `_on_tick`; `write_count` rises by 1).
  - `test_replay_of_complete_snapshot_is_dropped` (`dupes_dropped` rises, no second write).
  - `test_replay_of_incomplete_newest_snapshot_merges_and_writes_again`.
  - `test_reaper_cut_replay_then_tail_completes_by_merge`: frames 1–10, `_now()` + 181 s and a tick (finalized `stale`, incomplete), then frames 11–17 → re-opened with the 10 frames' rows, written again `complete=True`.
  - `test_late_frames_of_superseded_snapshot_are_dropped` (Review Focus 2: T frames 1–5, T+1 frames 1–3, T frames 6–8, T+1 frames 4–17 → T written once `superseded`, T+1 once `closed` and complete, `dupes_dropped` = 3).
  - `test_rejoin_mid_snapshot_is_complete`: frames 1–6, then 1–17 again → one write, `complete=True`, `repeated_rows` = the rows of frames 1–6.
  - `test_genuine_duplicate_key_is_incomplete_and_counted`: `total_rows` counts a duplicate `(expiry, strike)` → `complete=False`, `repeated_rows=1`.
  - `test_invalid_greeks_skipped_and_counted` (None, NaN, "abc"), `test_string_and_number_values_parse`.
  - `test_total_rows_mismatch_between_frames_keeps_first` (Review Focus 3).
  - `test_window_edges_cst_cdt_holiday_and_early_close` (Review Focus 4: 07:59 out, 08:00 in, 15:15 in, 15:16 out, Saturday out, on 2026-12-08 and 2026-06-09; a `MARKET_CLOSED_DATES` date out at 10:00; an `EARLY_CLOSE_DATES` date in at 12:15 and out at 12:16 CT).
  - `test_front_two_on_friday_and_with_stale_expiry` (Review Focus 5).
  - `test_outside_window_makes_no_db_call`.
  - `test_drain_flushes_queue_then_writes_in_flight_without_alert`: frames queued and a snapshot in flight at drain → queued frames folded first, then the in-flight snapshot written with `finalize_reason="drain"` inside `single_attempt`; no `capture_message`.
  - `test_incomplete_alert_rate_limited` (two incomplete gated snapshots within 900 s → one `capture_message`).
  - `test_stale_alert_hours_baseline_and_repeat`: on a trading day, a handler built at 07:30 CT doesn't fire at once, fires at 07:35 with no closed snapshot (level `error`, tag `alert=periscope_stale`), not again before 30 min; 06:59 CT, Saturday 10:00 CT and a holiday 10:00 CT don't fire.
  - `test_flowing_but_incomplete_feed_is_not_stale`: snapshots close every minute but each is incomplete → no stale alert, the incomplete alert fires (tag `alert=periscope_incomplete`).
  - `test_self_heal_reconnects_once_per_cooldown`: a bound fake `reconnect` → called once with `"periscope_silent"` after 5 min with no closed snapshot (Saturday 03:00 CT too: around the clock), not again within 900 s, baseline reset; unbound → no call, one log line.
  - In `test_main.py`, next to `test_run_starts_the_stuck_socket_watchdog_with_the_connectors_by_name`: `test_run_binds_periscope_reconnect_to_its_shards_connector`: the Periscope handler's `reconnect` is the `force_reconnect` of the connector whose channels include `periscope:SPX`, and no other handler gains a `reconnect`.
  - `test_error_payload_reported_once_per_process`: two `{"error": ...}` payloads (no `ticker`) sent through `enqueue` and a running `run()` → not counted in `filtered`, no write, one `capture_message` with `level="error"`.
  - `test_implausible_timestamp_rejected`: a frame 2 days in the future → dropped and logged; the next real snapshot is still assembled and written.
  - `test_at_most_one_snapshot_in_flight`: after any sequence in the replay tests, at most one key per ticker is in flight.
  - `test_db_failure_reported_not_counted_and_next_written` (helper raises for the first of two closed snapshots in one batch → `capture_exception` with `stage="periscope_write"`, `lost_rows` + 1, the second still written, `_flush` returns 1).
  - `test_db_failure_while_cancelling_reraises`.
  - `test_non_spx_ticker_filtered_before_queue` (`filtered` + 1, queue size unchanged, one log line naming the ticker).
  - `test_inflight_rows_gauge_registered`.
  - `test_registry_resolves_periscope_spx` (`is_known_channel_token("periscope:SPX")` and `handler_class_for_channel("periscope:SPX") is PeriscopeHandler`).
  - In `test_channel_shards.py`: `test_periscope_gets_its_own_shard_before_the_mirrors`: `PRODUCTION` + `periscope:SPX` with mirrors on → 9 shards, `shards[6] == ["periscope:SPX"]`, shards 0–5 unchanged, the mirrors at 7 and 8.
- [ ] **Step 2:** Run `python -m pytest tests/test_periscope.py`. Expected: FAIL.
- [ ] **Step 3:** Implement `uw-stream/src/handlers/periscope.py` and the registry entry per the spec and the decisions above.
- [ ] **Step 4:** Run the full uw-stream gates. Expected: all pass, including every pre-existing test.
- [ ] **Step 5:** Commit `feat(uw-stream): Capture UW Periscope (periscope:SPX) front-two expiries`.

Skills: `unusual-whales-websocket`, `test-master`, `postgres-pro`.

### Task 5: Docs and comments for the new channel and socket layout

**Files** (docs and comments only; no behaviour change):
- Modify: `uw-stream/README.md`: the channel table (`periscope:SPX` → `ws_periscope_snapshots` / `ws_periscope_expiries`; the stale "3 globals" becomes 4); line 40's "8 sockets: 6, plus 2 mirror" becomes 9 (7 plus 2); line 43's "`futures_blocks` is registered but not in production" removed (it is in production); every mirror reference `conn6`/`conn7` → `conn7`/`conn8` (lines 82–87, 144, 603, 795, 820, 941, 1053, 1380 as of 2026-12-07; grep `conn6\|conn7` to catch the rest); the table list near line 218 gains the two tables.
- Modify: comments naming the mirrors in `uw-stream/src/config.py` (lines 189, 495), `uw-stream/src/socket_stats.py` (line 4) and `uw-stream/src/stuck_sockets.py` (lines 3–4).
- Modify: root `CLAUDE.md` (uw-stream paragraph: the Periscope channel and its two tables).

- [ ] **Step 1:** Make the edits. `grep -n "conn6\|conn7" uw-stream/README.md uw-stream/src/*.py` afterwards shows only references that mean the new layout.
- [ ] **Step 2:** Run the full uw-stream gates (comments touched). Expected: all pass.
- [ ] **Step 3:** Commit `docs(uw-stream): Document the Periscope channel and the moved mirror sockets`.

### Task 6: Ship and enable (main session, not an implementer)

- [ ] Commit the docs once both reviews are settled: this plan, the 12-07 spec and the "superseded in part" note on the 10-29 spec (`docs(specs): Add the UW Periscope capture spec and phase 1 plan`). Later "As built" notes are Edits to the tracked files.
- [ ] Push the docs commit and Task 1 (after review). Vercel READY is not required for the script, but the code must be on main first.
- [ ] Neon read-only: the ids in `MIGRATIONS` missing from production's `schema_migrations` must be exactly {217} (`migrateDb` applies every missing id, not only those above the max). Then run `npx tsx --env-file=.env.local scripts/run-pending-migrations.mts --yes` from the main folder after it fast-forwards (the worktree has no `.env.local`). Confirm both tables exist and 217 is recorded.
- [ ] Check origin/main and other worktrees for pending uw-stream changes (the Neon-sleep batching work). Push Tasks 2–5 together. Wait for Railway uw-stream SUCCESS, shards connected, no restarts.
- [ ] Edit the local `unusual-whales-websocket` skill in the main checkout (`.claude/skills/unusual-whales-websocket/SKILL.md`, not tracked): replace "Project-specific: not captured yet" with what is captured and where.
- [ ] Read `WS_CHANNELS`. Pre-flight per the spec's "Phase 1 ops" step 2 (local `Settings` with dummy env: 9 shards, `periscope:SPX` alone in `conn6`; list Sentry rules or dashboards naming `conn6`/`conn7`). Then append `,periscope:SPX`, set it (Railway CLI; never print other variables). Verify per "Phase 1 ops" step 4: the boot shard map matches the pre-flight; `shard joined` for `conn6`; `/metrics` shows the channel `subscribed` and `filtered` at 0; no error frames; finalized-snapshot log lines within ~2 min, the first few `complete=true`, `repeated=0`, `invalid=0`. A repeat count above 0 on every snapshot is the AM/PM roots case: tell the owner that evening; capture keeps running.
- [ ] Only if the owner has answered open question 7: create the `every_event` Sentry rule on the `alert` tags (`periscope_stale`, `periscope_incomplete`) the way rule 6345239 was made, and name it in the "As built" note. Without an answer, leave it and list it as open.
- [ ] Record in the spec an "As built" note with the commits, the applied migration and the `WS_CHANNELS` change time.
- [ ] After 08:30 CT: check the first header rows (Acceptance) and ask the owner for the screenshot parity check.
