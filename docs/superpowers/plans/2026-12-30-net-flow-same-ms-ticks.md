# net_flow same-millisecond ticks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** Store a `net_flow` tick that shares its (ticker, millisecond) with a different stored tick at the next
free microsecond of that millisecond, keep dropping exact repeats, and count both per ticker.

**Architecture:** `NetFlowHandler._flush` (`uw-stream/src/handlers/net_flow.py`) groups a flush's rows by
(ticker, millisecond), inserts one lead per group at slot 0 with `RETURNING`, and only when something is pending
reads the stored rows of those milliseconds and inserts the rest at free slots, for at most 3 rounds. A new
`db.bulk_insert_returning_keys` shares the bulk insert core with `bulk_insert_ignore_conflict`. Counts go on
`HandlerMetrics`, `/metrics`, the `uw-stream pipeline minute` line and a per-ticker `net_flow same-ms` line.

**Tech Stack:** Python 3.12, asyncio, asyncpg 0.32.0, pytest, ruff.

**Spec:** `docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md` (approved 2026-12-30, owner
decisions 1–5). Read "The rule" and "How" before any task: the plan does not repeat their reasoning.

## Global Constraints

- **Order (spec decision 5).** No task starts until both `feat/uw-iv-stream` and `fix/uw-stream-p4-step3` are on
  `origin/main`. Before Task 1, in `.worktrees/net-flow-same-ms`: `git fetch origin`, then
  `git rebase origin/main`. Then two checks must both pass, or stop:
  - `grep -n "async def _insert_statements" uw-stream/src/db.py` prints a line (the P4 step 3 core this plan
    extends);
  - `git cat-file -e origin/main:uw-stream/src/handlers/iv_feed.py` exits 0 (the IV stream's handler, so its edits
    to `state.py`, `rollups.py` and the test tables are in the base).
- **Branch.** `fix/net-flow-same-ms` in `.worktrees/net-flow-same-ms`. It pushes with `git push origin HEAD:main`,
  fast-forward only, after the owner's yes (Task 5).
- **uw-stream checks,** run from `uw-stream/` with `F:/dev/strike-calculator/uw-stream/.venv/Scripts/python`:
  `-m ruff check src/ tests/ conftest.py`, `-m ruff format --check src/ tests/ conftest.py`, and
  `-m pytest -q -o addopts="" -p no:cacheprovider`, all passing at the end of every task. `npm run review` seals
  the commit but runs none of these.
- **No test reaches a database** (`uw-stream/conftest.py` fails the run that tries). Mock `db` at the module
  boundary, as `tests/test_net_flow.py` and `tests/test_db_bulk.py` do. Test data is made up.
- **Owner read, Strict tier.** `net_flow.py` and `db.py` write rows that feed the lottery and Silent Boom net-flow
  reads and, later, `spx_flow`. Hold the branch until the owner says yes to the diff; if either file changes after
  the yes, ask again.
- **Push window:** 16:00–16:45 CT on a weekday, or Fri 16:00 to Sun 16:45 CT, never in the same window as another
  uw-stream push. Never set `UW_STREAM_PUSH_WINDOW_OK` without the owner's go for that override.
- **Unchanged:**
  - no migration, environment variable, table or channel;
  - `_CONFLICT_COLS` stays `["ticker", "ts"]`;
  - `bulk_insert_ignore_conflict` keeps its signature and behavior for every other handler;
  - the migration text in `api/_lib/db-migrations.ts` that says "UW emits at most one tick" is not edited (a
    shipped migration's text never changes);
  - `NetFlowHandler`'s `flush_concurrency` stays 1.
- **Pinned values (spec):**
  - slots are the millisecond plus k µs, k from 0 to 999;
  - the read takes at most 500 distinct (ticker, millisecond) pairs per statement;
  - at most 3 rounds of read, place and second insert;
  - premiums compare after `quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)`; volumes compare as `int`;
  - amounts are found by column name through `_COLUMNS.index(...)`, never by a hard-coded position.
- **Pinned names:**
  - `HandlerMetrics` fields `same_ms_kept`, `same_ms_repeats`, `same_ms_lost` (`int`, default 0) and
    `same_ms_by_ticker: dict[str, list[int]]` (`[kept, repeats, lost]`);
  - the per-ticker log line's message is `net_flow same-ms`;
  - the lost-row error is `rate_limited_log.error(scope="net_flow", kind="same_ms_lost", ...)`.
- **Mirror:** `feat/net-flow-mirror` is not touched here. It rebases onto this branch later (spec, Rollout).

## Review Focus

1. **A negative premium with a half-cent tie** (`"-1716.005"`) must equal its stored `-1716.01`: ties go away
   from zero, as Postgres rounds. Test in Task 2.
2. **A split that puts a lead and its follower in different halves** (`isolate_bad_rows`) must still store both,
   once each, with no lost row. Test in Task 3.
3. **A premium sent with fewer decimals** (`"1716"`) must equal its stored `1716.00`. Test in Task 2.
4. **A hold retry after the second insert raised:** the rows the first insert landed come back as repeats,
   nothing is written twice, and `flushed_through` moves only when a `_flush` returns. Test in Task 3.
5. **The minute line's log call raising** must leave `same_ms_by_ticker` and the baselines as they were, so the
   next line carries them (`_report`'s consume-nothing rule). Test in Task 4.

---

### Task 1: An insert that returns the keys it inserted

**Files:**

- Modify: `uw-stream/src/db.py`
- Test: `uw-stream/tests/test_db_bulk.py`

**Interfaces:**

- Consumes: the P4 step 3 insert core in `db.py` (`_insert_statements`, the bare-or-transaction gate,
  `_with_db_retry`, the `_TABLE_SHAPES` reset on a non-transient error).
- Produces:

  ```python
  async def bulk_insert_returning_keys(
      table: str,
      columns: list[str],
      rows: list[tuple[Any, ...]],
      conflict_cols: list[str],
  ) -> set[tuple[Any, ...]]:
  ```

  It returns the `conflict_cols` values, as tuples in that order, of the rows this call inserted. Its suffix is
  `ON CONFLICT (<conflict_cols>) DO NOTHING RETURNING <conflict_cols>`. Callers pass every argument by keyword, as
  they do to `bulk_insert_ignore_conflict`.

- [ ] **Step 1: Write the failing tests** in a new `class TestBulkInsertReturningKeys`.
  - **The catalog read shares `conn.fetch`.** `_read_table_shape` reads the catalog through `conn.fetch`, and the
    autouse `_empty_table_shapes` fixture in `uw-stream/conftest.py` clears `_TABLE_SHAPES` before every test. So
    each test either answers the catalog read first or seeds `_TABLE_SHAPES` for its table. To answer it, give
    `conn.fetch` a `side_effect` list whose first item is the catalog records and whose later items are the
    insert's returned records, or use the suite's `_catalog_conn` helper. An assertion on `conn.fetch` counts
    only the insert calls.
  - The tests:
    - `test_unnest_path_appends_returning_after_the_ordinal_order_and_runs_bare`: a table whose catalog answer is
      all `pg_catalog` scalar columns with a jsonb one, as `ws_net_flow_per_ticker` is (the production path). The
      insert SQL ends with `ORDER BY u.uw_unnest_ord ON CONFLICT (ticker, ts) DO NOTHING RETURNING ticker, ts`,
      `conn.transaction` is not entered, and `conn.execute` is not awaited.
    - `test_returns_only_the_keys_the_statement_returned`: two rows in, the insert's `conn.fetch` returns one
      record `{"ticker": "SPX", "ts": t1}` → `{("SPX", t1)}`.
    - `test_no_rows_make_no_call`: `rows=[]` → `set()`, and `pool.acquire` is never called.
    - `test_a_transient_error_at_acquire_retries_and_returns_the_replays_keys`: the suite's `_pool_acquiring`
      helper raises a transient error on the first acquire and succeeds on the second. Use an error the suite's
      retry tests already use → the keys of the second attempt only.
    - `test_a_transient_error_mid_transaction_returns_only_the_retrys_keys`: a `VALUES`-path table with rows over
      one chunk. Chunk 1's fetch returns `{k1}` and chunk 2's raises a transient error. On the retry, both chunks
      return nothing → `set()`. Keys from a rolled-back attempt must never leak into the result: a leaked key
      would make `_flush` treat an unwritten tick as stored.
    - `test_values_path_chunks_union_their_keys_in_one_transaction`: a `VALUES`-path table (as the suite's
      existing `VALUES` tests set one up), with rows over one chunk → `conn.transaction` entered once, and the
      result is the union of every chunk's returned keys.
    - `test_a_bad_conflict_identifier_raises_before_any_call`: `conflict_cols=["ts; drop"]` → `ValueError`, no
      acquire.

- [ ] **Step 2: Run them to verify they fail.** From `uw-stream/`, run the venv's
      `python -m pytest tests/test_db_bulk.py -q -o addopts="" -p no:cacheprovider -k ReturningKeys`. Expected:
      FAIL on the missing `bulk_insert_returning_keys`.

- [ ] **Step 3: Implement `bulk_insert_returning_keys`.**
  - It shares one core with `_insert_chunks_with_retry`: the statements are built once per attempt and the
    bare-or-transaction gate exists in exactly one place. Only how one statement runs differs:
    `conn.execute` + `parse_insert_status` there, `conn.fetch` here. Never copy the gate or its docstring.
  - Keys are gathered inside one attempt and returned only when that attempt succeeds. A retried attempt starts
    from an empty set.
  - Its docstring says why the suffix converges on a replay: `DO NOTHING` makes the replay write nothing twice,
    and a row the lost first attempt stored is missing from the set, which the caller must treat as "maybe
    stored" (`NetFlowHandler` reads it back).
  - Confirm in the installed asyncpg 0.32.0 source (`asyncpg/pgproto/codecs/datetime.pyx`, the `timestamptz`
    encoder) that microseconds are encoded, and name the function in the report.

- [ ] **Step 4: Run the uw-stream checks** (Global Constraints). Expected: all pass, including every existing
      `TestBulkInsertIgnoreConflict` test unchanged.

- [ ] **Step 5: Commit**

  ```bash
  git add -- uw-stream/src/db.py uw-stream/tests/test_db_bulk.py && git commit -F - -- uw-stream/src/db.py uw-stream/tests/test_db_bulk.py
  ```

  Subject: `feat(uw-stream): Add a bulk insert that returns the keys it inserted`, with
  `Spec: docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md` in the footer.

### Task 2: The placement rule as pure functions

**Files:**

- Modify: `uw-stream/src/handlers/net_flow.py`
- Test: `uw-stream/tests/test_net_flow.py`

**Interfaces:**

- Consumes: `_COLUMNS`, `_TS_INDEX`.
- Produces (module-level in `net_flow.py`):

  ```python
  _SLOTS_PER_MS = 1000
  _READ_PAIRS_MAX = 500
  _PLACE_ROUNDS = 3

  Amounts = tuple[Decimal, int, Decimal, int]  # ncp, ncv, npp, npv, as stored

  def _ms_floor(ts: datetime) -> datetime: ...
  def _amounts(row: tuple) -> Amounts: ...
  def _group(rows: list[tuple]) -> tuple[list[tuple], list[tuple], list[tuple]]:
      """(leads at slot 0, followers, in-flush repeats), each in flush order."""
  def _place(
      pending: list[tuple],
      stored: list[tuple[str, datetime, Amounts]],
  ) -> tuple[list[tuple], list[tuple], list[tuple]]:
      """(placed rows with their new ts, repeats, rows with no free slot), each in flush order."""
  ```

  - A lead whose `ts` is already on the millisecond is the original tuple object, not a copy.
  - A moved row is a new tuple that differs only in `ts`.
  - `_place` treats a slot as taken when a stored row or a row it placed earlier in the same call sits at exactly
    that `ts`. A pending row is a repeat when a stored row in its millisecond has equal `_amounts`.
  - None of these functions changes its input lists or tuples.

- [ ] **Step 1: Write the failing tests** (made-up values; build rows through `NetFlowHandler()._transform` as
      the suite's `_row` helper does, extending it with amount arguments):
  - `test_ms_floor_drops_sub_millisecond_microseconds`: `.003456` → `.003000`; `.003000` unchanged.
  - `test_amounts_quantize_ties_away_from_zero`: `"1716.005"` → `Decimal("1716.01")`, `"-1716.005"` →
    `Decimal("-1716.01")` (Review Focus 1), `"1716"` → `Decimal("1716.00")` (Review Focus 3).
  - `test_amounts_are_found_by_column_name`: a row with distinct values in every amount column gives
    `(ncp, ncv, npp, npv)` in that order.
  - `test_group_drops_an_equal_amount_twin_as_an_in_flush_repeat`.
  - `test_group_keeps_differing_same_ms_rows_as_a_lead_and_a_follower`.
  - `test_group_moves_a_sub_ms_lead_to_slot_0_and_keeps_an_on_ms_lead_as_the_same_object`.
  - `test_place_takes_the_lowest_free_slot_past_taken_ones`: stored at k = 0 and 1 with other amounts → the
    pending row lands at k = 2.
  - `test_place_finds_a_stored_equal_amount_row_at_any_slot_as_a_repeat`.
  - `test_place_resend_burst`: stored `(SPX, .003000, b)`; pending `[A(.003, a), B'(.003, b)]` → A placed at
    `.003001`, B' a repeat (spec, How step 2).
  - `test_place_with_all_1000_slots_taken_returns_the_row_as_no_slot`.
  - `test_functions_leave_their_inputs_unchanged`: deep copies before and after are equal, and the ids are equal.

- [ ] **Step 2: Run them to verify they fail**

  From `uw-stream/`, run the venv's `python -m pytest tests/test_net_flow.py -q -o addopts="" -p no:cacheprovider`
  (the whole file: a `-k` filter would miss some of the new names). Expected: every new test FAILS on the missing
  names, and every existing test still passes.

- [ ] **Step 3: Implement the four functions and three constants** in `net_flow.py`, with no change yet to
      `_flush`.

- [ ] **Step 4: Run the uw-stream checks.** Expected: all pass.

- [ ] **Step 5: Commit** both files by explicit path, subject
      `feat(uw-stream): Add the same-millisecond placement rule for net_flow`, spec footer as in Task 1.

### Task 3: `_flush` runs the rule, and its counts

**Files:**

- Modify: `uw-stream/src/handlers/net_flow.py`, `uw-stream/src/state.py`
- Test: `uw-stream/tests/test_net_flow.py`, `uw-stream/tests/test_flush_hold.py`,
  `uw-stream/tests/test_flush_isolation.py`, `uw-stream/tests/test_health.py`

**Interfaces:**

- Consumes: `db.bulk_insert_returning_keys` (Task 1); `db.fetch(label, sql, *args)` (already in `db.py`);
  `_ms_floor`, `_amounts`, `_group`, `_place` and the constants (Task 2).
- Produces:
  - the `HandlerMetrics` fields named in Global Constraints;
  - `_SAME_MS_READ_SQL`, a module constant in `net_flow.py` holding the spec's How step 4 statement verbatim,
    with `$1` the tickers (`text[]`) and `$2` the millisecond starts (`timestamptz[]`);
  - `_flush(rows) -> int`, returning the number of rows the two inserts wrote.

- [ ] **Step 1: Write the failing tests** in `test_net_flow.py`. Mock `db.bulk_insert_returning_keys` and
      `db.fetch` with fakes that keep a dict of stored rows, so a test can seed stored rows and see what landed:
  - `test_two_differing_ticks_in_one_flush_land_at_k0_and_k1`: `same_ms_kept` +1, `write_count` 2.
  - `test_an_exact_repeat_in_one_flush_is_written_once`: `same_ms_repeats` +1.
  - `test_a_clash_with_a_stored_row_takes_the_first_free_slot`; `test_a_stored_equal_row_is_a_repeat`.
  - `test_the_resend_burst_writes_one_row` (spec Tests list, "The resend burst").
  - `test_a_rerun_of_a_landed_flush_writes_nothing`: every row a repeat, including a shifted one.
  - `test_a_replayed_lead_is_a_repeat_with_no_second_insert_and_no_error`.
  - `test_a_row_that_loses_its_slot_is_placed_again`, and
    `test_a_row_that_loses_its_slot_three_times_is_lost_and_reported`: `same_ms_lost` +1 and one Sentry capture
    with `kind="same_ms_lost"`, through the suite's existing capture fixture.
  - `test_no_clash_and_no_skip_is_one_insert_call_and_no_read`.
  - `test_no_free_slot_is_lost_and_reported`.
  - `test_the_read_has_the_pinned_shape_and_chunks_at_500_pairs`: the SQL passed to `db.fetch` is
    `_SAME_MS_READ_SQL`; it contains `unnest(`, `w.ts >= k.ms` and `interval '1 millisecond'`, and no
    `date_trunc`; 501 pending pairs make 2 calls.
  - `test_a_sub_ms_iso_stamp_lands_at_a_free_slot_and_a_resend_is_a_repeat`.
  - `test_a_read_or_second_insert_that_raises_surfaces_and_leaves_flushed_through`: run through `_safe_flush`;
    assert what today's failure tests assert.
  - `test_same_ms_by_ticker_counts_kept_repeats_and_lost_per_ticker`.
  - `test_rows_with_no_clash_are_unchanged_byte_for_byte`: SPY and QQQ rows reach the insert as the same tuple
    objects, in order. Assert per tuple (`is`), not that the list is the caller's list: the leads list is a new
    list.
  - `test_flush_leaves_its_input_unchanged_after_a_shift`: seed a stored row so the flush shifts a follower;
    deep copies and ids of the input list and its tuples are equal before and after, and again after a second
    run of the same list.
  - In `test_flush_hold.py`, beside its `pauses` fixture so no real backoff sleeps:
    `test_net_flow_hold_retry_after_the_second_insert_raised_writes_nothing_twice` (Review Focus 4). The second
    insert raises an outage error once; the retry finds the landed leads as repeats; each tick is stored once;
    `flushed_through` moves only after the retry returns.

- [ ] **Step 2: Run them to verify they fail.** Run Task 2's command on `tests/test_net_flow.py`, then on
      `tests/test_flush_hold.py` with `-k net_flow_hold_retry`. Expected: every new test FAILS, and the existing
      ones still pass (Step 4 rewires them).

- [ ] **Step 3: Implement `_flush` and the `HandlerMetrics` fields.**
  - `_flush` follows the spec's How steps 1–6 with Task 2's functions: `_group`, then
    `bulk_insert_returning_keys` for the leads. If anything is pending, up to `_PLACE_ROUNDS` rounds of
    `db.fetch` reads (in chunks of `_READ_PAIRS_MAX` pairs), then `_place`, then `bulk_insert_returning_keys` for
    the placed rows.
  - Counts go up as each outcome is settled:
    - `same_ms_repeats` (and the ticker's index 1) when a repeat is found;
    - `same_ms_kept` (index 0) only for a placed row the second insert returned at k ≥ 1;
    - `same_ms_lost` (index 2) for a row given up.
  - `flushed_through` keeps today's rule and position: the newest of the input rows' own `ts`, set after every
    insert has returned.
  - The module docstring and the `_CONFLICT_COLS` comment state the new rule and point to the spec.
  - The `isolate_bad_rows` and `hold_on_outage` comments in `net_flow.py` still give "a DO NOTHING insert" as
    their safety argument. They now say why a re-run is safe: every row of a landed write comes back as a repeat.
  - The `HandlerMetrics` docstring in `state.py` describes the four new fields. It also says that a `_flush`
    that raises after its first insert committed has stored leads `write_count` never counts, and that the lost
    path then counts the whole batch in `lost_rows` and the `flush failed` capture though its leads are stored.
    The retry or split finds those leads as repeats.

- [ ] **Step 4: Move the other suites' `NetFlowHandler` doubles** to the new helpers, keeping each test's intent:
  - `test_flush_hold.py`:
    - in `_HOLD_TABLE` and `_REPLAY_BATCHES`, and in
      `test_an_opted_in_flush_leaves_its_rows_unchanged_when_run_again`, `NetFlowHandler` is recorded through
      `bulk_insert_returning_keys`. The double keeps a store, so the second run finds every row as a repeat;
    - `test_a_real_handler_holds_a_timed_out_batch_and_writes_it_once` runs for every handler in `_HOLDING`, so
      its doubles cover `bulk_insert_returning_keys` and `db.fetch` for `NetFlowHandler`. Check the handlers the
      IV stream added to `_HOLDING` after the rebase;
    - the reason strings in `_HOLD_TABLE` say the flush is now an insert with `RETURNING`, plus a read and a second
      insert on a clash.
  - `test_net_flow.py`'s own `insert` fixture and its `flushed_through` tests move to the new helpers:
    - `test_flushed_through_takes_newest_ts_after_a_successful_flush` asserts that the rows handed to the insert
      are the caller's tuples (per tuple `is`), not that the list is `rows`;
    - `test_flushed_through_counts_rows_the_insert_skipped_as_conflicts` gets a `db.fetch` double that returns the
      skipped rows as stored with equal amounts, so they are repeats and the mark still moves.
  - `test_flush_isolation.py`:
    - in `test_net_flow_split_moves_the_mark_to_the_newest_row_written`, the insert double becomes
      `bulk_insert_returning_keys`;
    - `_ISOLATE_TABLE`'s `NetFlowHandler` reason drops "DO NOTHING insert" for the new flush;
    - add `test_net_flow_split_separating_a_lead_and_its_follower_stores_both_once` (Review Focus 2).
  - `test_health.py`:
    - `_net_flow_rows(n)` builds `n` rows with real tickers, distinct stamps and real amounts;
    - `test_metrics_reports_handler_counters_under_handlers` and
      `test_metrics_reports_the_flush_stats_and_both_queue_high_waters` mock `bulk_insert_returning_keys`, plus a
      `db.fetch` double that returns the skipped row as stored, for "written 2 of 3";
    - the one-element tuples `[(4,), (5,)]` become real rows from `_net_flow_rows`, so the failure is the
      insert double's `QueryCanceledError`, as the test means, and not an `IndexError` in `_group`;
    - their expected counters stay what each test means to show.

- [ ] **Step 5: Run the uw-stream checks.** Expected: all pass.

- [ ] **Step 6: Probe against a real Postgres** (not a test; nothing is committed from it).
  - Set up as P4 step 3's plan does (`docs/superpowers/plans/2026-12-29-uw-stream-p4-step3.md`, Task 1 Step 2):
    a PGlite socket server, or `docker run --rm -p 127.0.0.1:<port>:5432 postgres:<Neon's major>`, in a fresh
    `mktemp -d` outside the repo. Python runs with `-I`. No package goes into the repo, and nothing is deleted.
  - Create `ws_net_flow_per_ticker` and `ws_net_flow_per_ticker_cov_uq` from the DDL in migrations #121 and
    #210 (`api/_lib/db-migrations.ts`).
  - Point `db.get_pool` at an `asyncpg.create_pool` on that server, with `init=db._init_connection`, and run the
    real `NetFlowHandler._flush`. Pass means:
    - (a) two differing ticks at one (ticker, millisecond) are stored at `.000` and `.001`;
    - (b) running the same flush again stores nothing and counts every row a repeat;
    - (c) a premium `"-1716.005"` is stored as `-1716.01`, and a re-run finds it as a repeat;
    - (d) a sub-millisecond ISO stamp is stored at slot 0 of its millisecond;
    - (e) with rows in two adjacent milliseconds, `_SAME_MS_READ_SQL` returns only the asked millisecond's rows;
    - (f) the insert's SQL text, with `RETURNING` after the unnest `ORDER BY`, runs without a syntax error.
  - Write the results to a note in the plan's workspace and cite it in the report. A failed check is a blocker
    for this task.

- [ ] **Step 7: Commit** the six files by explicit path, subject
      `fix(uw-stream): Keep a second net_flow tick that shares its millisecond`, spec footer as in Task 1.

### Task 4: Counts on /metrics and the minute line, and the docs

**Files:**

- Modify: `uw-stream/src/health.py`, `uw-stream/src/pipeline_stats.py`, `uw-stream/src/rollups.py` (the
  `ready` docstring only), `uw-stream/README.md`
- Test: `uw-stream/tests/test_health.py`, `uw-stream/tests/test_pipeline_stats.py`

**Interfaces:**

- Consumes: the `HandlerMetrics` fields from Task 3.
- Produces: `/metrics` `handlers.<name>` gains `same_ms_kept`, `same_ms_repeats` and `same_ms_lost`. The minute
  line's `net_flow` entry gains the same three names as deltas, present only when one is non-zero. There is one
  `net_flow same-ms` info line per minute when the dict is non-empty. Its `extra` holds `minute_utc` (ISO) and
  `tickers`, which maps each ticker to `[kept, repeats, lost]`.

- [ ] **Step 1: Write the failing tests:**
  - `test_health.py`: `/metrics` lists the three counters for a handler, read from `HandlerMetrics`.
  - `test_pipeline_stats.py`:
    - `test_the_net_flow_entry_carries_same_ms_deltas_when_non_zero`;
    - `test_an_entry_with_no_same_ms_change_is_unchanged` (exact dict);
    - `test_a_minute_whose_only_change_is_a_same_ms_count_is_logged` (`_had_activity`);
    - `test_the_per_ticker_line_is_logged_and_its_dict_cleared`;
    - `test_no_per_ticker_line_when_the_dict_is_empty`;
    - `test_a_raising_minute_line_consumes_neither_the_dict_nor_the_baselines`: no per-ticker line goes out
      either (Review Focus 5);
    - `test_a_raising_per_ticker_line_still_applies_step_3`: the minute line went out, so the baselines move and
      the dict is cleared. That minute's per-ticker counts are dropped, never counted twice.

- [ ] **Step 2: Run them to verify they fail.** Run Task 2's command with `tests/test_health.py` and
      `tests/test_pipeline_stats.py` in place of `tests/test_net_flow.py`. Expected: every new test FAILS on the
      missing fields, and the existing ones still pass.

- [ ] **Step 3: Implement.**
  - `health.py` adds the three counters beside `flush_rows`.
  - `pipeline_stats.py`:
    - `_Baseline` gains the three fields;
    - `_handler_entry` adds the deltas when non-zero;
    - `_had_activity` counts them;
    - `_report` builds the per-ticker line in its step 1. In step 2 it logs it after the minute line, never
      before. Step 3 clears `same_ms_by_ticker` with the baselines.
    - If the minute line raises, nothing is consumed (today's rule). If only the per-ticker line raises, step 3
      runs in full, so no count is ever logged twice.
  - `rollups.ready`'s docstring adds the one more exception to rule (a) (spec, Readers).
  - `README.md`'s net_flow section states the rule, the counts and the lines, and the rule (a) note.

- [ ] **Step 4: Run the uw-stream checks.** Expected: all pass.

- [ ] **Step 5: Commit** the six files by explicit path, subject
      `feat(uw-stream): Report net_flow same-millisecond counts per minute and per ticker`, spec footer as in
      Task 1.

### Task 5: Before the push (controller, no implementer)

- [ ] **Step 0: Hand-off to the lottery streaming detector.**
  - `docs/superpowers/specs/2026-12-29-lottery-streaming-detector-design.md` re-reads `ws_net_flow_per_ticker`
    with a 60 s overlap and merges rows "by their key". Its plan (in `.worktrees/lottery-streaming-core`) has not
    chosen the key yet.
  - Once this fix ships, a key of (ticker, ts) read as a JS Date collides: the Neon driver drops microseconds, so
    slots `.003000` and `.003001` look equal, and the kept tick drops out of the detector's sums.
  - Tell that work, by a message to its session or through the owner, never by editing its worktree: the merge
    key must tell two rows of one millisecond apart, for example by the row `id` or `ts` read as text with
    microseconds.
- [ ] **Step 1: Whole-branch review.** A `code-reviewer` on the branch against the spec, Strict tier. Fix rounds
      until it returns `pass`.
- [ ] **Step 2: The read's plan on prod**, read-only, between 05:00 and 18:00 CT.
  - Run `EXPLAIN (ANALYZE, BUFFERS)` of `_SAME_MS_READ_SQL` with 500 real (ticker, millisecond) pairs, the chunk
    cap. Run `EXPLAIN (GENERIC_PLAN)` of its `$1`/`$2` text too (PostgreSQL 16 and later). Check that
    `ws_net_flow_per_ticker_cov_uq` is valid (`pg_index.indisvalid`).
  - Pass, in both plans: a nested loop over `unnest` that probes an index once per pair, with both `ts` bounds
    in the `Index Cond` (a `Memoize` between is fine). The expected probe is an index-only scan on
    `ws_net_flow_per_ticker_cov_uq` with `ticker` in the `Index Cond` too. A probe on
    `ws_net_flow_per_ticker_ts_idx` with `Filter: ticker = k.ticker` also passes, since it reads one
    millisecond across all tickers.
  - Stop the push on: any `Seq Scan` of the table; a hash or merge join that takes the whole table; either `ts`
    bound under `Filter` instead of `Index Cond`; or, under `ANALYZE`, more than about 100 ms for the 500 pairs.
- [ ] **Step 3: Alert routing.** Checked 2026-12-30 ~23:55 CT, read-only:
  - `rate_limited_log.error` tags the event `component=<scope>`, `kind=<kind>`, at error level, so a lost row is
    `component=net_flow`, `kind=same_ms_lost`.
  - No issue rule targets `component=net_flow`. Rule 6347141 ("queue dropped or lost rows") matches
    `component=backpressure` only.
  - It would email only through rule 3176627 (new or existing high-priority issues), if Sentry rates the issue
    high. That rating is unverified.
  - In the owner message, ask whether to add a "uw-stream: same-ms lost rows (every event)" rule. Re-check the
    rules before the push in case they changed.
- [ ] **Step 4: Owner read.** One message:
  - what `_flush` does today and what it will do, with one example;
  - what goes wrong if it is mistaken;
  - the diff of `net_flow.py` and `db.py`.
    Hold the branch until the owner says yes.
- [ ] **Step 5: Push** in the first uw-stream window after the yes: `git fetch origin`, rebase if needed (re-run
      the checks and the gate after a rebase), then `git push origin HEAD:main`. Watch the deploy, and the first
      minute lines after the open.

### Task 6: After it ships (controller, no code)

- [ ] **Step 1: Re-run the collision test** (`docs/tmp/net-flow-repair/collision-multi.mjs`) on each of the
      first sessions after the ship. Expected:
  - rows tried minus rows stored roughly equals `same_ms_repeats`, leaving out minutes with a held, split,
    retried (`db transient error; retrying`, label `bulk_insert_returning_keys:ws_net_flow_per_ticker`) or
    failed `net_flow` flush (a failed flush can leave its leads stored without counting them), and the minute
    after each (a retry counts its repeats when it returns, which can be past the minute boundary);
  - SPX's websocket matches REST in every non-reset minute;
  - the `net_flow same-ms` lines show the kept ticks are SPX or SPXW.
- [ ] **Step 2: Extra delta or revision.** For each kept SPX tick: if the websocket now matches REST in that
      minute, it was an extra delta. If it overshoots by about the tick's amounts, it was a revision; go to Step 4.
- [ ] **Step 3: B2 back to the owner** after 3 sessions in a row that match (owner decision 4), with the
      sessions' tables.
- [ ] **Step 4: If the hypothesis is wrong:**
  - revert the fix at once, push, and tell the owner (a revert of a shipped change does not wait);
  - count the shifted rows with `ts >= '<the ship time>' AND extract(microseconds FROM ts)::bigint % 1000 <> 0`.
    The `ts` bound matters: no shifted row is older than the ship, and without it the query scans the whole
    table;
  - ask the owner whether to delete them. Nothing deletes them without that yes.
- [ ] **Step 5: The mirror.** When `feat/net-flow-mirror` rebases onto this fix:
  - rewrite its spec's §3 sentence about `ON CONFLICT` keeping one copy;
  - gate its `live` mode on shadow results showing equal amounts on conn5's and conn8's copies (spec, Rollout).
- [ ] **Step 6: The follow-up audit** (spec, open question 4). Suggest to the owner, as its own task, an audit
      that lists every uw-stream `ON CONFLICT` key that includes a time column and says whether its source can
      send two rows at one stamp.
