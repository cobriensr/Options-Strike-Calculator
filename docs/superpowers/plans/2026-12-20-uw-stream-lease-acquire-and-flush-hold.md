# uw-stream: wait out outages at boot and hold batches through a Neon outage — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** uw-stream stops crash-looping on an Upstash or Neon outage at boot, and its replay-safe handlers hold a
failed batch through a Neon outage instead of throwing it away.

**Architecture:** The boot (`db.init_pool`, `WsLease.acquire`) retries outage errors in-process, paced by one
stop-aware pause, with the SIGTERM handler installed first. A new `db.refusal_retry()` ContextVar gives the three
writes that cannot hold a 20 s retry on refused connections. `Handler._safe_flush` gains an opt-in hold loop: a batch
that fails with an outage error is retried on a backoff until it lands or a drain hands it back to the final flush.

**Tech Stack:** Python 3.12, asyncio, asyncpg 0.32.0, aiohttp 3.14.5, pytest (`asyncio_mode = "auto"`), ruff.

**Spec:** `docs/superpowers/specs/2026-12-20-uw-stream-lease-acquire-and-flush-hold-design.md` (approved
2026-12-20). Executors read both; the spec's Part and step numbers are cited below as "Part 1.3" and so on.

## Global Constraints

- All work is under `uw-stream/`. Run tests with `uw-stream/.venv/Scripts/python -m pytest` from `uw-stream/`
  (`pythonpath = ["src"]`, so tests `import db`, `import ws_lease`, `import handlers.base as base_mod`).
- No migration, no new env var, no new table. New numbers are module constants, not settings (R7).
- No test touches a real database, Upstash or network. Mock at the module boundary (R3): patch a name the module
  under test imports (`db.fetch`, `ws_lease.pause_or_stop`, `base_mod.capture_message`), never add a parameter or
  factory for tests.
- Fake clocks follow the existing pattern: replace the module's own `time` name with
  `SimpleNamespace(monotonic=lambda: now.t)` (see `tests/test_flush_isolation.py::clock`). Never patch
  `asyncio.get_running_loop` or the global `time.monotonic`.
- Every new Sentry event goes through `sentry_setup.capture_message` with the exact tags given in its task.
  Per-attempt warnings go through `logger_setup.rate_limited_log` (60 s windows).
- Interval B/A (SPY, SPXW, QQQ) never holds (owner decision 2). Periscope, FuturesTrades and FuturesBlocks never
  hold.
- **The uw-stream checks.** `npm run review` runs nothing for `uw-stream/` (the gate's `python` area is seal-only),
  so CI is the first place a lint or format error would surface. Every task's verify step runs these from
  `uw-stream/`, in order, and each must pass:
  1. `.venv/Scripts/python -m ruff check src/ tests/ conftest.py`
  2. `.venv/Scripts/python -m ruff format --check src/ tests/ conftest.py`
  3. `.venv/Scripts/python -m pytest -q` (the whole suite, not only the task's files)
  4. `npm run review` from the repo root, which seals the tree for the commit hook.
- Work in a worktree off `origin/main` (superpowers:using-git-worktrees). Commit per task after the uw-stream checks
  pass and a Full-tier `code-reviewer` pass. Land a phase on `main` and push only **after 15:00 CT**, preferring
  16:00–17:00 CT Monday to Thursday or a Saturday (spec, "Data, env and deploy"). Each push redeploys uw-stream.
- Phases ship in order. Task 10 does not start until Task 1's check has passed.

## Review Focus

Failure modes the spec implies but does not spell out as a test. Each has its test in the task named.

1. **The drain's own final flush hits an outage.** It runs with `_stopping` set, so a naive "hand back when
   stopping" rule would put its rows in `_handed_back` after the prepend, where nothing writes or counts them. They
   must be counted lost as today. Task 8, `test_an_outage_in_the_final_flush_is_lost_as_today`.
2. **A `_flush` that changes its input list.** A hold calls `_flush` again on the same list object. Every opted-in
   `_flush` must leave `rows` as it found it. Task 10, `test_every_opted_in_flush_leaves_its_rows_unchanged`.
3. **A 401 whose body is not text.** The auth reason must come from the HTTP status, not from parsing the message.
   Task 5, `test_a_403_with_an_undecodable_body_reports_the_auth_reason`.
4. **`single_attempt()` and a task.** The boot check runs in a task raced against `stop`. A ContextVar reaches a
   task only if it is set when the task is created. Task 4,
   `test_the_boot_check_makes_one_attempt_per_try`.
5. **Stop set before the wait starts.** A SIGTERM that lands while `init_pool` or `acquire` is between attempts, or
   before the first one, must still end the wait within one pause. Task 4,
   `test_init_pool_returns_none_when_stop_is_already_set`, and Task 5,
   `test_acquire_returns_false_at_once_when_stop_is_already_set`.

---

### Task 1: Check memory headroom and the production queue sizes (main session, read-only)

Gates Task 10 (spec Part 3.7, "Memory"). No code. Do it any time before Task 10 starts.

- [x] **Step 1:** Read uw-stream's memory limit and its peak over the last 7 days from Railway's metrics for service
      `45be91da-45ca-4372-adb5-c104773803eb` (project `a1d14b0d-f955-4187-8887-7974d0dece10`, environment
      `production`). The service has no memory override, so the limit is the plan's default.
- [x] **Step 2:** Read `WS_QUEUE_SIZE` and `WS_BACKPRESSURE_POLICY` without printing other variables:
      `railway variables -p a1d14b0d-f955-4187-8887-7974d0dece10 -s uw-stream -e production --kv | grep -E '^(WS_QUEUE_SIZE|WS_BACKPRESSURE_POLICY)='`.
      Unset means the defaults, 50,000 and `drop_oldest`. **Stop** if the policy is `block`: once a held handler's
      queue fills, the router would wait up to `BLOCK_PUT_TIMEOUT_S` (50 ms, `handlers/base.py`) on every payload for
      it, slowing every channel behind it for the whole hold. The spec assumes a drop policy; the owner decides
      before Task 10.
- [x] **Step 3:** Estimate every queue full at once: `option_trades` 200,000, each other handler `WS_QUEUE_SIZE`,
      Periscope 64, at the spec's ~3–5 KB a payload, plus the measured peak. **Pass** when that fits under the limit with
      at least 25% to spare. Otherwise stop and bring the owner the numbers before Task 10.
- [x] **Step 4:** Record the numbers and the verdict as an "As checked" note at the end of this plan (Edit, not
      Write).

---

## Phase 1: the boot waits out Upstash and Neon errors (spec Part 1)

### Task 2: `pause_or_stop`

**Files:**

- Modify: `uw-stream/src/bounded.py`
- Test: `uw-stream/tests/test_bounded.py`

**Interfaces:**

- Produces: `bounded.pause_or_stop(stop: asyncio.Event, seconds: float) -> bool`. Waits `seconds`, or less if `stop`
  is set first; returns `stop.is_set()`. Used by Tasks 4, 5 and 8.

- [ ] **Step 1: Write the failing tests**

```python
# test_bounded.py
async def test_pause_or_stop_waits_the_time_when_stop_stays_clear():
    assert await bounded.pause_or_stop(asyncio.Event(), 0.01) is False

async def test_pause_or_stop_returns_true_as_soon_as_stop_is_set():
    stop = asyncio.Event()
    asyncio.get_running_loop().call_later(0.01, stop.set)
    started = time.monotonic()
    assert await bounded.pause_or_stop(stop, 10.0) is True
    assert time.monotonic() - started < 1.0

async def test_pause_or_stop_returns_true_at_once_when_stop_is_already_set(): ...  # 10.0 s pause, < 1 s
```

- [ ] **Step 2:** Run `pytest tests/test_bounded.py -k pause_or_stop -q`. Expected: FAIL (`AttributeError`).
- [ ] **Step 3:** Implement `pause_or_stop` as `asyncio.wait_for(stop.wait(), timeout=seconds)` with `TimeoutError`
      suppressed. Extend the module docstring: it now also holds the stop-aware pause. (`is_outage_db_error` ships in
      Task 8 with the hold, its first user: the boot check uses a wider rule.)
- [ ] **Step 4:** Run the same command. Expected: PASS. Then the uw-stream checks (Global Constraints).
- [ ] **Step 5:** Commit: `feat(uw-stream): Add a stop-aware pause`.

### Task 3: `_command` turns a bad body into `WsLeaseError`

**Files:**

- Modify: `uw-stream/src/ws_lease.py`
- Test: `uw-stream/tests/test_ws_lease.py`

**Interfaces:**

- Produces: `WsLeaseError(message: str, *, status: int | None = None)`, with `.status` the HTTP status for an HTTP
  error and None otherwise. Task 5 reads it.

- [ ] **Step 1: Write the failing tests.** Give `_FakeResponse.text` an `errors: str = "strict"` parameter, and add a
      fake whose `json()` raises `json.JSONDecodeError` and whose `text(errors="strict")` raises `UnicodeDecodeError`.

```python
async def test_command_turns_malformed_json_on_a_200_into_ws_lease_error(): ...   # match="bad body"
async def test_command_turns_a_json_list_or_number_into_ws_lease_error(): ...     # payloads [1, 2] and 7
async def test_command_turns_an_undecodable_503_body_into_ws_lease_error():
    # match="HTTP 503"; the exception is a WsLeaseError, not a UnicodeDecodeError
async def test_command_keeps_the_http_status_on_the_error():
    # ({"error": "WRONGPASS"}, 401) -> caught.value.status == 401; a transport error -> .status is None
async def test_run_renewal_tolerates_one_malformed_body_then_recovers(monkeypatch): ...  # on_lost not called
async def test_run_renewal_fences_after_three_malformed_bodies_in_a_row(monkeypatch): ...  # reason upstash_unreachable
```

- [ ] **Step 2:** Run `pytest tests/test_ws_lease.py -q`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement per spec Part 1.4. In `_command`: read the error body with `resp.text(errors="replace")`
      and raise `WsLeaseError(..., status=resp.status)`; add
      `except ValueError as exc: raise WsLeaseError(f"bad body: {exc!r}") from exc` beside the transport `except`;
      after the `async with`, raise `WsLeaseError("bad body: ...")` when the payload is not a `dict`. Update `_command`'s and `WsLeaseError`'s docstrings.
- [ ] **Step 4:** Run `pytest tests/test_ws_lease.py -q`. Expected: PASS. Then the uw-stream checks (Global Constraints).
- [ ] **Step 5:** Commit: `fix(uw-stream): Count a malformed Upstash body as one lease fault, not a fence`.

### Task 4: The boot database check waits out a Neon outage

**Files:**

- Modify: `uw-stream/src/db.py` (`init_pool`), `uw-stream/src/main.py` (`_run`)
- Test: `uw-stream/tests/test_db.py`, `uw-stream/tests/test_main.py`, `uw-stream/tests/test_no_database_guard.py`
  (its two `db.init_pool()` calls pass `stop=asyncio.Event()`; their assertions stay)

**Interfaces:**

- Consumes: `bounded.pause_or_stop` (Task 2).
- Produces: `async def init_pool(*, stop: asyncio.Event) -> asyncpg.Pool | None`. `stop` is required. It returns
  None only when `stop` was set before the database answered.
- Produces, in `main._run`: `lease_lost` and `stop` are created, **in that order**, before `init_pool`, with the
  SIGTERM/SIGINT handlers installed on `stop.set` right after. The existing tests find `stop` as the last Event
  `_run` creates; keep it so.
- Constants in `db.py`: `_BOOT_CHECK_RETRY_INITIAL_S = 0.5`, `_BOOT_CHECK_RETRY_MAX_S = 5.0`,
  `_BOOT_CHECK_REPORT_S = 600.0`, and the errors that still fail the boot at once (spec Part 1.7):

  ```python
  _BOOT_CONFIG_ERRORS: Final = (
      asyncpg.InvalidAuthorizationSpecificationError,  # SQLSTATE class 28
      asyncpg.InvalidCatalogNameError,  # 3D000
      ValueError,
      TypeError,
  )
  ```

  Class 28 includes `InvalidPasswordError`; `ValueError` includes asyncpg's
  `ClientConfigurationError` (a bad DSN) and `ssl.SSLCertVerificationError`. Every other `Exception` waits.

- [ ] **Step 1: Write the failing tests.** In `test_db.py`, add a fixture that patches `db.pause_or_stop` with a
      recorder (`seconds` appended, fake clock advanced by `seconds`, returns `stop.is_set()`), `db.time` with the fake
      clock, and `db.capture_message` with a list. Pass `stop=asyncio.Event()` in every existing `init_pool` call.
      Two existing tests assert today's retry inside one check, which the new design replaces (each try is one
      attempt, and an outage is waited out, never raised). Rewrite them, using `boot_wait` in place of
      `instant_retries`:
  - `test_boot_check_retries_a_transient_error_and_keeps_the_pool` becomes
    `test_boot_check_waits_out_two_dropped_connections`: the same `InterfaceError`, `InterfaceError`, `[]` script on
    the one mock pool → returns the pool; `conn.fetch.await_count == 3`; `pool.terminate.call_count == 2` (once per
    failed try, not "not called"); pauses `[0.5, 1.0]`; no message (two failures stay quiet).
  - `test_boot_check_fails_the_boot_when_the_transient_error_persists` becomes
    `test_a_persisting_dropped_connection_is_waited_out_until_stop`: `InterfaceError` on every fetch, the recorder
    sets `stop` on its 3rd pause → returns None (no exception); `conn.fetch.await_count == 3`; `db._pool is None`.
  - `test_init_pool_retries_from_scratch_after_a_failed_boot_check` and
    `test_pool_ready_is_logged_only_after_the_boot_check_passes` expect `OSError("network unreachable")` to fail
    the boot, which the caller then retries. Now one `init_pool` call waits it out: `create_pool` awaited twice,
    the first pool terminated once, the second returned and not terminated; `asyncpg pool ready` logged once, after
    the pass. Drop their `pytest.raises` and the second call.

```python
@pytest.mark.parametrize("outage", [asyncpg.CannotConnectNowError("57P03"), socket.gaierror("dns"),
                                    TimeoutError("command_timeout"), OSError(errno.ENETUNREACH, "unreachable"),
                                    OSError("Multiple exceptions: [Errno 111] ..., [Errno 111] ..."),
                                    asyncpg.exceptions.InternalServerError("XX000")])
async def test_an_outage_at_boot_is_waited_out(outage, boot_wait):
    # fetch: outage, outage, outage, None -> returns the 4th pool
    assert result is pools[3] and db._pool is pools[3]
    assert boot_wait.pauses == [0.5, 1.0, 2.0]
    assert [p.terminate.call_count for p in pools[:3]] == [1, 1, 1]
    assert len(boot_wait.messages) == 1   # sent at the 3rd failure
    msg, kw = boot_wait.messages[0]
    assert kw["level"] == "error" and kw["tags"] == {"component": "db", "reason": "boot_db_unreachable"}
    assert kw["context"]["failures"] == 3

async def test_one_or_two_failures_report_nothing(boot_wait): ...  # outage x1 or x2, then None -> no message

async def test_the_pause_grows_to_five_seconds(boot_wait): ...  # 7 failures -> [0.5, 1, 2, 4, 5, 5, 5]

async def test_a_long_outage_reports_again_every_ten_minutes(boot_wait):
    # 300 failures, the fake clock advanced by each pause (about 1,490 s in all)
    # -> exactly 3 messages, each at least 600 s of fake clock after the one before

@pytest.mark.parametrize("config", [asyncpg.InvalidPasswordError("28P01"),
                                    asyncpg.InvalidAuthorizationSpecificationError("28000"),
                                    asyncpg.InvalidCatalogNameError("3D000"),
                                    asyncpg.exceptions.ClientConfigurationError("bad dsn"), TypeError("t")])
async def test_a_configuration_error_still_fails_the_boot_at_once(config, boot_wait):
    # -> raised; one create_pool; pool terminated; db._pool None; no pause; no message

async def test_init_pool_returns_none_when_stop_is_set_during_the_wait(boot_wait):
    # recorder sets stop on its 2nd pause -> returns None; db._pool is None; every pool terminated

async def test_init_pool_returns_none_when_stop_is_already_set(boot_wait): ...  # stop set before: no create_pool

async def test_a_hanging_check_ends_when_stop_is_set():
    # fetch awaits an Event that never fires; set stop after 0.01 s -> returns None within 1 s,
    # the check task is cancelled, the pool terminated, db._pool None

async def test_a_cancel_of_init_pool_leaves_no_task_or_pool():
    # fetch hangs; cancel the init_pool task -> CancelledError; the check task is cancelled too,
    # the pool terminated, db._pool None

async def test_the_boot_check_makes_one_attempt_per_try():
    # patch db.fetch with a fake that records db._single_attempt.get() -> [True, True] over two tries

async def test_success_after_failures_is_logged_once(boot_wait, service_log_records): ...
```

```python
# test_main.py
async def test_run_installs_the_signal_handlers_before_init_pool(monkeypatch):
    # _stub_pipeline; patch the running loop's add_signal_handler and main.init_pool to append to one list
    # -> events[:3] == ["signal:SIGTERM", "signal:SIGINT", "init_pool"]

async def test_run_exits_zero_when_stopped_before_the_database_answers(monkeypatch):
    # fake init_pool(*, stop) sets stop and returns None -> _run returns (no SystemExit);
    # main.WsLease never constructed; no Connector built
```

- [ ] **Step 2:** Run `pytest tests/test_db.py tests/test_main.py -q`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement `init_pool(*, stop)`** per spec Part 1.7:
  - Loop. At the top of each try, return None if `stop.is_set()` (Review Focus 5), before any pool exists. Then
    create the pool and set `_pool`; run the check as a task created **inside** `with single_attempt():`
    (Review Focus 4), raced against a stop-wait task (`asyncio.ensure_future(stop.wait())`) with
    `asyncio.wait(..., return_when=FIRST_COMPLETED)`. In a `finally` around the race, cancel the stop-wait task,
    and the check task if it has not finished: `asyncio.wait` cancels neither, so no path (pass, fail, stop, a
    cancel of `init_pool` itself) may leave one behind. On a cancel of `init_pool`, also set `_pool = None` and
    terminate the pool before the cancel goes on, so no unchecked pool is left set.
  - Check passes: log `asyncpg pool ready` as today, plus one
    `log.info("database answered after boot check failures", extra={"failures": n, "waited_s": s})` when `n > 0`.
    Return the pool.
  - `stop` wins: cancel the check task and give it at most 1 s to unwind (`await asyncio.wait({check}, timeout=1.0)`;
    asyncpg can sit in a connect that ignores the cancel for a while), then set `_pool = None`, terminate the pool
    (the existing logged-on-failure terminate, which also ends a check still stuck), and return None.
  - Check fails: `_pool = None` and terminate, as today. `isinstance(exc, _BOOT_CONFIG_ERRORS)`: re-raise.
    Otherwise count the failure. Report from the third failure in a row (`n >= _DB_RETRY_MAX_ATTEMPTS`, where
    today's boot gives up), then again once `_BOOT_CHECK_REPORT_S` has passed since the last report:

    ```python
    capture_message(
        "uw-stream boot check: database unreachable; waiting",
        level="error",
        tags={"component": "db", "reason": "boot_db_unreachable"},
        context={"err_type": type(exc).__name__, "err": str(exc)[:300], "failures": n},
    )
    ```

    Log every failure with `rate_limited_log.warning(scope="db", kind="boot_check_failed", ...)`. Then
    `if await pause_or_stop(stop, delay): return None`, and double `delay` up to `_BOOT_CHECK_RETRY_MAX_S`.

  - Move `capture_message` and `pause_or_stop` into `db.py`'s imports (safe: `sentry_setup` imports `db` only
    inside a function). Rewrite the docstring.
- [ ] **Step 4: Wire `main._run`** per spec Part 1.6:
  - Move the two `asyncio.Event()`s and the `add_signal_handler` loop from after the handler tasks to just before
    `init_pool`, keeping their comments.
  - `if await init_pool(stop=stop) is None:` log `stopped before the database answered; exiting` and return.
  - Every fake `init_pool` in `test_main.py` accepts `*, stop` **and returns a stand-in pool** (`object()`): a None
    return now means "stopped", so a fake that returns None ends `_run` before the lease and the tests behind it
    pass or fail for the wrong reason. Today four fakes return None: `_noop_pool` in `_stub_pipeline` (which also
    stands in for `close_pool`: split it into a pool fake and a close fake), `_fake_init_pool` in
    `test_run_exits_nonzero_when_lease_acquire_times_out` and in the wedged-release test, and `_recording_pool`.
    Find them with `grep -n "init_pool" tests/test_main.py`.
- [ ] **Step 5:** Run `pytest tests/test_db.py tests/test_main.py -q`. Expected: PASS. Then the uw-stream checks (Global Constraints).
- [ ] **Step 6:** Commit: `fix(uw-stream): Wait out a Neon outage at boot instead of exiting`.

### Task 5: `acquire` waits out Upstash errors

**Files:**

- Modify: `uw-stream/src/ws_lease.py` (`acquire`), `uw-stream/src/main.py` (`_run`), `uw-stream/README.md`
- Test: `uw-stream/tests/test_ws_lease.py`, `uw-stream/tests/test_main.py`

**Interfaces:**

- Consumes: `bounded.pause_or_stop` (Task 2), `WsLeaseError.status` (Task 3), `stop` in `_run` (Task 4).
- Produces: `async def acquire(self, timeout_s: float, *, stop: asyncio.Event) -> bool`. True: we hold the lease.
  False: either the lease stayed held by someone else for `timeout_s` counted from the first "held" poll, or `stop`
  was set. The caller tells them apart with `stop.is_set()`.
- Constants: `_ACQUIRE_ERROR_POLL_MAX_S = 5.0`, `_ACQUIRE_ERROR_REPORT_S = 600.0`. `_ACQUIRE_POLL_INITIAL_S` (0.5)
  and `_ACQUIRE_POLL_MAX_S` (2.0) stay.

- [ ] **Step 1: Write the failing tests.** A fixture patches `ws_lease.time` with the fake clock,
      `ws_lease.pause_or_stop` with the recorder from Task 4, and `ws_lease.capture_message` with a list.
      `test_acquire_contended_then_succeeds` and `test_acquire_times_out_returns_false` move to these fakes in place of
      `asyncio.sleep` and the fake loop. Delete `test_http_error_status_raises_ws_lease_error`: Task 3's status test
      keeps its `_command`-level assertion.

```python
async def test_errors_then_ok_acquires(lease_wait):
    # responses: ({"error": "x"}, 503) x3, {"result": "OK"} -> True, owns(); pauses [0.5, 1.0, 2.0]
    # one message: tags {"component": "ws_lease", "reason": "acquire_upstash_error"}, level "error"
    # one log.info "ws lease acquired after upstash errors" with error_polls 3

async def test_errors_alone_never_time_out(lease_wait):
    # 200 x 503, then OK, timeout_s=1 -> True; pauses cap at 5.0; the clock passes 600 s:
    # messages at the first error and once more after 600 s, none between (exactly 2 for ~990 s)

async def test_the_timeout_counts_from_the_first_held_poll(lease_wait):
    # held, 503, 503, held, held, timeout_s=3 -> False on the 5th poll, at fake t = 3.0
    # (pauses 0.5 held, 0.5 and 1.0 error, 1.0 held); the errors neither reset nor extend the deadline

async def test_a_200_error_body_is_an_error_poll(lease_wait):
    # ({"error": "x"}, 200), then {"result": "OK"} -> True; one message, reason "acquire_upstash_error"
    # (_parse_set_result raises WsLeaseError on an "error" key whatever the status)
async def test_a_401_waits_and_reports_the_auth_reason(lease_wait): ...  # reason "acquire_upstash_auth"
async def test_a_403_with_an_undecodable_body_reports_the_auth_reason(lease_wait): ...  # Review Focus 3
async def test_acquire_returns_false_when_stop_is_set_during_the_wait(lease_wait):
    # recorder sets stop on its 2nd pause during errors -> False, not owns(), 2 polls sent
async def test_acquire_returns_false_at_once_when_stop_is_already_set(lease_wait): ...  # at most 1 poll
```

```python
# test_main.py
async def test_run_exits_zero_when_stopped_while_acquiring(monkeypatch):
    # fake lease: acquire(timeout_s, *, stop) sets stop and returns False -> _run returns (no SystemExit);
    # no capture_message; no Connector built; lease session closed; pool closed
```

Every fake lease in `test_main.py` gets the new signature, `async def acquire(self, _timeout_s, *, stop)`, or `_run`'s
`stop=stop` raises `TypeError`. Today there are three: `_FakeLease` in
`test_run_exits_nonzero_when_lease_acquire_times_out`, `_FakeLease` in
`test_run_wires_renewal_task_with_lease_lost_callback`, and `_WedgedLease`. Find them with
`grep -n "def acquire" tests/test_main.py`. The two that return False leave `stop` clear, so they still test the
timeout exit.

- [ ] **Step 2:** Run `pytest tests/test_ws_lease.py tests/test_main.py -q`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement `acquire`** per spec Part 1.1–1.3 and 1.6:
  - Read the clock with `time.monotonic()` (add `import time`), so tests use the shared fake-clock pattern.
  - Each poll is `_parse_set_result(await self._command(command))`, the parse **inside** the
    `try/except WsLeaseError` with the command: a 2xx `{"error": ...}` body raises from the parse, and must count as
    an error poll, not escape `acquire`.
  - **OK:** set `_owns`, log `ws lease acquired` as today, plus the `after upstash errors` info line (`waited_s`,
    `error_polls`) when any poll erred.
  - **Held:** on the first one, set `held_deadline = now + timeout_s`. At or past it: log
    `ws lease acquire timed out` as today and return False. Else pause `min(held_backoff, held_deadline - now)`
    and double `held_backoff` to `_ACQUIRE_POLL_MAX_S`.
  - **Error:** count it. Reason is `acquire_upstash_auth` when `exc.status in (401, 403)`, else
    `acquire_upstash_error`. Report on the first error and again once `_ACQUIRE_ERROR_REPORT_S` has passed since
    the last report:

    ```python
    capture_message(
        "uw-stream ws lease acquire: Upstash error; waiting",
        level="error",
        tags={"component": "ws_lease", "reason": reason},
        context={"key": self._key, "err": str(exc)[:300], "error_polls": n},
    )
    ```

    Log every error with `rate_limited_log.warning(scope="ws_lease", kind="acquire_error", ...)`. Pause
    `error_backoff` and double it to `_ACQUIRE_ERROR_POLL_MAX_S`. The two backoffs never reset each other.

  - **Every pause:** `if await pause_or_stop(stop, delay):` log `ws lease acquire stopped` and return False. Check
    `stop.is_set()` before the first poll too (Review Focus 5).
  - Rewrite the docstring: errors no longer escape.
- [ ] **Step 4: Wire `main._run`:**
  - `acquired = await lease.acquire(settings.ws_lease_acquire_timeout_s, stop=stop)`.
  - When not acquired and `stop.is_set()`: log `stopped while acquiring the ws lease; exiting` and return. The
    `finally` closes the session and the pool. Only the other False keeps the timeout report and `SystemExit(1)`.
  - Rewrite the comment above `lease = None`: drop the "`lease.acquire()` _raising_" exit path; name the
    stopped-while-acquiring path instead.
- [ ] **Step 5: README.** In `uw-stream/README.md`, update the "WS connection lease" bullet under Operational notes
      and the Deploy paragraph:
  - an Upstash or Neon outage at boot is waited out in-process. Sentry `reason` `acquire_upstash_error` or
    `acquire_upstash_auth` comes from the first Upstash error, and `boot_db_unreachable` from the third database
    failure in a row; each repeats every 10 minutes;
  - a database configuration error (wrong role or password, unknown database, bad DSN) still fails the boot;
  - a SIGTERM during the wait exits 0;
  - "a lease acquire timeout" now means a peer held the lease for `WS_LEASE_ACQUIRE_TIMEOUT_S`;
  - the `WS_LEASE_ACQUIRE_TIMEOUT_S` row says the window counts only time the lease was held by another generation.
- [ ] **Step 6:** Run `pytest -q` (the whole suite: `_run` and the lease touch many tests). Expected: PASS. Then
      `npm run review`.
- [ ] **Step 7:** Commit: `fix(uw-stream): Wait out an Upstash outage while acquiring the ws lease`.
- [ ] **Step 8: Land Phase 1.** After the review, cherry-pick Tasks 2–5 onto `main` and push after 15:00 CT. Check
      the uw-stream deploy reaches SUCCESS and the boot log shows `ws lease acquired` and `asyncpg pool ready`.

---

## Phase 2: a longer retry on refusals for the writes that cannot hold (spec Part 2)

### Task 6: `db.refusal_retry()`

**Files:**

- Modify: `uw-stream/src/db.py`
- Test: `uw-stream/tests/test_db_bulk.py` (new `class TestRefusalRetry`, beside `TestConnectionRetryOnly`; the retry
  policy's tests live there, not in `test_db.py` as the spec's table says)

**Interfaces:**

- Produces: `@contextmanager def refusal_retry() -> Iterator[None]`, backed by `_refusal_retry: ContextVar[bool]`.
  Used by Task 7.

- [ ] **Step 1: Write the failing tests.** Copy `TestConnectionRetryOnly`'s `_pool_acquiring` and `_insert` helpers
      and patch `db.asyncio.sleep`.

```python
async def test_refusals_retry_on_the_connection_schedule_until_the_budget():
    # 8 x CannotConnectNowError -> raises the 8th; acquire 8 times; sleeps [0.5, 1, 2, 4, 4, 4, 4]
async def test_refusals_then_success_returns(): ...            # 3 x ConnectionRefusedError, "ok" -> sleeps [0.5, 1, 2]
async def test_a_timeout_keeps_three_attempts(): ...           # 3 x TimeoutError -> raises; sleeps [0.5, 1.5]
async def test_a_base_data_error_is_raised_at_once(): ...      # asyncpg.exceptions._base.DataError -> 1 attempt
async def test_a_type_error_is_raised_at_once(): ...
async def test_mixed_errors_stop_at_the_first_limit_reached():
    # refusal, timeout, refusal, timeout, timeout -> raises the 3rd TimeoutError on attempt 5;
    # sleeps [0.5, 0.5, 1.0, 1.5]
async def test_single_attempt_wins_over_refusal_retry(): ...   # either nesting -> 1 attempt
async def test_connection_retry_only_wins_over_refusal_retry(): ...  # either nesting: TimeoutError at once
async def test_refusal_retry_does_not_outlive_a_cancel(): ...  # mirror TestConnectionRetryOnly's
```

- [ ] **Step 2:** Run `pytest tests/test_db_bulk.py -k RefusalRetry -q`. Expected: FAIL.
- [ ] **Step 3: Implement** per spec Part 2.1–2.2. Precedence in `_with_db_retry`: `connection_retry_only` first,
      as today, then `single_attempt` (1 attempt), then `refusal_retry`, then the default. Under `refusal_retry`:
  - not transient: raise at once, as today;
  - a `ValueError` or `TypeError`: raise at once;
  - a `TimeoutError`: count it, raise the 3rd (`_DB_RETRY_MAX_ATTEMPTS`), else sleep
    `_DB_RETRY_BACKOFF_S[min(timeouts - 1, len - 1)]`;
  - any other transient error (a refusal): the k-th sleeps `_connection_retry_delays()[k]`, and once all 7 are
    spent the next one is raised.

  The two counts are separate; whichever limit comes first raises the error in hand. Keep the cancel check and the
  retry log line. Docstrings: `refusal_retry` says where it is used and why not elsewhere (Part 2.3–2.4);
  `_with_db_retry` and `single_attempt` name the new precedence.

- [ ] **Step 4:** Run `pytest tests/test_db_bulk.py -q`. Expected: PASS, old tests unchanged. Then the uw-stream checks (Global Constraints).
- [ ] **Step 5:** Commit: `feat(uw-stream): Add a refusal-only database retry for writes that cannot hold`.

### Task 7: Periscope and futures writes use `refusal_retry()`

**Files:**

- Modify: `uw-stream/src/handlers/periscope.py` (`PeriscopeHandler._write`),
  `uw-stream/src/handlers/futures_trades.py` and `uw-stream/src/handlers/futures_blocks.py` (each `_write_rows`),
  `uw-stream/README.md`
- Test: `uw-stream/tests/test_periscope.py`, `uw-stream/tests/test_futures_trades_handler.py`,
  `uw-stream/tests/test_futures_blocks_handler.py`

**Interfaces:**

- Consumes: `db.refusal_retry()` (Task 6).

- [ ] **Step 1: Write the failing tests.** Each patches the db call with a fake that records
      `(db._refusal_retry.get(), db._connection_retry_only.get(), db._single_attempt.get())` and returns a count.

```python
# test_periscope.py
async def test_the_snapshot_write_runs_inside_refusal_retry(): ...  # db.upsert_periscope_snapshot sees True
# test_futures_trades_handler.py
async def test_the_bar_insert_runs_inside_refusal_retry(): ...      # day flush: bulk_insert_ignore_conflict sees True
async def test_the_front_month_lookups_do_not(): ...                # load_tally / ensure_front / save_tally fakes see False
async def test_the_night_slot_write_runs_inside_refusal_retry(): ...  # _on_tick -> _write_held at a due slot
async def test_the_shutdown_held_write_still_follows_connection_retry_only(): ...  # drain: (True, True, False)
# test_futures_blocks_handler.py
async def test_the_block_upsert_runs_inside_refusal_retry(): ...    # bulk_upsert_if_newer sees True
```

- [ ] **Step 2:** Run the three test files. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** per spec Part 2.3. Wrap in `with db.refusal_retry():` only:
  - the `db.upsert_periscope_snapshot` call in `PeriscopeHandler._write`;
  - the body of `FuturesTradesHandler._write_rows`;
  - the body of `FuturesBlocksHandler._write_rows`.

  Nothing else. A one-line comment at each says why (no hold here; the night slot benefits on purpose, Part 2.5).

- [ ] **Step 4: README.** Under Night mode (futures) and the Periscope section, say these writes retry refused
      connections for about 20 s (`db.refusal_retry()`), that a timeout keeps the 3-attempt rule, and that a drain still
      makes one attempt.
- [ ] **Step 5:** Run the three files, then the uw-stream checks. Expected: PASS.
- [ ] **Step 6:** Commit: `fix(uw-stream): Retry refused connections for 20 s on the Periscope and futures writes`.
- [ ] **Step 7: Land Phase 2** as in Task 5 Step 8.

---

## Phase 3: hold-and-retry in `Handler`, no handler opted in (spec Part 3)

### Task 8: The hold at concurrency 1, the hand-back and the drain

**Files:**

- Modify: `uw-stream/src/handlers/base.py`, `uw-stream/src/state.py` (the `HandlerMetrics` docstring only),
  `uw-stream/src/db.py` (`is_outage_db_error`)
- Create: `uw-stream/tests/test_flush_hold.py`
- Test: `uw-stream/tests/test_db_bulk.py` (new `class TestIsOutageDbError`, beside `TestIsTransientDbError`)

**Interfaces:**

- Consumes: `bounded.pause_or_stop` (Task 2).
- Produces: `db.is_outage_db_error(exc: BaseException) -> bool` and
  `db._OUTAGE_SQLSTATES: Final = ("53200", "53300")`. Task 9 uses it too.
- Produces on `Handler`:
  - `hold_on_outage: bool = False` (class attribute) and module constant
    `HOLD_BACKOFF_S: Final = (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)`.
  - Instance state: `_stop_requested: asyncio.Event`, `_handed_back: list[tuple]`, `_hand_back_closed: bool`
    (False until the drain moves `_handed_back` into its final batch),
    `_active_holds: dict[int, tuple[int, datetime]]` (hold id → (rows, UTC start)), and an `itertools.count()` for
    the ids.
  - `_takes_hold(self, exc: BaseException) -> bool`.
  - `async _hold_batch(self, rows: list[tuple], exc: BaseException) -> None`.
  - `_hand_back(self, rows: list[tuple]) -> None`.
  - `_report_lost(self, rows: list[tuple], exc: BaseException) -> None`: today's lost path (lost_rows, the
    `stage=flush` capture and the `flush failed` line), shared by `_safe_flush` and `_hold_batch`.

  Task 9 calls `_hold_batch` and `_hand_back`.

- [ ] **Step 1: Write the failing tests** in `test_flush_hold.py`:
  - Reuse the `reports` and `clock` fixtures' pattern from `test_flush_isolation.py`, and patch
    `base_mod.datetime` with a stub whose `now(tz)` steps through scripted UTC times.
  - A test-local `_Held(Handler)` with `hold_on_outage = True`, `isolate_bad_rows = True`, whose `_flush` follows a
    script of outcomes (an exception instance or "ok") and records each call's seqs.
  - A `pauses` fixture patches `base_mod.pause_or_stop`. It records `seconds`, and works in one of three modes:
    "return" gives back `stop.is_set()` at once; "wait" awaits `stop.wait()` and returns True; "never" awaits an
    Event that is never set, so only a cancel ends it.

```python
# test_db_bulk.py, class TestIsOutageDbError, parametrized over real asyncpg classes
OUTAGE = [TimeoutError("t"), ConnectionRefusedError("r"), socket.gaierror("dns"),
          _exc.CannotConnectNowError("57P03"), _exc.AdminShutdownError("57P01"),
          _exc.TooManyConnectionsError("53300"), _exc.OutOfMemoryError("53200"),
          _exc.InterfaceError("connection is closed")]
NOT_OUTAGE = [_exc.DiskFullError("53100"), _exc.ConfigurationLimitExceededError("53400"),
              _exc.QueryCanceledError("57014"), _exc.UniqueViolationError("23505"),
              _exc.DataError("22000"), asyncpg.exceptions._base.DataError("bad value"),
              ValueError("v"), aiohttp.ClientConnectionResetError("not postgres")]
# test_outage_errors_start_a_hold / test_other_errors_do_not: assert db.is_outage_db_error(e) is True / False
# test_an_unlisted_sqlstate_read_off_the_wire_is_judged_by_its_text:
#   PostgresError.new({"C": "53200", "M": "oom"}) -> True; .new({"C": "53100", ...}) -> False
```

```python
async def test_an_outage_holds_the_batch_and_writes_it_once_on_recovery(reports, pauses):
    # script: CannotConnectNowError, CannotConnectNowError, CannotConnectNowError, "ok"; 5 rows via _safe_flush
    m = state.handler(h.name)
    assert pauses.seconds == [1, 2, 4] and h.written == [0, 1, 2, 3, 4]
    assert (m.lost_rows, m.write_count, m.write_attempted) == (0, 5, 5)
    assert (m.held_rows, m.held_since, m.held_retries, m.flushes) == (0, None, 2, 4)
    assert len(reports.messages) == 1
    msg, kw = reports.messages[0]
    assert kw["level"] == "warning"
    assert kw["tags"] == {"component": "handler", "channel": _HANDLER, "stage": "hold"}
    assert kw["context"]["err_type"] == "CannotConnectNowError" and kw["context"]["sqlstate"] == "57P03"
    assert [m for m, _ in reports.infos] == ["flush hold recovered"]
    assert reports.captured == []   # no per-attempt flush-failed capture

async def test_the_gauges_show_the_hold_while_it_waits(reports, pauses): ...  # held_rows 5, held_since = 1st time
async def test_the_backoff_holds_at_thirty_seconds(reports, pauses): ...
    # the first write and 8 retries fail, the 9th retry lands -> pauses [1, 2, 4, 8, 15, 30, 30, 30, 30]
@pytest.mark.parametrize("make", [53200 OutOfMemoryError, 53300 TooManyConnectionsError, TimeoutError])
async def test_these_errors_are_held(make, reports, pauses): ...
@pytest.mark.parametrize("make", [53100 DiskFullError, 53400 ConfigurationLimitExceededError,
                                  _base.DataError, DeadlockDetectedError])
async def test_these_errors_are_lost_as_today(make, reports, pauses): ...  # lost 5, one stage=flush capture
async def test_a_spending_limit_suspension_is_held_and_reported_as_an_error(reports, pauses):
    # PostgresError.new({"C": "57P03", "M": "...", "D": "SPENDING_LIMIT_EXCEEDED ..."})
    # -> message level "error", tags include "reason": "neon_spending_limit"
async def test_a_row_data_error_on_a_retry_takes_the_split(reports, pauses): ...  # bad row 2: written [0,1,3,4]
async def test_another_error_on_a_retry_is_lost_as_today(reports, pauses): ...  # gauges cleared, lost 5
async def test_a_first_write_that_fails_after_stopping_is_handed_back(reports, pauses):
    # h._stopping = True, hand-back still open -> _handed_back == rows, lost 0, no message
async def test_a_first_write_that_fails_during_a_drain_is_written_once_by_it(reports, pauses):
    # c=1 run(); the first write blocks on a gate, drain() starts, the gate opens and the write raises
    # CannotConnectNowError -> handed back; the final flush writes it once ahead of the queued rows;
    # lost 0; no stage=hold message
async def test_a_write_after_the_hand_back_closes_is_lost_as_today(reports, pauses):
    # a subclass whose _drain_inner calls super, then _safe_flush on 3 more rows that raise CannotConnectNowError
    # (NightHold's held write and Periscope's finalize run after super this way)
    # -> lost_rows == 3, h._handed_back == [], one stage=flush capture, no stage=hold message
async def test_a_drain_during_a_hold_writes_the_batch_once_before_newer_rows(reports, pauses):
    # c=1 run(); batch [0..4] holds (pauses in "wait" mode); queue rows 5..7; drain()
    # -> h.written == [0..7]; lost 0; gauges cleared
async def test_an_outage_in_the_final_flush_is_lost_as_today(reports, pauses):  # Review Focus 1
    # drain with rows in the queue; the final flush raises CannotConnectNowError
    # -> lost_rows == n, h._handed_back == [], one stage=flush capture
async def test_write_attempted_counts_the_first_write_and_the_drain(reports, pauses): ...  # == 2 * n
async def test_the_drain_deadline_during_a_hold_counts_the_rows_lost_once(reports, pauses):
    # pauses never return; drain(deadline_s=0.05) -> deadline context lost_rows == 5;
    # after the consumer unwinds: held_rows 0, held_since None, metrics.lost_rows unchanged by the hold
async def test_the_drain_deadline_after_a_hand_back_counts_the_handed_back_rows(reports, pauses):
    # _on_tick blocks forever after the hand-back -> deadline context in_memory_batch == 5
async def test_a_handler_that_has_not_opted_in_loses_the_batch_as_today(reports, pauses): ...
```

- [ ] **Step 2:** Run `pytest tests/test_flush_hold.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement in `db.py` and `base.py`** per spec Part 3.1–3.3, 3.5 and 3.6:
  - **`db.is_outage_db_error`** (spec Part 3.2): true when `is_transient_db_error(exc)` and `exc` is not a
    `ValueError` or `TypeError`, or when `exc` is an `asyncpg.exceptions.PostgresError` whose `sqlstate` is in
    `_OUTAGE_SQLSTATES`. Its docstring names what never starts a hold (53100, 53400, 57014, row data) and why, from
    Part 3.2, and says the boot check uses a wider rule of its own (spec Part 1.7).
  - **`_takes_hold(exc)`:** true when `hold_on_outage`, `not self._hand_back_closed` and `is_outage_db_error(exc)`.
    The flag keeps every write after the drain's prepend on today's path: the base final flush (Review Focus 1)
    and any write a subclass makes after `super()._drain_inner()` returns. Nothing would collect a hand-back made
    then. Don't key this on `_drain_stage`: subclasses set their own stages (NightHold sets `"held_write"`).
  - **`_safe_flush`:** after the cancel check, try `_takes_hold` first (record the flush, note `hold_after`), then
    `_may_split`, then the lost path through `_report_lost`. Below the `except`, beside the split, call
    `await self._hold_batch(rows, hold_after)`. `write_attempted` stays counted once, at the first write.
  - **`_hold_batch`.** The order is load-bearing, so its skeleton is fixed here:

```python
async def _hold_batch(self, rows, exc):
    if self._stopping:
        self._hand_back(rows)
        return
    hold_id = self._start_hold(rows, exc)  # gauges; the stage=hold capture when no hold was active
    failure: Exception | None = None
    retry = 0
    started = time.monotonic()
    try:
        while True:
            await pause_or_stop(self._stop_requested, HOLD_BACKOFF_S[min(retry, len(HOLD_BACKOFF_S) - 1)])
            if self._stopping:
                self._hand_back(rows)  # no await between this and the return
                return
            attempt_started = time.monotonic()
            try:
                with single_attempt():
                    inserted = await self._flush(rows)
            except Exception as err:
                if (task := asyncio.current_task()) is not None and task.cancelling():
                    raise
                attempt_s = time.monotonic() - attempt_started
                if not is_outage_db_error(err):
                    failure = err  # recorded below: once by the split, or once before the loss
                    break
                self._record_flush(len(rows), attempt_s)
                state.handler(self.name).held_retries += 1  # + rate_limited_log warning, key=self.name
                retry += 1
                continue
            self._record_flush(len(rows), time.monotonic() - attempt_started)
            state.handler(self.name).write_count += inserted if isinstance(inserted, int) else len(rows)
            # log.info("flush hold recovered", channel, batch_size, held_s, retries)
            return
    finally:
        self._end_hold(hold_id)
    # Outside the except and the finally, so a split's errors don't chain to this one. The split's one
    # flush record covers this attempt and its sub-calls, as _safe_flush's does for a first write.
    if self._may_split(rows, failure):
        await self._flush_split(rows, failure, attempt_started)
    else:
        self._record_flush(len(rows), attempt_s)
        self._report_lost(rows, failure)
```

- **Gauges** (`_start_hold` / `_end_hold`): `held_rows` is the sum over `_active_holds`. `held_since` is
  `min(start).isoformat()`, or None when empty. The start is `datetime.now(UTC)`, from
  `from datetime import UTC, datetime`.
- **Report:** when `_active_holds` was empty:

  ```python
  capture_message(
      "uw-stream flush held: database unavailable",
      level="warning",
      tags={"component": "handler", "channel": self.name, "stage": "hold"},
      context={"err_type": type(exc).__name__, "sqlstate": getattr(exc, "sqlstate", None), "batch_size": len(rows)},
  )
  ```

  When `exc.sqlstate == "57P03"` and `"SPENDING_LIMIT_EXCEEDED"` is in `str(exc)` or in `exc.detail or ""` (None on
  an error built in code, such as the tests' `CannotConnectNowError("57P03")`), use level
  `error`, add `"reason": "neon_spending_limit"` to the tags, and use the message
  `uw-stream flush held: Neon spending limit reached`.

- **`_hand_back`:** `self._handed_back.extend(rows)`.
- **`_drain_inner`:** set `self._stop_requested.set()` beside `self._stopping = True` in step 1. Right after step
  2a's loop and the `"final_flush"` stage, do `self._batch[:0] = self._handed_back`, `self._handed_back = []` and
  `self._hand_back_closed = True`, with no `await` between (Part 3.5). No hold can be running then: step 2a has
  waited out every flush task, and at concurrency 1 the consumer has already returned.
- **`drain()`'s deadline handler:** `in_memory` adds `len(self._handed_back)`.
- **Docstrings:** the module docstring lists `hold_on_outage` with the other opt-ins. `_safe_flush` describes the
  hold. In `state.py`, `held_*` now cover both night holds and outage holds, and `write_attempted` counts first
  attempts and drain attempts, not distinct rows (Part 3.3).
- [ ] **Step 4:** Run the five handler suites:
      `pytest tests/test_flush_hold.py tests/test_flush_isolation.py tests/test_handler_concurrent_flush.py tests/test_handlers.py tests/test_night_hold.py tests/test_db_bulk.py -q`.
      Expected: PASS (no handler has opted in, so the existing suites are unchanged). Then the uw-stream checks (Global Constraints).
- [ ] **Step 5:** Commit: `feat(uw-stream): Hold a failed batch through a Neon outage in opted-in handlers`.

### Task 9: The hold with two writers and through a split

**Files:**

- Modify: `uw-stream/src/handlers/base.py` (`_flush_batch`, `_flush_split`)
- Test: `uw-stream/tests/test_flush_hold.py`, `uw-stream/tests/test_handler_concurrent_flush.py` (one test's
  expectations, below)

**Interfaces:**

- Consumes: `_hold_batch`, `_hand_back`, `_report_lost` (Task 8).

- [ ] **Step 1: Write the failing tests** (a `_Held2` with `flush_concurrency = 2`):

```python
async def test_one_writer_holds_while_the_other_writes(reports, pauses): ...   # batch B written during A's hold
async def test_two_holds_keep_the_older_start_until_both_end(reports, pauses):
    # datetime stub: t0 for A, t1 for B -> held_since == t0.isoformat() while both; after A ends -> t1; after B -> None
async def test_when_both_writers_hold_the_consumer_waits_and_the_queue_drops_oldest(reports, pauses): ...
    # queue_size 3, policy drop_oldest -> drop_count > 0, no third _flush call while both hold
async def test_a_drain_while_both_hold_starts_no_new_flush_task(reports, pauses):
    # A and B hold (pauses "wait"), consumer waits on a slot with batch C; drain()
    # -> no _flush call for C before the final flush; written order: A, B (hand-back order), then C; lost 0
async def test_an_outage_that_stops_a_split_holds_the_unresolved_rows(reports, pauses):
    # rows 0..7, row 3 bad (row-data error); the sub-call on [4..7] raises CannotConnectNowError, later "ok"
    # -> written {0,1,2,4,5,6,7} with [4..7] written once by the hold; lost_rows == 1; one stage=hold message;
    #    the split's capture reports lost_rows 1
async def test_an_outage_on_the_first_sub_call_holds_every_row(reports, pauses):
    # rows 0..7: the first write raises a row-data error, the first sub-call raises CannotConnectNowError,
    # the hold's retry is "ok" -> nothing dropped, so every row is taken: written [0..7] once; lost_rows 0;
    # no stage=flush capture; no "flush split recovered" line; one stage=hold message; "flush hold recovered"
async def test_a_shutdown_that_stops_a_split_hands_the_rest_back(reports, pauses):
    # the split stops on _stopping with nothing dropped -> lost_rows 0; no stage=flush capture;
    # no "flush split recovered" line; the drain writes the handed-back rows once
async def test_two_hand_backs_leave_a_flat_list_of_rows(reports, pauses):
    # assert h._handed_back == [(0,), (1,), (2,), (3,)] and all(isinstance(r, tuple) for r in h._handed_back)
async def test_the_drain_deadline_counts_a_hand_back_and_a_hung_retry_once_each(reports, pauses):
    # A (3 rows) handed back; B (4 rows) in a retry whose _flush never returns; drain(deadline_s=0.05)
    # -> the deadline context counts 7 rows: A through len(_handed_back), B through its flush task
```

- [ ] **Step 2:** Run `pytest tests/test_flush_hold.py -q`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** per spec Part 3.3 ("An outage interrupts a split") and 3.4:
  - **`_flush_batch`**, above concurrency 1: after `await self._flush_slots.acquire()`, if `self._stopping`, release
    the slot and return with the rows still in `self._batch`.
  - **`_flush_split`.** Today it returns early on `lost == 0`, before the report; with taken rows that early return
    would drop them, and with nothing dropped the report's `outcome.unresolved[0]` sample would raise `IndexError`.
    Restructure it in this order:
    1. **Take.** `taken = outcome.unresolved` when `hold_on_outage`, `not self._hand_back_closed`, rows are
       unresolved, and the stop is `"shutdown"` or an `"error"` whose `stop_error` passes `is_outage_db_error`.
       Otherwise `taken = []`.
    2. **Count.** `lost = len(outcome.dropped) + len(outcome.unresolved) - len(taken)`. Add `outcome.written` to
       `write_count` and `lost` to `lost_rows`; record the flush and start the cooldown as today (an error or
       shutdown stop never starts it, so a take never meets a cooldown).
    3. **Report** only when `lost > 0`, as today, with `lost_rows` = `lost`. The sample stays `dropped[0]`, else
       `unresolved[0]`; when rows were taken, `lost > 0` means some row was dropped, so `dropped[0]` exists.
    4. **Recovered line:** `flush split recovered` only when `lost == 0` and `taken` is empty.
    5. **Hand over last:** a `"shutdown"` stop calls `self._hand_back(taken)`; an `"error"` stop calls
       `await self._hold_batch(taken, outcome.stop_error)`. Last, so the split's counts and report are in before a
       hold that may run for minutes.

    `_hold_batch` and `_flush_split` can call each other again (a held retry fails on row data, its split meets an
    outage). Each round needs Neon to answer one call and refuse the next, so the depth stays small; no guard.

  - **The `_flush_batch` stop check changes `option_trades`' shutdown**, opted in or not (spec Part 3.4 is
    unconditional; `option_trades` is the only handler above concurrency 1). Today a batch waiting for a writer when
    the drain starts gets a flush task of its own with the default 3 attempts. Now it stays in `_batch` and goes out
    in the drain's final flush, one attempt under `single_attempt()`. Every row is still written once on a healthy
    Neon. Rewrite `test_handler_concurrent_flush.py::test_drain_waits_for_the_flushes_in_flight_then_flushes_the_rest`
    to match: after `h.release(0)` the held batch `[2]` never enters (`h.entered` stays `[0, 1]`; wait for `run` to
    finish in place of `entered == [0, 1, 2]`), and the comment says flush 1 is in flight. After `release_all()`:
    `flushed == 2`, `h.entered == [0, 1, 2]` (the final flush writes `[2, 3]` as one call), `sorted(h.written) ==
[0, 1, 2, 3]`, metrics `(4, 4, 0)` unchanged. Name this change in the commit body.
- [ ] **Step 4:** Run the five suites from Task 8 Step 4. Expected: PASS. Then the uw-stream checks (Global Constraints).
- [ ] **Step 5:** Commit: `feat(uw-stream): Keep held rows safe with two writers and through a split`.
- [ ] **Step 6: Land Phase 3** as in Task 5 Step 8. Nothing holds yet, so `/metrics` must show `held_rows` 0 on every
      handler but the two futures ones at night.

---

## Phase 4: the handlers that opt in (spec Part 4)

### Task 10: Opt the replay-safe handlers in

**Precondition:** Task 1 passed.

**Files:**

- Modify: `uw-stream/src/handlers/option_trades.py`, `interval_ba.py`, `flow_alerts.py`, `off_lit_trades.py`,
  `net_flow.py`, `gex_strike_expiry.py` (one class attribute each), `uw-stream/README.md`
- Create: `uw-stream/tests/handler_scan.py`. Move `_handler_classes` and `_registered_handler_names` there from
  `tests/test_flush_isolation.py`, as `handler_classes()` and `registered_handler_names()`, and import them in both
  test files.
- Test: `uw-stream/tests/test_flush_hold.py`, `uw-stream/tests/test_flush_isolation.py` (the import only)

**Interfaces:**

- Consumes: `Handler.hold_on_outage` (Task 8).

- [ ] **Step 1: Write the failing tests** in `test_flush_hold.py`:

```python
_HOLD_TABLE: dict[str, tuple[bool, str]] = {
    "handlers.option_trades.OptionTradesHandler": (True, "sorted DO NOTHING insert; sorted() leaves rows alone"),
    "handlers.flow_alerts.FlowAlertsHandler": (True, "DO NOTHING insert; last_written_at moves on success"),
    "handlers.off_lit_trades.OffLitTradesHandler": (True, "DO NOTHING insert"),
    "handlers.net_flow.NetFlowHandler": (True, "DO NOTHING insert; flushed_through moves on success"),
    "handlers.gex_strike_expiry.GexStrikeExpiryHandler": (True, "dedupe into a new list, then an upsert"),
    "handlers.interval_ba.IntervalBAHandler": (False, "owner decision 2: live detection must keep real time"),
    "handlers.interval_ba.SPYIntervalBAHandler": (False, "as IntervalBAHandler"),
    "handlers.interval_ba.SPXWIntervalBAHandler": (False, "as IntervalBAHandler"),
    "handlers.interval_ba.QQQIntervalBAHandler": (False, "as IntervalBAHandler"),
    "handlers.periscope.PeriscopeHandler": (False, "folds frames into snapshots; gets refusal_retry"),
    "handlers.futures_trades.FuturesTradesHandler": (False, "ingests prints into bars; gets refusal_retry"),
    "handlers.futures_blocks.FuturesBlocksHandler": (False, "night hold, own repair cron; gets refusal_retry"),
}

def test_every_handler_has_a_row_in_the_hold_table(): ...  # same shape as the isolate_bad_rows table test
def test_each_handler_holds_as_its_row_says(): ...         # cls.hold_on_outage is the row's bool
def test_interval_ba_sets_its_own_false():
    assert "hold_on_outage" in IntervalBAHandler.__dict__ and IntervalBAHandler.hold_on_outage is False
async def test_every_opted_in_flush_leaves_its_rows_unchanged(monkeypatch):  # Review Focus 2
    # for each True row: build the handler, patch its db write to record rows, transform one realistic fixture
    # payload into rows, call _flush(rows) twice -> rows == the copy taken before, and both db calls got equal rows
async def test_interval_ba_loses_a_failed_batch_and_keeps_observing(monkeypatch): ...
    # an outage on its first write -> lost_rows == batch, no stage=hold message, the next payload is transformed
```

- [ ] **Step 2:** Run `pytest tests/test_flush_hold.py tests/test_flush_isolation.py -q`. Expected: the table and
      opt-in tests FAIL.
- [ ] **Step 3:** Set `hold_on_outage = True` on the five hold-group classes. Set `hold_on_outage = False` on
      `IntervalBAHandler`, with a comment that cites owner decision 2 and the 10:02–10:06 example in the spec. Each True
      carries a one-line comment saying why a re-run is safe, matching the table.
- [ ] **Step 4: README.**
  - Under `/metrics`, the three `held_*` fields now also show an outage hold on the five handlers.
  - A short "Outage hold" paragraph beside the split's: which handlers hold, the backoff (1, 2, 4, 8, 15, 30 s), the
    `stage=hold` warning and the `neon_spending_limit` error, the hand-back at shutdown, and that the queue overflow
    (`drop_count`) is the escalation.
  - Interval B/A stays out, and why.
- [ ] **Step 5:** Run the uw-stream checks. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(uw-stream): Hold batches through a Neon outage on the replay-safe handlers`.
- [ ] **Step 7: Land Phase 4** as in Task 5 Step 8.

### Task 11: After each deploy (main session)

- [ ] **Phase 1:** the boot log shows `ws lease acquired` and `asyncpg pool ready`. `/metrics` is healthy. No
      `acquire_upstash_*` or `boot_db_unreachable` event in Sentry.
- [ ] **Phases 3–4:** `/metrics` shows `held_rows` 0 on the five handlers in steady state. On the first real Neon
      blip, expect one `stage=hold` warning and no `lost_rows` growth on those five. There is no safe way to cause an
      outage on purpose; the tests prove the paths.
- [ ] Update `docs/superpowers/specs/2026-12-20-uw-stream-lease-acquire-and-flush-hold-design.md` with an "As built"
      note per phase (commit hashes, push time in CT), with Edit.

---

## As checked

**Task 1, 2026-12-20 (Sunday, about 18:00 CT): passes.** Read with the Railway CLI and RailQL; no variable but the
two below was printed.

- `WS_QUEUE_SIZE` is 50,000 and `WS_BACKPRESSURE_POLICY` is `drop_oldest`. `WS_RECEIVE_QUEUE_SIZE` is unset, so the
  receive queue holds at most 10,000 frames.
- The boot of 2026-12-20 22:25 UTC built 11 handlers. Every queue full at once is **650,064 payloads**: 200,000 for
  `option_trades`, 50,000 each for the other nine non-Periscope handlers, and 64 for Periscope.
- At ~3–5 KB a payload (unmeasured) that is about 2.0–3.3 GB.
- The memory limit is 24 GB (`railway.memory.limit`, no override). The peak was 803 MB over the last 7 days and
  1.58 GB over 31 (2026-11-24).
- Queues plus the 31-day peak: about 3.6–5 GB, about 80% under the limit, against the 25% required. Payloads would
  have to average about 25 KB to break the margin.
