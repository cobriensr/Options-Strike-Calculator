# Net Flow Mirror Socket Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** join `net_flow:SPX`, `SPXW`, `SPY` and `QQQ` a second time on the `option_trades`
mirror shard (`conn8`), compare the copies in `shadow` until the owner says `live`, and then keep
one copy of each tick.

**Architecture:** `Settings.channel_shards` folds the four channels onto the first trade-mirror
shard with room. A new `mirror_dedupe.MirrorDedupe` (moved out of `OptionTradesHandler`) keeps two
generations of tick keys for both handlers. In `shadow` the mirror shard's `Connector` diverts the
four channels' frames to `NetFlowHandler.run_shadow`, which only compares them. In `live` they go
through the router and `NetFlowHandler.enqueue` drops the second copy. `stuck_sockets._newest_data`
stops counting channels that another socket also holds.

**Tech Stack:** Python 3.12, asyncio, pydantic-settings, orjson, pytest (uw-stream).

**Spec:** `docs/superpowers/specs/2026-12-29-net-flow-mirror-socket-design.md`

## Global Constraints

- Mirrored tickers, exactly: `NET_FLOW_MIRROR_TICKERS = ("QQQ", "SPX", "SPXW", "SPY")`, pinned to
  the union of `rollups.NET_FLOW_SOURCES` values.
- Switch: raw field `ws_redundant_net_flow: str`, env `WS_REDUNDANT_NET_FLOW`, read through
  `Settings.net_flow_mirror_mode` as `off` | `shadow` | `live`, stripped and case-insensitive. Any
  other value reads as `off` (so `false` boots as `off`), and `main._run` files one event
  `uw-stream WS_REDUNDANT_NET_FLOW not understood`. Default `"off"` from Task 3, `"shadow"` from
  Task 5, the commit that adds the frame routing.
- No new socket: the group only folds onto an existing `option_trades` mirror shard; it never gets
  a shard of its own. Every other shard keeps its channels and its `conn` number.
- Copy-mismatch alarm, checked at each dedupe log interval (`DEDUPE_LOG_INTERVAL_S` = 300 s). An
  interval is judged only when all hold:
  - its key span (from `MirrorInterval.keys_since`, the start of the oldest generation retired in
    it, to `ended_at`), read as wall clock, lies inside `market_calendar.session_bounds` of the
    Eastern date;
  - 20 or more keys retired in it;
  - every shard holding a mirrored channel is connected (`state.connections[name]`) and its
    `socket_stats.get(name).session_started_at` is set and earlier than `keys_since`;
  - neither `state.receive_queue_drops` nor `state.handler("net_flow").mirror_frames_dropped`
    moved since `keys_since`.
- Firing: a judged interval whose singles are 1% or more of its retired keys fires once; nothing
  more until a judged interval is under 1%. The event's context carries the interval's counts, and
  in shadow the split into `conn5`-only and `conn8`-only: copies that differ raise both about
  equally, a delivery gap (a quiet socket, a lost `conn8` join) raises one side. Threshold evidence
  (spec §3): the trade mirror logged 0 singles against 2.6M duplicates on 2026-12-29, and the
  receive queue dropped nothing 12-15 to 12-29.
- Sentry events, exact text, through `sentry_setup.capture_message(..., level="error")`:
  - `uw-stream net_flow copies do not match` (live) and
    `uw-stream net_flow copies do not match (shadow)`, tags
    `{"component": "stuck_sockets", "alert": "net_flow_mirror_mismatch"}`;
  - `uw-stream net_flow mirror skipped`, tags
    `{"component": "stuck_sockets", "alert": "net_flow_mirror_skipped"}`;
  - `uw-stream WS_REDUNDANT_NET_FLOW not understood`, tags
    `{"component": "stuck_sockets", "alert": "net_flow_mirror_bad_setting"}`.
- Log lines, exact: `option_trades redundant-socket dedupe` (unchanged, same five fields),
  `net_flow redundant-socket dedupe` (live), `net_flow mirror shadow` (shadow). The two net_flow
  lines add `judged`, `retired_interval`, `matched_interval`, `receive_queue_drops_interval`; the
  shadow line also `primary_only_interval`, `mirror_only_interval`,
  `shadow_frames_dropped_interval`, `mirror_acks_interval` (Task 4).
- Gauges unchanged: `option_trades.dedupe_keys`, `option_trades:SPXW.dedupe_keys`; new
  `net_flow.dedupe_keys`.
- The flags rule, in `shadow`: nothing `conn8` receives for the four reaches the router, and
  `conn8`'s connector leaves the four's `subscribed` flags alone (no reset on its joins, no re-join,
  left out of its join report). The flag is per channel name, so an ack from `conn8` would
  otherwise mark a join `conn5` lost as done, and in `shadow` `conn8`'s copies aren't written. A
  join `conn8` loses in `shadow` is not re-sent; the comparison shows that ticker as `conn5`-only.
- The receive loop stays a `put_nowait` with no parsing and no `await`. Nothing the shadow
  comparison receives may end its task: a producer task that returns is a crash (`main._run`
  exits and Railway restarts every socket).
- Logs in tests: the project logger sets `propagate=False`, so `caplog` sees nothing. Capture with
  the `info_logs` pattern of `tests/test_option_trades_dedupe.py` (patch the module's `log.info`).
- Tests run from the worktree's `uw-stream/` with the main checkout's interpreter, written `"$PY"`
  below: `PY=F:/dev/strike-calculator/uw-stream/.venv/Scripts/python`. The worktree has no `.venv`,
  and `pyproject.toml`'s `pythonpath = ["src"]` makes that interpreter import the worktree's code.
  ruff check and ruff format --check over `src/ tests/ conftest.py` must pass (CI's uw-stream
  Quality Gate).
- Build on `origin/main` only after the IV stream half (Thu 2026-12-31) and Tier 2b unit 3 (Wed
  2026-12-30) are pushed. Push in a uw-stream window, earliest Fri 2027-01-01 16:00 CT.
  As built (2026-12-31 ~17:00 CT): IV, P4 step 3 and the same-millisecond fix are all on
  `origin/main`, and the branch is rebased onto it. The push also waits for the same-millisecond
  fix's first live flushes to pass (the Mon 2027-01-04 08:42 CT check), so it is Mon 16:00 CT at
  the earliest and shadow starts the session after. The spec's §3 and "Equal amounts before
  `live`" now carry that fix's two changes for this branch.
- Review tier Strict, and an owner read of the whole branch before the push.

## Review Focus

1. A mirrored tick whose time doesn't parse, or whose amount is a list or dict: it gets no key and
   reaches `_transform` as today (which logs and drops it); it is never keyed under `None` and
   never raises `TypeError` from hashing. Test in Task 4.
2. Load drops, in the shadow queue or the shared receive queue: the alarm skips the intervals they
   touch instead of reading the gaps as mismatches. Tests in Tasks 4 and 5.
3. A join ack, an error frame, or a frame the comparison can't parse on `conn8` in `shadow`: none
   reaches the router or a `subscribed` flag; acks are counted, errors and bad frames are logged,
   and `run_shadow` never returns. `conn5`'s flags, re-joins and join report behave as today.
   Tests in Tasks 4 and 5.
4. `WS_REDUNDANT_NET_FLOW=false` or a typo: it reads as `off`, the service boots, and one
   bad-setting event is filed. Tests in Task 3.
5. `conn5` connected but silent while `conn8` keeps delivering the four channels in `live`:
   `conn5` is still judged silent. Test in Task 2.

---

### Task 1: Extract the two-generation dedupe (Phase A, no behavior change)

**Files:**

- Create: `uw-stream/src/mirror_dedupe.py`
- Modify: `uw-stream/src/handlers/option_trades.py` (`_DEDUPE_*`, `_TradeKey` stays, `_is_duplicate`, `_rotate`, `_count_singles`, the `__init__` dedupe state)
- Modify: `uw-stream/tests/test_option_trades_dedupe.py`
- Create: `uw-stream/tests/test_mirror_dedupe.py`

**Interfaces:**

- Produces:
  - `mirror_dedupe.DEDUPE_ROTATE_S: float = 60.0`, `mirror_dedupe.DEDUPE_LOG_INTERVAL_S: float = 300.0`
    (moved from `option_trades._DEDUPE_ROTATE_S` / `_DEDUPE_LOG_INTERVAL_S`; the old names go).
  - `class MirrorDedupe:` `__init__(self, name: str, log_message: str) -> None`;
    `is_duplicate(self, key: Hashable) -> bool`; `key_count(self) -> int`; attributes
    `current: dict` and `previous: dict` (the two generations, read by tests).
  - `mirror_dedupe.monotonic` is the clock (`from time import monotonic`) and `mirror_dedupe.log`
    the logger, the test patch points.
- `OptionTradesHandler` keeps `self._dedupe: bool`, builds
  `self._mirror = MirrorDedupe(self.name, "option_trades redundant-socket dedupe")`, registers
  `f"{self.name}.dedupe_keys"` with `self._mirror.key_count`, and `enqueue` calls
  `self._mirror.is_duplicate((trade_id, canceled_flag))` where `_is_duplicate` did (the id check
  stays in the handler).

- [ ] **Step 1: Write `tests/test_mirror_dedupe.py`** with these tests, clock faked by patching
      `mirror_dedupe.monotonic`, counters read from `state.handler(name)`, logs captured by patching
      `mirror_dedupe.log.info` (Global Constraints):
  - `test_second_copy_is_a_duplicate_and_counted`: `is_duplicate(k)` → `False`, then `True`;
    `dupes_dropped == 1`.
  - `test_copy_that_lags_across_a_rotation_is_still_a_duplicate`: first copy at t=0, second at
    t=61 → `True`; after the next rotation at t=122, `single_copy == 0`.
  - `test_key_seen_once_counts_as_a_single_when_retired`: one copy at t=0; rotations at t=61 and
    t=122 → `single_copy == 1`.
  - `test_stale_rotation_retires_both_generations`: one key at t=0, next call at t=130 →
    `current` holds only the new key, `previous == {}`, `single_copy == 1`.
  - `test_logs_its_message_with_the_existing_fields_at_the_log_interval`: one captured line with
    the constructor's `log_message` and exactly the fields `handler`, `dupes_dropped`,
    `dupes_dropped_interval`, `single_copy`, `single_copy_interval` after a rotation at t≥300.
  - `test_key_count_is_both_generations`.
- [ ] **Step 2: Run** `"$PY" -m pytest tests/test_mirror_dedupe.py -q`. Expected:
      FAIL, `ModuleNotFoundError: mirror_dedupe`.
- [ ] **Step 3: Implement `MirrorDedupe` in `uw-stream/src/mirror_dedupe.py`** by moving the body
      of `_is_duplicate`, `_rotate` and `_count_singles` and the state from `OptionTradesHandler.__init__`
      without changing their logic (lazy rotation on the first call after the period, the
      lagging-copy rule, the stale rule, the log fields).
- [ ] **Step 4: Point `OptionTradesHandler` at it**, and update `tests/test_option_trades_dedupe.py`
      only where it patches `handlers.option_trades.monotonic` or `option_trades_mod.log` (now
      `mirror_dedupe.monotonic` / `mirror_dedupe.log`) or reads `handler._seen` /
      `handler._seen_prev` (now `handler._mirror.current` / `handler._mirror.previous`; with the switch
      off, `handler._mirror` is still built and stays empty). No assertion's meaning changes. No clock
      parameter.
- [ ] **Step 5: Run** `"$PY" -m pytest tests/test_mirror_dedupe.py tests/test_option_trades_dedupe.py tests/test_interval_ba.py tests/test_health.py -q`
      Expected: PASS, with `test_interval_ba.py` and `test_health.py` unedited.
- [ ] **Step 6: ruff** `check` and `format --check` on the four files; then commit:
      `refactor(uw-stream): Move the redundant-socket dedupe into mirror_dedupe`.

### Task 2: Shared channels don't feed a socket's data clock (Phase B)

**Files:**

- Modify: `uw-stream/src/stuck_sockets.py` (`_Watch`, `run_stuck_socket_watchdog`, `_newest_data` and its callers, the module docstring's silent-shard paragraph)
- Modify: `uw-stream/tests/test_stuck_sockets.py`
- Modify: `uw-stream/README.md` (the silent-socket section)
- Modify: `docs/superpowers/specs/2026-12-24-uw-stream-tier2b-design.md` (Phase 3 item 4, one sentence)

**Interfaces:**

- Produces: `_Watch.shared_channels: frozenset[str] = frozenset()` (channels on two or more
  connectors, set once in `run_stuck_socket_watchdog` from `connectors`; the default keeps the ~40
  existing `_Watch(...)` constructions in `test_stuck_sockets.py` as they are) and
  `_newest_data(channels: list[str], shared: frozenset[str]) -> float | None`.
- Rule, in this order: take the non-`SNAPSHOT_FAMILIES` channels if there are any, else all
  (today's rule); of those, take the ones not in `shared` if there are any, else keep them.
  The newest `last_data_at` over what's left.

- [ ] **Step 1: Write the failing tests** in `test_stuck_sockets.py`:
  - `test_newest_data_ignores_a_shared_channel_next_to_an_unshared_one`: `net_flow:ORCL` stamped
    at 100, `net_flow:SPY` at 500, `shared={"net_flow:SPY"}` → `100`.
  - `test_newest_data_uses_shared_channels_when_the_socket_holds_nothing_else` → their newest stamp.
  - `test_newest_data_ignores_shared_and_snapshot_channels_together`: `net_flow:A` (own),
    `iv_term_structure:SPX`, `net_flow:SPY` (shared) → only `net_flow:A`'s stamp.
  - `test_silent_primary_is_judged_while_its_mirror_feeds_the_shared_channels` (Review Focus 5):
    two connectors, `conn5` = [`net_flow:ORCL`, `net_flow:SPY`], `conn8` =
    [`option_trades:ORCL`, `net_flow:SPY`]; `net_flow:SPY` stamped every pass, `net_flow:ORCL`
    last stamped `SHARD_SILENT_S` + 1 ago, inside the window → `conn5` is forced to reconnect and
    the `socket silent` event names `conn5`. The test builds its `_Watch` with
    `shared_channels={"net_flow:SPY"}` (or goes through `run_stuck_socket_watchdog`), so it fails
    on the rule, not on an empty set.
  - `test_watch_shared_channels_come_from_the_connectors`.
- [ ] **Step 2: Run** `"$PY" -m pytest tests/test_stuck_sockets.py -q`. Expected:
      the new tests FAIL (`_newest_data` takes one argument).
- [ ] **Step 3: Implement** the rule and pass `watch.shared_channels` at both `_newest_data` call
      sites. Update the `_newest_data` docstring (drop "only `option_trades:` channels are on two
      shards"; say what `shared` does) and the module docstring's silent paragraph to match.
- [ ] **Step 4: Run** the whole `tests/test_stuck_sockets.py`. Expected: PASS, existing tests
      unedited (with no shared non-trade channel, the result is today's).
- [ ] **Step 5: README and Tier 2b spec.** README: beside the "IV frames don't count as data"
      bullet, add one bullet, "**Shared channels don't count as data** for `socket_silent` on a socket
      that also holds a channel no other socket has", with the reason (the mirror would keep `conn5`'s
      clock fresh after `conn5` itself went quiet); and add the same clause to the overview's
      "IV frames don't count as data frames" sentence. Tier 2b spec, Phase 3 item 4: replace "share no
      channel (only `option_trades:` channels are mirrored)" with the rule from Step 3, one sentence.
- [ ] **Step 6: ruff**, then commit: `fix(uw-stream): Leave channels another socket holds out of a socket's silence clock`.

### Task 3: The layout, the switch and the boot alerts (Phase C1)

**Files:**

- Modify: `uw-stream/src/config.py` (`NET_FLOW_MIRROR_TICKERS`, `Settings.ws_redundant_net_flow`, `channel_shards`, new properties)
- Modify: `uw-stream/src/main.py` (`_run`, after `init_sentry`)
- Modify: `uw-stream/tests/test_channel_shards.py`
- Modify: `uw-stream/tests/test_main.py`
- Modify: `uw-stream/README.md` (the variable table: one row)

**Interfaces:**

- Produces, all on `Settings` (each derived from fields and `channel_shards`, no state):
  - `ws_redundant_net_flow: str = "off"` (raw; Task 5 changes the default to `"shadow"`).
  - `net_flow_mirror_mode -> Literal["off", "shadow", "live"]`: the raw value stripped and
    lowercased if it is one of the three, else `"off"`.
  - `net_flow_mirror_setting_understood -> bool`: whether the stripped, lowercased raw value is one
    of the three.
  - `net_flow_mirror_wanted -> frozenset[str]`: the `NET_FLOW_MIRROR_TICKERS` whose
    `net_flow:<T>` is in `channels`.
  - `net_flow_mirror_tickers -> frozenset[str]`: those whose channel `channel_shards` put on two
    shards (empty when the mode is `off`, when `ws_redundant_option_trades` is false, or when no
    mirror shard has room).
  - `net_flow_mirror_shard -> int | None`: index of the shard the group was folded onto.
  - `net_flow_mirror_shards -> tuple[int, ...]`: indexes of every shard holding a mirrored
    channel, primaries and the mirror, ascending.
- `channel_shards`: after the `option_trades` mirror shards are appended, and only when the mode
  isn't `off` and those shards exist, the wanted channels (in `NET_FLOW_MIRROR_TICKERS` order) are
  appended as one group to the first mirror shard with `len + group <= cap`; none fits → no change.

- [ ] **Step 1: Write the failing tests** in `test_channel_shards.py`. `_settings` gains
      `net_flow: str = "off"` (set as `ws_redundant_net_flow`), so the existing tests and the IV
      branch's `TestIvChannelFold` pin today's layout unchanged.
  - `test_mirror_tickers_match_the_flow_data_sources`: `set(NET_FLOW_MIRROR_TICKERS) ==
set().union(*rollups.NET_FLOW_SOURCES.values())`.
  - `test_production_layout_puts_the_four_on_conn8` (`PRODUCTION` plus `periscope:SPX` and the 3 IV
    channels, `mirrors=True`, `net_flow="shadow"`): 9 shards; shard 8 == today's 41 trade
    channels + `["net_flow:QQQ", "net_flow:SPX", "net_flow:SPXW", "net_flow:SPY"]`; shards 0–7
    equal the `net_flow="off"` layout; `net_flow_mirror_tickers == {"QQQ","SPX","SPXW","SPY"}`;
    `net_flow_mirror_shard == 8`; `net_flow_mirror_shards == (5, 8)`.
  - `test_live_gives_the_same_layout_as_shadow`.
  - `test_no_trade_mirror_means_no_net_flow_mirror`: `mirrors=False`, `net_flow="shadow"` →
    layout equals `net_flow="off"`; `net_flow_mirror_tickers == frozenset()`;
    `net_flow_mirror_wanted` holds the four.
  - `test_group_left_out_when_no_mirror_shard_has_room` (a cap that leaves every mirror shard with
    under 4 free slots) → tickers empty, shard `None`, layout equals `off`.
  - `test_channels_without_the_four_mirror_nothing`: `ws_channels="flow-alerts"` → wanted and
    tickers empty.
  - `test_switch_values` (Review Focus 4), as (raw → mode, understood): `"LIVE"` → (`"live"`,
    True); `" shadow "` → (`"shadow"`, True); `"off"` → (`"off"`, True); `"false"` → (`"off"`,
    False); `"bogus"` → (`"off"`, False); `"false"` gives the `off` layout. None raises.
  - `test_no_channel_lost_or_duplicated_with_the_net_flow_mirror`: every channel of `channels`
    appears in the layout, the four twice and only the four (plus trade channels) twice.
- [ ] **Step 2: Run** `"$PY" -m pytest tests/test_channel_shards.py -q`. Expected:
      new tests FAIL.
- [ ] **Step 3: Implement** the constant, the field, the fold and the properties in `config.py`.
      `config.py` can't import `rollups` (it imports `db`, which imports `config`), so the constant is
      literal and the test pins it.
- [ ] **Step 4: Write the failing `test_main.py` tests**:
  - `test_run_reports_a_skipped_net_flow_mirror_once`: settings with `net_flow:SPY` in channels,
    `ws_redundant_option_trades=False`, `ws_redundant_net_flow="shadow"` → `capture_message`
    called exactly once with `"uw-stream net_flow mirror skipped"`, `level="error"`, tags
    `{"component": "stuck_sockets", "alert": "net_flow_mirror_skipped"}`, context holding
    `shard_count` and `shard_sizes`, and after `init_sentry`.
  - `test_run_reports_nothing_when_the_mirror_is_whole` and
    `test_run_reports_nothing_when_switch_is_off`.
  - `test_run_reports_a_switch_value_it_does_not_understand`: `ws_redundant_net_flow="bogus"` →
    one `capture_message` with `"uw-stream WS_REDUNDANT_NET_FLOW not understood"`,
    `level="error"`, tags `{"component": "stuck_sockets", "alert": "net_flow_mirror_bad_setting"}`,
    context holding the raw value, after `init_sentry`; no skipped event (the mode is `off`); the
    run goes on to start the connectors.
- [ ] **Step 5: Implement** in `main._run`, after `init_sentry()`: the bad-setting event when
      `not net_flow_mirror_setting_understood`; the skipped event when the mode isn't `off` and
      `net_flow_mirror_tickers < net_flow_mirror_wanted`. Then run `tests/test_main.py` whole: existing
      boot tests that unpack exactly one event have no `net_flow:` channel and the default `"off"`, so
      they pass unedited; if one doesn't, set its `ws_redundant_net_flow` to `"off"` and say so in the
      report.
- [ ] **Step 6: README variable table** (R7: documented in the commit that reads it): one row for
      `WS_REDUNDANT_NET_FLOW`: `off` | `shadow` | `live`, default `off`, any other value reads as `off`
      and files the bad-setting event, a change restarts the service so it is made in a uw-stream
      window, and why the knob exists (spec §2).
- [ ] **Step 7: Run** `tests/test_channel_shards.py tests/test_main.py tests/test_socket_stats.py -q`
      → PASS; ruff; `npx prettier --check uw-stream/README.md` from the repo root; commit:
      `feat(uw-stream): Fold the four flow_data net_flow channels onto the trade mirror shard`.

### Task 4: The net-flow handler: dedupe, shadow comparison, mismatch alarm (Phase C2a)

**Files:**

- Modify: `uw-stream/src/mirror_dedupe.py` (sources, the interval record and its callback)
- Modify: `uw-stream/src/handlers/net_flow.py`
- Modify: `uw-stream/src/state.py` (`HandlerMetrics`: docstring, `mirror_frames_dropped`)
- Modify: `uw-stream/tests/test_mirror_dedupe.py`
- Create: `uw-stream/tests/test_net_flow_mirror.py`

**Interfaces:**

- Consumes: Task 1's `MirrorDedupe`; Task 3's `settings.net_flow_mirror_mode`,
  `net_flow_mirror_tickers`, `net_flow_mirror_shards`; `socket_stats.shard_name`,
  `socket_stats.get(name).session_started_at` (monotonic, like `mirror_dedupe.monotonic`),
  `state.connections` (keyed by connector name), `state.receive_queue_drops`,
  `market_calendar.session_bounds`, `logger_setup.rate_limited_log`.
- Produces:
  - `mirror_dedupe.PRIMARY = 1`, `mirror_dedupe.MIRROR = 2`.
  - `MirrorInterval`, a frozen dataclass with the fields `started_at`, `ended_at`, `keys_since`
    (floats, monotonic) and `retired`, `singles`, `matched`, `primary_only`, `mirror_only`,
    `dupes_dropped` (ints). `started_at` is the previous log time, `ended_at` the rotation that
    logs, `keys_since` the start of the oldest generation retired in the interval (each generation
    records the monotonic time it began). Counts are for keys retired in the interval: `matched` =
    seen twice or more (`is_duplicate`) or from both sources (`observe`); `singles = retired -
matched`; `primary_only` and `mirror_only` split the singles by source and stay 0 for
    `is_duplicate`.
  - `MirrorDedupe.__init__` gains `on_interval: Callable[[MirrorInterval], dict] | None = None`.
    At each log interval it first finishes its own bookkeeping (counters, `_log_at`, the interval
    accumulators), then calls `on_interval` inside `try`/`except Exception`; the returned dict is
    merged into the log line's fields. A raising callback is logged through
    `rate_limited_log.warning` (`scope="mirror_dedupe"`, `kind="interval_callback_failed"`,
    `key=name`), the line goes out with the base fields, and the call that rotated carries on.
    As built (final review, 639780329): `rate_limited_log.error`, which also sends one Sentry
    event per window, because in net_flow this callback is the copy-mismatch alarm.
  - `observe(self, key: Hashable, source: int) -> None`: ORs `source` into the key's mask in the
    current generation (or in the previous one when the key lives there, the lagging-copy rule);
    counts no `dupes_dropped`. An instance takes `is_duplicate` calls or `observe` calls, never
    both.
  - `HandlerMetrics.mirror_frames_dropped: int = 0`.
  - `async NetFlowHandler.enqueue(self, payload: dict) -> None`.
  - `async NetFlowHandler.run_shadow(self, shadow_queue: asyncio.Queue) -> None`, which runs until
    cancelled. It never touches the receive queue or the router: nothing `conn8` receives for the
    four in `shadow` reaches them (Global Constraints, the flags rule).
- Key: `(ticker, ts, net_call_prem, net_put_prem, net_call_vol, net_put_vol)`. Only a payload
  whose `ticker` is a `str` in `net_flow_mirror_tickers` is keyed (the `isinstance` check comes
  before the set lookup, so a list or dict ticker never raises). `ts` is the first `_TIME_KEYS`
  value `timestamps.parse_timestamp` accepts; the four amounts are the raw payload values. No key
  when there is no `ts` or an amount isn't `str`, `int`, `float` or `None`.
- Drops: the handler keeps `_drops_seen_at: float | None`, the monotonic time it last saw
  `state.receive_queue_drops` or `mirror_frames_dropped` differ from the values it last read. It
  reads them on each mirrored-ticker `enqueue`, each `run_shadow` frame and each interval
  callback; "no drop since `keys_since`" is `_drops_seen_at is None` or `_drops_seen_at <
keys_since`. Stamping at the next read, not at the drop, only ever skips more intervals.
- Wall clock for the session check: `net_flow.datetime.now(UTC)` (tests patch `net_flow.datetime`,
  as `test_stuck_sockets.py` patches `stuck_sockets.datetime`); the span's start is that minus
  `ended_at - keys_since` seconds.

- [ ] **Step 1: Extend `test_mirror_dedupe.py`**:
  - `test_observe_counts_matched_and_one_sided_keys`: keys a (PRIMARY, MIRROR), b (PRIMARY), c
    (MIRROR); after retirement the interval has `retired=3`, `matched=1`, `singles=2`,
    `primary_only=1`, `mirror_only=1`, and `dupes_dropped == 0`.
  - `test_observe_counts_a_mirror_copy_that_lags_across_a_rotation_as_matched`.
  - `test_on_interval_gets_the_bounds_and_the_oldest_retired_generation`: keys at t=0, rotations
    at t=61, 122, …, 305 → `started_at == 0`, `ended_at == 305`, `keys_since` equals the start
    of the oldest generation retired between them.
  - `test_on_interval_fields_join_the_log_line`.
  - `test_a_raising_callback_still_logs_and_rotates` (the line with base fields, `_log_at`
    advanced, the warning, and `is_duplicate` returns normally).
  - `test_option_trades_log_fields_unchanged_without_a_callback`.
- [ ] **Step 2: Write `tests/test_net_flow_mirror.py`**: settings patched on the handler module,
      `capture_message` patched where `net_flow.py` imports it, the clock at `mirror_dedupe.monotonic`,
      `net_flow.datetime` patched to a regular-hours instant unless the test says otherwise.
  - `test_live_drops_the_second_copy_of_a_mirrored_tick` (one row queued, `dupes_dropped == 1`).
  - `test_live_keeps_two_ticks_that_differ_in_one_amount`.
  - `test_unmirrored_ticker_is_never_keyed`.
  - Review Focus 1, each reaching `_transform` unkeyed and raising nothing:
    `test_tick_without_a_usable_time_is_not_keyed`,
    `test_tick_with_an_unhashable_amount_is_not_keyed`, `test_tick_with_a_list_ticker_is_not_keyed`.
  - `test_off_keys_nothing` and `test_shadow_writes_every_primary_copy`.
  - `test_raising_interval_callback_still_queues_the_tick` (the alarm path made to raise).
  - `run_shadow` (Review Focus 3):
    - `test_run_shadow_compares_without_writing`: a mirror frame → no row queued, its key observed
      as `MIRROR`.
    - `test_run_shadow_counts_join_acks_and_sets_no_flag`: an ack for `net_flow:SPY` leaves
      `state.channel("net_flow:SPY").subscribed` as it was and adds 1 to the interval's
      `mirror_acks_interval`.
    - `test_run_shadow_logs_an_error_frame_and_writes_nothing`.
    - `test_run_shadow_skips_a_malformed_frame_and_carries_on`: bad JSON, a non-list envelope, a
      payload with an unhashable amount, a list ticker. Each is logged through `rate_limited_log`,
      the next good frame is still observed, and the task is still running.
  - Alarm, one test each, all with 20+ retired keys unless named:
    - fires at 1% singles with both shards connected and started before `keys_since`
      (`"uw-stream net_flow copies do not match"`, or `... (shadow)` in shadow, the exact tags, and
      a context with the interval's counts; in shadow, `primary_only` and `mirror_only` too);
    - doesn't fire under 20 keys;
    - doesn't fire when a shard's `session_started_at` is after `keys_since`, including a
      reconnect more than 120 s before `ended_at` (lazy rotation);
    - doesn't fire when a mirror shard is down at the interval's end (`conn8` False in
      `state.connections`);
    - doesn't fire when `mirror_frames_dropped` or `state.receive_queue_drops` moved after
      `keys_since` (Review Focus 2);
    - doesn't fire when the key span starts before the open or ends after the close, or on a
      weekend;
    - fires once, then again only after a judged interval under 1%;
    - the log line carries `judged`, `retired_interval`, `matched_interval`,
      `receive_queue_drops_interval` and, in shadow, `primary_only_interval`,
      `mirror_only_interval`, `shadow_frames_dropped_interval`, `mirror_acks_interval`.
- [ ] **Step 3: Run** both test files. Expected: FAIL.
- [ ] **Step 4: Implement** `observe`, `MirrorInterval`, the generation start times and the
      guarded callback in `mirror_dedupe.py`. Then, in `net_flow.py`:
  - `NetFlowHandler.__init__` reads the mode and tickers once (as `OptionTradesHandler` reads its
    switch). When the mode isn't `off` and the tickers aren't empty, it builds
    `MirrorDedupe("net_flow", message, on_interval=self._on_mirror_interval)`, where `message` is
    `"net_flow redundant-socket dedupe"` in live and `"net_flow mirror shadow"` in shadow. It
    registers `net_flow.dedupe_keys` and resolves the shard names from `net_flow_mirror_shards`
    with `socket_stats.shard_name`.
  - `enqueue` keys a mirrored ticker's payload, calls `is_duplicate` in live (drop on True) or
    `observe(key, PRIMARY)` in shadow, then the base enqueue.
  - `run_shadow` handles each frame inside `try`/`except Exception`, which logs through
    `rate_limited_log` and moves to the next frame. It parses with `orjson`. An ack is counted, an
    `error` payload is logged, and any other payload is keyed and passed to
    `observe(key, MIRROR)`.
  - `_on_mirror_interval` judges and alarms per the Global Constraints and returns the log fields.
  - Constants: `_MIRROR_ALARM_MIN_KEYS = 20`, `_MIRROR_ALARM_SHARE = 0.01`.

  In `state.py`, add the field, and make the `HandlerMetrics` docstring name net flow among the
  handlers whose two counters move.

- [ ] **Step 5: Run** `"$PY" -m pytest tests/test_mirror_dedupe.py tests/test_net_flow_mirror.py tests/test_net_flow.py tests/test_net_flow_grid_parity.py tests/test_option_trades_dedupe.py -q`
      → PASS; ruff; commit: `feat(uw-stream): Compare or drop the mirrored net_flow copies, and alarm on a mismatch`.

### Task 5: Route the mirror's frames in shadow, and make shadow the default (Phase C2b)

**Files** (7, over the soft 5-per-phase rule: the default flip, its README row and its test belong
in the commit that adds the routing):

- Modify: `uw-stream/src/connector.py` (`Connector.__init__`, the receive loop in `_connect_once`, `_subscribe_all`, `_reconcile_once`, `_report_join`)
- Modify: `uw-stream/src/main.py` (connector construction, the `net_flow_shadow` task)
- Modify: `uw-stream/src/config.py` (the default of `ws_redundant_net_flow`)
- Modify: `uw-stream/tests/test_connector.py`
- Modify: `uw-stream/tests/test_main.py`
- Modify: `uw-stream/tests/test_channel_shards.py`
- Modify: `uw-stream/README.md` (the `WS_REDUNDANT_NET_FLOW` row's default)

**Interfaces:**

- Consumes: Task 3's `net_flow_mirror_shard`, `net_flow_mirror_tickers`, `net_flow_mirror_mode`;
  Task 4's `NetFlowHandler.run_shadow`, `HandlerMetrics.mirror_frames_dropped`.
- Produces: `Connector.__init__(self, channels, receive_queue, name="ws", *, shadow_channels: frozenset[str] = frozenset(), shadow_queue: asyncio.Queue | None = None)`.
  - The connector builds its prefixes once, `'["' + ch + '"'` for each shadow channel, as `str`
    and as encoded `bytes`.
  - A frame that starts with one of them goes to `shadow_queue` by `put_nowait`, never to
    `receive_queue`. On `QueueFull` it is dropped and `state.handler("net_flow").mirror_frames_dropped`
    goes up by one. `on_frame` still sees it.
  - The flags rule: `_subscribe_all` still sends every join but resets `subscribed` only for
    channels not in `shadow_channels`, and `_reconcile_once` and `_report_join` skip the shadow
    channels. So the four's flags, re-joins and join report are `conn5`'s alone, as today.
- `main._run`, only when the mode is `shadow` and `net_flow_mirror_shard` isn't `None`:
  - one `asyncio.Queue(maxsize=_NET_FLOW_SHADOW_QUEUE_SIZE)`, with
    `_NET_FLOW_SHADOW_QUEUE_SIZE = 10_000`;
  - that shard's connector gets
    `shadow_channels = frozenset(f"net_flow:{t}" for t in net_flow_mirror_tickers)` and the queue;
  - a producer task `net_flow_shadow` runs `run_shadow(shadow_queue)` on the `NetFlowHandler`
    from the handler table, and is cancelled with the other producers.
- `Settings.ws_redundant_net_flow` default becomes `"shadow"`.

- [ ] **Step 1: Write the failing tests**:
  - `test_connector.py`:
    - `test_shadow_channel_frame_goes_to_the_shadow_queue_only`, with str and bytes frames;
    - `test_other_frames_still_go_to_the_receive_queue`: `["net_flow:SPYX"` and `["net_flow:ORCL"`
      are not diverted by a shadow `net_flow:SPY`;
    - `test_full_shadow_queue_drops_and_counts` (Review Focus 2);
    - `test_no_shadow_channels_changes_nothing`;
    - `test_shadow_channels_keep_their_flags_and_are_never_rejoined` (Review Focus 3): with
      `net_flow:SPY` acked (flag True) by another connector, this connector's `_subscribe_all`
      leaves it True, and `_reconcile_once` re-sends nothing for it when it is False;
    - `test_join_report_leaves_shadow_channels_out`.
  - `test_main.py`:
    - `test_shadow_wires_only_the_mirror_connector`;
    - `test_live_and_off_wire_no_shadow_queue`;
    - `test_shadow_task_is_a_producer_and_is_cancelled_on_shutdown`.
  - `test_channel_shards.py`: `test_switch_defaults_to_shadow`: `Settings()` with no
    `WS_REDUNDANT_NET_FLOW` gives mode `"shadow"`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** in `connector.py` and `main.py`. The diversion check is a `startswith`
      on the prefix tuple, before `put_nowait`, with no parse and no `await`. Change the default in
      `config.py` and the README row to `shadow`.
- [ ] **Step 4: Run** the whole suite: `"$PY" -m pytest -q` → PASS. Tests that count boot events
      or connector arguments with a mirrored `net_flow:` channel may now see the shadow wiring. Fix
      those only by setting `ws_redundant_net_flow="off"` in the test, and list each in the report.
      Then ruff on `src/ tests/ conftest.py` and prettier on the README, and commit:
      `feat(uw-stream): Send the mirror shard's net_flow frames to the shadow comparison`.

### Task 6: README (Phase D)

**Files:**

- Modify: `uw-stream/README.md`

- [ ] **Step 1:** Edit these sections:
  - **Shard table:** the `conn8` row gains "+ the 4 `net_flow` mirrors (`net_flow:QQQ`, `SPX`,
    `SPXW`, `SPY`)", and its Count goes from 41 to 45.
  - **"Mirror sockets":** one paragraph on the net_flow mirror: why it exists, `shadow` then
    `live`, the copy-mismatch alarm and when it judges an interval.
  - **Triage when the alarm fires:**
    - In shadow, read the split. `conn5`-only and `conn8`-only rising about equally means the
      copies differ, so don't set `live`. One side only means a delivery gap: a lost `conn8` join
      (not re-sent in shadow) or a quiet socket.
    - Before `live`, even with no alarm: an interval with no `conn5` or `conn8` reconnect where
      both `primary_only_interval` and `mirror_only_interval` are above 0 may hold copies whose
      amounts differ, and `live` would store each as a second tick (spec, "Equal amounts before
      `live`").
    - In live there is no split. As built, follow the README's triage under the copy-mismatch
      alarm, which steps down to `shadow`, not `off`.
  - **Known limits:** the `subscribed` flag is per channel name. In `live`, `conn8`'s ack hides a
    lost join of one of the four on `conn5`, as for the trade mirror, where the mirror's copies are
    written. In `shadow` the mirror leaves the four's flags alone, so that can't happen; but a join
    `conn8` loses isn't re-sent.
  - **"Who gets the email":** add the three new `alert=` values under `component=stuck_sockets`.
- [ ] **Step 2:** `npx prettier --check uw-stream/README.md` from the repo root → clean; commit:
      `docs(uw-stream): Document the net_flow mirror on conn8`.

### After the tasks

- Whole-branch review (Strict), then the owner read of the branch diff, then rebase on
  `origin/main`, the full uw-stream pytest and ruff, and the push in a uw-stream window.
- After the push, the spec's "After it ships" checks, starting with the boot line and the first
  `net_flow mirror shadow` lines on Mon 2027-01-04.
- A clean shadow session: at least 50 lines with `judged` true in regular hours (25 on a half
  day), every one under 1% singles, and `matched_interval` above 0 in each. Fewer judged lines
  prove nothing either way.
- After 3 clean shadow sessions, ask the owner (AskUserQuestion) about `live`. The question
  lists every judged interval of those sessions with no `conn5` or `conn8` reconnect where both
  `primary_only_interval` and `mirror_only_interval` are above 0, and recommends `live` only
  when there are none (spec, "Equal amounts before `live`").
