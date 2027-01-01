# uw-stream P4 Step 3 (unnest inserts) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** Write every uw-stream bulk insert as one fixed-text `INSERT … SELECT … FROM unnest(…)` per table, so
asyncpg names and caches it and a batch of any size is one bare statement, instead of a `VALUES` statement whose
text changes with the row count.

**Architecture:** `_insert_chunks_with_retry` (`uw-stream/src/db.py`) reads each table's column types from
`pg_catalog` on first use and keeps them for the process. It sends one unnest statement when every inserted column
is a built-in scalar type and the table has no array column; otherwise it builds today's chunked `VALUES`
statements, unchanged. The three public helpers (`bulk_insert_ignore_conflict`, `bulk_upsert_replace`,
`bulk_upsert_if_newer`) keep their signatures and suffixes; the Periscope helper is not touched.

The shape already runs in production: `_SAVE_TALLY_SQL` in `uw-stream/src/futures_front_month.py` sends
`unnest($1::text[], $2::date[], $3::text[], $4::bigint[])` through `db.execute`, bare, through Neon's pooler. One
cost the statement count hides: asyncpg 0.32.0 has built-in array codecs only for `oid[]` and `text[]`
(`init_array_codecs`, `protocol/codecs/array.pyx`), so the first unnest statement on each new pool connection runs
asyncpg's type introspection (`Connection._introspect_types`: a look-up query, plus a `jit` read and set around it
when the server has `jit`), cached per connection after that. A warm connection pays nothing extra; a fresh one
(the open, and each hourly night write, since the pool closes connections idle for 300 s) pays two or three more
round trips once.

**Tech Stack:** Python 3.12, asyncio, asyncpg 0.32.0, orjson, pytest, ruff. Probe only: PGlite with
`@electric-sql/pglite-socket` (Node 24), outside the repo.

**Spec:** `docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md`, sections "P4: as measured again (Task 9,
after Step 2)" (the measurement and the owner's decision to build), "P4: step 3", "P4: owner read" and "P4:
files". This plan is the addendum that the Tier 2 plan's Task 9 Step 3 calls for.

## Global Constraints

- **Order and timing.** Task 1 builds nothing and may run before Tier 2b unit 3 lands (that push is Wed 12-30
  16:02 CT); its Neon read needs 05:00–18:00 CT. Tasks 2 and 3 start only after unit 3 is live. One implementer
  at a time.
- **Branch.** This plan and the spec edits go to `main` first (docs only; no uw-stream file changes, so no
  redeploy). The code goes on `fix/uw-stream-p4-step3`, made in `.worktrees/uw-stream-p4-step3` with
  `git switch -c fix/uw-stream-p4-step3 origin/main`, and pushes with `git push origin HEAD:main`, fast-forward
  only.
- **uw-stream checks,** run from `uw-stream/` with `F:/dev/strike-calculator/uw-stream/.venv/Scripts/python`:
  `-m ruff check src/ tests/ conftest.py`, `-m ruff format --check src/ tests/ conftest.py`, and
  `-m pytest -q -o addopts="" -p no:cacheprovider`, all passing. `npm run review` seals the commit but runs none
  of these.
- **No test reaches a database** (`uw-stream/conftest.py` fails the run that tries). Test data is made up. The
  probes are not tests: they run outside the repo against a loopback server.
- **Owner read, Strict tier** (spec, "P4: owner read"): `db.py` writes `ws_option_trades`, which feeds Take-It.
  Hold the branch until the owner says yes to the diff; if `db.py` changes after the yes, ask again.
- **Push window:** 16:00–16:45 CT on a weekday (or Friday 16:00 to Sunday 16:45 CT), never in the same window as
  another uw-stream push (the IV feed's stream half ships Thu 12-31 16:00 CT; the Sentry December cleanup has a
  uw-stream task after Tier 2b). Never set `UW_STREAM_PUSH_WINDOW_OK` without the owner's go for that override.
- **Unchanged:** no migration, env var or table; asyncpg stays 0.32.0; `MAX_CACHEABLE_STATEMENT_SIZE` and the
  bare-or-transaction gate stay as Step 2 built them (owner decision 2026-12-23, "Bare only when small"); the
  `VALUES` builder `_build_multi_row_insert` and `_chunked_rows` stay for the `VALUES` path.
- **Pinned values:** the ordinal column is named `uw_unnest_ord`; cast types come from
  `format_type(a.atttypid, -1)`, never from `format_type(…, NULL)` or `::regtype` (both print `character` for
  `bpchar`, and a cast to `character` is `character(1)`, which truncates silently); json and jsonb columns travel
  as `text[]`.
- **Probe hygiene:** every probe directory is a fresh `mktemp -d` outside the repo; no package is added to the
  repo; Python runs with `-I`; nothing is deleted.

## Review Focus

1. **A value longer than its `varchar(n)` or `char(n)` column** must still fail with 22001, as `VALUES` does
   today, and never be cut short by the cast. Pinned by Task 2's catalog-query test and by probe check (d) in
   Tasks 1 and 3.
2. **A jsonb value orjson cannot dump** (a `Decimal` inside a dict, a set) must stay a row-data error, so the
   split isolates that row as it does today. Today the codec fails inside asyncpg, which raises
   `asyncpg.exceptions.DataError` (SQLSTATE 22000, `protocol/prepared_stmt.pyx`); a dump done before the call would
   raise a plain `TypeError` and lose the whole batch. Pinned by a Task 2 test.
3. **A row of the wrong width** must raise `ValueError` naming the row before anything is sent; transposing rows
   with `zip` would silently drop the extra values. Pinned by a Task 2 test.
4. **The table changing under a running process** (a column widened from `integer` to `bigint`, a table created
   after boot) must be picked up: the flush after a failed one reads the catalog again. Pinned by Task 2 tests.
5. **A huge batch** (the night slot's hour of held futures bars, an outage hold's minutes of option trades) must
   be one statement, with no chunking, and still go through the size gate. Pinned by a Task 2 test (30,000 rows,
   one `execute`) and timed by probe check (e).

---

### Task 1 (controller): Probe the hand-built statements

Builds nothing in the repo. Records its result in the spec before Task 2 starts.

**Interfaces:**

- Produces: a spec note "P4: step 3 probe (2026-12-…)" with the checks below and their results, and a scratch
  directory with the nine tables' DDL that Task 3's probe reuses.

- [ ] **Step 1: Read the nine tables' definitions from production (05:00–18:00 CT).** With the read-only Neon MCP
      (project `muddy-hall-17114172`), for `ws_flow_alerts`, `futures_blocks`, `futures_bars`, `ws_gex_strike_expiry`,
      `interval_ba_alerts`, `interval_ba_live_settings`, `ws_net_flow_per_ticker`, `dark_pool_prints` and
      `ws_option_trades`: each column's `format_type(atttypid, atttypmod)`, `format_type(atttypid, -1)`, `attnotnull`,
      default (`pg_get_expr(adbin, adrelid)`), `typcategory`, `typtype` and type schema; every unique index
      (`pg_get_indexdef`); every CHECK constraint (`pg_get_constraintdef` where `contype = 'c'`); and
      `SELECT version()`, `SHOW jit` and `SHOW work_mem`. Write `CREATE TABLE` (with the CHECK constraints) and
      `CREATE UNIQUE INDEX` statements to a fresh `mktemp -d`. Expected: the two `interval_ba_*` tables show a `typcategory = 'A'` column; every column of the
      other seven is a `pg_catalog` base type (if one is not, that table takes `VALUES` and the note says so).
- [ ] **Step 2: Start the server.** In a second fresh `mktemp -d`:
      `npm install @electric-sql/pglite @electric-sql/pglite-socket`, then a small Node script that starts a `PGLiteSocketServer` on 127.0.0.1. Connect
      with `asyncpg.connect(…, ssl=False)` from the uw-stream venv and register `db._init_connection`'s codecs. If
      asyncpg cannot connect, use `docker run --rm -p 127.0.0.1:<port>:5432 postgres:<Neon's major>` instead and say
      so in the note.
- [ ] **Step 3: Run the checks.** For each of the seven unnest tables, create two copies from the DDL. Build a
      batch from that handler's test fixtures (its `_transform` over the frames in its `tests/` file), with at least
      one NULL in a nullable column and, where the table has one, a jsonb value of each kind (dict, list, str). Write
      the batch with today's `VALUES` statement into copy A and with the hand-built unnest statement (shape below) into
      copy B. Pass means:
  - (a) the two copies hold the same rows over the inserted columns (`EXCEPT` both ways, selecting only the
    columns the handler writes, returns nothing), jsonb included; the `DEFAULT now()` columns (`received_at`,
    `updated_at`, `ingested_at`) differ between copies by design and are left out;
  - (b) writing the batch a second time returns the same `INSERT 0 N` from both, and for `ws_gex_strike_expiry`
    and `futures_blocks` the update branch applies alike (change one non-key value and compare again);
  - (c) each unnest statement is at most `MAX_CACHEABLE_STATEMENT_SIZE` characters and is the same text for a
    1-row and a 500-row batch;
  - (d) a value one character too long for each `varchar(n)` and `char(n)` column fails with 22001 in both forms,
    and a `numeric(p,s)` overflow fails with 22003 in both;
  - (e) a made-up 30,000-row `futures_bars` batch writes as one unnest statement, and so does a made-up
    5,000-row `ws_option_trades` batch (`BACKLOG_BATCH_MAX` in `handlers/base.py`) with about 1 KB of
    `raw_payload` a row, whose `ORDER BY` sort is wide enough to pass the default `work_mem`; record each time
    beside the chunked `VALUES` time, and say if the second is slower;
  - (f) the catalog read used in Task 2 (the SQL below) returns `is_array` true for a column of each
    `interval_ba_*` table.

  The unnest statement's shape (one line, shown wrapped):

  ```sql
  INSERT INTO t (a, j) SELECT u.a, u.j::jsonb
  FROM unnest($1::bigint[], $2::text[]) WITH ORDINALITY AS u(a, j, uw_unnest_ord)
  ORDER BY u.uw_unnest_ord ON CONFLICT (a) DO NOTHING
  ```

- [ ] **Step 4: Record the result** in the spec under "P4: step 3" with Edit: the server used, Neon's version,
      checks (a) to (f), the timing, and any table that will take `VALUES`. If (a), (b) or (d) fails, stop and bring
      it to the owner before Task 2.

### Task 2: The unnest path in `db.py`, test first

**Files:**

- Modify: `uw-stream/src/db.py` (`_insert_chunks_with_retry` and new private helpers beside it)
- Modify: `uw-stream/conftest.py` (one autouse fixture)
- Test: `uw-stream/tests/test_db_bulk.py` (new class `TestUnnestInsert`; the shared double `_mock_pool_with_conn`)
- Modify (doubles only): `uw-stream/tests/test_futures_blocks_handler.py` (`_recording_conn`),
  `uw-stream/tests/test_handlers.py` (`test_drain_flush_does_not_retry`'s connection)

**Interfaces:**

- Consumes: `_validate_identifier`, `_build_multi_row_insert`, `_chunked_rows`, `_with_db_retry`,
  `is_transient_db_error`, `_orjson_dumps_str`, `MAX_CACHEABLE_STATEMENT_SIZE`, `parse_insert_status`, `log`
  (all in `db.py` today).
- Produces (all private to `db.py`):
  - `@dataclass(frozen=True, slots=True) class _TableShape`: `found: bool` (the catalog returned rows),
    `columns: frozenset[str]` (every live column), `cast_types: Mapping[str, str]` (column → its
    `format_type(atttypid, -1)`, only for columns whose type is a `pg_catalog` base type and not an array) and
    `has_array_column: bool`. A table the catalog does not find is `_TableShape(False, frozenset(), {}, False)`.
  - `_TABLE_SHAPES: dict[str, _TableShape]` and `_LOGGED_PATHS: dict[str, str]`, process caches bounded by the
    fixed set of tables the handlers write.
  - `async def _read_table_shape(conn: asyncpg.Connection, table: str) -> _TableShape`: one `conn.fetch` of the
    catalog SQL below with `table` as `$1`.
  - `def _unnest_cast_types(shape: _TableShape, columns: Sequence[str]) -> tuple[list[str] | None, str]`: the
    cast type per column, in order, with reason `"ok"`; or `None` (take `VALUES`) with the first reason that
    applies, in this order: `"table_not_found"` (not `found`), `"array_column"` (`has_array_column`),
    `"column_not_in_catalog"` (a column not in `columns`), `"type_not_builtin"` (a column not in `cast_types`).
  - `_build_unnest_insert`, the statement and one list per column:
    `def _build_unnest_insert(table: str, columns: Sequence[str], cast_types: Sequence[str],`
    `rows: Sequence[tuple], *, suffix: str = "") -> tuple[str, list[list[Any]]]`.

The catalog SQL (exact; `format_type(…, -1)` is the Global Constraints value, and the booleans avoid decoding
`"char"` columns):

```sql
SELECT a.attname,
       format_type(a.atttypid, -1) AS cast_type,
       t.typcategory = 'A' AS is_array,
       (t.typtype = 'b' AND n.nspname = 'pg_catalog') AS builtin_base
FROM pg_attribute a
JOIN pg_type t ON t.oid = a.atttypid
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
```

- [ ] **Step 1: Keep the existing tests on the `VALUES` path.** Give every connection double that drives a bulk
      helper a `fetch = AsyncMock(return_value=[])` (the catalog finds no table, so `VALUES`): in
      `test_db_bulk.py`'s `_mock_pool_with_conn` only when the test has not already set an `AsyncMock` `fetch`; in
      `test_futures_blocks_handler.py`'s `_recording_conn`; in `test_handlers.py`'s `test_drain_flush_does_not_retry`.
      Add a conftest autouse fixture `_empty_table_shapes` that resets `db._TABLE_SHAPES` and `db._LOGGED_PATHS` to
      empty dicts with `monkeypatch`, looking `db` up in `sys.modules` as `_empty_gauge_registry` does. The futures
      blocks handler tests stay on `VALUES` on purpose: they test which rows the handler binds; the unnest form of its
      upsert is tested in `test_db_bulk.py`.

- [ ] **Step 2: Write the failing tests** in `TestUnnestInsert` (`test_db_bulk.py`). The double's `fetch` answers
      catalog rows as dicts with `attname`, `cast_type`, `is_array`, `builtin_base`; `execute` answers `"INSERT 0 N"`.
  - `test_builds_one_fixed_statement`: with rows `[(1, "x"), (3, None)]`,
    `_build_unnest_insert("t", ["a", "b"], ["bigint", "text"], rows, suffix="ON CONFLICT (a) DO NOTHING")`
    returns `[[1, 3], ["x", None]]` and exactly this text, on one line:

    ```sql
    INSERT INTO t (a, b) SELECT u.a, u.b FROM unnest($1::bigint[], $2::text[]) WITH ORDINALITY
    AS u(a, b, uw_unnest_ord) ORDER BY u.uw_unnest_ord ON CONFLICT (a) DO NOTHING
    ```

  - `test_statement_text_does_not_depend_on_row_count`: the same text for 1 row and for 30,000 rows.
  - `test_json_columns_travel_as_orjson_text`: for a `jsonb` column and a `json` column, values `{"k": 1}`,
    `[1, 2]`, `"s"`, `None` go as `_orjson_dumps_str(v)` for each non-None value and `None` for `None`; the SQL
    has `$2::text[]` and `u.j::jsonb` (and `::json` for the json column).
  - `test_undumpable_json_value_is_row_data`: a dict holding a `Decimal` raises
    `asyncpg.exceptions.DataError` whose message names the row index and the column, `db.is_row_data_error(exc)`
    is true, and `conn.execute` was never awaited.
  - `test_wrong_width_row_names_the_row`: rows `[(1, "x"), (2,)]` raise `ValueError` matching
    `row 1 has 1 values, expected 2`, before any `execute`.
  - `test_a_list_in_a_scalar_column_is_row_data`: a `list`, `tuple`, `dict` or `set` value in a non-json column
    raises `asyncpg.exceptions.DataError` naming the row and column, before any `execute`. (asyncpg would read a
    list as a sub-array, and `unnest` flattens it, so `[x]` would be written as `x`; today the scalar codec
    refuses it with 22000.)
  - `test_a_column_named_like_the_ordinal_is_refused`: a column `uw_unnest_ord` raises `ValueError`.
  - `test_rows_keep_their_order`: the column lists come out in the input order (option_trades sorts by its key
    first; gex sorts before its upsert).
  - `test_unnest_when_every_column_is_a_builtin_scalar`: through `bulk_insert_ignore_conflict`, the executed SQL
    starts `INSERT INTO t (a, b) SELECT`.
  - `test_values_kept_for_a_table_with_an_array_column`: the catalog also lists a `text[]` column that is not
    inserted; the executed SQL contains `VALUES (`.
  - `test_values_kept_for_a_type_outside_pg_catalog`, `test_values_kept_when_a_column_is_not_in_the_catalog` and
    `test_values_kept_when_the_table_is_not_found` (`fetch` returns `[]`): each executes `VALUES`.
  - `test_catalog_query_keeps_the_column_typmod_out_of_the_cast`: the fetched SQL contains
    `format_type(a.atttypid, -1)` and is passed `"t"`.
  - `test_catalog_read_once_per_table`: two flushes of `t` → `conn.fetch.await_count == 1`.
  - `test_shape_forgotten_after_a_non_transient_postgres_error`: the first `execute` raises
    `asyncpg.exceptions.UniqueViolationError`; the call raises it; the next flush reads the catalog again
    (`await_count == 2`).
  - `test_shape_kept_through_a_transient_retry`: `execute` raises `ConnectionDoesNotExistError` once, then
    succeeds (sleep patched); `fetch` awaited once.
  - `test_catalog_read_failure_propagates`: `fetch` raises a non-transient `PostgresError`; the call raises it and
    `execute` is never awaited.
  - `test_huge_batch_is_one_bare_statement`: 30,000 rows of 16 columns through `bulk_insert_ignore_conflict` →
    `conn.execute.await_count == 1` and `conn.transaction` not called.
  - `test_statement_over_the_cacheable_size_keeps_its_transaction`: a made-up table whose unnest text is over
    `MAX_CACHEABLE_STATEMENT_SIZE` (many long column names) runs inside `conn.transaction()`.
  - `test_upsert_if_newer_on_unnest` and `test_upsert_replace_on_unnest`: the executed SQL is the unnest form
    ending in today's suffix, for `bulk_upsert_if_newer` with `futures_blocks`' columns,
    `version_col="reported_at"` and `touch_col="updated_at"` (ending
    `WHERE (EXCLUDED.reported_at >= futures_blocks.reported_at OR futures_blocks.reported_at IS NULL)`), and for
    `bulk_upsert_replace`.
  - `test_path_logged_once_per_table`: two flushes of `t` log one `db insert path` record with `table="t"` and
    `path="unnest"`; a table that takes `VALUES` logs `path="values"` with its `reason` (`array_column`,
    `type_not_builtin`, `column_not_in_catalog` or `table_not_found`).

- [ ] **Step 3: Run them and see them fail.**
      `-m pytest tests/test_db_bulk.py -q -o addopts="" -p no:cacheprovider -k Unnest`: fail on the missing
      helpers.

- [ ] **Step 4: Implement.** In `_insert_chunks_with_retry`'s `_attempt`, on the acquired connection: take the
      table's shape from `_TABLE_SHAPES`, or read it with `_read_table_shape` and store it; decide with
      `_unnest_cast_types`; build the statement(s) once per attempt, since the shape is known only on the attempt's
      connection (a retry rebuilds; retries are rare) (unnest: one statement; `VALUES`: today's chunked list); then
      today's gate (`len(statements) == 1 and len(sql) <= MAX_CACHEABLE_STATEMENT_SIZE` runs bare,
      anything else in one `conn.transaction()`). Around the `_with_db_retry` call, an
      `asyncpg.exceptions.PostgresError` that `is_transient_db_error` rejects pops the table from `_TABLE_SHAPES`
      and is re-raised. In `_build_unnest_insert`: validate the table, every column (`_validate_identifier`) and the
      ordinal name; check each row's width before transposing; dump json and jsonb values with
      `_orjson_dumps_str`, turning a dump failure into `asyncpg.exceptions.DataError` that names the row and column;
      refuse a `list`, `tuple`, `dict`, `set` or `frozenset` in any other column the same way.
      Log `db insert path` (`table`, `path`, `reason`) when the decided path differs from `_LOGGED_PATHS[table]`.
      Update the docstrings that describe the write: `_insert_chunks_with_retry` (which path a table takes and why,
      and that a failed statement makes the next flush read the catalog again: during a split, at most one extra
      catalog round trip per failed sub-call), `bulk_insert_ignore_conflict` ("one multi-row INSERT per chunk"),
      `bulk_upsert_replace` (the row-lock order its gex caller's sort relies on now rests on
      `ORDER BY u.uw_unnest_ord` in the unnest path) and the module docstring. Rename nothing public.

- [ ] **Step 5: Run the uw-stream checks** (Global Constraints): all pass, the existing tests unchanged apart
      from Step 1's doubles.

- [ ] **Step 6: Commit** the five files by path, `git add -- <paths> && git commit -F - -- <paths>`, with the
      subject `perf(uw-stream): Write bulk inserts as one cached unnest statement per table` and a `Spec:` footer.

### Task 3: README and the probe with the real helpers

**Files:**

- Modify: `uw-stream/README.md` (the pipeline line "handler → multi-row INSERT … ON CONFLICT → Neon" and the
  "Handlers" bullet that says "chunked multi-row `INSERT … ON CONFLICT` (not `COPY`, not `executemany`)")

**Interfaces:**

- Consumes: Task 2's branch; Task 1's DDL directory and server.

- [ ] **Step 1: Update the README.** The pipeline line ends
      "handler → `INSERT … SELECT … FROM unnest(…) ON CONFLICT` → Neon"; the Handlers bullet says each table gets one fixed-text unnest statement, types read from
      `pg_catalog` once per process, and that a table with an array column (`interval_ba_alerts`,
      `interval_ba_live_settings`) keeps chunked multi-row `VALUES`.
- [ ] **Step 2: Re-run Task 1's checks (a) to (e) with the real helpers.** Against the loopback server, with a
      pool made like `init_pool`'s (`init=_init_connection`, `reset=_no_reset`,
      `max_cacheable_statement_size=MAX_CACHEABLE_STATEMENT_SIZE`, and `max_size=1`, since the socket server serves
      one connection at a time): call the branch's `db.bulk_*` for copy B and `origin/main`'s `db.py` (loaded from
      `git show origin/main:uw-stream/src/db.py` as a separate module) for copy A, with the same batches, the one pool
      object set as both modules' pool. Pass: (a) to (e) as in Task 1, plus one `db insert path`
      line per table, `unnest` for the seven and `values` for the two `interval_ba_*` tables. Record the result in
      the spec beside Task 1's with Edit.
- [ ] **Step 3: Commit** the README by path: `docs(uw-stream): Describe the unnest insert path`.

### Task 4 (controller): Review, owner read, push, first-flush watch

- [ ] **Step 1: Review.** Strict tier: `code-reviewer` on Sonnet over the branch, every fix reviewed again until
      `pass`; then the whole-branch review on Opus.
- [ ] **Step 2: Rebase and re-probe.** `git fetch origin && git rebase origin/main` (after unit 3 and the IV
      feed's stream half). Any new call site of the three helpers that landed since joins Task 3's probe for its
      table; re-run the uw-stream checks and `npm run review`.
- [ ] **Step 3: Owner read.** One message: what a flush sends today and after (one `option_trades` flush of 285
      rows as the example: today one 32 KB statement prepared fresh, inside `BEGIN`/`COMMIT`; after, on a warm
      connection, one cached statement with 16 array parameters, no transaction; a fresh connection's first one also
      pays asyncpg's type look-up once), what goes wrong if it is mistaken (every flush of a table
      fails, and the split loses the batch row by row until the revert lands), the probe results, and the diff of
      `db.py`. Hold the branch until the owner's yes.
- [ ] **Step 4: Push** in the first allowed window after the yes (Global Constraints), on a weekday whose next
      morning is a trading session, so the watch sees the open: `git push origin HEAD:main`.
- [ ] **Step 5: Watch.** Right after the deploy: lease, 9/9 sockets, no `flush failed`, `flush split recovered`,
      `shape_reject` or `db transient error` lines, Sentry quiet. 17:00–19:15 CT: `futures_trades` flushes (each
      minute until 18:00, then the first held night slot at 19:00, `NIGHT_START_HOUR_CT` in `night_window.py`) and
      `futures_blocks` when it writes, each with its `db insert path` line. 08:30–08:45 CT next morning:
      `option_trades`, flow-alerts, net_flow, gex_strike_expiry and
      off_lit_trades flush, each with `path="unnest"`; `interval_ba_live_settings` (written once per process, on the first Interval B/A flush,
      `_record_live_settings_once` in `interval_ba.py`) and
      `interval_ba_alerts` (only when an alert fires) with `path="values"` when they write.
      The `db insert path` line is keyed by table. The shared option-trade handler and its SPY, SPXW and QQQ
      subclasses all write `ws_option_trades` (`_TABLE` in `handlers/option_trades.py`; the subclasses are in
      `handlers/interval_ba.py`), so there is one line for that table, from whichever writes first.
- [ ] **Step 6: Revert if the first flushes fail.** After the rebase (Step 2), list the SHAs with
      `git log --format=%h <rebased base>..<rebased tip> -- uw-stream/` (newest first), write the list into this
      step, and dry-run the revert once, in a scratch worktree, with the uw-stream suite. To revert:
      `git revert --no-commit <that list>`, then one commit, `revert(uw-stream): Return bulk inserts to VALUES`,
      then push. The list leaves out the spec and plan commits, which touch other files. Use the recorded list,
      not a range up to `HEAD`: a later `uw-stream/` commit from other work would fall inside such a range.
      Outside the window the pre-push hook refuses it; the override needs the owner's go (open question 1). Then tell
      the owner what failed.
- [x] **Step 7: Record** an "As built" note in the spec's "P4: step 3" with Edit: commits, deploy id, push time,
      what the watch saw.

### Task 5 (controller): Measure once more and close P4

- [ ] **Step 1:** On the first full session after the push, repeat Task 9's measurement (Tier 2 plan, Task 7
      method: 390 minute lines, 08:30–14:59 CT, per-handler mean, max and share).
      Add any flush of 2,000 or more rows (a drain after a hold) that happens in the window, with its flush
      time: a minute line whose `batch_max` is 2,000 or more shows one, and that line's `flush_max_s`, the
      minute's longest flush, is its time or an upper bound on it (for `futures_trades`, `batch_max` counts
      prints, not the bars written). This checks the no-cap ruling's Linux inference.
- [ ] **Step 2:** Record "P4: as measured after Step 3" in the spec with Edit: the table, the bar, and the change
      against the 12-28 and 12-29 tables. P4 closes. If `option_trades` is still over the bar, bring the numbers to
      the owner; no further step is planned.

---

## Open questions (defaults in bold)

1. **The revert's push-window override.** A failure would show first at 17:00 CT (futures) or 08:30 CT
   (options), both outside the 16:00–16:45 window, and the pre-push hook refuses a uw-stream push then. Default:
   **at the owner read, ask the owner for a go to set `UW_STREAM_PUSH_WINDOW_OK` for that one revert commit
   only.** Other choice: ask when the failure happens, and lose rows until the owner answers.
2. **A fallback to `VALUES` on a statement-level error** (class 42, 0A, or 26000 from the unnest statement), which
   would heal a live failure without a revert. Default: **no**: the spec chose the revert, the probe and the
   watch cover it, and a silent fallback would hide a failing statement.

## Calls made in this plan (the owner may overrule any)

- A table's shape is read on first use on the flush's own connection, kept for the process, and forgotten after
  any non-transient Postgres error from that table's write (the next flush reads it again). A catalog answer of
  "no such table" is kept too, so `VALUES` is used until a write fails.
- A failed catalog read propagates like a failed write (retried when transient); there is no `VALUES` fallback.
- One `db insert path` info line per table per process, and again only if the path changes.
- The futures blocks handler tests stay on `VALUES`; the unnest form of `bulk_upsert_if_newer` is tested in
  `test_db_bulk.py`.
- The evening watch reads `futures_trades` and `futures_blocks`, not `off_lit_trades` (the spec's bullet was
  corrected: `off_lit_trades` writes only 08:30–15:00 CT).
- No permanent pglite test of the catalog SQL. One could run it the way
  `api/__tests__/futures-front-month-python-sql-pglite.test.ts` runs `futures_front_month.py`'s SQL, but it needs a
  `guarded` rule for `uw-stream/src/db.py` in `scripts/_lib/gate-plan.mjs` and a sixth file. Task 2's test pins
  the SQL text (`format_type(a.atttypid, -1)`), and probe checks (d) and (f) run it against Postgres once.

## Review log

- **Review 1 (spec-reviewer, opus, 2026-12-29): ready.** Ten findings, all the author's, settled here:
  `_TableShape` gained `found` and `columns`, and the decision returns its reason, so the four logged reasons are
  distinguishable; the architecture names asyncpg's per-connection type introspection for array types (only
  `oid[]` and `text[]` are built in, checked in `protocol/codecs/array.pyx`) and cites `_SAVE_TALLY_SQL` as the
  shape already live through the pooler, and the owner-read example says "warm connection"; a list or other
  container in a scalar column is refused as row data (asyncpg would read a list as a sub-array); probe check (a)
  compares only the inserted columns, Step 1 copies the CHECK constraints and reads `jit` and `work_mem`, and
  check (e) also times a wide 5,000-row option-trades batch; statements are built once per attempt; three more
  docstrings are updated; the watch windows allow for the 19:00 night slot and an alert that may not fire; Task
  3's probe shares one pool of size 1; and a permanent pglite test of the catalog SQL was weighed and left out
  (above).
