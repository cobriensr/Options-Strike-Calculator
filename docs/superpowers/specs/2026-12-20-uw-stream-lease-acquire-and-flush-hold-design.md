# uw-stream: wait out an Upstash or Neon outage at boot, and hold batches through a Neon outage

**Date:** 2026-12-20
**Status:** approved by the owner 2026-12-20, after adversarial reviews 1 and 2. Plan:
`docs/superpowers/plans/2026-12-20-uw-stream-lease-acquire-and-flush-hold.md`
**Source:** the uw-stream audit of 2026-12-20 (`docs/tmp/uw-stream-review-2026-12-20/findings.md`), findings T1 and
P1. Both were confirmed by a verifier against the source and asyncpg 0.32.0 / aiohttp 3.14.5.

## Goal

uw-stream should lose less live data, which has no replay, to outages of the two services it depends on:

- **T1.** An Upstash or Neon outage at boot must never crash-loop the daemon out of Railway's restart budget.
  - An Upstash outage longer than about 30 s still fences and closes every socket; that is kept by design (see
    "Calls made in review 1").
- **P1.** A Neon outage must never throw away a batch of a handler whose flush can safely run again, while its
  queue has room.
  - The handlers that cannot hold (Periscope, futures) get a longer retry on refused connections instead.
  - Interval B/A keeps today's behaviour (owner decision 2).

## Background: what the code does today

### T1: the lease

- `WsLease.acquire` (`uw-stream/src/ws_lease.py`) polls `SET key id NX PX ttl` until it gets the lease or
  `timeout_s` (`Settings.ws_lease_acquire_timeout_s`, 60) passes. It handles only the "held by another generation"
  result.
- Any `WsLeaseError` from `_command` escapes `acquire`, because it has no `try`. `main._run` awaits `acquire` with
  no `except`, and `main()` re-raises, so the process exits 1.
- Until 2026-12-20, `railway.toml` restarted on failure (`restartPolicyType = "ON_FAILURE"`,
  `restartPolicyMaxRetries = 10`).
- **Result:** while Upstash is down, every restart crashes within seconds of boot. A few minutes of outage could use
  up all 10 restarts, and uw-stream then stays down until a manual redeploy. That is the same end state as the
  2026-06-09 incident (memory `project_uw_stream_lease_death`).
- **Changed 2026-12-20, outside this spec's phases (owner decision 3):** Railway stops reading `railway.toml` on
  2027-01-01. The restart policy now lives in the uw-stream service's settings on Railway: on failure, 100 retries.
  The config-file path is cleared, app sleeping is off, and both `railway.toml` files were removed from the repo
  (commits `6d181b435` and `e85bd00d8`, pushed and deployed 16:24 CT). Start Phase 1 from a main that has them.
- `WsLease.run_renewal` fences after `ttl_ms // renew_ms` (3) consecutive `WsLeaseError`s: `_on_lease_lost`, then
  a graceful shutdown, then exit 1. Three faults in a row mean about 30 s with no successful renew, so the lease may
  already have lapsed and another generation may be about to take it.
  - The rule comes from the design in `uw-stream-lease-renewal-resilience-2026-06-10.md`. That spec does not record
    it as an owner decision, and the same spec set `restartPolicyMaxRetries = 10` as Railway's default rather than
    as a chosen number.
  - This spec keeps the fence. Owner decision 3 raised the restart budget it spends.
- `_command` wraps only `(TimeoutError, aiohttp.ClientError)`. So a 2xx response whose body is malformed JSON
  (`json.JSONDecodeError`), or whose JSON is not an object, escapes as something other than a `WsLeaseError`.
  `run_renewal`'s `except Exception` then fences on the **first** such body instead of tolerating it as one fault.
- `main._run` installs its SIGTERM/SIGINT handlers (`loop.add_signal_handler(sig, stop.set)`) only after `acquire`
  returns. A process waiting in `acquire` has no handler.
  - The Dockerfile starts `CMD ["python", "-m", "main"]` in exec form with no init, so Python may be PID 1. Linux
    ignores a signal with no handler sent to PID 1, so the SIGTERM may be ignored until Railway's SIGKILL at
    `drainingSeconds` (40 s). Whether Railway's runtime adds an init is unverified.
  - Today the wait in `acquire` is at most 60 s, so this hardly matters. Part 1 makes the wait unbounded during an
    Upstash outage, so Part 1 fixes it.
- The comment above `lease = None` in `main._run` lists "`lease.acquire()` _raising_ (bad token / Upstash 5xx →
  WsLeaseError)" as an exit path. Part 1 removes that path, so the comment changes with it.

### P1: database retries

- `db._with_db_retry` retries an error in `_TRANSIENT_DB_EXC` with `_DB_RETRY_MAX_ATTEMPTS = 3` and
  `_DB_RETRY_BACKOFF_S = (0.5, 1.5)`, about 2 s in all.
- When the last attempt fails, `Handler._safe_flush` (`uw-stream/src/handlers/base.py`) adds the batch to
  `lost_rows` and moves on. Nothing re-queues the rows; only `NightHoldHandler` keeps rows to retry them, and only
  at night.
- Because `Handler._take_backlog` tops a batch up to `BACKLOG_BATCH_MAX` (5,000) when the queue is backed up, one
  failed flush can lose 5,000 rows. option_trades runs two writers (`flush_concurrency = 2`), and both can fail at
  once.
- **What has already happened:**
  - On 2026-05-26 a 3–4 minute Neon out-of-memory hang dropped 31 batches. That hang showed up as `TimeoutError`s
    after `command_timeout=30`.
  - `neon-capacity-and-cron-stagger-2026-05-26.md` §4 proposed 6 attempts. `git log -G _DB_RETRY_BACKOFF_S` shows
    it was never applied.
  - More attempts alone would not have saved a hang: each timed-out attempt holds a writer for 30 s or more.
- `db.connection_retry_only()` already gives a 20 s backoff on connection errors that never retries a
  `TimeoutError`, `ValueError` or `TypeError` (`_NEVER_RETRIED_CONNECTION_ONLY`). It is used only for the night
  hold's shutdown write (`NightHoldHandler._drain_inner`). The hourly night slot write (`NightHoldHandler._on_tick`
  → `_write_held` → `_write_rows`) runs under the default policy.
- `db.init_pool()` runs before the lease is acquired. It creates the pool (`min_size=0`, so no connection yet) and
  proves Neon answers with `fetch("boot_check", "SELECT 1")` under the default policy. On failure it terminates the
  pool and re-raises, so `main()` exits 1 after about 2 s. If each attempt hangs it takes minutes: `create_pool`
  sets no connect `timeout`, so a connect can take asyncpg's default 60 s, and the query then up to
  `command_timeout` (30 s).
- Some DB calls run under a deadline of their own, so a longer retry inside them would be cut off:
  - `FuturesTradesHandler._timed` boxes every front-month lookup in `asyncio.timeout(_LOOKUP_TIMEOUT_S)`, which is
    8 s, then pauses the lookup for `_RETRY_AFTER_S`.
  - The drain runs its final flush under `single_attempt()` and a 30 s deadline.
- **What Neon sends when it is down or blocked** (Neon docs, read 2026-12-20):
  - A suspended or restarting compute refuses connections (57P03 `cannot_connect_now`, or a refused socket).
  - A spending-limit suspension also sends 57P03, with `SPENDING_LIMIT_EXCEEDED` in the error detail. It lasts
    until the owner raises the limit.
  - A branch over a size quota fails writes with "project size limit exceeded". The Neon page gives the message,
    not the code; the review traced it to 53100 (`disk_full`), unverified here. Paid Neon plans have no storage cap,
    so this applies only where a consumption limit is set.

## Owner decisions

1. **2026-12-20: approach B for P1** ("go with hold-and-retry for the insert-only handlers").
   - Handlers whose flush can safely run again **hold a failed batch and retry it until it lands**.
   - The writes of the handlers that cannot hold get a longer retry when Neon refuses connections.
2. **2026-12-20: the Interval B/A handlers (SPY, SPXW, QQQ) stay out of the hold** (option (a) of the former open
   question 1). Their live detection keeps real time. Trades in a failed batch stay lost until the Full Tape reload
   script is run by hand.
3. **2026-12-20: raise the restart limit** (option (A) of the former open question 2). It is set on the Railway
   service: on failure, 100 retries. This was done on 2026-12-20, before any phase ships; see Background.

Kept from earlier work, not an owner decision: the lease renewal still fences after a full TTL of consecutive
faults (see Background). This spec does not change what happens to open sockets during an Upstash outage.

## Approaches considered (P1)

- **A. A longer retry on refusals only.** Small and all in `db.py`, and it covers a Neon restart (57P03, refused
  connections). A hang like the one on 05-26 still drops batches.
- **B. Hold-and-retry for the handlers whose flush can safely run twice, plus A for the writes of the handlers that
  cannot hold. CHOSEN.** It covers refusals and hangs on the tables with no replay. Data is lost only if the
  handler's queue itself overflows; that overflow is counted, and it is reported to Sentry every minute.
- **C. Hold-and-retry for every handler.** Rejected. Periscope's `_flush` folds frames into snapshot state, and
  futures_trades' `_flush` ingests prints into bars. Running either again would count twice, and making them safe
  to re-run is a rewrite.

Review 1 narrowed A. The first draft changed `_with_db_retry`'s default for every caller. That would have pushed the
front-month lookups past their 8 s `_timed` box and slowed the rollups for no gain. A is now an explicit context
used only around the three writes named in Part 2.

## Design

### Part 1: the boot waits out Upstash and Neon errors (T1)

Files: `uw-stream/src/ws_lease.py`, `uw-stream/src/main.py`, `uw-stream/src/db.py` (`init_pool`, step 7).

1. **A poll that raises `WsLeaseError` is not fatal.** `acquire` logs it and keeps polling.
   - Error polls back off from `_ACQUIRE_POLL_INITIAL_S` (0.5 s) to a new `_ACQUIRE_ERROR_POLL_MAX_S = 5.0`.
   - A "held" result keeps today's ceiling, `_ACQUIRE_POLL_MAX_S` (2.0).
2. **`timeout_s` counts only time the lease was held by someone else.**
   - The deadline starts at the first poll that returns "held", and errors after that do not reset it.
   - A poll that returns "held" after the deadline makes `acquire` return False, exactly as today, so
     `main._run` still exits 1 when a wedged peer keeps the lease.
   - While every poll errors, `acquire` has no deadline. It waits until Upstash answers or a stop signal arrives
     (step 6).
   - This is safe because no socket is open yet. Waiting in-process keeps Railway's restart budget for real
     crashes.
   - An HTTP 401 or 403 (a bad or revoked token) is waited on like any other error, because a token fixed in the
     Railway variables takes effect only through a redeploy, which sends SIGTERM anyway. It is reported
     differently (step 3).
3. **Reporting while it waits.**
   - One Sentry `capture_message` (level `error`, tags `component=ws_lease`, `reason=acquire_upstash_error`) on the
     first error poll. A 401 or 403 uses `reason=acquire_upstash_auth` instead, so the owner can tell a token
     problem, which needs action, from an outage, which clears by itself.
   - Another one every `_ACQUIRE_ERROR_REPORT_S = 600` s while the errors persist.
   - One `log.info` when the lease is finally acquired after errors, with how long it waited and how many polls
     erred.
   - Per-poll warnings go through `rate_limited_log`, so a long outage writes about one line a minute.
4. **`_command` normalizes a bad body to `WsLeaseError`.**
   - Any `ValueError` raised while reading the body is normalized: `json.JSONDecodeError` from `resp.json()` on a
     2xx, and `UnicodeDecodeError` from `resp.text()` on the ≥ 400 path. aiohttp 3.14.5's `text()` decodes strictly,
     so a non-UTF-8 error body raises. The error path may read it with `errors="replace"` instead.
   - So is a decoded payload that is not a `dict`.
   - `run_renewal` then tolerates such a body as one fault toward its 3, rather than fencing on the first.
   - `aiohttp.ContentTypeError` is already an `aiohttp.ClientError`, so it is already normalized.
5. **After a fence**, the restarted process now waits in `acquire` until Upstash answers. The old key has expired
   after its 30 s TTL, so the first good poll gets the lease. A steady Upstash outage of any length costs **one**
   restart, not ten.
   - An Upstash that fails on and off can still fence again and again. At a 50% failure rate, three failures in a
     row come about once every eight renewal windows, so 30 minutes can bring about a dozen fences. With the
     restart limit raised to 100 (owner decision 3), that is several hours of flapping before Railway gives up.
     Whether Railway's count ever resets is not stated in its docs.
6. **A stop signal ends the wait cleanly** (`main.py`).
   - `main._run` creates `stop` and installs the SIGTERM/SIGINT handlers **at its top**, before `init_pool()` and
     `acquire`, not after `acquire`. `lease_lost` moves up with them, since the renewal's `on_lost` callback sets
     both.
   - `acquire` takes the `stop` event and does its poll sleeps as a wait on it, so a signal wakes it at once.
   - When `stop` is set during the wait, `acquire` returns False. `main._run` checks `stop` before treating False as
     a timeout. With `stop` set, it exits 0, without the `lease_acquire_timeout` Sentry event, with no socket opened
     and no lease to release.
   - With the handler installed, a SIGTERM to PID 1 is no longer ignored, so a deploy that supersedes a waiting
     process ends it within one poll, not at the 40 s SIGKILL.
   - The comment above `lease = None` drops the "`lease.acquire()` _raising_" exit path, which no longer exists for
     `WsLeaseError`.
7. **The boot database check waits out a Neon outage too** (`db.init_pool`, review 2).
   - Without this, a restart during a Neon outage exits 1 in `init_pool` before it ever reaches `acquire`. So does
     an outage that cuts off Upstash and Neon together, such as a DNS or egress fault. Each cycle spends a restart,
     and the 100 can run out: the 06-09 end state again.
   - `init_pool` takes the `stop` event. When the boot check fails with any error but a configuration error, it
     terminates the pool as today and tries again rather than re-raising:
     - It backs off from 0.5 s to 5 s.
     - Each attempt runs under `single_attempt()`, so the loop alone sets the pace.
     - Each attempt is raced against `stop`, so a SIGTERM during a connect that hangs ends the wait at once.
   - A configuration error is re-raised at once, as today: a wrong role or password (SQLSTATE class 28,
     `InvalidAuthorizationSpecificationError`, which includes `InvalidPasswordError`), an unknown database (3D000,
     `InvalidCatalogNameError`), or a `ValueError` or `TypeError`. A bad DSN raises asyncpg's
     `ClientConfigurationError` and a failed TLS certificate check raises `ssl.SSLCertVerificationError`; both are
     `ValueError`s. A bad `DATABASE_URL` still stops the boot, because only a redeploy fixes it.
   - Everything else waits, not only `db.is_outage_db_error`'s list (plan review 2, 2026-12-20). At boot that list
     misses real outage shapes, and each would exit 1 and spend a restart:
     - an unreachable network or host is a plain `OSError` (`ENETUNREACH`, `EHOSTUNREACH`), which
       `_TRANSIENT_DB_EXC` leaves out on purpose;
     - when every address of the host refuses, asyncio raises `OSError('Multiple exceptions: ...')`;
     - a failed compute start may come as `XX000` (unverified, as in Part 3 step 2).

     Waiting costs nothing a crash doesn't: the process does no work either way, and an error that never clears is
     still reported every 10 minutes. The hold keeps the narrow list (Part 3 step 2), because a held batch
     occupies a writer.

   - Reporting:
     - one Sentry `capture_message` at level `error` (tags `component=db`, `reason=boot_db_unreachable`) on the
       third failure in a row, and again every `_BOOT_CHECK_REPORT_S` (600 s). The third is where today's three
       attempts (`_DB_RETRY_MAX_ATTEMPTS`) give up and the boot exits, so one or two blips at boot stay as quiet
       as today. `acquire` reports its first error by the same rule: today one Upstash error at boot exits;
     - one `log.info` when the check passes after failures.
   - On `stop`, `init_pool` returns without a pool, and `main._run` exits 0 as in step 6.

### Part 2: a longer retry on refusals for the writes that cannot hold (P1-A)

Files: `uw-stream/src/db.py`, `uw-stream/src/handlers/periscope.py`, `uw-stream/src/handlers/futures_trades.py`,
`uw-stream/src/handlers/futures_blocks.py`.

1. **A new context, `db.refusal_retry()`**, a `ContextVar` like `single_attempt()` and `connection_retry_only()`.
   Inside it, `_with_db_retry` uses this policy:
   - A transient error that is **not** a `TimeoutError`, `ValueError` or `TypeError` is retried on
     `_CONNECTION_RETRY_BACKOFF_S` (0.5, 1, 2, 4, then 4 again) for as long as the total sleep stays within
     `CONNECTION_RETRY_BUDGET_S` (20 s). This is the same schedule `connection_retry_only()` uses.
   - A `TimeoutError` keeps today's default rule: at most `_DB_RETRY_MAX_ATTEMPTS` (3) attempts that ended in a
     timeout, with backoff `_DB_RETRY_BACKOFF_S`.
   - A `ValueError` or `TypeError` that is transient by class (for example asyncpg's `_base.DataError`, which is
     an `InterfaceError`) is raised at once, as in `connection_retry_only()`. No retry fixes a bad value.
   - When refusals and timeouts both occur in one call, the call gives up at whichever limit it reaches first.
2. **Precedence.** `single_attempt()` (the drain) wins over `refusal_retry()`, so the drain stays at one attempt.
   `connection_retry_only()` (the night hold) also wins over it, keeping its rule exactly. Outside all three, the
   default policy is unchanged.
3. **Where it is used**, and nowhere else:
   - around the `db.upsert_periscope_snapshot` call in `PeriscopeHandler._write`;
   - around the body of `FuturesTradesHandler._write_rows` (`db.bulk_insert_ignore_conflict`);
   - around the body of `FuturesBlocksHandler._write_rows` (`db.bulk_upsert_if_newer`).

   These three handlers cannot hold a batch (Part 4), so a longer retry is all they get.

4. **Left on today's policy, on purpose:**
   - the front-month lookups, because of their 8 s `_timed` box;
   - the rollups in `rollups.py`, which can wait for their next run (the boot check waits on its own, Part 1
     step 7);
   - the first write of every handler in the hold group, which holds instead (Part 3).
5. **What it costs.**
   - On a Neon restart, Periscope's write can now stall its fold for up to about 20 s instead of about 2 s. Its
     queue holds `PERISCOPE_QUEUE_SIZE` (64) frames, and a snapshot is about 17 frames a minute (seen 2026-12-08),
     so the queue covers the stall.
   - Periscope's stall during a hang is S1, which is out of scope here.
   - The futures `_write_rows` also serves the hourly night slot (`NightHoldHandler._on_tick` → `_write_held`),
     which today runs under the default policy. That write gets `refusal_retry()` too, on purpose. A compute waking
     from suspend may refuse for a few seconds, and otherwise the slot waits 60 s for its next try. The stall runs
     on the consumer task at night, when futures volume is low.
   - The night hold's shutdown write (`NightHoldHandler._drain_inner`) keeps `connection_retry_only()`, which wins.

### Part 3: hold-and-retry in `Handler` (P1-B mechanism)

Files: `uw-stream/src/handlers/base.py`, `uw-stream/src/state.py` (docstring), `uw-stream/src/db.py`
(`is_outage_db_error`, step 2). It ships with the hold, its first user; the boot check uses a wider rule of its
own (Part 1 step 7).

1. **Opt-in.** A new class attribute, `hold_on_outage: bool = False`, on `Handler`.
   - A subclass sets it True only when its `_flush` can run again on the same rows and leave the same end state.
     This is the same opt-in style as `isolate_bad_rows` and `flush_concurrency`.
2. **Which errors start a hold.** A new `db.is_outage_db_error(exc)`. It is true when either of these holds:
   - `db.is_transient_db_error(exc)` is true and `exc` is not a `ValueError` or `TypeError`. The exclusion mirrors
     `_NEVER_RETRIED_CONNECTION_ONLY`. asyncpg's `_base.DataError` is both an `InterfaceError` (transient by class)
     and a `ValueError` (a bad value), and a bad value would otherwise be held forever.
   - `exc` is an asyncpg `PostgresError` whose SQLSTATE is in a new explicit tuple,
     `_OUTAGE_SQLSTATES = ("53200", "53300")` (out of memory, too many connections). It is not the whole 53 class:
     - 53100 (`disk_full`, which the review traced to Neon's size quota) clears only when the owner acts;
     - 53400 (`configuration_limit_exceeded`) never clears by waiting.

   **Errors that never start a hold:**
   - Row-data errors (`is_row_data_error`) never start a hold.
   - 57014 (`query_canceled`) does not start a hold either. No server-side `statement_timeout` is known to be set
     for uw-stream's role (unverified). asyncpg's `command_timeout` (30 s) fires first and raises a `TimeoutError`,
     which is transient, so a statement that is merely too slow **is** held.
     - That is accepted. A 5,000-row multi-row insert normally finishes in a few seconds, so one that times out
       every time means Neon is not serving writes, which is an outage.
     - The queue overflow alarm escalates it.
   - A spending-limit suspension arrives as 57P03, which is transient, so it **is** held until the owner raises
     the limit. Holding loses nothing that would not be lost anyway, and the hold's report names the cause (step 6).
   - **Known gap, unverified:** if Neon's proxy reports a failed compute start as a generic `XX000`
     (`InternalServerError`), it is not transient and is not held. It is lost as today.

3. **Flow inside `_safe_flush`.** The first write of a batch runs as today, under the default policy (Part 2 does
   not apply to the hold group). A failure is **taken by the hold** rather than counted lost when all of these are
   true:
   - the write raises while the task is not being cancelled;
   - `hold_on_outage` is set;
   - `is_outage_db_error(exc)` is true.

   If `_stopping` is already set (a drain has begun), the batch is handed back at once, as described below, so the
   drain's final flush writes it. Otherwise it is held.

   While a batch is held:
   - **Gauges.** `held_rows` goes up by the batch size. `held_since` is the start time of the **oldest** active
     hold. At concurrency 2, two holds can overlap, so each hold keeps its own start time (for example in a dict
     keyed by the batch's `id()`), and `held_since` is the minimum, or None when no hold is active.
     - These are the existing `HandlerMetrics` gauges, today used only by `NightHoldHandler`, which never opts in.
     - Their docstring changes to say they cover both.
   - **Wait.** Wait `HOLD_BACKOFF_S[min(n, len - 1)]` before retry n, where `HOLD_BACKOFF_S = (1, 2, 4, 8, 15, 30)`
     and 30 s repeats. The wait is on a new `self._stop_requested: asyncio.Event`, which `_drain_inner` sets in step
     1 next to `_stopping = True`, so a drain wakes it at once. A hold that continues a chain (its retry failed on row
     data, and the split that followed met the outage again) starts at the step after its last wait, not at retry 0,
     so the chain keeps its pace.
   - **Retry.** Each retry calls `self._flush(rows)` inside `db.single_attempt()`, so the hold loop alone sets the
     pace. One attempt can take a connect timeout (asyncpg's default 60 s; `create_pool` sets none) plus one
     `command_timeout`.
     - `held_retries` goes up after each failed retry.
     - Each attempt is recorded through `_record_flush` like a first attempt, so `flushes` and `flush_seconds` stay
       honest.
     - The hold's retries do not add to `write_attempted`. A batch handed back is counted again by the drain's
       final flush, which is a new attempt. `write_attempted` counts first attempts and drain attempts, not
       distinct rows; its docstring says so.
   - **Success.** Count `write_count` and clear this hold from the gauges. Log once with the hold's length and its
     retry count.
   - **A retry fails with an error that is not an outage.** Leave the hold and take today's path for that error:
     split it if `_may_split`, otherwise add the batch to `lost_rows` and report it.
   - **An outage interrupts a split.** `_isolate_bad_rows` stops on an error that is not row data
     (`SplitOutcome.stop_reason == "error"`, with `stop_error`), or on `_stopping` (`stop_reason == "shutdown"`). It
     returns the rows it never wrote as `unresolved`, and today `_flush_split` counts them lost.
     - For a handler with `hold_on_outage`, the unresolved rows are taken by the hold, by the same rule as a failed
       first write, when `stop_error` is an outage error: held, or handed back if `_stopping` is set. On a
       `shutdown` stop they are handed back.
     - The rows the split dropped for bad data stay lost and reported, as today.
   - **`_stopping` is set**, whether checked after the wait or before a retry. Hand the batch back: extend a new
     `self._handed_back: list[tuple]` with its rows (`extend`, not `append`, so the list stays a flat list of
     rows), clear this hold from the gauges, and return.
     - The extend and the return must not be separated by an `await`. A flush task's rows then move from
       `_flush_tasks` to `_handed_back` atomically, and the drain's deadline accounting never counts them twice
       or misses them.
     - At concurrency 1, `_flush_batch` sets `self._batch = []` right after `_safe_flush` returns, with no `await`
       between, so the rows likewise move from `_batch` to `_handed_back` in one step.
   - **Cancelled mid-hold** (the drain deadline). Clear this hold from the gauges in a `finally` and re-raise. The
     drain's existing deadline accounting counts the rows: as part of `_batch` at concurrency 1, or of the task's
     batch above 1.

4. **No new flush task starts after a stop** (`_flush_batch`, concurrency above 1).
   - Today `_flush_batch` awaits `_flush_slots.acquire()` and then starts a task without checking `_stopping`.
   - With holds, both writers can be holding when a drain begins. The first to hand back frees a slot, and the
     waiting consumer would then start a task for its next batch. That task's first write could spend all of the
     drain's 30 s in a connect or a query timing out on a Neon that is down, before being handed back.
   - The fix: after the slot is acquired, if `_stopping` is set, release the slot and return with the rows still in
     `self._batch`. `run()` then sees `_stopping` and exits, and the drain flushes `_batch`.
5. **The drain writes handed-back rows first.**
   - In `_drain_inner`, right after step 2a (every flush task has finished) and before step 3 reads the queue,
     prepend the handed-back rows to the batch and clear the list: `self._batch[:0] = self._handed_back` and
     `self._handed_back = []`, with no `await` between them.
   - The final flush then writes them under `single_attempt()`: each hand-back as a slice of its own, in the order they were handed back, then the rest in `BACKLOG_BATCH_MAX` slices as today. A hand-back can hold the bad row that started a split, and once the drain has begun a slice that fails on row data is lost whole (`_may_split` is False), so a shared slice would lose newer good rows that today's code writes (Phase 3 review, 2026-12-21).
   - The order matters for `gex_strike_expiry`, whose in-batch dedupe keeps the last row for a key. Handed-back
     rows are always older than the rows built after them.
   - The deadline handler in `drain()` adds `len(self._handed_back)` to its in-memory count. Rows handed back before
     the prepend are counted there; after it they are in `_batch`, which is cleared at the same moment.
6. **Reporting.**
   - One Sentry `capture_message` at level `warning` (tags `component=handler`, `channel`, `stage=hold`) when a
     handler's `held_rows` goes from 0 to more than 0. It carries the exception class and SQLSTATE. Nothing more
     until it returns to 0 and a new hold starts, except the spending-limit report below. A hold that continues a
     chain sends no start message either, though `held_rows` returned to 0 while the split ran.
   - When the error is 57P03 with `SPENDING_LIMIT_EXCEEDED` in its detail or its message, that capture is level
     `error` with `reason=neon_spending_limit`, because only the owner can end it. Neon's docs say "error detail";
     checking both costs nothing. `exc.detail` is None on an error built in code rather than read off the wire,
     so read it as `exc.detail or ""`. One module-level helper (`_is_spending_limit`) holds the test, for both
     reports below.
   - **A hold that starts on another error still sends that report (owner decision, 2026-12-21).** Sentry rule
     6550371 emails the owner only on `reason=neon_spending_limit`, and only the owner can end a suspension, so a
     hold that starts on a timeout and later meets the limit would otherwise email nobody. A `_hold_batch` call
     sends at most one spending-limit report: on the first retry whose error is a spending-limit 57P03, unless the
     message `_start_hold` sent for the same call was already that one (`_start_hold` says so in its return). A
     chain round (`report=False`) sends no start message, so its own first such retry sends it. Same message,
     level, tags and context as the start's. Two holds that overlap (option_trades) may each send it: the rule
     throttles to 30 minutes and they group as one issue, so no handler-level state is kept to dedupe them. Every
     other retry still sends nothing.
   - A hold sends no per-attempt `flush failed` capture. Per-retry log lines go through `rate_limited_log`.
   - A queue that overflows during a hold already reports through `drop_reporter` (`drop_count`, every 60 s). That
     overflow is the escalation.
7. **What a hold costs.**
   - At concurrency 1 the consumer waits inside `_flush_batch`, so it neither drains the queue nor runs
     `_safe_tick` and `_transform`. No handler in the hold group overrides `_on_tick`; only `NightHoldHandler` and
     `PeriscopeHandler` do. A handler whose `_transform` must run in real time cannot opt in (see Interval B/A in
     Part 4).
   - At concurrency 2 (option_trades), one holding task leaves the other writer free. When both hold, the consumer
     waits for a slot with its next batch built.
   - **Memory.**
     - Held rows are at most `flush_concurrency` batches of up to `BACKLOG_BATCH_MAX` rows each, plus, at
       concurrency 2, the consumer's waiting batch. That is up to 15,000 rows for option_trades.
     - The queues are the bigger term. Their size comes from `WS_QUEUE_SIZE`, 50,000 in production (read
       2026-12-20). The shared option-trade handler's queue holds 200,000.
     - Every queue full at once is **650,064 payloads**, from the "handler built" boot lines of 2026-12-20: 200,000
       for `option_trades`, 50,000 each for nine more handlers (the three Interval B/A handlers, flow-alerts,
       off_lit_trades, net_flow, gex_strike_expiry, futures_trades and futures_blocks) and 64 for Periscope. Review
       1's estimate of about 550,000 counted two handlers too few. At about 3–5 KB a payload (the review's estimate,
       unmeasured), that is about 2.0–3.3 GB. The receive queue adds at most 10,000 raw frames
       (`WS_RECEIVE_QUEUE_SIZE` is unset).
     - The same ceiling is reachable today: during a hang, each writer sits in `command_timeout` for up to 90 s
       (3 × 30 s) and the queues fill behind it. A hold makes the ceiling reachable during a refusal-type outage
       too.
     - The plan's first task reads the service's memory limit and peak from Railway's metrics page, and the
       production `WS_QUEUE_SIZE`. If every queue full at once would not fit in the limit, it stops for the owner
       before Phase 4 ships. Phase 3 opts no handler in, so nothing holds until Phase 4.
     - uw-stream has no memory override on Railway (its service settings, read 2026-12-20), so it runs at the
       plan's default ceiling.
     - **Checked 2026-12-20 (plan Task 1): passes.**
       - The memory limit is 24 GB (`railway.memory.limit`).
       - The peak is 803 MB over the last 7 days and 1.58 GB over the last 31 (11-24).
       - Full queues, held rows, the receive queue and that peak come to about 3.6–5 GB, about 80% under the limit.
         Payloads would have to average about 25 KB before the plan's 25% margin ran out.

### Part 4: the handlers that opt in (P1-B)

| Handler                                                                 | Its `_flush`                                                                                                                                         | Can run again?                                                                                                                                                            |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OptionTradesHandler`                                                   | sorts rows, `bulk_insert_ignore_conflict`                                                                                                            | yes                                                                                                                                                                       |
| `IntervalBAHandler` (SPY/SPXW/QQQ; inherits from `OptionTradesHandler`) | ticks through `super()._flush`; on failure puts its staged alerts back (`_requeue_alerts`) and re-raises; alerts written only after the ticks commit | the write can, but its live detection cannot wait. **Stays out** (owner decision 2), by setting `hold_on_outage = False` on the class, which overrides the inherited True |
| `FlowAlertsHandler`                                                     | `bulk_insert_ignore_conflict`, sets `last_written_at`                                                                                                | yes                                                                                                                                                                       |
| `OffLitTradesHandler`                                                   | `bulk_insert_ignore_conflict`                                                                                                                        | yes                                                                                                                                                                       |
| `NetFlowHandler`                                                        | `bulk_insert_ignore_conflict`; `flushed_through` moves only on success                                                                               | yes                                                                                                                                                                       |
| `GexStrikeExpiryHandler`                                                | in-batch dedupe, then an upsert that replaces the row (concurrency 1, so a newer batch can never land first)                                         | yes. It is an upsert, not insert-only, but a re-run leaves the same rows, which is what the owner's "insert-only" meant                                                   |
| `PeriscopeHandler`                                                      | folds frames into snapshot state                                                                                                                     | **no**, stays out (gets Part 2)                                                                                                                                           |
| `FuturesTradesHandler`                                                  | ingests prints into bars                                                                                                                             | **no**, stays out (gets Part 2)                                                                                                                                           |
| `FuturesBlocksHandler`                                                  | upsert if newer by day, held at night                                                                                                                | could, but stays out (gets Part 2). It is low volume and has its own REST repair cron, `repair-futures-blocks`                                                            |

**Why Interval B/A is different.** These handlers write every SPY, SPXW and QQQ trade (`channel_registry` routes
those three channels to them alone), and they also run Interval B/A detection on each trade as it is read:
`_transform` calls `_observe`, which stamps a detection with `fired_at = datetime.now(UTC)` and judges confluence
over a 90 s window. They run at `flush_concurrency = 1`, so a hold stops `_transform` as well as the write.

- **Example.** Neon is down from 10:02 to 10:06 CT, and the handler holds.
  - Nothing is detected for four minutes.
  - At 10:06 it reads four minutes of queued trades in a few seconds and stamps each detection 10:06.
  - Signals that were minutes apart now fall inside one 90 s window, so it can push a confluence alert that never
    happened, four minutes late.
  - If the queue overflowed meanwhile, the dropped trades are never observed at all.
- **Without a hold** (today's behaviour), detection keeps real time. The trades in a failed batch are lost from
  `ws_option_trades`. Nothing repairs them automatically: only the manual
  `scripts/reload-ws-option-trades-from-fulltape.py` does, from the next day's Full Tape. Nightly does not write
  `ws_option_trades`.

Files: `option_trades.py` (one attribute), `interval_ba.py` (one attribute that keeps it out),
`flow_alerts.py`, `off_lit_trades.py`, `net_flow.py`, `gex_strike_expiry.py`, and `uw-stream/README.md`.

## Phases

Each phase can ship on its own, and each goes through the project gate and a full-tier code review. All four touch
`uw-stream/` only, so each push redeploys uw-stream.

| Phase | Content                                         | Files                                                                                                                                                                          |
| ----- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1     | Part 1 (lease and boot check)                   | `src/ws_lease.py`, `src/main.py`, `src/db.py` (`init_pool`), `src/bounded.py`, `tests/test_ws_lease.py`, `tests/test_main.py`, `tests/test_db.py`, `README.md` (lease section) |
| 2     | Part 2 (refusal retry)                          | `src/db.py`, `tests/test_db.py`, `src/handlers/periscope.py`, `src/handlers/futures_trades.py`, `src/handlers/futures_blocks.py`, their tests, `README.md` (retry section)     |
| 3     | Part 3 (hold mechanism, no handler opts in yet) | `src/handlers/base.py`, `src/state.py`, `src/db.py` (`is_outage_db_error`), new `tests/test_flush_hold.py`                                                                     |
| 4     | Part 4 (the opt-ins)                            | the handler files, `tests/test_flush_hold.py` (a registry test that pins which handlers opt in), `README.md`                                                                   |

Phases 1, 2 and 4 pass five files. Phase 1 lands as four small commits (the pause, the Upstash body, the boot
check, `acquire`); in Phases 2 and 4 each handler change is a context manager or a single class attribute. The
five-file phase limit is a soft rule in this repo.

**As built.**

- **Phase 1:** pushed 2026-12-20 21:05 CT, `54dbf578e..8a088320b` (12 commits). Railway deploy SUCCESS; the new
  generation acquired the lease 0.74 s after the old one released it.
- **Phase 2:** pushed 2026-12-20 22:29 CT, `8011a4711..f1d16a7a5` (8 commits, including a fix for an Upstash 2xx
  body with neither `result` nor `error`). Deploy SUCCESS, lease handoff 1.85 s, uw-stream CI green.
- **Phase 3:** pushed 2026-12-21 15:50 CT, `8ebbebcd9..d0a0878e4` (7 commits). The phase review found that a
  hand-back could carry a split's bad row into a shared drain slice and lose newer rows. Part 3 step 5 now writes
  each hand-back as a slice of its own. Deploy SUCCESS, lease handoff 0.65 s, no warn or error lines.
- **Phase 4:** pushed 2026-12-21 17:43 CT, `8e99a55fa..df8c7918a` (9 commits). The whole-branch review found no
  Critical or Important issue; two README sentences were corrected. Deploy SUCCESS, lease handoff 0.65 s, no warn or
  error lines, uw-stream CI green.
- **After Phase 4:** a hold that started on another error never sent the spending-limit report, so Sentry rule
  6550371 (created 2026-12-21, emails the owner on `reason=neon_spending_limit`) would stay silent. The owner chose
  the fix the same evening: a held retry that meets the limit sends the report (Part 3 step 6, Review log).

## Tests (written first)

**Phase 1** (`tests/test_ws_lease.py` with a fake session and a fake clock, plus `tests/test_main.py`):

- Errors, then "OK": `acquire` returns True and never exits early.
- Errors only, past `timeout_s`: `acquire` keeps polling. It reports to Sentry on the first error, again at 600 s,
  and not in between.
- "held", errors, "held" again past `timeout_s` counted from the first "held": `acquire` returns False.
- A 401 keeps `acquire` polling and reports `reason=acquire_upstash_auth`.
  - This **replaces** `test_http_error_status_raises_ws_lease_error`, which today asserts that `acquire` raises on
    a 401. That test pins the old behaviour this spec removes.
  - `_command` still raises `WsLeaseError` on a 401, so a `_command`-level test keeps that assertion.
- `_command`: malformed JSON on a 200 raises `WsLeaseError`; a JSON list or number on a 200 raises `WsLeaseError`;
  a non-UTF-8 body on a 503 raises `WsLeaseError`, not `UnicodeDecodeError`.
- `init_pool` (`tests/test_db.py`, asyncpg mocked):
  - outage errors (`CannotConnectNowError`, `socket.gaierror`, `TimeoutError`, a plain `OSError`, `XX000`) then
    success: it returns a pool;
  - an `InvalidPasswordError`, an `InvalidCatalogNameError` or a `ValueError` is raised at once;
  - `stop` set while it waits: it returns without a pool, and `_run` exits 0;
  - it reports `boot_db_unreachable` on the third failure in a row, again at 600 s, and not in between; one or
    two failures then success report nothing.
- `_run` installs the signal handlers before `init_pool` is awaited.
- `run_renewal`: one malformed body followed by a good renew does not fence; 3 in a row do.
- `stop` set while `acquire` waits on errors: `acquire` returns False within one poll, and `_run` exits 0 with no
  `lease_acquire_timeout` event and no socket opened.

**Phase 2** (`tests/test_db.py` and the three handlers' tests):

- Inside `refusal_retry()`, refusal-class errors (for example `CannotConnectNowError`, `ConnectionRefusedError`)
  are retried on `_CONNECTION_RETRY_BACKOFF_S` until the 20 s budget, and the last one is raised.
- Inside it, `TimeoutError` stops after 3 attempts; a transient-by-class `ValueError` is raised at once.
- A mix of refusals and timeouts stops at whichever limit comes first.
- Precedence: `refusal_retry()` inside `single_attempt()` makes one attempt; inside `connection_retry_only()` it
  follows `connection_retry_only()`.
- Outside the new context, `_with_db_retry` behaves exactly as before (the existing tests stay green).
- Each of the three writes runs inside `refusal_retry()`; the front-month lookups do not.
- The futures night slot write (`_on_tick` → `_write_held`) runs inside `refusal_retry()`; the night hold's
  shutdown write still follows `connection_retry_only()`.

**Phases 3 and 4** (`tests/test_flush_hold.py`, with `db` mocked at the module boundary per R3):

- `is_outage_db_error` (`tests/test_db_bulk.py`): true for the transient classes, 53200 and 53300. False for 53100,
  53400, 57014, row-data errors, and asyncpg's `_base.DataError`.
- An opted-in handler at concurrency 1 hits an outage error. The batch is held, retried on `HOLD_BACKOFF_S`, and
  written once on recovery. `lost_rows` stays 0, the gauges rise and return to 0, and there is one Sentry warning.
- The same with 53200; 53100 and 53400 are not held.
- An asyncpg `_base.DataError` (an `InterfaceError` that is also a `ValueError`) is not held.
- A first write that fails with an outage error after `_stopping` is set is handed back, not lost, and the final
  flush writes it once.
- An outage that stops a split: the unresolved rows are held, written once on recovery, and the rows dropped for
  bad data stay lost. A split stopped by shutdown hands its unresolved rows back.
- After two hand-backs, `_handed_back` is a flat list of row tuples.
- A 57P03 with `SPENDING_LIMIT_EXCEEDED` in its detail is held and reported at level `error` with
  `reason=neon_spending_limit`. A hold that starts on a timeout and whose retries meet the limit sends the start's
  warning, then one `error` report from the first such retry, and the rows are written once. A hold that starts on
  the limit sends no second one on its retries. A retry that fails with a plain 57P03, or with the marker under
  another SQLSTATE, sends none. A chain round (`report=False`) whose retry meets the limit sends the one report,
  whether its own start error was the limit or not. A hold that starts on the limit while another hold is running
  sends no start message, and its first retry that meets the limit sends the report. The marker found only in the
  detail (an error whose text leaves the detail out) counts on a retry.
- A row-data error on the first write or on a retry takes today's split path; another error that is not an outage
  is lost as today.
- At concurrency 2, one task holds while the other writes. When both hold, the consumer waits and the queue's
  drop-oldest count rises. With two overlapping holds, `held_since` is the older start and stays set until both end.
- A drain during a hold, at concurrency 1 and at 2: the batch is handed back and written by the final flush exactly
  once, never counted lost, and the handed-back rows are written before the newer rows.
- A drain while both writers hold and the consumer waits for a slot: no new flush task starts after `_stopping`,
  and the consumer's batch is written by the final flush.
- The drain deadline hits during a hold, and again after a hand-back but before the prepend: the rows are counted
  lost exactly once and the gauges are cleared.
- A handler that has not opted in behaves exactly as today.
- A registry test pins `hold_on_outage` for every handler class in Part 4: True for the hold group, and False for
  Interval B/A, Periscope, FuturesTrades and FuturesBlocks.
- Interval B/A: an outage error on its first write is lost exactly as today, and `_transform` keeps running for
  the next batch.

## Data, env and deploy

- **Data:** no migrations, no new env vars, no new tables. The new constants are module constants, not settings
  (R7).
- **The trade-volume rollup.** Rows that a hold lands after a day's close + `TRADE_VOLUME_SETTLE` (30 min,
  `rollups.py`) may miss that day's trade-volume rollup. That is accepted: today those rows would be lost outright.
- **Deploy:** push after 15:00 CT (CLAUDE.md). Prefer the 16:00–17:00 CT futures halt on Monday to Thursday, or
  Saturday, when the futures feed is idle too. Push the phases together, or one per window, to limit redeploys.
- **Verification after deploy:**
  - Phase 1: `/metrics` and the boot log show "ws lease acquired" as before.
  - Phases 3 and 4: `/metrics` shows `held_rows` 0 in steady state. The first real Neon blip should show a
    `stage=hold` Sentry warning and no `lost_rows`.

  There is no safe way to cause a Neon outage on purpose. Every path is proven by tests, not by a staged outage.

## Questions the owner settled (2026-12-20)

1. **Should the Interval B/A handlers (every SPY, SPXW and QQQ trade) hold a batch during a Neon outage?** See "Why
   Interval B/A is different" in Part 4.
   - **Chosen: (a) no, they stay out.** Alerts keep real time. Trades in a failed batch are lost until the Full
     Tape reload script is run by hand.
   - Not chosen: (b) hold them and judge confluence by trade time instead of clock time, dropping alerts that are
     stale when they would be pushed; (c) hold them with a background writer, which would also need (b)'s
     stale-alert gate.
2. **What should stop an on-and-off Upstash outage from using up Railway's 10 restarts?** See Part 1 step 5.
   - **Chosen: (A) raise the restart limit in the uw-stream service's settings on Railway.** Set to on failure,
     100 retries, on 2026-12-20.
     - Railway stops reading `railway.toml` files on 2027-01-01 (hard cutoff). A file's values apply only to the
       deployment built from it and are never written to the service's settings, so the limit could not go in the
       file.
     - Railway's restart-policy page says paid plans "can set any restart policy with any number of restarts". The
       Free and trial plans are capped at 10.
     - The page does not say whether the count ever resets.
     - The cost: a real crash bug restarts more times before Railway gives up, and every crash still reaches Sentry.
   - Not chosen: (B) re-acquire inside the same process on a fence; (C) leave it as it was.

## Calls made in review 1 (the owner may overrule any)

- **Fail-open during an Upstash outage: no.** uw-stream does not keep its sockets when it cannot renew. The fence
  exists so that two generations never hold UW sockets at once, and an Upstash that we cannot reach may still be
  reachable by the next generation.
- **Holds start on an explicit list, not the whole 53 class.** The first draft's question about 25006 rested on a
  wrong premise: a size quota is 53100, not 25006. 53100 does not start a hold, because only the owner can clear it,
  and paid Neon plans have no size quota.
- **`GexStrikeExpiryHandler` stays in the hold group** (Part 4).
- **`FuturesBlocksHandler` stays out** and gets the Part 2 retry.
- **A hold has no time cap.** The queue bound limits memory, and its overflow alarm is the escalation.

## Review log

Review 1 (adversarial, 2026-12-20) returned "revise". Changes made:

- Part 2 changed from a new global retry default to an explicit `refusal_retry()` context around three writes.
  This keeps the front-month lookups inside their 8 s box.
- `main.py` joined Phase 1: the signal handlers now come before `acquire`, so a waiting process stops cleanly on
  SIGTERM.
- A 401 or 403 while acquiring is reported separately, and the test that pinned the old raise is replaced.
- Hold triggers: an explicit SQLSTATE list replaced the 53 prefix, `ValueError`/`TypeError` are excluded, the 57014
  reasoning was corrected, and spending-limit suspensions are reported by name.
- At concurrency 2, no flush task starts after a stop. Handed-back rows are prepended to the batch at a fixed point
  in the drain, and the deadline count includes them.
- `held_since` tracks the oldest active hold. Retries are recorded per attempt.
- The memory worst case is stated, with a check of the Railway limit before Phase 4 ships (moved from Phase 3 in
  review 2).
- Interval B/A moved out of the hold group (later confirmed as owner decision 2).
- The 06-10 fence is no longer described as an owner decision.

Review 2 (adversarial, 2026-12-20) returned "revise", with nothing blocking. Changes made:

- The boot database check now waits out a Neon outage too (Part 1 step 7). Before, a restart during a Neon outage
  still crash-looped before reaching `acquire`. The signal handlers moved to the top of `_run`.
- The futures night slot write gets `refusal_retry()` on purpose. The earlier text wrongly said night writes run
  under `connection_retry_only()`, which only the shutdown write does.
- The goal no longer claims no data is ever lost.
- `_command` also normalizes a body that fails to decode on the error path.
- An outage after a drain begins hands the batch back instead of losing it. An outage that stops a split holds the
  unresolved rows.
- `extend`, not `append`, for hand-backs. `write_attempted` is documented as counting drain attempts too.
- The memory check moved to before Phase 4, the first phase that makes anything hold.

This was the second and last review round (CLAUDE.md, Plan First). What is still unverified is listed in the doc:

- Neon's error shapes (the `SPENDING_LIMIT_EXCEEDED` field; `XX000` during a compute start);
- Railway's restart spacing and whether it adds an init;
- the production `WS_QUEUE_SIZE` and memory limit, which the plan checks first (checked 2026-12-20 and passed: see
  Part 3.7, "Memory").

The plan's second review (adversarial, 2026-12-20, after the owner approved this spec) changed it:

- The boot check waits on every error but a configuration error, not only `is_outage_db_error`'s list, so a plain
  network `OSError` or an `XX000` no longer exits 1 (Part 1 step 7). It reports from the third failure in a row,
  where today's boot gives up, so one or two blips stay quiet.
- `is_outage_db_error` ships in Phase 3 with the hold, its first user.
- An attempt can take asyncpg's 60 s connect timeout, not only `command_timeout` (Background, Part 3 steps 3–4).
- `exc.detail` is read as `exc.detail or ""`; Phase 1 is named among the phases over five files.

The Phase 3 code review (2026-12-21) changed Part 3 step 5: each hand-back is written as a slice of its own, so a bad row it carries cannot take newer rows down with it. A hold that splits and meets the outage again keeps its backoff and sends no second message.

The owner chose a change to Part 3 step 6 on 2026-12-21, after Phase 4 was live: a hold that starts on another error (a timeout, say) was found to send no tagged report when its retries later met the spending limit, so Sentry rule 6550371, which emails only on `reason=neon_spending_limit`, would not email. The first retry whose error is a spending-limit 57P03 now sends that one report (at most one a `_hold_batch` call, none when the start's report was that one). Not chosen: a Sentry-only rule that emails on every hold, and both.

## Out of scope

These findings from the same audit are left out:

- S1: Periscope's Neon write blocking its fold and the R2 archive.
- T2: shards with no liveness alarm.
- T5: the renewal fences only after the lease has lapsed.
- F1: short futures bars.
- P2 and T10: Sentry floods on bad payloads.
- P4: round trips per flush.
- P9: pool size.
