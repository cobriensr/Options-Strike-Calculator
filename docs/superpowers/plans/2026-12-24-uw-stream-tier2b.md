# uw-stream Tier 2b Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** Make uw-stream tell the owner when a feed stops: guard and throttle UW shape changes (T10+P2), email
when the dark-pool or gex table stops getting rows or keeps getting them with a key column empty (P3/O4), and
email then reconnect once when a socket with no twin goes quiet (T2).

**Architecture:** Phase 1 adds type guards to two `enqueue` filters and one per-key Sentry throttle in
`sentry_setup` used by four capture sites. Phase 2 gives every handler a write clock (and, in 2b, per-column
clocks) and generalizes the rollups' flow-alerts watch into a rows-stopped watch that can alarm once per outage.
Phase 3 stamps a monotonic data-frame clock per channel in the router and adds a silent/down rule for non-trade
shards to the stuck-sockets loop.

**Tech Stack:** uw-stream: Python 3.12, asyncio, asyncpg, pytest, ruff. No TypeScript, no migration, no env var.

**Spec:** `docs/superpowers/specs/2026-12-24-uw-stream-tier2b-design.md` (approved 2026-12-24, owner decisions
1–7; decision 8, the throttle's 10 sends a window, added after this plan's review). It is the authority where
this plan is silent.

## Global Constraints

- One implementer at a time. Tasks 1–7 run in order. Task 0 runs Mon 12-28 15:00–18:00 CT, whatever task is under
  way then, and blocks only Task 4's gex N and Task 5's gex column list. Push units, in order: **1a** (Task 1),
  **1b** (Task 2), **2a** (Tasks 3+4), **2b** (Task 5), **3** (Tasks 6+7).
- **Branches.** This plan goes to `main` first (docs only). The code then lives on one branch,
  `fix/uw-stream-tier2b`, made from `origin/main` in this worktree once the plan is pushed. Tasks commit on it in
  order, so a later task always builds on the earlier ones, pushed or not. A push unit is a range of commits on
  that branch; the ledger records each unit's last commit by its subject. To push a unit: `git fetch origin`,
  `git rebase origin/main` (the branch is unpushed past the last unit, so this rewrites nothing shared), the
  checks below and `npm run review` on the rebased tree, then `git push origin <the unit's last commit>:main`.
  That pushes the unit and nothing after it, as a fast-forward; never force.
- **Push window.** Every push touches `uw-stream/`, so it goes 16:00–16:45 CT on a weekday, or Friday 16:00 to
  Sunday 16:45 CT; the pre-push hook enforces it. Never set `UW_STREAM_PUSH_WINDOW_OK`. Every push waits for the
  owner's go. **Nothing in this plan pushes before the Tier 2 P4 first-flush check (Sun 12-27 17:22 CT) is
  recorded**, so a P4 revert stays a clean revert: the earliest push is Mon 12-28 16:00 CT.
- **Checks**, from `uw-stream/`, with `F:/dev/strike-calculator/uw-stream/.venv/Scripts/python`:
  `-m ruff check src/ tests/ conftest.py`, `-m ruff format --check src/ tests/ conftest.py`, and
  `-m pytest -q -o addopts="" -p no:cacheprovider`, all passing. Then `npm run review` from the worktree root
  (it seals the uw-stream files for the commit gate but runs none of the Python checks).
- No test reaches a database, Neon, R2, UW or any outside host (`uw-stream/conftest.py` guards). Test data is
  made up.
- Neon reads (Task 0) only between 05:00 and 18:00 CT, read-only (the `neon-readonly` MCP).
- Review tier: Full for Tasks 1–7 (`code-reviewer`). No owner read in this plan (spec, "Review tiers").
- R1: every new map is keyed by a closed set (handler names, watched column names, in-scope shard names, source
  names), never by a payload value.
- Values fixed by the spec:
  - Shape guard: `isinstance(value, str) and value in SET`; `None` (missing key) stays a silent return; any other
    value is a shape reject.
  - Throttle: up to 10 sends per key per 60 s window (owner decision 8), the window the same as
    `MALFORMED_PAYLOAD_LOG_INTERVAL_S`. Keys: `("router", handler name)`,
    `("handler", handler name)`, `("interval_ba", handler name)`, `("flush", handler name)`.
  - Rows-stopped N: `off_lit_trades` 300 s; `gex_strike_expiry` 300 s until Task 0's full session confirms or
    raises it. Every rows watch, flow-alerts included, fires when its clock is **more than** N old (`>`), as
    `_FlowAlertsWatch` does today and its tests pin at exactly five minutes (plan ruling: the spec's "N or more"
    reads as "more than N" here; the passes run on whole minutes, so it costs at most one pass). The same `>`
    applies to a column's clock (Task 5). The socket watch (Task 7) keeps "N or more" (`>=`). Alert floor 300 s per table, shared by `rows_stopped` and `column_empty`. Watch window: open +
    15 min (`FLOW_ALERTS_WATCH_AFTER_OPEN`) to the close (`market_calendar.session_bounds`, early close on a half
    day).
  - Watched columns: dark pool `volume`, `nbbo_bid`, `nbbo_ask`, `nbbo_bid_quantity`, `nbbo_ask_quantity`; gex
    `price` and the 24 Greek columns (`call_gamma_oi` through `put_vanna_bid_vol` in `_COLUMNS`), less any column
    Task 0 finds NULL in the full session.
  - Socket watch: silent N 360 s for every in-scope shard; down after 120 s; window open + 15 min to the close;
    floor and cooldown `FORCED_RECONNECT_COOLDOWN_S` (300 s) per shard.
  - Routing: `rows_stopped`/`column_empty` tag `component=rollups` (workflow 6507899 emails each);
    `socket_silent`/`socket_down` tag `component=stuck_sockets` (rule 6345235). No new Sentry rule.

## Review Focus

1. **A crash-restart in mid-session.** The new process has `last_written_at` and every column clock at `None`. If
   rows land with values, nothing fires at start + N; if no row lands, `rows_stopped` fires at start + N. (Task 4
   and Task 5 tests.)
2. **One Neon outage stopping both new tables.** Each table gets its own `rows_stopped` event in the same pass,
   each with its own `held_rows`, and one table's floor never holds the other's event. (Task 4 test.)
3. **Two handlers failing in the same window.** The throttle keys on the handler: dark pool and gex flushes
   failing in the same minute each get their own 10 sends. (Task 2 test.)
4. **A shard already down when the window opens.** The rule sees nothing before open + 15 min, so `socket_down`
   goes out at open + 15 min + 120 s, once. (Task 7 test.)
5. **A shard that mixes Periscope with another family.** Only a Periscope-only shard is out of scope; a shard with
   `periscope:SPX` and `net_flow:SPY` is judged. (Task 7 test.)

---

### Task 0 (controller): finish Phase 0

No code. Run by the controller, Mon 12-28 after the 15:00 CT close and before 18:00 CT (`ws_gex_strike_expiry`
keeps only the current ET day). Blocks Task 4's gex N and Task 5's gex column list; Tasks 1–3 don't wait on it.

- [ ] **Step 1: Gex row gaps.** Read-only SQL over `ws_gex_strike_expiry` for 12-28, `received_at` between the
      session's open and close in UTC (14:30–21:00): the worst gap between consecutive rows (all tickers together)
      and its p99.
- [ ] **Step 2: Gex never-NULL columns.** The same rows: a NULL count for `price` and each of the 24 Greek
      columns. A column with any NULL leaves the watch list.
- [ ] **Step 3: Flow-alerts cross-check.** The worst gap in `ws_flow_alerts` over the 12-28 session (its time
      column is `unverified`; read `api/_lib/db-migrations.ts` for the table first), against the 16–18 s noted beside
      `FLOW_ALERTS_SILENT_S`.
- [ ] **Step 4: Apply the rule.** gex N = max(300 s, 3 × worst gap), rounded up to a whole minute. Over 15 min:
      stop and ask the owner (spec, Phase 0 rule).
- [ ] **Step 5: Record it** in the spec's "As measured" section with Edit (a status-only edit, no re-review):
      the 12-28 figures, the final gex N, the final gex column list, and the flow-alerts cross-check. If gex N is
      not 300 s, or a column left the list, the Task 4 or Task 5 brief carries the new value.
- [ ] **Step 6: Commit** the spec edit (`docs(spec): Record the 12-28 gex measurement for Tier 2b`) on
      `fix/uw-stream-tier2b` between tasks, never inside an implementer's task. It travels with the next unit
      pushed.

### Task 1: Phase 1a, shape guards on the two `enqueue` filters

**Files:**

- Modify: `uw-stream/src/handlers/off_lit_trades.py` (`OffLitTradesHandler.enqueue`)
- Modify: `uw-stream/src/handlers/futures_trades.py` (`FuturesTradesHandler.enqueue`)
- Modify: `uw-stream/src/handlers/base.py` (one helper, below)
- Modify: `uw-stream/src/state.py` (`HandlerMetrics.shape_rejects`)
- Modify: `uw-stream/src/health.py` (`/metrics` handlers dict)
- Modify: `uw-stream/README.md` (metrics table)
- Test: `uw-stream/tests/test_off_lit_trades.py`, `uw-stream/tests/test_futures_trades_handler.py`,
  `uw-stream/tests/test_health.py`

Six source files where the spec's 1a list has five: `base.py` is added for the shared helper below. The
five-file rule is soft (owner), and one of the six is the README.

**Interfaces:**

- Produces: `HandlerMetrics.shape_rejects: int = 0`; `Handler._reject_shape(self, field: str, value: object) ->
None` in `base.py`, which adds 1 to `state.handler(self.name).shape_rejects` and calls
  `rate_limited_log.warning(scope="handler", kind="shape_reject", key=self.name, message="payload field has the
wrong type", extra={"channel": self.name, "field": field, "value_type": type(value).__name__})`.
  Plan ruling: the helper sits on the base class so the two handlers share one copy; the key is the handler's
  name because `enqueue` gets no channel, and each of these handlers' names is its channel family
  (`off_lit_trades`, `futures_trades`). The warning carries the value's type, never the value.

- [ ] **Step 1: Write the failing tests.**
  - `test_off_lit_enqueue_drops_and_counts_a_symbol_of_the_wrong_type` (parametrized `["SPY"]`, `{"s": "SPY"}`,
    `7`): `await handler.enqueue({..., "symbol": value})` raises nothing, the handler queue stays empty,
    `state.handler("off_lit_trades").shape_rejects == 1`.
  - `test_off_lit_shape_rejects_warn_once_a_window`: three rejects in one window give one `shape_reject` warning.
  - `test_off_lit_enqueue_drops_a_missing_or_other_symbol_silently`: no `symbol` key, and `"AAPL"`: queue empty,
    `shape_rejects == 0`, no warning.
  - The same three for `FuturesTradesHandler` and `product` (`test_futures_enqueue_...`).
  - `test_health.py`: the exact-dict pins on the handlers section gain `"shape_rejects": 0`.
- [ ] **Step 2: Run them and see them fail** (`TypeError: unhashable type` for the list and dict cases).
- [ ] **Step 3: Implement.** In each `enqueue`, read the field once; `None` → return; not a `str` →
      `self._reject_shape("symbol" | "product", value)` and return; a `str` not in the set → return. Add the metric,
      its `/metrics` line, and the README metrics-table row.
- [ ] **Step 4: Run the uw-stream checks** (Global Constraints). Expected: all pass.
- [ ] **Step 5: Commit** `fix(uw-stream): Drop a symbol or product of the wrong type without raising`.

### Task 2: Phase 1b, one throttle for the per-frame and per-batch error reports

**Files:**

- Modify: `uw-stream/src/sentry_setup.py` (new `ThrottledCapture`, module instance `throttled_capture`)
- Modify: `uw-stream/src/router.py` (`Router.dispatch`'s `except` around `handler.enqueue`)
- Modify: `uw-stream/src/handlers/base.py` (`_add_row`, `_report_lost`, `_report_split_loss`)
- Modify: `uw-stream/src/handlers/interval_ba.py` (`IntervalBAHandler._transform`'s `_observe` `except`)
- Modify: `uw-stream/conftest.py` (an autouse fixture that empties the throttle's state per test)
- Test: `uw-stream/tests/test_sentry_setup.py`, `test_router.py`, `test_interval_ba.py`, and every file that
  patches `handlers.base.capture_exception` or `base_mod.capture_exception` today: `test_handlers.py`,
  `test_flush_hold.py`, `test_flush_isolation.py`, `test_futures_blocks_handler.py`,
  `test_futures_trades_handler.py`, `test_gex_strike_expiry.py`, `test_net_flow.py`, `test_off_lit_trades.py`,
  `test_option_trades.py`. Those patch `sentry_setup.capture_exception` instead, and their exact-context pins
  (such as `test_flush_hold.py`'s `{"batch_size": batch_size}`) gain `failures_not_sent`.

**Interfaces:**

- Consumes: `sentry_setup.capture_exception(exc, *, context=None, tags=None)` (unchanged).
- Produces:
  - `CAPTURE_THROTTLE_S = 60.0` and `CAPTURE_THROTTLE_SENDS = 10` in `sentry_setup.py`, with a test that pins
    the window equal to `logger_setup.MALFORMED_PAYLOAD_LOG_INTERVAL_S` and the sends at 10.
  - `class ThrottledCapture` with `exception(self, exc: BaseException, *, site: Literal["router", "handler",
"interval_ba", "flush"], handler: str, tags: dict[str, str], context: Mapping[str, Any] |
Callable[[], Mapping[str, Any]] | None = None) -> bool`.
    It keys on `(site, handler)`. A key's window opens at its first call, and again at the first call once
    `CAPTURE_THROTTLE_S` has passed since the window opened (`>=`). The first `CAPTURE_THROTTLE_SENDS` calls of
    a window each call the module's `capture_exception` with the context (a callable is called only then) plus
    `failures_not_sent=<count held back since the last send>`, reset the count and return True. Any other call adds 1 to the count and returns False: no log line, no event, and a callable
    context is never called. `_add_row` and `IntervalBAHandler._transform` pass their context as a callable, so
    a held-back failure never pays for `str(payload)`.
  - The clock is `time.monotonic()`, read through `sentry_setup`'s own `import time`; tests move it by
    patching `sentry_setup.time` with an object whose `monotonic` they control (the module boundary, no clock
    parameter).
  - `throttled_capture = ThrottledCapture()`, imported where used. The conftest fixture finds the module with
    `sys.modules.get("sentry_setup")`, as the other autouse fixtures there do (the probe suites in
    `test_no_database_guard.py` run conftest without `src/` on the path), and replaces the instance's slot dict
    with an empty one through `monkeypatch`, so every test starts clean whatever the import style.
  - `flush failed` lines from `_report_lost` and `_report_split_loss` gain `"sent_to_sentry": <bool>`; the line
    is still written once per call.

- [ ] **Step 1: Write the failing tests.**
  - `test_sentry_setup.py`: `test_throttled_capture_sends_the_first_ten_and_counts_the_rest` (100 calls, one
    key, one window → 10 `capture_exception` calls, the first carrying `failures_not_sent=0`; the next after the
    window carries `failures_not_sent=90`);
    `test_throttled_capture_keys_are_per_site_and_handler` (same site, two handlers → 10 sends each; same
    handler, two sites → 10 each); `test_capture_throttle_window_matches_the_malformed_log_window`;
    `test_a_held_back_failure_never_calls_a_callable_context`.
  - `test_router.py`: `test_enqueue_exceptions_send_ten_events_a_window_per_handler` (100 raising enqueues →
    10 captures, no other error line); `test_two_channels_of_one_handler_share_the_key` (two channels, one
    handler instance, 20 alternating raises in one window → 10 sends, the first tagged with the channel that
    raised first);
    `test_handler_exception_does_not_propagate` keeps passing.
  - `test_handlers.py`: `test_add_row_transform_failures_send_ten_events_a_window` (100 → 10 captures);
    `test_thirty_failed_flushes_send_ten_events_and_thirty_lines` (30 failing `_safe_flush` calls in one
    window: 10 `stage=flush` captures, `lost_rows` up by every row of the 30, 30 `flush failed` lines, the
    first 10 with `sent_to_sentry` True and the rest False);
    `test_two_handlers_failing_flushes_in_one_window_each_get_their_own_ten` (Review Focus 3).
  - `test_flush_isolation.py`: `test_thirty_batches_each_with_one_bad_row_send_ten_events` (no cooldown
    starts, 10 captures, 30 `flush failed` lines, every good row written);
    `test_a_failed_flush_and_a_failed_split_share_the_key` (10 sends between them in one window); `test_a_cooldown_split_reports_cooldown_s_in_its_line_when_not_sent`.
  - `test_interval_ba.py`: `test_observe_failures_send_ten_events_a_window` (100 ticks whose `_observe` raises
    → 10 captures, every row still returned).
  - Existing tests that patch `router.capture_exception` or `base.capture_exception` patch
    `sentry_setup.capture_exception` instead.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement** `ThrottledCapture` and switch the five call sites (`Router.dispatch`, `_add_row`,
      `IntervalBAHandler._transform`, `_report_lost`, `_report_split_loss`) to `throttled_capture.exception(...)`
      with the same tags and context they send today. `_safe_tick` and `NightHoldHandler._split_held` stay as they
      are (spec, Phase 1b "What stays").
- [ ] **Step 4: Run the uw-stream checks.** Expected: all pass.
- [ ] **Step 5: Commit** `fix(uw-stream): Cap repeated capture errors at 10 events a minute per handler`.

### Task 3: Phase 2a, the write clock on every handler

**Files:**

- Modify: `uw-stream/src/handlers/base.py` (`Handler.__init__`, `_safe_flush`, `_hold_batch`, `_flush_split`)
- Modify: `uw-stream/src/handlers/flow_alerts.py` (drop its own `last_written_at`)
- Test: `uw-stream/tests/test_handlers.py`, `test_flush_isolation.py`, `test_flush_hold.py`, `test_interval_ba.py`

**Interfaces:**

- Produces: `Handler.last_written_at: datetime | None` (wall clock, UTC; `None` until the first landed write) and
  `Handler._mark_written(self, rows: Sequence[tuple]) -> None`, which sets `last_written_at = datetime.now(UTC)`.
  `rows` are the rows that write landed; Task 5 moves the column clocks from them.
- `main._flow_alerts_mark` keeps its contract: it reads `handler.last_written_at`, now the base attribute.

- [ ] **Step 1: Write the failing tests.**
  - `test_write_clock_moves_on_a_landed_flush`, including one whose rows all hit `DO NOTHING` (`_flush` returns 0).
  - `test_write_clock_moves_on_a_landed_held_retry` (`test_flush_hold.py`).
  - `test_write_clock_moves_on_a_split_that_landed_rows`, including one whose landed rows all hit `DO NOTHING`
    (`SplitOutcome.written == 0`), with `_mark_written` receiving exactly the batch minus the dropped and
    unresolved rows, compared by identity (`test_flush_isolation.py`).
  - `test_write_clock_stays_on_a_failed_flush`, `..._on_a_split_that_landed_nothing` (every row dropped or
    unresolved), `..._on_an_interval_ba_alert_write` (`test_interval_ba.py`: an alert insert through
    `_write_alerts_or_split` alone leaves the clock).
  - The existing `FlowAlertsHandler.last_written_at` tests in `test_handlers.py`
    (`test_a_successful_flush_stamps_the_wall_clock`, `test_a_flush_of_rows_the_table_already_had_still_counts`,
    `test_a_later_flush_moves_the_stamp_forward`, `test_a_flush_that_raises_leaves_the_stamp_alone`) call
    `handler._flush(...)` directly, which stamps nothing after this task. They move to `_safe_flush`, and their
    `wall_clock` fixture patches `handlers.base.datetime` instead of `handlers.flow_alerts.datetime`. Their
    assertions stay.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** Call `_mark_written(rows)` after `_safe_flush`'s `_flush` returns, after a
      `_hold_batch` retry lands, and in `_flush_split` with `landed` when it is non-empty:
      `excluded = {id(r) for r in (*outcome.dropped, *outcome.unresolved)}` built once, then
      `landed = [r for r in rows if id(r) not in excluded]`. (A set built inside the comprehension is rebuilt per
      row: 2.3 s for a 5,000-row backlog batch, measured. Don't shortcut on `outcome.written == 0`: landed rows that
      all hit `DO NOTHING` still move the clock.) Never inside `_isolate_bad_rows`. Remove `FlowAlertsHandler.last_written_at` and its
      assignment in `_flush`; move its docstring's meaning ("moves only on success; a flush of duplicates counts")
      onto the base attribute. Note in the docstring that a `NightHoldHandler` whose `_flush` holds rows in memory
      moves the clock on that return; no night-hold handler is watched.
- [ ] **Step 4: Run the uw-stream checks.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(uw-stream): Give every handler a write clock`.

### Task 4: Phase 2a, the rows-stopped watch

**Files:**

- Modify: `uw-stream/src/rollups.py` (`_FlowAlertsWatch` → `_RowsWatch`, `build_passes`, `run_rollups`)
- Modify: `uw-stream/src/main.py` (`_row_sources`, the `run_rollups` call)
- Modify: `uw-stream/README.md` (Rollups section, "Not covered")
- Test: `uw-stream/tests/test_rollups.py`, `uw-stream/tests/test_main.py`

**Interfaces:**

- Consumes: `Handler.last_written_at` (Task 3); `state.handler(name).held_rows`;
  `state.channel(ch).last_message_ts`.
- Produces, in `rollups.py`:
  - `ROWS_STOPPED = "rows_stopped"`, `COLUMN_EMPTY = "column_empty"` (Task 5 uses it),
    `ROWS_STOPPED_S: Mapping[str, int] = {"off_lit_trades": 300, "gex_strike_expiry": 300}` (gex from Task 0),
    `ROWS_ALERT_FLOOR_S = 300`.
  - `@dataclass(frozen=True) class RowsSource: handler: Handler; channels: tuple[str, ...]` — read live, so Task 5
    reads the column clocks through it without touching `main.py`.
  - `class _RowsWatch` with `__init__(self, *, source: str, alarm: str, n_s: int, mark: Callable[[], datetime |
None], per_outage: bool, rows_source: RowsSource | None = None)`, plus `is_active(now)` and
    `async run(now)`. The flow-alerts instance is `source="flow-alerts", alarm="flow_alerts_silent",
n_s=FLOW_ALERTS_SILENT_S, per_outage=False` and sends through `fire_once` with today's template, word for
    word. A per-outage instance sends `capture_message` directly with `level="warning"` and
    `tags={"component": "rollups", "alert": ROWS_STOPPED, "source": source}`, template
    `"%s has written no row for over %d s (newest write, or the start: %s; newest frame: %s; held rows: %d)"`,
    params `(source, n_s, since.isoformat(), frame_age, held_rows)`, where `frame_age` is `"<int> s ago"` from the
    newest `last_message_ts` over `rows_source.channels`, or `"none since the start"`.
  - Pass names: `FLOW_ALERTS_WATCH` (unchanged) and `f"{source}_watch"` for the new ones.
  - `build_passes(net_flow_mark, flow_alerts_mark=None, *, row_sources: Sequence[RowsSource] = ())` and
    `run_rollups(net_flow_mark, flow_alerts_mark=None, *, row_sources=())`, passing it through. Order: the
    flow-alerts watch, the row watches in `row_sources` order, `net_flow`, the trade-volume passes.
- Produces, in `main.py`: `_row_sources(handlers: dict[str, Handler]) -> list[RowsSource]`, by handler type
  (`OffLitTradesHandler`, `GexStrikeExpiryHandler`), each with the sorted channels mapped to that instance; a
  type not joined is left out. The call becomes `run_rollups(_net_flow_mark(handlers), _flow_alerts_mark(handlers),
row_sources=_row_sources(handlers))`.
- Per-outage state (one entry per source, a closed set): armed or fired, the clock value it fired on, the session
  date, whether the held-back line was logged, and the time of its last event (the floor). Rules, from the spec:
  - Clock = the later of `mark()` and the watch's start. Fires when the clock is more than `n_s` old (`>`,
    Global Constraints), the source is armed, and the floor is clear.
  - A floor-held event stays due: one `log.warning("alarm held back by the alert floor", extra={source, alarm,
since_last_event_s})` per outage, sent at the first later pass where it is still due and the floor is clear.
  - Re-arm when `mark()` is later than the clock value it fired on: `log.info("rows resumed", extra={source,
stopped_s})`. A new ET session re-arms.

- [ ] **Step 1: Write the failing tests** (`test_rollups.py`, following the flow-alerts watch tests' clock
      fixtures; floor and re-arm tests build the watch with `n_s=60`, under the 300 s floor):
  - `test_rows_watch_fires_once_per_outage_and_not_again_while_stopped`.
  - `test_rows_watch_rearms_when_a_write_lands` (stop 10:00, event 10:00 + N, write 10:20, stop 13:00 → second
    event 13:00 + N).
  - `test_rows_watch_holds_an_event_under_the_floor_and_sends_it_when_due`; `..._sends_nothing_if_rows_came_back_first`;
    `test_rows_watch_rearms_on_a_new_session`.
  - `test_rows_watch_fires_during_a_hold_with_held_rows_in_the_message`; `test_a_second_hold_the_same_day_fires_again`.
  - `test_two_tables_stopped_by_one_outage_each_get_an_event` (Review Focus 2).
  - `test_rows_watch_after_a_restart_fires_at_start_plus_n_with_no_write` (Review Focus 1).
  - `test_rows_watch_message_carries_the_newest_frame_age` (fresh frames vs none).
  - `test_rows_watch_never_fires_before_open_plus_fifteen_after_the_close_or_on_a_holiday`;
    `test_rows_watch_window_ends_at_the_early_close_on_a_half_day`.
  - `test_a_rows_watch_mark_read_that_raises_sends_rollup_failed`.
  - `test_the_flow_alerts_watch_still_fires_once_per_session_through_a_rearm`;
    `test_the_flow_alerts_watch_still_fires_during_a_hold`; every existing flow-alerts watch test passes
    unchanged.
  - `test_build_passes_puts_the_row_watches_after_flow_alerts_and_before_net_flow`.
  - `test_main.py`: `test_rollups_gets_a_row_source_per_joined_table` and `..._none_when_neither_is_joined`; the
    `run_rollups` fakes accept `row_sources`.
  - `test_rollups.py`: the scheduler tests' `build_passes` fakes (`lambda *_marks: [...]`, about 26 of them)
    become `lambda *_a, **_k: [...]`, since `run_rollups` now passes `row_sources=` to `build_passes`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement** `_RowsWatch`, `RowsSource`, the constants, the `build_passes`/`run_rollups` keyword
      and `main._row_sources`. Import `Handler` for the dataclass under `TYPE_CHECKING` if a cycle shows. README:
      the new alarm in the Rollups section's alarm table, and strike dark pool and gex from "Not covered".
- [ ] **Step 4: Run the uw-stream checks.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(uw-stream): Email when dark pool or gex rows stop landing`.

### Task 5: Phase 2b, the empty-column check

**Files:**

- Modify: `uw-stream/src/handlers/base.py` (`watched_columns`, `column_filled_at`, `_mark_written`)
- Modify: `uw-stream/src/handlers/gex_strike_expiry.py`, `uw-stream/src/handlers/off_lit_trades.py`
  (their `watched_columns`)
- Modify: `uw-stream/src/rollups.py` (`_RowsWatch` judges columns)
- Modify: `uw-stream/README.md`
- Test: `uw-stream/tests/test_rollups.py`, `test_handlers.py`, `test_flush_isolation.py`,
  `test_gex_strike_expiry.py`, `test_off_lit_trades.py`

**Interfaces:**

- Consumes: Task 3's `_mark_written(rows)` sites; Task 4's `RowsSource.handler`, `ROWS_STOPPED_S`, the per-source
  floor and session state; Task 0's gex column list.
- Produces:
  - `Handler.watched_columns: ClassVar[tuple[tuple[str, int], ...]] = ()`: (column name, index in the row tuple).
    Each subclass builds it from its `_COLUMNS` with `_COLUMNS.index(name)`, so a reorder of `_COLUMNS` moves the
    index with it, and a test pins every name is in `_COLUMNS`.
  - `Handler.column_filled_at: dict[str, datetime | None]`, one key per watched column, `None` until a landed
    row carries a value there.
  - `_mark_written(rows)` also sets `column_filled_at[name] = now` for each watched column with a non-`None`
    value in some row of `rows`, stopping at the first.
  - In `_RowsWatch.run`, for a per-outage source with a handler that has watched columns:
    - Judges columns only while rows land (the write clock at most `n_s` old).
    - `resumed_at`: the pass that first sees the write clock at most `n_s` old after it was more than `n_s` old.
    - A column's clock = the latest of `column_filled_at[name]`, the watch's start and `resumed_at`.
    - Armed columns whose clock is more than `n_s` old go in one event per pass, under the same floor as
      `rows_stopped` (held ones stay due): `capture_message` with `tags={"component": "rollups", "alert":
COLUMN_EMPTY, "source": source}`, template `"%s rows are landing with %s empty on every row for over %d s
(newest write: %s)"`, params `(source, ", ".join(names), n_s, last_written.isoformat())`.
    - A column re-arms when `column_filled_at[name]` passes the clock it fired on (`log.info("column filled
again", extra={source, column})`); a new session re-arms all.

- [ ] **Step 1: Write the failing tests.**
  - `test_watched_columns_name_real_columns` (both handlers), and the dark-pool list equals the five spec columns.
  - `test_mark_written_moves_a_column_clock_only_for_a_value` and `..._from_a_split_s_landed_rows` (one row
    dropped, the rest carrying `call_gamma_oi` → that clock moves).
  - `test_column_empty_fires_once_for_a_column_null_on_every_row_for_n`;
    `test_a_value_rearms_the_column_and_a_second_outage_fires_again`.
  - `test_two_columns_empty_at_one_pass_share_an_event_and_a_third_later_gets_its_own`.
  - `test_no_column_empty_at_the_first_flush_after_rows_resume`.
  - `test_with_rows_stopped_only_rows_stopped_fires` (a hold included: no column alarm).
  - `test_a_column_not_watched_is_never_judged`.
  - `test_after_a_restart_rows_with_values_trip_no_column_at_start_plus_n` (Review Focus 1).
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** README: `column_empty` in the alarm table, the watched lists, and "a column empty on
      some rows only" under "Not covered".
- [ ] **Step 4: Run the uw-stream checks.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(uw-stream): Email when a watched column lands empty on every row`.

### Task 6: Phase 3, the data-frame clock

**Files:**

- Modify: `uw-stream/src/state.py` (`ChannelMetrics.last_data_at`)
- Modify: `uw-stream/src/router.py` (`Router.dispatch`)
- Test: `uw-stream/tests/test_router.py`

**Interfaces:**

- Produces: `ChannelMetrics.last_data_at: float | None = None`, monotonic. `Router.dispatch` sets it right after
  `state.touch(channel)`, when the payload has no `"error"` key: `state.channel(channel).last_data_at =
time.monotonic()`. `last_message_ts` and `/metrics` stay as they are.

- [ ] **Step 1: Write the failing tests:** `test_dispatch_stamps_last_data_at_for_a_data_frame`;
      `test_dispatch_leaves_last_data_at_for_a_join_ack`, `..._for_an_error_payload`, `..._for_a_malformed_frame`
      (not JSON, not a 2-element list, a non-dict payload).
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the uw-stream checks.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(uw-stream): Stamp each channel's last data frame on a monotonic clock`.

### Task 7: Phase 3, the silent and down rule for non-trade shards

**Files:**

- Modify: `uw-stream/src/stuck_sockets.py` (`_Watch`, `_check`, new shard rule)
- Modify: `uw-stream/README.md` (alarm table, "Not covered", the stuck-sockets section)
- Modify (controller, local-only history): `.claude/skills/unusual-whales-websocket/SKILL.md` in the main
  checkout, the `subscription_watchdog.py` line ("acked but went silent" → it sees channels that never acked;
  the stuck-sockets shard rule sees a non-trade socket that goes quiet). `.claude/skills/` is git-ignored here;
  it is committed to the local-only history,
  `git --git-dir="$HOME/.claude/config-history/strike-calculator-dotclaude.git"` (the `agents-md` skill).
- Test: `uw-stream/tests/test_stuck_sockets.py`

**Interfaces:**

- Consumes: `ChannelMetrics.last_data_at` (Task 6); `SocketStats.session_started_at`; `state.connections`;
  `Connector.channels`, `Connector.force_reconnect`; `_force_shard`, `_claim_floor`;
  `market_calendar.session_bounds`.
- Produces, in `stuck_sockets.py`:
  - `SHARD_SILENT_S = 360.0`, `SHARD_DOWN_S = 120.0`, `SHARD_WATCH_AFTER_OPEN = timedelta(minutes=15)`,
    `FORCED_REASON_SILENT_SHARD = "silent_shard"`.
  - `_ShardState` dataclass per in-scope shard: `silent_at: float | None` (the check that judged it silent;
    `None` = armed), `reconnect_forced: bool`, `silent_sent: bool`, `silent_held_logged: bool`,
    `down_seen_at: float | None`, `down_sent: bool`, `down_held_logged: bool`.
  - `_Watch` gains `started_at: float = field(default_factory=time.monotonic)` (the process start),
    `shards: dict[str, _ShardState]`, `last_shard_alerted_at: dict[str, float]` (the floor, shared by silent and
    down) and `shard_session: date | None`.
  - `_in_scope(connector) -> bool`: no channel starts with `socket_stats.TRADE_CHANNEL_PREFIX`, and not every
    channel starts with `"periscope:"`.
  - `_check_shards(watch, connectors, now)`, called last in `_check`, each shard guarded on its own as the other
    rules are. It reads the wall clock (`datetime.now(UTC)`, the module's `datetime` that the tests patch) for
    the window and the ET date, and does nothing outside open + 15 min to the close. A new ET date clears
    `watch.shards`.
  - Per in-scope shard, each check, in this order:
    1. Down: if `state.connections.get(name)` is not True, set `down_seen_at` at the first such check, and mark
       `socket_down` due at `down_seen_at + SHARD_DOWN_S`. If connected, clear the down state (re-arm).
    2. Silent, only while connected. `raw` = newest `last_data_at` over the shard's channels; `clock` =
       `max(raw, watch.started_at, stats.session_started_at)`, skipping `None`s.
       - Fired: if `raw > silent_at`, re-arm (`log.info("data resumed on a silent socket", extra={shard,
silent_s})`).
       - Armed: if `now - clock >= SHARD_SILENT_S`, judge it: `silent_at = now`.
       - While fired and `reconnect_forced` is False: `_force_shard(..., FORCED_REASON_SILENT_SHARD, now)`;
         True → `reconnect_forced = True` and `log.warning("forcing reconnect of a silent socket", ...)`.
  - A silent event stays due until data frames resume on the shard, connected or not: a down shard delivers no
    data, so it is still silent. So when the floor held a silent event back and the shard went down meanwhile, the
    silent event goes out first at the first check after the floor lifts, and claims the floor; the down event
    then waits for the floor in turn.
  - Events, after every shard is updated: one for the due silent shards and one for the due down shards. A shard
    goes in only if `_claim_floor(watch.last_shard_alerted_at, name, now)` clears; a held shard logs
    `log.warning("socket alert held back", ...)` once per outage per alarm and stays due. Message
    `"uw-stream socket silent: " + ", ".join(sorted(names))` (or `"uw-stream socket down: "`), sent as plain
    text so each set is its own Sentry issue; `level="warning"`; `tags={"component": "stuck_sockets", "alert":
"socket_silent" | "socket_down"}`; `context={"shards": {name: {"channels": int, "families": [prefixes],
"since_data_s": float | None, "reconnect_forced": bool}}}` (down: `"down_s"` in place of the last two).

- [ ] **Step 1: Write the failing tests** (`test_stuck_sockets.py`, its `wall_clock`, `events`, `logs` fixtures,
      connectors from `_connectors` with non-trade channels; floor tests patch `SHARD_SILENT_S` to 60). The new tests
      build `_Watch(started_at=...)` on the tests' monotonic scale (the default reads the real clock, far above
      `_T0`) and stamp `state.channel(ch).last_data_at` directly, except the re-arm test, which goes through
      `Router.dispatch`. The existing `TestGroupsFollowTheTwinMap::test_a_non_trade_shard_is_not_a_group` checks
      in the window with conn2/conn3 never connected, so the new rule would send `socket_down`: mark them connected
      with fresh `last_data_at`, so the test keeps checking what it names.
  - `test_a_held_silent_event_goes_out_before_down_when_the_shard_went_down` (the order above).
  - `test_a_silent_shard_gets_one_reconnect_then_one_event_carrying_reconnect_forced`; still silent N and 2N
    later: no second reconnect, no second event.
  - `test_the_forced_reconnect_does_not_rearm` (`session_start` at a new time, 45 acks and one `{"error": ...}`
    through `Router.dispatch` on the shard's channels, no data frame: nothing more at N and 2N).
  - `test_with_the_cooldown_running_the_event_says_false_and_the_reconnect_follows_later`.
  - `test_a_shard_dead_since_before_the_open_is_judged_at_open_plus_fifteen`.
  - `test_data_rearms_a_silent_shard_for_a_second_outage`; `test_reconnecting_rearms_socket_down`.
  - `test_a_second_silence_inside_the_floor_is_held_and_sent_once_it_lifts`.
  - `test_a_held_down_event_goes_out_after_the_floor_if_still_down` and `..._nothing_if_it_reconnected` (the
    10:00 silent, 10:02 down case).
  - `test_two_shards_silent_at_one_check_share_an_event`; `test_a_third_later_gets_its_own_event`;
    `test_a_shard_under_its_floor_is_left_out_and_sent_later_alone`.
  - `test_a_no_op_force_is_retried_next_check`; `test_a_raising_force_is_logged_and_the_loop_goes_on`.
  - `test_a_shard_down_for_120_s_gets_one_down_event_and_no_reconnect`; `test_down_for_100_s_then_back_sends_nothing`.
  - `test_a_shard_down_at_the_window_open_alerts_at_open_plus_fifteen_plus_120_s` (Review Focus 4).
  - `test_trade_and_periscope_only_shards_are_never_judged`; `test_a_mixed_periscope_shard_is_judged` (Review
    Focus 5).
  - `test_nothing_fires_outside_the_window`; `test_a_reconnect_restarts_the_clock`;
    `test_a_new_session_rearms_both_alerts`; `test_two_channel_orders_give_the_same_verdicts`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** README: `socket_silent` and `socket_down` in the alarm table, the stuck-sockets
      section's new rule, and replace the "Not covered" line on `conn2` to `conn5`.
- [ ] **Step 4: Run the uw-stream checks.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(uw-stream): Email and reconnect once when a non-trade socket goes quiet`.
- [ ] **Step 6 (controller):** the skill line, committed to the local-only `.claude` history.

### After each push

The post-deploy check the spec names (P4's pattern), from the Railway logs: the lease handoff, the first flushes,
no new warning or error lines. 2a and 2b also need the first session's watch lines with no event on a healthy day;
3 needs the first session's checks with zero `socket_silent`/`socket_down` events. Record each in the ledger and
memory.
