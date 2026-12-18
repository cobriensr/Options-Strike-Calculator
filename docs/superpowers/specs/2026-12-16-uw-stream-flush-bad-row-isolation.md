# uw-stream: isolate a bad row instead of losing its whole batch (2026-12-16)

**Goal:** when a uw-stream batch write fails because of one bad row, write every other row and drop only the bad one, instead of losing the whole batch.

**Owner decision (2026-12-16, 17:02 CT):** option 1 of three: on a flush failure that isn't transient, retry the batch in halves down to single rows, then drop and report only the rows that still fail. Rejected: checking each frame up front in every handler (option 2), and leaving it as it is (option 3).

**Owner decision (2026-12-17, 19:30 CT):** the per-handler column checks Tasks 8 and 9 added stay, as a first layer in front of the split; each kind of unusable value they catch reaches Sentry at most once a minute (`rate_limited_log.error`).

## Why

- `base.Handler._safe_flush` calls `self._flush(rows)` once. The `bulk_*` helpers write every chunk inside one transaction (`db._insert_chunks_with_retry`), so one row the database or the encoder rejects rolls the whole batch back. `_safe_flush` then adds `len(rows)` to `lost_rows`, sends one Sentry event and goes on. The rows are not retried, and the websocket has no replay.
- A batch is up to `ws_batch_size` (500) rows, or up to `BACKLOG_BATCH_MAX` (5,000) when `_take_backlog` tops it up.
- The trigger a verifier proved on 2026-12-15 (probe harness on the real `Router`, `FlowAlertsHandler` and `_safe_flush`, with a fake connection):
  - A frame nested 255 or more levels deep passes `orjson.loads` in `Router.dispatch`. It then fails `orjson.dumps` in the JSONB codec (`db._orjson_dumps_str`) with `TypeError: Recursion limit reached`, and asyncpg raises that as `asyncpg.exceptions.DataError`.
  - 20 good flow alerts plus 1 such frame: all 21 were lost.
  - Five handlers put the whole parsed frame into a JSONB column: flow_alerts, option_trades (and its Interval B/A subclasses), net_flow, gex_strike_expiry and futures_blocks.
  - This exists on orjson 3.13.0 too; the 3.10.5 pin (964fa86b8) didn't cause it.
- Other single-row failures take the same path, for example a numeric value out of range, or a NUL character in a JSONB string (Postgres 22P05).

## Decisions

### D1. Split only on row-data errors (narrows the owner's wording; owner confirmed 2026-12-16)

Taken literally, "not transient" includes errors that fail every row: insufficient resources (53000, 53100, 53200), statement timeout (57014, which `db.py` deliberately doesn't retry), a read-only transaction (25006), an undefined table or column (42xxx, a migration that hasn't run), and deadlock (40P01). Splitting on those makes up to 2N−1 calls per batch during an outage.

Default pick: a new `db.is_row_data_error(exc)` is True only when `exc` is an `asyncpg.exceptions.PostgresError` whose `sqlstate` is in class 22 (data exception) or 23 (integrity constraint violation), or is exactly `54000` (program limit exceeded, which covers an index row that's too large; its subclasses are statement-wide and stay out).

- It checks the SQLSTATE text, not a class list. asyncpg maps an unlisted code to `UnknownPostgresError` (`PostgresMessageMeta.get_message_class_for_sqlstate`), and a class list would miss that.
- It covers the client-side bind encode failure. asyncpg 0.32 raises that as `asyncpg.exceptions.DataError` (SQLSTATE `22000`), with the encoder's exception as `__cause__`.
- `asyncpg.exceptions._base.DataError` is left out. asyncpg 0.32 never raises it, and it is an `InterfaceError`, which `is_transient_db_error` already treats as transient. D7 moves the tests off it.

Plain `ValueError`, `TypeError` and `ArithmeticError` raised in handler code are not row-data errors, even when one row causes them. One such case, a `NaN` strike breaking `GexStrikeExpiryHandler._flush`'s sort, is out of scope here; see open question 6.

### D2. Opt in per handler

A class attribute `Handler.isolate_bad_rows: bool = False`, with the same opt-in rule as `flush_concurrency`: a subclass sets it True only when calling its `_flush` again on a subset of the same rows is safe.

| Handler                              | `_flush`                                                                                                                                                    | Setting                                                                                                                                                                                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FlowAlertsHandler`                  | `bulk_insert_ignore_conflict`, ON CONFLICT DO NOTHING, no side effects                                                                                      | True                                                                                                                                                                                                                                                 |
| `OffLitTradesHandler`                | DO NOTHING insert, no side effects                                                                                                                          | True                                                                                                                                                                                                                                                 |
| `OptionTradesHandler`                | sorted DO NOTHING insert on `ws_trade_id`, dedupe lives in `enqueue`                                                                                        | True                                                                                                                                                                                                                                                 |
| `NetFlowHandler`                     | DO NOTHING on (ticker, ts), then moves `flushed_through` forward                                                                                            | True (halves in order behave as two batches)                                                                                                                                                                                                         |
| `GexStrikeExpiryHandler`             | dedupe inside the call, then `bulk_upsert_replace` (last write wins)                                                                                        | True (halves in order)                                                                                                                                                                                                                               |
| `FuturesBlocksHandler`               | by day `bulk_upsert_if_newer`; at night `_hold` and return 0                                                                                                | True                                                                                                                                                                                                                                                 |
| `IntervalBAHandler` (SPY, SPXW, QQQ) | raw ticks, then the alert insert, re-queueing alerts on any exception                                                                                       | **False in Phase 1** (set explicitly; it would otherwise inherit True from `OptionTradesHandler`). With today's alert path, a rejected alert row would set off a budget-sized split on every flush, so it opts in only together with D6, in Phase 3. |
| `FuturesTradesHandler`               | takes prints: `_ingest` and `_collect_completed` move `_emitted_through` forward before the INSERT, so a second call drops the prints as late and returns 0 | False (the base default; no line in the file)                                                                                                                                                                                                        |
| `PeriscopeHandler`                   | folds frames into snapshot state, archives and alerts; `_write` already loses one snapshot at a time                                                        | False (the base default; no line in the file)                                                                                                                                                                                                        |

`FuturesTradesHandler` and `PeriscopeHandler` keep the base default with no line of their own. The pin test's table carries the reason, and the test fails if either changes. `IntervalBAHandler` needs its explicit False, because it would otherwise inherit True.

`FuturesBlocksHandler` at the 18:00 CT switch: a split that starts by day and runs past 18:00:00 sends its later sub-calls through `_hold`, which returns 0. That includes the bad row, so the split reports "recovered" and the bad row moves into the night hold. Under Phase 1 alone, the next hourly held write then fails and `_drop_held` drops that hour's blocks, where today the same boundary costs one batch. Phase 2's night split closes this. The window is a split running across one exact second a day, so Phase 1 accepts it.

A pin test lists every Handler subclass and its value, so a new handler has to choose:

- It imports every module in `src/handlers/` and walks `Handler` subclasses recursively.
- It keeps classes whose `__module__` starts with `handlers.` and that aren't abstract (`inspect.isabstract`). That drops test doubles such as `_Toy` and the intermediate `NightHoldHandler`.
- It fails on any kept class that's missing from its table, and on any value that differs from it.

### D3. The split

A base helper, for example `Handler._isolate_bad_rows(rows, write)`. It does no accounting of its own and returns an outcome: rows written, rows dropped (with the first dropped row's error), rows left unresolved, calls made, and why it stopped.

- **Order:** an explicit stack, depth first, left half before right. Rows are written in arrival order, which last-write-wins (`gex_strike_expiry`), the reported-at tie rule (`futures_blocks`) and the `flushed_through` mark (`net_flow`) rely on.
- **A single row** that fails with a row-data error is dropped.
- **Any other error** during the split stops it. Rows not yet written stay unresolved. In `_safe_flush` they are counted lost, as today.
- **Budget:** `SPLIT_CALL_BUDGET = 64` extra `_flush` calls per failed batch. One bad row in N costs about `2·ceil(log2 N)` extra calls: 18 for 500 rows, 26 for 5,000, so 64 covers two bad rows in the largest batch. When the budget runs out, what's left unresolved is counted lost, with its own stop reason. A failure that hits every row then costs at most 65 calls instead of 2N−1.
- **Time:** `SPLIT_TIME_LIMIT_S = 30.0`, measured from the helper's start (owner decision, open question 10). Before each sub-call, after the shutdown and budget checks, the helper reads the clock. Past the limit it stops with stop reason `time`, and what's left is unresolved (counted lost). Its stop error is the last row-data error before it stopped, as for `budget`. On a healthy Neon (about 50–300 ms a call) the full 65 calls take about 3–20 s, so the limit binds only when Neon is slow: at 5 s a call, a split would otherwise hold its writer for about 5 minutes while the queue fills and drop-oldest evicts. The check sits between calls, so a sub-call already running finishes: one call can carry the split past 30 s by up to that call's own transient retries, three attempts of `command_timeout` plus backoff (about 92 s), the same bound as any one flush today.
- **Cancel:** any `CancelledError`, and any exception while `asyncio.current_task().cancelling()` is true, is re-raised at once, and nothing is counted. This matches `_safe_flush` today. Rows an earlier half wrote are then missing from `write_count`. The drain-deadline event counts the whole batch, as it does today.
- **Shutdown:** before each sub-call the helper checks `self._stopping`. If shutdown has begun, it stops with stop reason `shutdown`, and what's left is unresolved (counted lost). A split already running when SIGTERM lands then can't hold the consumer past the 30 s drain deadline.
- **Written count:** the sum of the sub-calls' return values, as `write_count` counts today (rows the database took, so a DO NOTHING conflict counts 0). "Recovered" in D4 means nothing dropped and nothing unresolved, not a written count equal to the batch.
- **Input:** the helper takes rows whose write has already failed once with a row-data error. It doesn't repeat that call. It starts with the two halves, and a one-row input is dropped at once.
- **Cooldown:** after certain splits, the handler skips splitting for its failed flushes over the next 60 s and counts them lost as today (owner decision, open questions 2 and 9). "Succeeded" below means a sub-call returned without raising, whatever count it returned: a DO NOTHING conflict, a `bulk_upsert_if_newer` skip or a `_hold` all return 0 and still succeed. The cooldown starts when any of these holds:
  - the split ends with every row dropped and no sub-call succeeded. A failure that hits every row (a migration whose new NOT NULL or CHECK every row breaks is class 23, so D1 lets it through) then costs one full split per minute per writer, not 65 calls on every batch. Per writer: `OptionTradesHandler` runs two flush tasks (`flush_concurrency` 2), and both can pass the cooldown check before either split ends and starts it, so that handler can make two full splits in a cooldown cycle;
  - the split stops on the budget (stop reason `budget`), whatever it wrote. A lasting partial failure (bad rows in a share of every batch) is then capped the same way. The cost, accepted by the owner: for 60 s after a burst that uses up the budget, a batch with one bad row loses the whole batch, as it does today;
  - the split stops on the time limit (stop reason `time`), whatever it wrote. A time stop means Neon is slow, and a split in the next 60 s would hold the writer again while the queue fills.

  A split stopped by a transient or other non-row-data error, or by shutdown, never starts the cooldown. That error is the database's state, not the rows'.

### D4. `_safe_flush` accounting with a split

The path is unchanged unless all five hold: `isolate_bad_rows` is True, `len(rows) > 1`, `db.is_row_data_error(exc)`, `self._stopping` is False (next section), and the handler isn't in a D3 cooldown. When they do:

- The `except` block only records the first error and leaves. The split runs after it. Code that raises inside an `except` carries the handled error as `__context__`, and Sentry's SDK walks `__context__`, so a split run inside the block would send the batch-wide error with every event. `Handler.run` already avoids awaiting inside an `except` for the same reason.
- `write_attempted += len(rows)` once, as now.
- Sub-calls go straight to `self._flush`, never back through `_safe_flush`.
- `write_count += written` and `lost_rows += dropped + unresolved`, both applied once at the end.
- One `_record_flush(len(rows), seconds)` covers the first call and the split.
- When `dropped + unresolved > 0`: one `capture_exception` (tags `stage=flush`) and one `"flush failed"` log line, both with context `batch_size`, `lost_rows`, `split_calls`, `stop_reason` and a `str(...)[:500]` sample of a lost row (which one: below). When the split started the D3 cooldown, the context also holds `cooldown_s` (`SPLIT_COOLDOWN_S`). That event is the only place an operator learns that the next 60 s of failed batches are lost whole: those carry only `batch_size`. A split that starts the cooldown always lost rows, so the key always reaches a report; a split that doesn't start it carries no such key.
  - The exception captured is, in order: the error that stopped the split, if one did (a non-row-data error, or the last error before the budget or the time ran out); else the first dropped row's error; else the first call's error. The last case is a shutdown stop with nothing dropped: there's no other error.
  - The sample is the first dropped row; else, when nothing was dropped (a stop on shutdown, an error, the budget or the time), the first row left unresolved. That list is never empty then: the rows lost are the dropped plus the unresolved. The batch's first row is no sample: an earlier half may have written it.
- When the split writes every row (the first error didn't repeat on any subset): no capture, no `"flush failed"` log, and nothing added to `lost_rows`. One info log, `"flush split recovered"`, with `batch_size` and `split_calls`.

A one-row batch, a handler that hasn't opted in, and every non-row-data error keep today's behavior exactly. Existing tests that assert one capture and one `"flush failed"` log (for example `TestFlushFailure::test_db_reject_is_surfaced_by_safe_flush`, one row) still pass unchanged.

Under `flush_concurrency` 2 (`OptionTradesHandler`), a split holds its writer slot for its whole run while the other slot keeps writing. The handlers share no state, so nothing else changes.

**No split once shutdown has begun.** `Handler._drain_inner` writes its final slices inside `db.single_attempt()`, under `DRAIN_DEADLINE_S` (30 s) before Railway's SIGKILL. A split there adds up to 64 more calls, each with its own `command_timeout`, which can only push the drain past the deadline and lose the slices not yet started. So `_safe_flush` doesn't split while `self._stopping` is True, and a bad row in the drain loses its slice, as today.

- `_stopping` is set in two places, both shutdown: `_drain_inner` step 1, and `_take_backlog` (which `run()` calls to top up a full batch) when it meets `_STOP_SENTINEL`. It stays True for all of `_drain_inner`, so it covers the drain's final slices without reading the `single_attempt()` flag.
- A flush that fails after SIGTERM but before the drain's final write (the consumer's in-flight batch) also takes today's path and today's report.

### D5. Night hold (Phase 2)

`NightHoldHandler._write_held` calls `_write_rows` directly, not through `_safe_flush`. Both of its users write with one idempotent DB call: `FuturesBlocksHandler._write_rows` is `bulk_upsert_if_newer` on `reported_at`, and `FuturesTradesHandler._write_rows` is `bulk_insert_ignore_conflict` on completed bars. Calling either again on a subset, in order, is safe.

- **The night split doesn't read `isolate_bad_rows`.** That flag is about calling `_flush` again, and `FuturesTradesHandler` is False because its `_flush` takes prints. Its `_write_rows` is safe to split. Phase 2 writes that contract into `NightHoldHandler._write_rows`'s docstring: "must be safe to call again on a subset of the same rows, in order". The pin test asserts it for both users by name.
- **No split in the final held write.** `_write_held(final=True)` runs at shutdown under `db.connection_retry_only()`, after the base drain's `single_attempt()` block has closed. A split there would put up to 64 more calls, each able to retry its connection, inside the same `DRAIN_DEADLINE_S`. D4 refuses that risk for the base drain, so `final` never splits: a row-data error there drops the held rows, as today.

The checks run in this order:

1. cancel: re-raise;
2. row-data, not `final`, and not in a cooldown: split with the same helper;
3. transient and not `final`: today's retry;
4. anything else: drop.

After a split, dropped rows go to `lost_rows` and written rows to `write_count`. Rows left unresolved depend on why the split stopped:

| Stop reason                                                                    | Unresolved rows                                                                                                                                                       |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a transient error                                                              | stay held (`_held = unresolved + _held[len(rows):]`). `_retry_held_write` runs, and the write returns before `_after_held_write`, the same as today's transient path. |
| the budget, the time limit, or an error that is neither transient nor row-data | dropped to `lost_rows`, the same as today's step 4                                                                                                                    |
| shutdown (`_stopping`)                                                         | dropped to `lost_rows`                                                                                                                                                |

One capture, tagged `stage=held_write`, chosen by the same rule as D4.

### D6. Interval B/A (Phase 3)

**The bug (confirmed by a verifier, 2026-12-16).** `IntervalBAHandler._flush` writes the raw ticks, then inserts the detached `pending` alerts. On any exception it puts `pending` back at the front of `_pending_alerts` and re-raises. So:

- One alert row the database rejects goes back in the queue and fails again on every flush. That ticker's alerts stay stuck until a restart, or until `_PENDING_ALERTS_MAX` (1,000) newer alerts push it out.
- The raw ticks were already committed, but `_safe_flush` sees the raise and counts the whole batch in `lost_rows`. `drop_reporter` then sends a false warning every 60 s.
- The realistic trigger is a premium of $1e12 or more, past `ask_premium` / `total_premium` / `top_trade_premium` NUMERIC(14, 2), from a corrupt price or size. An `underlying_price` past NUMERIC(10, 2) would fail the raw-tick insert first, which Phase 1's split already handles once this handler opts in.

**The fix.** The raw-tick write keeps today's behavior: if it raises, `pending` is re-queued and the exception goes up to `_safe_flush`, which splits it like any other handler's. The alert write changes:

- The first alert insert is a plain call, as today. Only a row-data error from it hands the list to the D3 helper, with a write callback that does the insert and then `schedule_notify` for that subset. A row is notified only after its own subset commits, so a split never notifies a row twice. Alerts are a few rows a day, so the budget never binds in practice.
- The alert path neither reads nor sets the handler's D3 cooldown. A cooldown is about raw-tick load. One bad alert mustn't turn off raw-tick splitting, and an alert split during a raw-tick cooldown must still run, or the bad alert wedges again.
- A single bad alert, including a one-alert list, is dropped: the helper's one-row rule. D4's `len(rows) > 1` condition applies only to `_safe_flush`.
- Shutdown: the helper's `_stopping` check also stops an alert split. In the drain's final flush, a bad alert list is then re-queued and lost with the process, as today. The first plain insert still runs there, so good alerts are written and pushed, as today.
- Single alerts that still fail are dropped and reported: one capture, tagged `stage=alert_flush`, with the dropped count and a sample row.
- A non-row-data error (an outage), or the budget or the time limit running out, stops the split. The unwritten alerts go back at the front of `_pending_alerts`, under the same `_PENDING_ALERTS_MAX` cap, and are reported with one capture tagged `stage=alert_flush`.
- In every case `_flush` returns the raw-tick count and does not re-raise for an alert failure. The raw ticks committed, so `lost_rows` no longer counts them. A cancel is the exception: it re-queues `pending` and re-raises, as today.

**A bound check before queueing.** `_observe` checks each built alert row before it goes into `_pending_alerts`, and it checks only what Postgres would reject:

- The column types come from the `interval_ba_alerts` migrations (`strike` NUMERIC(10, 3), `ratio_pct` NUMERIC(5, 2), the three premiums NUMERIC(14, 2), `underlying_price` NUMERIC(10, 2), `trade_count` and `top_trade_size` INTEGER). The re-review checked them against the later migrations on that table; none changes them.
- A NUMERIC value is checked after rounding to its column's scale, as `futures_blocks._opt_number` does. Raw `underlying_price` is NUMERIC(12, 4), so a value from 99,999,999.995 up passes the raw-tick insert and fails the alert's NUMERIC(10, 2).
- `NaN` passes: Postgres stores it in a NUMERIC column with a typmod (`'NaN'::numeric(10,2)` succeeds on Postgres 18.7 in PGlite), and today such an alert is written. `Infinity` and `-Infinity` fail (22003), as does a rounded value past the precision. _As built, Task 10 (2026-12-18):_ a NaN no longer fits (`numbers.fits_numeric`), so a NaN in a NOT NULL column (`strike`, `ratio_pct`, the premiums) is reported (`stage=alert_bounds`) and the alert is not queued, and a NaN `underlying_price` is written as NULL with the alert kept. Open question 6 has the decision.
- **A bad value in a nullable context column** (`underlying_price`, `top_trade_premium`, `top_trade_size`): the alert is kept, that column is written as NULL, and the change is reported (`stage=alert_bounds`). The premiums and ratio that made the alert fire are fine, so the fire is real. Open question 7. _As built, since Task 8:_ `OptionTradesHandler._transform` rejects a trade `size` past int32, so `top_trade_size` cannot exceed int32 from production data, and the alert-row bound on it in `interval_ba.py` (`_ALERT_INT32_COLUMNS` / `_ALERT_NULLABLE_BOUND_COLUMNS`) is defense in depth, reachable only from a hand-built row.
- **A bad value in a NOT NULL column** (`strike`, `ratio_pct`, `ask_premium`, `total_premium`, `trade_count`): the alert is reported (`stage=alert_bounds`) and not queued. Today that row fails the insert on every flush, so it is never written or pushed either.

_As built, since Task 9:_

- (a) A non-finite, too-wide or too-narrow `underlying_price` (`Infinity`, `1E-20000`) is now written as NULL at the raw parse in `numbers.to_decimal` (not silently since the 2026-12-17 owner decision: each handler reports it as `unusable_value_nulled`, at most once a minute), so `_bounded_alert_row` only reports what passes the raw `NUMERIC(12,4)` but fails an alert column, such as `99999999.995` against `NUMERIC(10,2)`. The text above and the Phase 3 test list that report those values at `stage=alert_bounds` describe the check as first built.
- (b) A NaN, infinite or out-of-column trade `price` is rejected in `OptionTradesHandler._transform`, before `_observe`, so it never reaches a bucket.
- (c) The moved `fits_numeric` (now in `utils/numbers.py`) no longer raises `decimal.Overflow` for an exponent of 1,000,000 or more. Task 6's `_fits_numeric` did, through `abs()`, and a raw `underlying_price` could reach it (it never shipped).

The check doesn't move the confluence `record(...)` call. A fire stays recorded as confluence for the other tickers whatever its row's check says, as today. So no alert that's written and pushed today changes: not its confluence list, and not whether its push fires.

Its bucket is already in `_fired` (added before the row is built), so a rejected alert doesn't re-fire.

With that in place, `IntervalBAHandler.isolate_bad_rows` becomes True. A test shows that a split over a raw-tick failure notifies each alert once.

### D7. The DataError class (fixed in Phase 1)

asyncpg 0.32's encode path (`prepared_stmt.pyx`, `_encode_bind_msg`) raises `asyncpg.exceptions.DataError`, a `PostgresError` with SQLSTATE 22000. It is neither `InterfaceError` nor `ValueError`, so `db.is_transient_db_error` returns False for it.

uw-stream's comments and two tests instead name `asyncpg.exceptions._base.DataError`, an `InterfaceError` and `ValueError` that asyncpg 0.32 never raises: `tests/test_db_bulk.py::TestConnectionRetryOnly::test_connection_retry_only_does_not_retry_an_asyncpg_data_error` and `tests/test_night_hold.py::test_an_asyncpg_data_error_is_not_retried`. Today's behavior is right, for a different reason than the comments give.

Point the tests and the comments in `db.py`, `night_hold.py` and `README.md` at the class asyncpg actually raises, and keep one test showing `_base.DataError` is still handled.

## Phases

Each phase ships on its own, pushed after 15:00 CT and before 18:00 CT (night mode), with `npm run review` green and a Full code review.

1. **Phase 1: the split in `_safe_flush`.** 15 files, past the soft five-file limit per phase. The exception is deliberate: ten of them are one-line opt-in flags, comments or docs, and shipping the flags apart from the helper would leave a release where they do nothing.
   - `uw-stream/src/db.py`: `is_row_data_error` and the D7 comments.
   - `uw-stream/src/handlers/night_hold.py`: the D7 comments only. Its behavior changes in Phase 2.
   - `uw-stream/src/handlers/base.py`: `isolate_bad_rows`, the helper, `SPLIT_CALL_BUDGET`, `SPLIT_TIME_LIMIT_S`, and `_safe_flush`.
   - The six handler files: set `isolate_bad_rows = True`.
   - `interval_ba.py`: set it False explicitly, with a one-line reason.
   - `src/state.py`: the `lost_rows` docstring. `README.md`: what `lost_rows` counts, and the DataError note.
   - Tests:
     - a new `tests/test_flush_isolation.py`, which also holds the D2 pin test;
     - the D7 fixes in `tests/test_db_bulk.py` and `tests/test_night_hold.py`.
2. **Phase 2: the night hold.** `uw-stream/src/handlers/night_hold.py` (the split and the `_write_rows` contract), `tests/test_night_hold.py`, the pin test in `tests/test_flush_isolation.py` (the `_write_rows` contract for both users), and `uw-stream/README.md` (its "A failed write" bullet says any non-transient failure drops the held rows; a row-data error now splits first).
3. **Phase 3: Interval B/A.** `uw-stream/src/handlers/interval_ba.py`, `tests/test_interval_ba.py`, and the pin test's table in `tests/test_flush_isolation.py` (`IntervalBAHandler` and its subclasses become True), as D6.

## Tests (R4)

No real database: `uw-stream/conftest.py` stubs `asyncpg.connect` and `create_pool`. Tests raise `asyncpg.exceptions.DataError(...)` from a fake `_flush` or from a patched `db.bulk_*`.

- One bad row in the middle of 500: 499 written in order, 1 in `lost_rows`, one capture with `lost_rows=1` and the sample, and one `"flush failed"` log line.
- Two bad rows in 5,000: both dropped, and the extra calls stay within the budget.
- Every row bad: the split stops at the budget, everything left is counted lost, and the stop reason is `budget`.
- A slow split: once `SPLIT_TIME_LIMIT_S` has passed since the helper started, it stops before the next sub-call with stop reason `time`, the rows left are counted lost, the stop error is the last row-data error, and the cooldown starts (`cooldown_s` in the report). A split still under the limit goes on.
- Halves in order: an ordered fake records the sequence of rows written.
- A non-row-data error before or during the split:
  - `TimeoutError`, `QueryCanceledError` (57014) and `DeadlockDetectedError` (40P01) before the split: no split, and the behavior is unchanged.
  - The same errors during the split: it stops and the rows are counted lost.
- A cancel mid-split: re-raised, nothing counted, and no capture.
- A one-row batch, and a handler that hasn't opted in: unchanged.
- `flush_concurrency` 2: a split in one slot while the other slot writes.
- `_drain_inner` slices: a row-data error inside `single_attempt()` doesn't split, and the slice is counted lost as today.
- A split that writes every row: no capture, no `"flush failed"` log, `lost_rows` unchanged.
- The captured exception: the stopping error when one stopped the split, else the first dropped row's.
- The sample: the first dropped row; with nothing dropped (a stop on shutdown, an error, the budget or the time), the first row left unresolved, which is not the batch's first row when an earlier half wrote it.
- `cooldown_s` in the report of a split that starts the cooldown (every row dropped, a `budget` stop, a `time` stop), and in none that doesn't (rows dropped but not all, an error stop, a shutdown stop).
- `is_row_data_error`: a table of the real asyncpg classes (22xxx, 23xxx, 54000 and its subclasses 54001, 54011 and 54023, 53xxx, 57014, 40P01, `TimeoutError`, `ValueError`, `TypeError`, `_base.DataError`). Also:
  - an `UnknownPostgresError` carrying a 22xxx or 23xxx sqlstate, built the way `PostgresMessage.new()` builds it, which is the case that made D1 check the SQLSTATE text;
  - a `PostgresError` whose `sqlstate` is None (an `UnknownPostgresError` built directly has none), which must return False, not raise.
- The split runs outside `_safe_flush`'s `except`: a captured exception's `__context__` isn't the first, batch-wide error.
- Shutdown during a steady-state split: the split stops at the next sub-call with stop reason `shutdown`.
- The cooldown: an all-dropped split, a `budget` stop with rows written, and a `time` stop each turn off splitting for the next 60 s, and a split after that runs again. A split whose sub-calls all succeed but return 0 doesn't trigger it. A split stopped by a transient error or by shutdown doesn't trigger it.
- A one-row input to the helper is dropped without another call.
- A flush that fails with a row-data error while `_stopping` is True takes today's path: no split, one capture with the first call's error.
- `tests/test_flush_stats.py`: its `_clock` is a finite iterator over `time.monotonic()`. The split path may read the clock more often, so a split test supplies enough ticks. The existing tests don't split and keep their tick counts.
- Phase 2: the D5 order (cancel, row-data, transient, drop); each row of the stop-reason table; no split in `_write_held(final=True)`; and a `FuturesTradesHandler` held write that splits even though its `isolate_bad_rows` is False.
- Phase 3:
  - one bad alert among good ones: the good ones are written and notified once, the bad one is dropped and reported, and the raw-tick count comes back with no raise;
  - an outage on the alert insert: the alerts are re-queued in order under the cap, nothing is raised, and `lost_rows` is unchanged;
  - a cancel during the alert insert: re-queued and re-raised;
  - the bound check: an `Infinity` or out-of-range premium is reported and never queued; a `NaN` premium is queued (Postgres accepts it) (_As built, Task 10 (2026-12-18):_ a NaN no longer fits (`numbers.fits_numeric`), so a NaN premium is reported and never queued, like an `Infinity`, and a NaN `underlying_price` is written as NULL with the alert kept); an `underlying_price` of 99,999,999.995 is written as NULL with the alert kept; a confluence fire is still recorded for a rejected alert;
  - a split over a raw-tick failure notifies each alert once.

## Data dependencies

None. No migration, table, environment variable or API change. `SPLIT_CALL_BUDGET` and `SPLIT_TIME_LIMIT_S` are module constants: bounds, not operational knobs (R7).

## Open questions (default picks)

1. **D1, the predicate:** row-data errors only. **Decided 2026-12-16 (owner).** It narrows "not transient".
2. **The budget:** 64 extra calls per failed batch. **Decided 2026-12-16 (owner): 64, with the cooldown below.** It covers two scattered bad rows in a 5,000-row batch. A burst of many bad rows in one batch (for example a feed glitch that corrupts every frame for a few seconds) runs it out: the rows after the stop are counted lost, as they are today, so it's no worse than now. Raising it lets a split recover more rows in a burst, but each extra call is one more round trip to Neon while that handler's queue fills. The other side of the budget is a failure that hits every row but still reads as row data: a migration adding a CHECK or NOT NULL that every row breaks is class 23. Without a guard, each batch would run the full 65 calls, up to 65 times today's statement rate for the busiest handler on the one Neon compute. Default pick, taken: the D3 cooldown, which stops splitting for 60 s after a split that drops every row or runs out of budget (open question 9).
3. **54000:** included, exact SQLSTATE only.
4. **Making `is_transient_db_error` return False for `ValueError` and `TypeError`:** out of scope. It changes retry behavior on other paths.
5. **The `FuturesTradesHandler` day path** (`_write_rows(completed)` inside `_flush`): not covered. Bars come from `_checked_contract` and a size guard, so a poison bar is unlikely. A later change could wrap that one call with the same helper.
6. **A `NaN` strike in `GexStrikeExpiryHandler._flush`:** out of scope here, and fixed apart from this spec. A verifier confirmed it on 2026-12-16:
   - `gex_strike_expiry._to_decimal` accepts the strings `"NaN"`, `"sNaN"` and `"Infinity"`.
   - A `NaN` strike that shares a ticker and expiry with another row breaks the dedupe sort with `decimal.InvalidOperation`. Every row in this channel is 0DTE, so a batch of 20 or more rows always fails.
   - An `sNaN` strike breaks the dedupe itself with `TypeError`, even when it's the only row.
   - Either one loses its whole batch before any DB call, so a split can't help.

   The fix is one file, on its own branch (`fix/uw-stream-gex-nonfinite-strike`): `_transform` rejects a strike that isn't finite through the existing `missing_strike` path, one frame at a time. `_to_decimal` itself is unchanged. `price` and the 24 Greek columns are unconstrained NUMERIC and store `NaN` or `Infinity` as-is today, and turning those into NULL would change stored data, which the owner hasn't decided. **Decided 2026-12-18 (owner): option 2.** A NaN from UW is not stored anywhere: NULL in a nullable column, the frame or alert row rejected in a NOT NULL one, with the once-a-minute `unusable_*` Sentry error. At 16:25 CT the owner extended it to Infinity in `ws_gex_strike_expiry`'s price and 24 Greek columns. Built as Task 10.

7. **A bad value in an alert's nullable context column** (D6: `underlying_price`, `top_trade_premium`, `top_trade_size`): keep the alert and write NULL in that column, or drop the whole alert. Default: keep it. The fire itself is sound, and the push carries the same ticker, strike and premiums. **Decided 2026-12-16 (owner): keep it.**
8. **Is Phase 3 an owner read?** It changes `IntervalBAHandler`'s alert path. CLAUDE.md's trade-math list names "alert score" but no `uw-stream/` path. As written, no alert that's written and pushed today changes: not its numbers, not its confluence list, not whether its push fires. Only alerts that today fail on every flush change, by being written (with a NULL context column) or reported and dropped. Default: not an owner read, with a Full review and a Strict-style fix-and-re-review loop. **Decided 2026-12-16 (owner): not an owner read.**
9. **What starts the cooldown** (raised by the final review, 2026-12-16). As approved, it starts only when a split drops every row. A lasting _partial_ failure never starts it: for example, a NUL character in 30% of frames (22P05 on the JSONB column) or a new CHECK that only some rows break. Each batch then writes a few clean pieces, runs out of budget with something written, and the next batch does it all again. On `option_trades` at the open that's about two batches a second, each making 65 statements, which is the load open question 2 meant to cap.
   - **Option A (as approved):** only "every row dropped". A short burst of bad rows never turns splitting off, but a lasting partial failure runs 65 calls a batch for as long as it lasts.
   - **Option B (the review's suggestion):** also start it when a split stops on the budget. That caps a lasting partial failure at one full split per minute per writer (two on `option_trades`, see D3). The cost: after a short burst that uses up the budget, the next 60 s of batches with one bad row lose the whole batch, as they do today.
   - **Decided 2026-12-16 (owner): option B.** The cooldown also starts on a `budget` stop (D3).
10. **A time limit on a split** (raised by the final whole-branch review, 2026-12-16). The call budget bounds a split's calls, not its time. A row-data error that arrives while Neon is slow (several seconds a call) could hold a single-writer handler for minutes; its queue fills and drop-oldest evicts trades, which the drop reporter flags after the fact. With a limit, the rows the split hasn't reached (at most one batch) are counted lost instead. The cost if the limit is wrong: on a slow but healthy Neon, a split could stop early and lose rows it would have saved. **Decided 2026-12-16 (owner): add a 30 s limit, in Phase 1.** Stop reason `time`, which also starts the cooldown (D3).
