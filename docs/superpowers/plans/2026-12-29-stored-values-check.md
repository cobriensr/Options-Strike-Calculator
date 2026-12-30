# Daily stored-values check: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task (the owner's standing choice). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every night, compare what Neon stored for the last session with what it normally stores, and email the owner when something looks broken.

**Architecture:** Small modules in `nightly/src/`: a table list, a reader that turns one table's session into figures, a pure judge that compares them with a rolling history, and a run layer that ties them together. A hand-run CLI (Phase 1) and a nightly step (Phase 2) both call the run layer. History, reports and open findings are files in R2 under `research/stored-values/`.

**Tech Stack:** Python 3.12, psycopg2, boto3 through `ResearchStore`, sentry-sdk 2.78.0, pytest; Vitest and pglite for the two cross-language tests. No new package.

**Spec:** `docs/superpowers/specs/2026-12-29-stored-values-check-design.md`, approved by the owner on 2026-12-29. "Changes made while planning" at its end lists where this plan refines it.

## Global Constraints

- **Reads Neon, never writes it.** Every connection sets `default_transaction_read_only=on` and a 60 s statement timeout. Any write goes to R2 under `research/stored-values/`, or to a local folder.
- **No test reaches a real database, R2 or Sentry.** `nightly/conftest.py` blocks database connections; mock `connect_db` at the module that uses it, as `test_outcome_check.py` does.
- **No stored value leaves for Sentry**, a log line or a commit: names, counts, shares, ratios and dates only. Test data is made up.
- **Identifiers never come from outside.** Table and column names reach SQL only from `TABLES` or `information_schema`, through `_ident`. Everything else is a query parameter.
- **No migration, env var, cron, Sentry monitor or alert rule.** Thresholds are named constants in the module that uses them.
- `StepResult.counts` holds plain ints of 0 or more; `detail` is a fixed phrase, because it is part of a Sentry fingerprint.
- **Pushes:** after 15:00 CT and outside 07:15–12:30 UTC. Never set `NIGHTLY_PUSH_WINDOW_OK`.
- **No Neon query from this machine between 18:00 and 05:00 CT.**
- **Nightly checks**, run from the worktree's `nightly/` with the main checkout's `nightly/.venv` Python (called `$PY` below): `$PY -m pytest <files>`, `$PY -m ruff check src/ tests/ conftest.py`, `$PY -m ruff format --check src/ tests/ conftest.py`. Run the whole nightly suite once before each commit. Tasks 1, 2, 7, 8 and 10 also need `npm run review`: they change JS, or a Python file the commit gate seals (`stored_values_tables.py`, `stored_values_sql.json`, `constants.py`).
- Each task ends with a `code-reviewer` pass (full tier, Sonnet) and one commit. Nothing here is an owner read: no migration, login code, trade math or research ledger.

## Review Focus

Five things the design implies that would bite the owner first. Each has a test in the task named.

1. **A night that runs out of time.** Finished tables are saved, unfinished ones go first next time, and one slow table can't hold up the rest every night (Task 5).
2. **NaN or infinity in a numeric column.** Counted as empty; the other figures and the history file survive (Tasks 2 and 5).
3. **Clock changes, half days and Monday's futures session.** No finding on a healthy one (Tasks 2 and 4).
4. **The same session judged twice**, as on the Saturday after a Friday holiday. Nothing changes and nothing is emailed (Tasks 5 and 8).
5. **A column that is dropped, or a group that vanishes, while its finding is open.** The dropped column's finding closes; the vanished group's stays open (Task 5).

## Files

| File                                                                                              | Responsibility                                                             | Task        |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----------- |
| `nightly/src/stored_values_tables.py`                                                             | `TABLES` and `SKIPPED`: every base table, once                             | 1           |
| `api/__tests__/stored-values-tables.test.ts`                                                      | Fails when a migration adds a table the list doesn't have                  | 1           |
| `scripts/_lib/gate-plan.mjs`, its test, `.github/workflows/ci.yml`                                | Run the two cross-language tests when either side changes                  | 1, 2        |
| `nightly/src/stored_values_figures.py`                                                            | Builds and runs the queries; returns figures                               | 2           |
| `nightly/src/resources.py`                                                                        | `open_db`: read-only and timeout options                                   | 2, 8        |
| `nightly/tests/fixtures/stored_values_sql.json`, `api/__tests__/stored-values-sql-pglite.test.ts` | Run the built SQL on a real Postgres engine with made-up rows              | 2           |
| `nightly/src/stored_values_accepted.py`                                                           | Accepted findings, restarts and known-broken sessions                      | 3           |
| `nightly/src/stored_values_judge.py`                                                              | History per series, and the rules. Pure                                    | 3, 4        |
| `nightly/src/stored_values_run.py`                                                                | Which sessions are due, open findings, history file, report and email text | 5           |
| `nightly/src/stored_values_cli.py`                                                                | The hand-run command                                                       | 6           |
| `nightly/src/stored_values_step.py`, `constants.py`, `pipeline.py`                                | The nightly step                                                           | 8           |
| `nightly/src/monitoring.py`                                                                       | `report_stored_values`                                                     | 10          |
| `nightly/README.md`, `docs/LOCAL_DEV.md`                                                          | How to run it, what an alert means, and what a new table needs             | 1, 6, 8, 10 |

---

## Phase 1a: reading

### Task 1: The table list

**Files:** Create `nightly/src/stored_values_tables.py`, `nightly/tests/test_stored_values_tables.py`, `api/__tests__/stored-values-tables.test.ts`. Modify `scripts/_lib/gate-plan.mjs` (`AREA_PATTERNS.guarded`, `RULES`), `scripts/_lib/gate-plan.test.mjs`, `.github/workflows/ci.yml` (the `app` filter, beside `nightly/src/constants.py`), `docs/LOCAL_DEV.md` ("Adding a migration").

**Interfaces, produces:**

```python
Kind = Literal["feed", "daily", "events"]

@dataclass(frozen=True)
class Table:
    name: str
    kind: Kind
    cut: Literal["cash", "cme"] = "cash"
    day: str | None = None           # DATE column naming the session
    ts: str | None = None            # timestamptz column
    checks_day: bool = False         # `day` must be the ET date of `ts`
    group: tuple[str, ...] = ()      # SQL expressions; the label is their text joined by one space
    must: tuple[str, ...] = ()       # group labels that must have rows
    window: tuple[str, str] | None = None  # "HH:MM" CT, first and last minute, both included;
                                           # an end before the start crosses midnight
    lag: Literal[0, 1] = 0
    keeps: tuple[int, Literal["days", "weekdays"], str] | None = None
                                     # rows go at this UTC time on the Nth day after the session
    where: str | None = None         # fixed SQL condition; only these rows are read
    by_ticker: str | None = None     # leading index column to walk
    sampled: bool = False
    silent: bool = True              # False turns `silent` off
    trial: bool = False              # findings of the SLOW_RULES stay out of the email (Task 11)
    tape_columns: tuple[str, ...] = ()
    signed: tuple[tuple[str, str], ...] = ()     # (group label or "*", column)
    ignore: Mapping[str, str] = field(default_factory=dict)  # column -> reason; `id` is always ignored

TABLES: dict[str, Table]    # built from a tuple of Table(...)
SKIPPED: dict[str, str]     # name -> reason
```

The entries are Appendix A, word for word. Keep the file parseable from TypeScript: each entry is `Table("name", …)` with the name as its first argument, and `SKIPPED` is one literal dict.

- [ ] **Step 1: Write the failing Python tests** in `test_stored_values_tables.py`:
  - `test_every_table_is_listed_once`: no name appears twice in the tuple behind `TABLES`, and `TABLES` and `SKIPPED` share none.
  - `test_each_entry_can_be_cut`: every entry has `day` or `ts`; every `feed` has `ts`; `window`, `checks_day` and `sampled` need `ts`, and `checks_day` also needs `day`.
  - `test_every_exception_has_a_reason`: no empty string in `SKIPPED` or in any `ignore`.
  - `test_the_row_filter_is_only_where_it_was_decided`: `strike_exposures` and `market_snapshots` are the only entries with a `where`.
  - `test_only_a_trimmed_table_can_be_on_trial`: every entry with `trial` has `keeps`.
  - `test_no_column_is_both_ignored_and_judged`: `ignore` shares no name with `tape_columns` or with the columns in `signed`.
- [ ] **Step 2: Write the failing TypeScript test** in `stored-values-tables.test.ts`, with two plain functions over file text, so made-up input can test them:
  - `tablesIn(migrations: string, db: string): Set<string>` applies, in file order, `CREATE TABLE [IF NOT EXISTS] x`, `DROP TABLE [IF EXISTS] x [CASCADE]` and `ALTER TABLE x RENAME TO y`. Views don't count. The base tables in `api/_lib/db.ts` (`market_snapshots`, `analyses`, `outcomes`, `schema_migrations`) count.
  - `listedIn(python: string): Set<string>` reads both structures.
  - Real files: the two sets are equal. A missing name fails with `Add "x" to TABLES or SKIPPED in nightly/src/stored_values_tables.py`; an extra one with `"x" is listed but no migration creates it`.
  - Made-up input: a created then dropped table isn't expected; one dropped and created again is, as `periscope_analyses` and `push_subscriptions` are today; a renamed one is expected under its new name; a new `CREATE TABLE` fails by name.
- [ ] **Step 3: Run both, see them fail.** `$PY -m pytest tests/test_stored_values_tables.py`; `npx vitest run api/__tests__/stored-values-tables.test.ts`.
- [ ] **Step 4: Write the module from Appendix A.** Run both again: they pass. Count once by hand: 57 checked, 48 skipped, 105 in all.
- [ ] **Step 5: Wire the gate, in both directions.** The test reads all three files as text, so no import graph links it to any of them.
  - _The Python side:_ add the module to `AREA_PATTERNS.guarded`, give it a `RULES` row naming the TypeScript test, and add it to the `app` filter in `ci.yml`.
  - _The migration side:_ add the test to the `api/_lib/db-migrations.ts` row in `RULES`, and add a row for `api/_lib/db.ts`. Without this, a migration that adds a table passes `npm run review` and fails in CI.
  - Extend `gate-plan.test.mjs`: `['nightly/src/stored_values_tables.py', 'guarded']`, and the tests expected for each of the three paths.
- [ ] **Step 6: Add to `docs/LOCAL_DEV.md`, "Adding a migration":** "A new table also needs a line in `nightly/src/stored_values_tables.py`; `stored-values-tables.test.ts` fails without it. That file is a nightly watch path, so push after 15:00 CT."
- [ ] **Step 7: `npm run review`, then commit** `feat(nightly): List every table for the stored-values check`.

### Task 2: Reading one session

**Files:** Create `nightly/src/stored_values_figures.py`, `nightly/tests/test_stored_values_figures.py`, `nightly/tests/fixtures/stored_values_sql.json`, `api/__tests__/stored-values-sql-pglite.test.ts`. Modify `nightly/src/resources.py`, `nightly/tests/test_config.py`, and the gate files from Task 1.

**Interfaces, consumes:** `Table`, `TABLES`, `SKIPPED`. **Produces:**

```python
# resources.py. open_db applies direct_dsn; connect_db(settings) keeps its exact call and goes through it
@contextmanager
def open_db(database_url: str, *, statement_timeout_ms: int = DB_STATEMENT_TIMEOUT_MS,
            read_only: bool = False) -> Iterator[connection]

# stored_values_figures.py
STATEMENT_TIMEOUT_MS = 60_000
TABLE_LIMIT_SECONDS = 120        # one table's session
COLUMNS_PER_QUERY = 100          # training_features has about 187; Postgres allows 1,664 outputs

@dataclass(frozen=True)
class Column:
    name: str
    kind: Literal["number", "boolean", "array", "other"]

@dataclass(frozen=True)
class GroupRows:
    rows: int
    moments: int = 0
    first_min: int | None = None  # wall-clock minutes after the session's start
    last_min: int | None = None
    wrong_day: int = 0
    outside: int = 0

@dataclass(frozen=True)
class ColumnFigures:
    rows: int
    empty: int
    zero: int = 0
    negative: int = 0
    low: float | None = None
    high: float | None = None
    total: float | None = None
    size: float | None = None     # average of abs(x)
    moments: int = 0
    zero_moments: int = 0         # moments where every row is zero

@dataclass(frozen=True)
class SessionFigures:
    session: date
    groups: Mapping[str, GroupRows]                     # label -> rows; "" when the table has no group
    columns: Mapping[tuple[str, str], ColumnFigures]    # (label, column)
    empty_windows: int = 0                              # sampled tables only

@dataclass(frozen=True)
class PairDay:
    session: date
    traded: frozenset[str]
    lottery: frozenset[str]
    silent_boom: frozenset[str]

class OutOfTime(Exception): ...      # stop_at passed; the table is left for next time
class ConnectionLost(Exception): ... # Neon dropped the connection twice; the same
class TableTooSlow(Exception): ...   # TABLE_LIMIT_SECONDS passed; the table is `not checked`

def load_columns(conn) -> dict[str, tuple[Column, ...]]
def session_bounds(table: Table, session: date) -> tuple[datetime, datetime]
def sample_windows(session: date) -> list[tuple[datetime, datetime]]
def readable(table: Table, session: date, now: datetime) -> bool      # `now` is aware
def read_session(conn, table, columns, session, *, stop_at: float,
                 only: Container[str] | None = None) -> SessionFigures
def read_etf_ratio(conn, session) -> dict[str, tuple[int, int]]   # "SPX" -> (minutes, most common ratio's count)
def read_pairs(conn, session) -> PairDay

class Source(Protocol):    # what the run layer reads from: Neon, or figures saved by the CLI (Task 6)
    def columns(self) -> Mapping[str, tuple[Column, ...]]: ...
    def has(self, table: Table, session: date) -> bool: ...
    def session(self, table: Table, session: date, *, only: Container[str] | None = None) -> SessionFigures: ...
    def etf_ratio(self, session: date) -> dict[str, tuple[int, int]]: ...
    def pairs(self, session: date) -> PairDay: ...
class NeonSource:          # the functions above, over one connection
    def __init__(self, connect: Callable[[], AbstractContextManager[connection]], *, stop_at: float) -> None
```

**Decisions the signatures don't show:**

- **Column kinds** come from `information_schema.columns` joined to `tables` with `table_type = 'BASE TABLE'` and `table_schema = 'public'`. Integers, `numeric`, `real` and `double precision` are `number`; `boolean` is read as 0 or 1; an `ARRAY` of numbers (`udt_name` in `_int2`, `_int4`, `_int8`, `_float4`, `_float8`, `_numeric`) is `array`; everything else, pgvector's `USER-DEFINED` included, is `other` and gets only `empty`.
- **Session filter:** the `day` column, unless the cut is `cme` and the table has a `ts`; then, and when there is no `day`, `ts >= start AND ts < end`. `cash` runs from ET midnight to the next ET midnight, `cme` from 17:00 CT the calendar day before to 16:00 CT.
- **A value is cleaned once:** `NULLIF(NULLIF(NULLIF(x::float8, 'NaN'), 'Infinity'), '-Infinity')`. A boolean is read as `x::int::float8`, because Postgres has no cast from boolean to float.
- **Outside its window** compares the row's CT wall-clock minute `m` with the window's first and last: `m < first OR m > last`, or `m < first AND m > last` when the window crosses midnight (`futures_bars`, 17:00 to 15:59).
- **`where`** is added to every statement for its table, the ticker walk included.
- **`readable`** is false from the moment `keeps` names, worked out from the session's date: the Nth calendar day, or the Nth weekday (Monday to Friday, holidays included, as the cleanup crons run).
- **Two levels of grouping, so no sort and no `count(distinct)`:** first by label and `ts`, then by label. A table with no `ts` has one level and `moments` = 0.

```sql
WITH moment AS (
  SELECT g, t, count(*) AS n,
         count(*) FILTER (WHERE wrong_day) AS wrong, count(*) FILTER (WHERE outside) AS outside,
         count(v0) AS v0_n, count(*) FILTER (WHERE v0 = 0) AS v0_z, count(*) FILTER (WHERE v0 < 0) AS v0_neg,
         min(v0) AS v0_lo, max(v0) AS v0_hi, sum(v0) AS v0_sum, sum(abs(v0)) AS v0_abs   -- … v1, v2
  FROM (SELECT concat_ws(' ', <group exprs>) AS g, <ts> AS t, <wrong day> AS wrong_day,
               <outside window> AS outside, <cleaned column> AS v0 FROM <table> WHERE <session>) r
  GROUP BY g, t)
SELECT g, sum(n)::bigint, count(t)::bigint, min(t), max(t), sum(wrong)::bigint, sum(outside)::bigint,
       sum(v0_n)::bigint, sum(v0_z)::bigint, sum(v0_neg)::bigint, min(v0_lo), max(v0_hi),
       sum(v0_sum), sum(v0_abs), count(*) FILTER (WHERE v0_z = n)::bigint                 -- … v1, v2
FROM moment GROUP BY g
```

- **Sums are rounded to 9 significant digits**, because the order Postgres adds floats in can change the last ones and `copied` compares them.
- **An array column gets its own query**, with `unnest` in the `FROM` and its items as the rows. A group whose arrays are all NULL or empty comes back as all empty.
- **`by_ticker`** walks the index for its tickers, then runs the query once per ticker:

```sql
WITH RECURSIVE k(v) AS (
  (SELECT <col> FROM <table> ORDER BY <col> LIMIT 1)
  UNION ALL
  SELECT (SELECT <col> FROM <table> WHERE <col> > k.v ORDER BY <col> LIMIT 1) FROM k WHERE k.v IS NOT NULL)
SELECT v FROM k WHERE v IS NOT NULL
```

- **Sample windows** are one minute long, starting 15 min, 2 h and 4 h 30 min after the open and 10 min before the close. One that starts at or after the close is dropped. `empty_windows` counts those with no rows.
- **`NeonSource` survives one dropped connection.** When a read fails and `conn.closed` is set, it connects again and reads that session again. A second drop in the same run raises `ConnectionLost`. `has` is `readable`, with the clock read at that moment, since a cleanup can pass during a run.
- **A group expression that is NULL is left out of the label**, which is what `concat_ws` does.
- **Time is checked before every query:** past `stop_at` raises `OutOfTime`; past `TABLE_LIMIT_SECONDS` for this table raises `TableTooSlow`.
- **`read_etf_ratio`** joins `index_candles_1m` (SPX, NDX) to `etf_candles_1m` (SPY, QQQ) on `timestamp` and groups by `round(i.close / e.close, 4)`. **`read_pairs`** takes distinct `ticker` from `ws_option_trades` in the sample windows, and distinct `underlying_symbol` from `lottery_finder_fires` and `silent_boom_alerts` for the date.

- [ ] **Step 1: Write the failing tests for the pure parts:**

| Test                                                   | Input                                                                | Expected                                                                         |
| ------------------------------------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `test_cash_session_bounds`                             | 2026-12-28; 2026-11-02, the Monday after the clocks go back          | 05:00Z to 05:00Z the next day, both days                                         |
| `test_cme_session_bounds`                              | Mondays 2026-11-02 and 2026-12-28; Tuesday 2026-12-29                | Monday starts Sunday 23:00Z and ends Monday 22:00Z; Tuesday starts Monday 23:00Z |
| `test_minutes_use_the_wall_clock`                      | First row 14:30Z on 2026-12-28 and 13:30Z on 2026-07-06, cash        | 570 both times                                                                   |
| `test_sample_windows_drop_the_third_on_an_early_close` | 2026-12-28, then 2026-12-24                                          | ET starts 09:45, 11:30, 14:00, 15:50; then 09:45, 11:30, 12:50                   |
| `test_readable_follows_keeps`                          | `ws_option_trades` at 07:15Z on Tuesday 2026-12-29                   | Monday 12-28 yes, Thursday 12-24 no                                              |
| `test_readable_ends_at_the_cleanup`                    | `ws_gex_strike_expiry`, Monday 12-28: Tuesday 11:59Z, 12:00Z         | Yes, no                                                                          |
| `test_readable_counts_weekdays`                        | `gexbot_snapshots`, Friday 2026-12-18: Monday 12:15Z, Tuesday 12:15Z | Yes, no                                                                          |
| `test_a_window_can_cross_midnight`                     | 17:00–15:59 CT: rows at 17:00, 23:30, 15:59 and 16:30                | Only 16:30 is outside                                                            |
| `test_column_kinds`                                    | `numeric`, `boolean`, `_float4`, `text`, `_text`, `USER-DEFINED`     | number, boolean, array, other, other, other                                      |
| `test_ident_refuses_anything_but_a_plain_name`         | `x"; DROP`, `Ünïcode`, `""`                                          | `ValueError`                                                                     |

- [ ] **Step 2: Write the failing tests for the reader**, with a MagicMock connection: 187 columns make two queries with the same groups; an empty session returns empty mappings; a wholly NaN column (rows 390, `v0_n` 0) comes back `empty` 390, `low` None; `only` limits the columns; the clock past `stop_at` raises `OutOfTime` before the next `execute`; a ticker walk that passes 120 s raises `TableTooSlow`; a psycopg2 error on an open connection propagates unchanged. For `NeonSource`: a connection that closes on table 3 is opened again once and table 3 is read; a second drop raises `ConnectionLost`.
- [ ] **Step 3: Write the failing tests for `open_db`** in `test_config.py`: `read_only=True, statement_timeout_ms=60_000` sends `options="-c statement_timeout=60000 -c default_transaction_read_only=on"`. `test_connect_db_sets_timeouts_and_autocommit_and_closes` stays as it is and still passes.
- [ ] **Step 4: Run them, see them fail, write the code, see them pass.**
- [ ] **Step 5: Prove the SQL on a real engine.** `test_the_sql_fixture_is_current` builds the statements for five made-up tables and compares them with `stored_values_sql.json` (SQL text plus parameters; `UPDATE_SQL_FIXTURE=1` rewrites the file). The five: grouped with a window that crosses midnight, `checks_day` and a `where`; no group and no `ts`, with a boolean column; per ticker, with the walk; sampled; one with an array column. `stored-values-sql-pglite.test.ts` creates those tables, turns `%(name)s` into `$n`, runs each statement and checks hand-worked figures. Its rows include a moment where every row is zero, one where only some are, a NaN, an Infinity, a NULL, a row on the wrong day, one outside the window and one on each side of midnight inside it, a row the `where` leaves out, a true and a false, and tickers `$TICK` and `BRK.B`.
- [ ] **Step 6: Add the fixture to the gate files**, as in Task 1 Step 5.
- [ ] **Step 7: `npm run review`, the nightly suite, commit** `feat(nightly): Read a session's stored values as figures`. **Push Tasks 1 and 2** after 15:00 CT.

## Phase 1b: judging

### Task 3: History, exceptions, and the rules that need no history

**Files:** Create `nightly/src/stored_values_accepted.py`, `nightly/src/stored_values_judge.py`, `nightly/tests/test_stored_values_accepted.py`, `nightly/tests/test_stored_values_judge.py`.

**Interfaces, consumes:** Task 1's `Table`, Task 2's figures. **Produces:**

```python
# stored_values_accepted.py. column or group None means every one.
@dataclass(frozen=True)
class Accept:   # this rule is fine here, for good
    table: str; column: str | None; group: str | None; rule: str; reason: str; added: date
@dataclass(frozen=True)
class Restart:  # units changed, or a repair rewrote old rows: normal starts again at `since`
    table: str; column: str | None; group: str | None; since: date; reason: str; added: date
@dataclass(frozen=True)
class Broken:   # known-bad sessions, first to last, never counted as healthy
    table: str; column: str | None; group: str | None; first: date; last: date; reason: str
@dataclass(frozen=True)
class Exemptions:
    accepts: tuple[Accept, ...] = (); restarts: tuple[Restart, ...] = (); broken: tuple[Broken, ...] = ()
    def accepted(self, finding: "Finding") -> bool
    def is_broken(self, table: str, group: str, column: str, session: date) -> bool
EXEMPTIONS = Exemptions()       # filled by the sweep, Task 7

# stored_values_judge.py
RECENT_SESSIONS = 10
HEALTHY_SESSIONS = 20
WHOLE = "*"                      # the table total, as a group label
Rule = Literal["no rows", "unknown table", "not checked", "wrong day", "outside its window",
               "never negative", "dead column", "gone", "silent", "few rows", "started late",
               "stopped early", "empty", "zero", "frozen", "copied", "size",
               "index is a multiple of its ETF", "input without output"]
@dataclass(frozen=True)
class Finding:
    table: str; group: str; column: str; rule: Rule; session: date; note: str
    @property
    def key(self) -> tuple[str, str, str, str]          # table, group, column, rule
@dataclass
class Entry[F]:
    session: date; figures: F; flagged: bool = False; early_close: bool = False
@dataclass
class Series[F]:
    recent: list[Entry[F]]; healthy: list[Entry[F]]     # both oldest first
    def push(self, entry: Entry[F]) -> None
@dataclass
class TableHistory:
    judged: date | None = None; tape_judged: date | None = None; seed_through: date | None = None
    groups: dict[str, Series[GroupRows]]; columns: dict[tuple[str, str], Series[ColumnFigures]]

def judge_session(table: Table, figures: SessionFigures, history: TableHistory, exemptions: Exemptions,
                  *, tape: bool = False) -> list[Finding]
```

`stored_values_accepted.py` imports `Finding` for typing only, so the two modules don't import each other. `tape=True` judges `tape_columns` only and leaves the groups alone. Early closes and the trading day before come from `calendar_nyse` (`EARLY_CLOSE_DATES`, `previous_trading_day`).

**How a session is judged:** push one entry per series, then run the rules, then flag. `push` appends to `recent`; when that makes 11, the oldest leaves and joins `healthy` if it is unflagged and not an early close, and `healthy` keeps its last 20. A group on file with no rows tonight gets a zero-row entry; its columns get none. An accepted finding is dropped before anything is flagged, so accepted sessions stay healthy. `Broken` flags at `push`. A finding flags every session it counted; one about a whole group flags all that group's columns too. The `*` series holds the table's rows in all, and only `no rows` and `silent` use it.

**One finding per column and session:** the first that applies of `empty`, `zero`, `frozen`, `copied`, `size`, `dead column`. `never negative` is separate.

- [ ] **Step 1: Write the failing history tests.** Helpers `col(i, **changes)` and `rows(i, **changes)` make a healthy 390-row session `i` whose `total` moves a little each day.
  - `test_a_session_joins_the_healthy_list_when_it_is_ten_old`: after 10 pushes `healthy` is empty; after 11 it holds the first.
  - `test_flagged_and_early_close_sessions_never_join`.
  - `test_the_healthy_list_keeps_its_last_twenty`.
  - `test_broken_sessions_never_join`, with a `Broken` range over three sessions.
- [ ] **Step 2: Write the failing rule tests:**

| Rule                 | Raises                                                                                                     | Does not raise                                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `no rows`            | A feed with no rows: one finding, group `*`. `SPX` in `must` and absent. `empty_windows` 1                 | An `events` table with no rows. A `must` group when the whole table is already `no rows`                                    |
| `wrong day`          | `wrong_day` 1                                                                                              | 0                                                                                                                           |
| `outside its window` | `outside` 1                                                                                                | 0                                                                                                                           |
| `never negative`     | A signed pair with `negative` 0 in its last 5 sessions, over 50 or more non-empty rows                     | 4 sessions. One negative among the 5. 49 rows over the 5. A pair not in `signed`                                            |
| `dead column`        | 10 sessions all empty; all zero; or one non-empty value throughout. An all-false boolean in a group of 390 | 9 sessions. Two values over 10 sessions. A boolean in a group with a median under 10 rows (a rare flag, such as `big_down`) |

- [ ] **Step 3: Write the failing exception tests:** an `Accept` silences its own rule and column and no other; `None` matches every column; every entry's `rule` is a `Rule`, its `table` is in `TABLES`, and its `reason` isn't empty.
- [ ] **Step 4: Run, see them fail, write the code, see them pass, run the nightly suite, commit** `feat(nightly): Keep a stored-values history and judge what needs none`.

### Task 4: The rules that compare with normal

**Files:** Modify `nightly/src/stored_values_judge.py`, `nightly/tests/test_stored_values_judge.py`.

**Interfaces, produces:**

```python
MIN_HEALTHY = 5
USUALLY_THERE = 0.8          # 16 of 20
NORMALLY = 0.9
FEW_ROWS_SHARE = 0.5
TIME_DRIFT_MINUTES = 30
SHARE_JUMP = 0.20
MIN_ROWS = 10                # under this median, a group is small
SMALL_GROUP_RUN = 3
SIZE_FACTOR = 3.0
SHIFT_SESSIONS = 5
SILENT_SESSIONS = 3
MANY_GROUPS = 10
PAIR_SESSIONS = 20
SLOW_RULES: frozenset[Rule]  # need several sessions: the table below, `dead column`, `never negative`

def judge_ratio(ratios: Mapping[str, tuple[int, int]], session: date) -> list[Finding]
def judge_pairs(days: Sequence[PairDay]) -> list[Finding]
```

**The rules, exactly.** All need 5 healthy sessions. "Usual" is the median of the healthy list.

| Rule                            | Raises when                                                                                                                                                                                                                                                                                                                                                  | Where                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `gone`                          | The group has rows in 80% of healthy sessions and none now, and isn't already `no rows`                                                                                                                                                                                                                                                                      | `feed` and `daily`, not sampled                              |
| `silent`                        | Series `*` has rows in 80% of healthy sessions and none in the last 3                                                                                                                                                                                                                                                                                        | `events` with `silent`                                       |
| `few rows`                      | Rows under half the usual. On an early close, usual × (open to early close ÷ 390)                                                                                                                                                                                                                                                                            | `feed` and `daily`, not sampled; not `cme` on an early close |
| `started late`, `stopped early` | First or last minute over 30 from the usual, on the late or early side only. On an early close the usual last minute moves earlier by the same amount as the close                                                                                                                                                                                           | `feed`, not sampled; not `cme` on an early close             |
| `empty`                         | `empty / rows` ≥ usual + 0.20 and above every healthy session. A small group needs it 3 sessions running                                                                                                                                                                                                                                                     | All                                                          |
| `zero`                          | The same for `zero / rows`, or for `zero_moments / moments` when a moment has more than one row on average. Also `zero_moments` of 1 or more, when `rows / moments` is `MIN_ROWS` or more and every healthy session has `zero_moments` 0                                                                                                                     | All                                                          |
| `frozen`                        | `low == high` over 10 or more non-empty rows, and `low != high` in 90% of healthy sessions                                                                                                                                                                                                                                                                   | `feed` and `daily`                                           |
| `copied`                        | `low`, `high` and `total` equal the entry before, that entry is the trading day before, 10 or more non-empty rows, and 90% of healthy neighbours differ. In a small group the 10-row minimum doesn't apply; instead the same three must be equal in every column that normally changes, and there must be 3 or more such columns; one finding, for the group | `feed` and `daily`                                           |
| `size`                          | `size` over 3 × the largest healthy or under ⅓ of the smallest, over 10 or more non-empty rows; or the median of the last 5 over 3× either way from the healthy median (flags all 5). All-zero and all-empty sessions are left out. A small group uses only the second                                                                                       | `feed` and `daily`; never on an early close                  |

- **Ten or more groups with rows in the session:** a group in `must` is still judged on its own. Every other group raises `few rows`, `size`, `started late` and `stopped early` only when at least half of those that had rows that session, and have 5 healthy ones, move the same way; then each group that moved is a finding. Groups with no rows that day don't count, because many names have a same-day expiry only on some weekdays.
- **`judge_ratio`:** 30 or more shared minutes and one ratio in more than half of them. Table `index_candles_1m`, group `SPX` or `NDX`, column `close`.
- **`judge_pairs`:** exactly 20 days on file, a ticker in `traded` on all 20 and in `lottery` on none; the same for `silent_boom`. Table is the output table, group is the ticker.

- [ ] **Step 1: Write the failing table-of-bugs test**, `test_each_long_lived_bug_is_caught`, parametrized over the design's 18 rows ("Which long-lived bugs it would have caught"), each case named for its bug: 40 healthy sessions, the bug from session 41, and the rule named there on the first session it can fire. Each case has the real bug's shape, not a stronger one: "All-zero strike ladders" is 78 moments of 60 rows with one all-zero moment. The two `dead column` cases have no healthy past, because those columns were never filled: they are empty, or false, from the first session, and the finding comes on the 10th.
  - `test_a_named_group_is_judged_alone`: in a table of 87 tickers, `SPX` (in `must`) at 6× its size is one finding, and so is `SPX` with its last row at noon.
  - `test_half_of_the_groups_present_is_enough`: 87 tickers on file, 40 with rows tonight, 20 of those at 6× is 20 findings; 19 is none.
- [ ] **Step 2: Write the failing quiet tests**, all with no finding: 40 healthy sessions of a feed, of a one-row-a-day table and of a futures feed; 300 healthy one-row sessions; an early close on a cash feed (210 rows, last row three hours sooner) and on futures; one ticker of 87, not in `must`, at 6× its size; a column empty for its first 7 or 9 sessions, then filled; a `copied` match against an entry that isn't the trading day before; one all-zero moment of 78 where one healthy session also had one; one all-zero moment where a moment averages 9 rows (10 rows is a finding).
- [ ] **Step 3: Write the failing long-run tests:** a column zero from day 41 to 70 is still a finding on day 70; one dead for 25 sessions closes the day it is fixed; one that breaks, recovers and breaks again two sessions later is found both times; one at 6× its size from day 41 is still found on day 70; a one-row column that turns zero is found on the third bad day; a one-row group whose 3 changing columns all repeat the day before is one `copied` finding, and with 2 such columns there is none. Threshold edges, each on both sides: 0.19 and 0.20; 2.9× and 3.1×; 30 and 31 minutes; 15 and 16 of 20.
- [ ] **Step 4: Run, see them fail, write the rules, see them pass, run the nightly suite, commit** `feat(nightly): Compare stored values with their own past`.

### Task 5: The run layer

**Files:** Create `nightly/src/stored_values_run.py`, `nightly/tests/test_stored_values_run.py`.

**Interfaces, consumes:** Tasks 1 to 4. **Produces:**

```python
SEED_SESSIONS = 30
EMAIL_MAX_LINES = 20
FAILED_SHARE = 0.25

@dataclass
class OpenFinding:
    finding: Finding; first: date; last: date; mailed: bool = False
@dataclass
class State:
    tables: dict[str, TableHistory]; pairs: list[PairDay]
    ratio_judged: date | None; pairs_judged: date | None      # the two named rules
    restarts_at: dict[str, date]; restarts_done: set[str]     # last session re-read; finished
    open: dict[tuple[str, str, str, str], OpenFinding]
@dataclass(frozen=True)
class RunResult:
    findings: tuple[Finding, ...]            # every one raised, any session (the sweep reads this)
    new: tuple[OpenFinding, ...]             # not mailed yet, still open
    passed: tuple[OpenFinding, ...]          # opened and closed inside this run
    still_open: tuple[OpenFinding, ...]      # mailed before
    closed: tuple[OpenFinding, ...]
    on_trial: tuple[OpenFinding, ...]        # open, and kept out of the four above
    judged: Mapping[str, tuple[date, ...]]
    columns: Mapping[str, int]               # columns judged, per table
    stopped: Literal["", "ran out of time", "lost the database"]
    failed: tuple[str, ...]; left: tuple[str, ...]; seconds: Mapping[str, float]
    columns_without_history: int

def run_check(source: Source, state: State, exemptions: Exemptions, *, last_session: date,
              tape_days: Container[date], since: Mapping[str, date] | None = None,    # table -> first session
              refilled: tuple[date, date] | None = None,
              tables: Mapping[str, Table] = TABLES) -> RunResult       # changes `state` in place
def save_history(state: State, path: Path) -> None      # gzipped strict JSON, version 1, without `open`
def load_history(path: Path) -> State
def open_to_json(state: State) -> dict[str, object]
def open_from_json(obj: object) -> dict[tuple[str, str, str, str], OpenFinding]
def finding_lines(findings: Sequence[OpenFinding], columns: Mapping[str, int]) -> list[str]
def report_markdown(result: RunResult, last_session: date) -> str
def email(result: RunResult, *, weekly: bool) -> tuple[str, str]      # title, body
```

**Decisions:**

- **Due sessions:** after `judged`, up to `last_session` (one session less with `lag` 1), oldest first, skipping those the source doesn't `has`. A table with no history starts 30 sessions back; those before the last are judged silently (`seed_through`), so only what is still wrong at the end becomes a finding. `since` (the CLI) names each table's first session, and is never silent.
- **`refilled`:** the sessions inside the range are judged last, against the ones outside it.
- **The two named rules run first**, because they are short and cover the two oldest bugs in the design's list. Each has its own last-judged date and the same due sessions as a table with no `lag`, 30 back on the first run. `since` can name them too, as `ETF ratio` and `trades and fires`; the CLI starts them at `--from`. They are left out when `tables` is a subset.
  - _Ratio:_ `source.etf_ratio`, then `judge_ratio`, for each due session.
  - _Pairs:_ `source.pairs` for each due session whose `ws_option_trades` rows are still readable; the others are passed over. Each day is added once to `pairs`, oldest first, and the list keeps its last 20. Then `judge_pairs` runs once.
  - A failed or slow read is a `not checked` finding on `index_candles_1m`, group `ETF ratio`, or on `ws_option_trades`, group `trades and fires`. That rule's date doesn't move, and the run goes on.
- **Tape columns** are due only for days in `tape_days`. A session still without a tape 5 trading days later (`UNAVAILABLE_AGE_TRADING_DAYS`) is passed over.
- **Order:** the table with the oldest `judged` first, then the list's order. `OutOfTime` or `ConnectionLost` stops the run, sets `stopped`, and puts that table and the rest in `left`; what is already judged stays. Any other `Exception` from reading, `TableTooSlow` included, makes a `not checked` finding whose note is the class name; `judged` doesn't move, so the session is tried again.
- **A restart** drops only the series it names. It then re-reads those columns, silently, over the latest 30 sessions from `since` to the table's `judged`. `restarts_at` keeps how far it got, so a slow table can take several nights. Until it has caught up, those columns are left out of the figures the judge gets. Then its key moves to `restarts_done`. Restarts run last, in the time that is left; an unfinished one is named in the report and doesn't count as `left`. A trimmed table only drops.
- **Closing:** an `Accept` closes any finding it covers. So does its column no longer existing, or its table no longer being in `TABLES` (`unknown table` aside). Otherwise it depends on the rule:
  - _A rule about a series:_ the table's last judged session had an entry for that series and raised no finding with the same key. No entry (the group had no rows) leaves it open.
  - _`not checked`:_ the next read of that table, or of that named rule, works.
  - _`unknown table`:_ the database and the two lists agree about that name again. `SKIPPED` counts as listed.
  - _The two named rules:_ the rule ran again for a later session and didn't raise the same key.
- **`unknown table`:** in the database but in neither list, or listed and not in the database; compared on every run that has something due. Group and column are empty. A listed table that is gone isn't read, so it isn't `not checked` as well.
- **Lines:** a table where half or more of its columns fail one rule is one line; a group where two or more do is one line; otherwise one line per finding. Lines carry names, shares, ratios, counts and dates. More than 20 lines: the first 19 and `… and N more in the report`.
- **On trial:** a finding of one of the `SLOW_RULES` on a `trial` table goes to `on_trial` and the report, and never becomes `mailed`. An email that goes out anyway counts them in one line, `On trial, in the report only: N`.
- **Title:** `Stored values look wrong: {table} {group} +{N} more`, without the empty parts. When only trial findings are open, the weekly one is `Stored values: {N} findings on trial`.

- [ ] **Step 1: Write the failing tests** with a made-up `Source` over a dict of figures:
  - Two missed nights are judged in order. A second run on the same session issues no query, and `new` is empty.
  - A new table is seeded with 30 sessions; a column broken only in session 5 of 30 raises nothing; one broken since session 25 is one new finding.
  - `keeps`: a trimmed session is never read, and raises nothing.
  - `lag` 1 judges the session before. A tape column waits for its tape, and is passed over on the sixth trading day.
  - The clock stops the run after table 3 of 5: three are saved, `left` holds two, and those two go first next time. `ConnectionLost` on table 4 does the same, with `stopped` = `lost the database` and no `not checked`. A `TableTooSlow` table is `not checked` and the rest finish.
  - `size` on a `trial` table is in `on_trial` and in no other list; `no rows` on it is in `new`. Clearing `trial` moves the open one to `new`.
  - `not checked` closes on the next good read. One `UndefinedColumn` on one table leaves the others judged.
  - A dropped column's finding closes; a vanished group's stays open.
  - New, then still open, then closed. Opened and closed in one catch-up run lands in `passed`.
  - A restart empties only its own series and re-reads only its columns. One stopped after 12 of 30 sessions carries on from the 13th the next night, and its column raises nothing in between. `refilled` judges days 10 to 12 against the rest.
  - `unknown table` both ways, and each closes once the name is in `SKIPPED`, or out of the lists.
  - The named rules: two missed nights read both days; a trimmed trades day is passed over; the 21st day drops the first; a second run on the same session adds no day; a failed ratio query is `not checked` and the pairs and tables still run; `TSLA` with no fires is a finding on the 20th day and closes the night it fires; `--table` runs neither.
- [ ] **Step 2: Write the failing file tests:** a saved history loads back equal; NaN can't reach it (`allow_nan=False`); version 2, or a truncated file, raises `ValueError` and never reads as empty; `open_from_json` refuses a malformed object.
- [ ] **Step 3: Write the failing text tests:** the design's example email, exactly; 41 of 41 columns is one line; 30 lines become 20; and `test_no_stored_value_reaches_the_text` puts 6123.45 in every figure and finds no `6123` in any title, body or report.
- [ ] **Step 4: Run, see them fail, write the code, see them pass, run the nightly suite, commit** `feat(nightly): Run the stored-values check over the sessions that are due`.

### Task 6: The command

**Files:** Create `nightly/src/stored_values_cli.py`, `nightly/tests/test_stored_values_cli.py`. Modify `nightly/README.md` (a section "Check stored values by hand").

**Interfaces, consumes:** `run_check`, `Source`, `NeonSource`, `open_db`, `ResearchStore`, `load_env_file` (`scripts/_cli_paths.py`). **Produces:**

```text
python -m stored_values_cli --out DIR [--from 2026-10-01] [--to 2026-12-28] [--until 08:00]
    [--table NAME …] [--sessions NAME=N …] [--refilled FROM TO] [--env-file PATH] [--judge-only] [--publish]
```

```python
class SavedSource:      # a Source over DIR/figures; reads through `live` and saves what is missing
    def __init__(self, folder: Path, live: Source | None) -> None
```

- **Every read is saved** as one file per table and session, `DIR/figures/{table}/{session}.json.gz`; the two named rules have their own folders, and the column list has its own file. Each run starts from an empty history and judges all its sessions in order, from the files where they exist and from Neon where they don't. So a run that stopped carries on when the same command is run again, and a changed threshold needs no new read.
- **A file holds the hash of the SQL that made it.** If the table's entry or columns have changed since, that session is read again.
- **`--judge-only`** opens no connection. A file that is missing or out of date exits 2 and names the table. It may run at any hour.
- **`--to`** is `last_completed_session(now)` unless given, and a later date exits 2. So an afternoon run ends at the day before: today's evening fills haven't landed. `--from` is 30 sessions back unless given.
- **`DIR/run.json`** holds the dates that were worked out, `--table`, `--sessions` and `--refilled`. Run again without dates, the command takes them from there, on a later day too. A different value for the same `DIR` exits 2, so a check after a backfill gets its own `DIR`.
- **`--sessions NAME=N`** goes back only N sessions for that table. Unlike `--table`, it still runs the two named rules.
- **It refuses to read Neon between 18:00 and 05:00 CT**, exit code 2, saying why. It starts no query in the last 2 minutes before `--until` (CT), which is 18:00 unless given and can't be later.
- `--env-file` defaults to the repo root's `.env.local`; a worktree has none, so a missing file exits 2 and names the flag. The URL is `DATABASE_URL_UNPOOLED` if set, else `DATABASE_URL`, as the enrich scripts choose it. It is never printed.
- Every session before the latest judged one counts as having its tape.
- `DIR` also gets `report.md`, `findings.json`, `timings.json` (seconds and rows per table and session) and `history.json.gz`. `report.md` also lists every column that is more than half empty or half zero across all the sessions on file, whatever the rules said.
- `--publish` uploads the history to `research/stored-values/history/{date}.json.gz` at the end of a run that judged every due session. It loads the whole nightly environment (`load_settings`) before the first read. It refuses if any history is already in R2, or with `--table` or `--refilled`, and uploads nothing if a table failed or is still to be read.
- Exit codes: 0 done, findings or not; 1 a read or write failed; 2 bad arguments or settings; 3 out of time, run the same command again.

- [ ] **Step 1: Write the failing tests:**
  - _Files:_ the four files, `run.json` and the figures are written; figures load back equal; the half-empty list shows a column that was always 60% empty.
  - _Dates:_ `--to` today at 15:45 CT exits 2; without `--to` the run ends at the day before; run again the next day without dates, it keeps the first day's range; another range for that `DIR` exits 2.
  - _Stopping:_ a clock that reaches 17:58 CT between two queries starts no more, saves, and exits 3. The same command again reads only what was missing, and its report equals that of one long run.
  - _Judging again:_ `--judge-only` with a changed `SIZE_FACTOR` changes the findings and calls `open_db` never. A table whose SQL changed is read again, and exits 2 under `--judge-only`.
  - _Options:_ `--sessions` limits one table and still runs the named rules; a bad `--refilled` range exits 2; a missing env file exits 2 and names `--env-file`.
  - _Database:_ `open_db` gets `read_only=True` and 60,000 ms; a run at 19:00 CT exits 2 with no connection; a database error exits 1, and the output holds the class name and not the URL.
  - _Publishing:_ with a history in R2, with `--table`, or with settings missing, it exits 2 before any read; after a run that stopped early, nothing is uploaded.
- [ ] **Step 2: Run, see them fail, write the code, see them pass.**
- [ ] **Step 3: Write the README section:** the command as `seed_research`'s section writes its own (both shells), when it may run, and how to use it around a backfill: once before, then once after with `--refilled` and a new `DIR`.
- [ ] **Step 4: Run the nightly suite, commit** `feat(nightly): Add a command that checks stored values by hand`. **Push Tasks 3 to 6** after 15:00 CT, and check that CI and the `nightly` deploy finish. Nothing runs at night yet.

## Phase 1c: the first run

### Task 7: Sweep, tune, and one list for the owner

**Files:** Modify `nightly/src/stored_values_accepted.py`, and where the sweep shows a need, `stored_values_tables.py` and the constants in `stored_values_judge.py`. Record results in the spec.

- [ ] **Step 1: One table, then one session.** Between 05:00 and 08:00 CT or 15:30 and 18:00 CT: `flow_data` over five sessions, with two figures checked by hand in read-only SQL. Then every table over one session. `timings.json` now gives each table's rows and seconds.
- [ ] **Step 2: All tables, the last 60 sessions**, with `--sessions NAME=25` for each table over 500,000 rows a day. Keep to the same two windows (`--until 08:00` in the morning), over as many days as it takes, with the same command and `DIR`. `DIR` sits outside the repo and every worktree, because it holds market data, and it stays until Task 10, whose gate judges it again. A table that takes over 30 s a session gets `sampled=True`, if it has a time index, and is run again. Expect it for `ws_net_flow_per_ticker`.
- [ ] **Step 3: Fill the gaps the table facts left:** a `window` for the six feeds that have none (the sampled `ws_option_trades` aside), from the first and last rows seen; a check of the 19 windows already there against the same rows, because they came from reading code and one was wrong (`gex_strike_0dte` and `gex_target_features` start at 08:30 and `zero_gamma_levels` at 08:35, but `isMarketHours` lets their crons run from 08:25); `signed` pairs for `spot_exposures`, `gexbot_snapshots` and `oi_changes`. Leave out any the data doesn't make plain. Then list, with read-only SQL, each ticker traded in the readable days of `ws_option_trades` that has no row in `lottery_finder_fires` in the last 20 sessions, and the same for `silent_boom_alerts`. The `input without output` rule would raise about the same ones on its 20th night, so they are sorted now, in Step 4.
- [ ] **Step 4: Sort every finding.** An `unknown table` here is one that production has and no migration creates: list it. Group the rest by table, then one `verifier` agent per table gets its findings, the writer's path and read-only SQL, and tries to show the data is healthy. The result is broken, healthy or rule too tight.
  - Expected on `market_snapshots`, and not to be accepted, because an `Accept` has no end date: rows saved before 2026-10-28 carry an inverted `is_backtest` (`SNAPSHOT_TRUST_COLUMNS_SQL` in `api/cron/build-features.ts`), so on those dates the filter keeps the replays and drops the live saves. A pre-market save for a past date (`api/pre-market.ts`) also raises `wrong day`.
- [ ] **Step 5: Tune** with `--judge-only`, which judges the saved figures again and reads nothing. A changed threshold gets its test edge changed in the same commit.
- [ ] **Step 6: Record in the spec, "Phase 1 results":** seconds per table and in all, history size, the tuned thresholds, and false findings per table over the 60 sessions. If one night's session takes over 540 s, change the budget or the sampling before Task 8.
- [ ] **Step 7: Ask the owner once**, in a dialog, with the whole list: broken, each with a proposed fix, and healthy, each with its reason. Then add `Accept` and `Broken` entries to match, get the review, commit `feat(nightly): Record what the first stored-values sweep found`, and push. Each approved fix is its own piece of work with its own backfill.

Already known, and expected in the sweep: `training_features` columns that nothing fills today (`dp_buyer_initiated`, `dp_seller_initiated`, `dp_net_bias` and six `iv_*` columns; `unverified` until the sweep). Healthy, and in need of an `Accept`: `call_delta_oi` and `put_delta_oi` in the three `copy` groups of `strike_exposures`, which the evening rollup leaves NULL because the websocket has no delta.

## Phase 2: every night, quiet

### Task 8: The nightly step

**Files:** Create `nightly/src/stored_values_step.py`, `nightly/tests/test_stored_values_step.py`. Modify `nightly/src/constants.py`, `nightly/src/pipeline.py`, `nightly/src/resources.py`, `nightly/tests/test_pipeline.py`, `nightly/tests/test_config.py`, `nightly/README.md`, and `nightly/src/stored_values_tables.py` if Step 5 applies.

**Interfaces, consumes:** `run_check` and the file functions, `connect_db`, `ResearchStore`, `open_reader(...).landed_days()`. **Produces:**

```python
# constants.py
STORED_VALUES_BUDGET_SECONDS = 600     # the step's reserve
STORED_VALUES_STOP_SECONDS = 540       # it starts no query after this
STORED_VALUES_HISTORY_DIR = WORK_DIR / "stored-values"
STORED_VALUES_TAPE_DIR = WORK_DIR / "stored-values-tape"   # open_reader empties the folder it is given
STORED_VALUES_EMAIL_ENABLED = False    # Task 10 flips it, like PROMOTION_ENABLED

# stored_values_step.py
def run(ctx: StepContext) -> StepResult
```

`connect_db` gains the keyword arguments `statement_timeout_ms` and `read_only` and passes them to `open_db`. The step stops at the earlier of `ctx.deadline` and 540 s after it began.

**Order:** load the newest `history/*.json.gz` and `open.json` (a missing key means none; any other error raises), run the check, then write `reports/{date}.md`, send the email (Task 10), write `open.json`, and write `history/{date}.json.gz` last. If nothing was due, it writes nothing and returns `ok`.

**Result:** `failed`, "too many tables could not be read", when over a quarter of the due tables failed; else `partial`, with `stopped` as its detail, when `left` isn't empty; else `ok`. Counts: `tables_checked`, `tables_failed`, `tables_left`, `findings_new`, `findings_open`, `findings_closed`, `columns_without_history`.

- [ ] **Step 1: Write the failing step tests:** R2 raising `AccessDenied` on the history fails the step, with no query and no write; the writes happen in the order above; a failure after `open.json` judges the same session again next night, with nothing lost; no query starts after 540 s, and the step ends `partial`; a database lost twice ends `partial` with no `not checked`; the history file is still there after `open_reader` runs; one failed table of 57 ends `ok`, 15 of 57 end `failed` and still save the other 42; a second run on the same session writes nothing; the count names are exactly those seven, all plain ints; with emails off, nothing is sent and nothing is marked `mailed`.
- [ ] **Step 2: Update `test_pipeline.py`:** `("stored-values", STORED_VALUES_BUDGET_SECONDS)` between `interval-ba-tape` and `lottery-refit` in both ordered lists, the reserve sum, `own_module_steps`, a "runs its module" test like `outcome-check`'s, and all six modules the step pulls in (`stored_values_step`, `_run`, `_judge`, `_figures`, `_tables`, `_accepted`) in the not-loaded list. `test_deadline_constants_bound_the_run` must pass unchanged.
- [ ] **Step 3: Run, see them fail, write the code, see them pass.**
- [ ] **Step 4: Update `nightly/README.md`:** the step list; "How much of the run the tape gets" (sixteen steps; reserve 9,000 s, 9,900 at the cap; tape stop 9,000 and 8,100; window 5,400 and 4,500; days a night at the median pace 27 and 23, at the slowest 17 and 14); the R2 layout; the two `nightly step` details in "Alert meanings".
- [ ] **Step 5: Add the IV tables if they are live.** When the UW IV feed has shipped (planned 2026-12-31), `ws_interpolated_iv` and `ws_iv_term_structure` move from `SKIPPED` to `feed` entries, read from their writer.
- [ ] **Step 6: Get the review, then the nightly suite, then commit** `feat(nightly): Check the stored values every night, without emails`.
- [ ] **Step 7: Publish the history before the push:** the CLI over the last 30 sessions, all tables, `--publish`, between 15:30 and 18:00 CT, over a second afternoon if it needs one. The first night catches up on any session since. Then push, and check the deploy.

### Task 9: Five quiet nights

- [ ] **Each morning, five nights running:** read the step's line in the nightly log, `reports/{date}.md` and `open.json`. Check every finding against the data, by `verifier` where it isn't plain. Fix the cause, add an entry, or tune the rule with a test. Record one line per night in the spec: status, seconds, findings, false findings.
- [ ] **Watch for a late writer:** a `no rows` or `empty` that heals by the afternoon means that table needs `lag` 1.
- [ ] A `failed` or `partial` night, or a second false finding, starts the five again.

A tuning change waits for the next push window, and any code change gets its review.

## Phase 3: emails on

### Task 10: The email

**Files:** Modify `nightly/src/monitoring.py`, `nightly/src/stored_values_step.py`, `nightly/src/constants.py`, `nightly/tests/test_monitoring.py`, `nightly/tests/test_stored_values_step.py`, `nightly/README.md`.

**Interfaces, produces:**

```python
def report_stored_values(title: str, body: str, *, session: date, weekly: bool) -> None
```

It sends one `capture_message(f"{title}\n\n{body}")` at level `error`, tagged `step=stored-values`. `weekly` is true when any session judged in this run was the last trading day of its ISO week, so a failed Saturday run doesn't lose the reminder. The fingerprint is `["nightly-stored-values", "weekly" if weekly else "new", session.isoformat()]`. The lines stay in the message, because the SDK keeps only ten items of a list in extras.

- [ ] **Step 1: Write the failing tests:** a new finding sends one event and is then `mailed`; still-open findings alone send nothing on a Tuesday; the session before a new ISO week (a Friday, or the Thursday before a Friday holiday) sends one weekly event if any are open, findings on trial included; a Tuesday run that catches up on Friday and Monday sends it too; new findings on a Friday send one event, not two; `passed` findings are listed with "passed since"; the event through `scrub_event` keeps its 20 lines and holds no stored value; a raising `capture_message` fails the step before `open.json` is written.
- [ ] **Step 2: Run, see them fail, write the code with the flag still `False`, see them pass, get the review, commit** `feat(nightly): Write the stored-values email`.
- [ ] **Step 3: See one real email.** Send a made-up event of 20 lines through `report_stored_values`, and ask the owner whether all 20 are in the email. If the email shows only the title, stop and settle with them how the lines should arrive. No test can show this, and nobody has checked it yet.
- [ ] **Step 4: Check the gate, both parts:** at most 3 false findings over Phase 1's 60 sessions with the final thresholds (`--judge-only`, tables on trial left out), and Task 9's five nights with no `failed` or `partial` and at most one false finding. If either fails, tune and repeat Task 9.
- [ ] **Step 5: Flip `STORED_VALUES_EMAIL_ENABLED`**, add the alert to the README's "Alert meanings", commit `feat(nightly): Email new stored-values findings`, push, and tell the owner that the first email will list whatever is still open.
- [ ] **Step 6: After the first live email, ask the owner once** whether it reads well. Record it in the spec and set its status to live.

### Task 11: The four tables on trial

`ws_gex_strike_expiry`, `ws_option_trades`, `gexbot_snapshots` and `gexbot_api_capture` keep only a session or two, so the sweep can't tune the rules that need several sessions (`SLOW_RULES`) on them. The last of those rules first run there about 15 sessions after Task 8. The weekly email counts what they find, so nobody has to remember this task.

- [ ] **Once all of them have run on five nights,** check every finding on the four tables as in Task 9. With at most one false finding, clear `trial` on that table, get the review, commit `feat(nightly): Email every finding on {table}` and push. Otherwise tune, and count five more nights.

**To undo:** emails, flip the constant back; the step, delete its line in `STEPS`. Neither leaves anything behind in Neon.

---

## Appendix A: the table list

Read from each table's writer on 2026-12-29 by four read-only agents. Rows corrected afterwards from the source: `periscope_lottery_fires`, `market_snapshots`, `strike_exposures`, `ws_gex_strike_expiry`, `lottery_finder_fires`, the four `keeps`, and two tables that were missing (`periscope_analyses`, `push_subscriptions`). The implementer opens the writer for any row it changes.

- "Groups" are SQL expressions; "none" means one group for the whole table.
- "signed" lists `group label: columns`, and `*` is every group. A few tickers stand in for each long ticker list; `gone` covers the rest, so no list needs updating when a ticker is added.
- `keeps` comes from the three cleanup crons. `ws_option_trades` holds two calendar days (`WS_OPTION_TRADES_RETENTION_DAYS`), and a session goes at ET midnight, 04:00 UTC in summer. `ws_gex_strike_expiry` loses it on the next weekday. `cleanup-gexbot.ts` never deletes the newest session, so the two `gexbot_*` tables lose it a weekday later.
- `strike_exposures` has two writers: the REST feed (SPX, SPY and QQQ, every 5 minutes) and an evening copy of `ws_gex_strike_expiry` (every ticker, every minute, `rollup-ws-gex-strike-expiry.ts`). The copy always leaves delta NULL, so that tells the two apart, and each gets its own group; otherwise a dead SPY feed would hide behind its copy. The copy stores UW's `SPX` as `SPXW`, so `SPX` is always the REST feed. Only four tickers are read. The rest are in `ws_gex_strike_expiry`, which is checked itself, and the copy reports its own failed tickers.
- `ws_gex_strike_expiry` holds the SPXW chain as `SPX`, by design (`GEX_STORED_TICKER` in `db-greek-heatmap.ts`).
- `market_snapshots` has `lag` 1 because one of its old bugs was a save made the next day under the day before. `created_at` shows it, but only a day later.
- The fire tables are grouped by index root, so an empty SPXW column can't hide among 80 other tickers.

**`feed` (26)**

| Table                    | Day / time column        | Groups                                                                                                                                                                             | Must be there                                                                                                               | Window (CT) | Other                                                                                                                                                                                                        |
| ------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dark_pool_prints`       | `date` / `executed_at`   | `symbol`                                                                                                                                                                           | SPY, QQQ                                                                                                                    | 08:30–14:59 | checks_day; by_ticker `symbol`                                                                                                                                                                               |
| `etf_candles_1m`         | – / `timestamp`          | `ticker`                                                                                                                                                                           | SPY, QQQ                                                                                                                    | 03:00–15:04 | by_ticker `ticker`                                                                                                                                                                                           |
| `flow_data`              | `date` / `timestamp`     | `source`                                                                                                                                                                           | market_tide, market_tide_otm, spx_flow, spy_flow, qqq_flow, spy_etf_tide, qqq_etf_tide, zero_dte_index, zero_dte_greek_flow | 06:30–15:05 | checks_day; signed *: `ncp`, `npp`; zero_dte_greek_flow: `otm_ncp`, `otm_npp`                                                                                                                                |
| `flow_ratio_monitor`     | `date` / `timestamp`     | none                                                                                                                                                                               | none                                                                                                                        | 08:30–15:05 | checks_day                                                                                                                                                                                                   |
| `flow_regime_snapshots`  | `date` / `computed_at`   | none                                                                                                                                                                               | none                                                                                                                        | 08:55–14:55 | checks_day; signed *: `nd_tilt`; ignore `slot` (half-hour bucket index), `baseline_version` (version)                                                                                                        |
| `futures_bars`           | – / `ts`                 | `symbol`                                                                                                                                                                           | ES, NQ, RTY, CL, GC, ZN                                                                                                     | 17:00–15:59 | `cme`; by_ticker `symbol`                                                                                                                                                                                    |
| `futures_snapshots`      | `trade_date` / `ts`      | `symbol`                                                                                                                                                                           | ES, NQ, ZN, RTY, CL, GC                                                                                                     | 17:05–15:55 | `cme`; checks_day; by_ticker `symbol`; signed *: `change_1h_pct`, `change_day_pct`                                                                                                                           |
| `gex_strike_0dte`        | `date` / `timestamp`     | none                                                                                                                                                                               | none                                                                                                                        | 08:30–15:00 | checks_day; signed *: `put_gamma_oi`, `put_gamma_vol`, `put_delta_oi`                                                                                                                                        |
| `gex_target_features`    | `date` / `timestamp`     | `mode`                                                                                                                                                                             | oi, vol, dir                                                                                                                | 08:30–15:00 | checks_day; signed *: `gex_dollars`, `delta_gex_1m`, `delta_gex_5m`, `delta_gex_20m`, `delta_gex_60m`, `dist_from_spot`; ignore `minutes_after_noon_ct` (clock-derived from timestamp)                       |
| `gexbot_api_capture`     | – / `captured_at`        | `ticker`, `endpoint`, `category`                                                                                                                                                   | none                                                                                                                        | 08:30–15:01 | keeps (2, "weekdays", "12:15"); trial; ignore `source_timestamp` (row timestamp, not a measure)                                                                                                              |
| `gexbot_snapshots`       | – / `captured_at`        | `ticker`                                                                                                                                                                           | SPX, SPY, QQQ, VIX                                                                                                          | 08:30–15:01 | keeps (2, "weekdays", "12:15"); trial; ignore `min_dte` (calendar days to expiry), `sec_min_dte` (calendar days to expiry), `source_timestamp` (row timestamp, not a measure)                                |
| `greek_exposure`         | `date` / `timestamp`     | `ticker`, `CASE WHEN dte = -1 THEN 'aggregate' ELSE 'expiry' END`                                                                                                                  | SPX aggregate, SPX expiry                                                                                                   | 08:25–15:05 | checks_day; signed SPX aggregate: `put_gamma`, `put_delta`; SPX expiry: `put_delta`; ignore `dte` (calendar distance to expiry)                                                                              |
| `index_candles_1m`       | `date` / `timestamp`     | `symbol`                                                                                                                                                                           | SPX, NDX                                                                                                                    | 08:30–14:59 | checks_day; by_ticker `symbol`; ignore `spx_schwab_price` (retired column, writers leave it NULL), `ndx_schwab_price` (retired column, writers leave it NULL)                                                |
| `market_internals`       | – / `ts`                 | `symbol`                                                                                                                                                                           | $TICK, $ADD, $VOLD, $TRIN                                                                                                   | 08:30–14:59 | lag 1; signed $TICK: `open`, `low`, `close`; $ADD: `low`; $VOLD: `low`                                                                                                                                       |
| `nope_ticks`             | – / `timestamp`          | `ticker`                                                                                                                                                                           | SPY                                                                                                                         | none        | by_ticker `ticker`; signed SPY: `nope`, `nope_fill`                                                                                                                                                          |
| `periscope_snapshots`    | `expiry` / `captured_at` | `panel`                                                                                                                                                                            | gamma, charm, vanna                                                                                                         | 08:30–15:00 | checks_day; signed gamma: `value`; charm: `value`; vanna: `value`                                                                                                                                            |
| `spot_exposures`         | `date` / `timestamp`     | `ticker`                                                                                                                                                                           | SPX                                                                                                                         | none        | checks_day; no window yet: rows start about 05:37 CT (Task 7)                                                                                                                                                |
| `strike_exposures`       | `date` / `timestamp`     | `ticker`, `CASE WHEN expiry = DATE '1970-01-01' THEN 'all' WHEN expiry = date THEN '0dte' ELSE 'later' END`, `CASE WHEN ticker <> 'SPX' AND call_delta_oi IS NULL THEN 'copy' END` | SPX 0dte, SPX later, SPX all, SPY 0dte, QQQ 0dte, SPXW 0dte copy, SPY 0dte copy, QQQ 0dte copy                              | none        | checks_day; where `ticker IN ('SPX', 'SPY', 'QQQ', 'SPXW')`; signed *: `put_gamma_oi`; SPX 0dte: `put_delta_oi`; SPY 0dte: `put_delta_oi`; QQQ 0dte: `put_delta_oi`                                          |
| `strike_iv_snapshots`    | – / `ts`                 | `ticker`                                                                                                                                                                           | SPXW, SPY, QQQ                                                                                                              | 08:25–15:05 | by_ticker `ticker`                                                                                                                                                                                           |
| `vega_flow_etf`          | `date` / `timestamp`     | `ticker`, `CASE WHEN expiry IS NULL THEN 'all' ELSE '0dte' END`                                                                                                                    | SPY all, QQQ all                                                                                                            | none        | checks_day; by_ticker `ticker`; signed *: `dir_vega_flow`, `total_vega_flow`, `otm_dir_vega_flow`, `otm_total_vega_flow`, `dir_delta_flow`, `total_delta_flow`, `otm_dir_delta_flow`, `otm_total_delta_flow` |
| `ws_gex_strike_expiry`   | `expiry` / `ts_minute`   | `ticker`                                                                                                                                                                           | SPX, SPY, QQQ                                                                                                               | none        | checks_day; keeps (1, "weekdays", "12:00"); trial; by_ticker `ticker`; signed *: `put_gamma_oi`                                                                                                              |
| `ws_net_flow_per_ticker` | – / `ts`                 | `ticker`                                                                                                                                                                           | SPX, SPXW, SPY, QQQ                                                                                                         | none        | signed *: `net_call_prem`, `net_put_prem`, `net_call_vol`, `net_put_vol`                                                                                                                                     |
| `ws_option_trades`       | – / `executed_at`        | `ticker`                                                                                                                                                                           | SPXW, SPY, QQQ                                                                                                              | none        | keeps (3, "days", "04:00"); trial; sampled; signed *: `delta`                                                                                                                                                |
| `ws_periscope_expiries`  | – / `snapshot_ts`        | `ticker`, `CASE WHEN expiry = (snapshot_ts AT TIME ZONE 'America/Chicago')::date THEN '0dte' ELSE 'next' END`                                                                      | SPX 0dte, SPX next                                                                                                          | 08:00–15:15 | signed *: `gamma`, `charm`, `vanna`                                                                                                                                                                          |
| `ws_periscope_snapshots` | – / `snapshot_ts`        | `ticker`                                                                                                                                                                           | SPX                                                                                                                         | 08:00–15:15 | ignore `invalid_rows` (parse quality counter), `repeated_rows` (rejoin replay counter), `frames` (transport frame counter), `complete` (health flag, normally always true)                                   |
| `zero_gamma_levels`      | – / `ts`                 | `ticker`                                                                                                                                                                           | SPX, SPY, QQQ                                                                                                               | 08:35–15:05 | by_ticker `ticker`                                                                                                                                                                                           |

**`daily` (19)**

| Table                         | Day / time column     | Groups                | Must be there                                                                                                       | Window (CT) | Other                                                                                                                                                                                                                                                   |
| ----------------------------- | --------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cone_levels`                 | `date` / `calc_time`  | none                  | none                                                                                                                | none        | checks_day                                                                                                                                                                                                                                              |
| `day_embeddings`              | `date` / –            | none                  | none                                                                                                                | none        | lag 1                                                                                                                                                                                                                                                   |
| `flow_regime_0dte_daily`      | `date` / –            | none                  | none                                                                                                                | none        | none                                                                                                                                                                                                                                                    |
| `flow_regime_slot_daily`      | `date` / –            | none                  | none                                                                                                                | none        | signed *: `nd_num`; ignore `slot` (half-hour bucket index)                                                                                                                                                                                              |
| `futures_contract_volume`     | `trade_date` / –      | `product`             | ES, NQ, RTY, CL, GC, ZN                                                                                             | none        | `cme`                                                                                                                                                                                                                                                   |
| `futures_front_month`         | `trade_date` / –      | `product`             | ES, NQ, RTY, CL, GC, ZN                                                                                             | none        | `cme`                                                                                                                                                                                                                                                   |
| `futures_session_stats`       | `settlement_date` / – | `product`             | ES, NQ, RTY, CL, GC, ZN                                                                                             | none        | `cme`; lag 1                                                                                                                                                                                                                                            |
| `gexbot_eod_reports`          | `report_date` / –     | `ticker`              | none                                                                                                                | none        | ignore `entry_count` (constant 15 expected per ZIP)                                                                                                                                                                                                     |
| `greek_exposure_strike`       | `date` / –            | none                  | none                                                                                                                | none        | signed *: `put_gex`, `put_delta`; ignore `dte` (constant 0 by design)                                                                                                                                                                                   |
| `net_flow_per_ticker_history` | – / `ts`              | `ticker`              | SPX, SPXW, SPY, QQQ                                                                                                 | none        | by_ticker `ticker`; signed *: `net_call_prem`, `net_put_prem`, `net_call_vol`, `net_put_vol`                                                                                                                                                            |
| `oi_changes`                  | `date` / –            | none                  | none                                                                                                                | none        | ignore `is_call` (contract side attribute)                                                                                                                                                                                                              |
| `oi_per_strike`               | `date` / –            | none                  | none                                                                                                                | none        | none                                                                                                                                                                                                                                                    |
| `opening_flow_signals`        | `date` / `as_of_utc`  | `ticker`              | SPY, QQQ                                                                                                            | none        | checks_day; ignore `stop_pct` (frozen rule constant), `exit_minutes_from_entry` (frozen rule constant)                                                                                                                                                  |
| `outcomes`                    | `date` / –            | none                  | none                                                                                                                | none        | none                                                                                                                                                                                                                                                    |
| `strike_trade_volume`         | – / `ts`              | `ticker`              | SPXW, SPY, QQQ                                                                                                      | none        | by_ticker `ticker`                                                                                                                                                                                                                                      |
| `takeit_health_daily`         | `date` / –            | `feed`, `metric_name` | {lottery, silent_boom} x {null_rate_pct, rows_scored, prob_p10, prob_p50, prob_p90, prob_p99, bundle_versions_seen} | none        | lag 1; ignore `threshold` (constant per metric), `alert_fired` (hard-coded false for most metrics)                                                                                                                                                      |
| `training_features`           | `date` / –            | none                  | none                                                                                                                | none        | ignore `day_of_week` (weekday derived from the date), `is_friday` (weekday flag derived from the date), `is_fomc` (true only on FOMC decision days), `is_opex` (true only on monthly OPEX Friday), `hours_remaining` (clock value of the 10:00 CT pick) |
| `vol_realized`                | `date` / –            | none                  | none                                                                                                                | none        | none                                                                                                                                                                                                                                                    |
| `vol_term_structure`          | `date` / –            | none                  | none                                                                                                                | none        | ignore `days` (tenor key, not a measurement)                                                                                                                                                                                                            |

**`events` (12)**

| Table                    | Day / time column            | Groups                                                                                          | Must be there | Window (CT) | Other                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------- | ------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cone_breach_events`     | `date` / `breach_time`       | `direction`                                                                                     | none          | none        | checks_day                                                                                                                                                                                                                                                                                                                                                            |
| `economic_events`        | `date` / `event_time`        | none                                                                                            | none          | none        | checks_day                                                                                                                                                                                                                                                                                                                                                            |
| `futures_blocks`         | `trade_date` / `executed_at` | `sec_type`                                                                                      | none          | none        | cut by `trade_date`, CME's own date, because `executed_at` can be NULL; ignore `trade_id` (exchange trade id), `strategy_link_id` (linkage id)                                                                                                                                                                                                                        |
| `interval_ba_alerts`     | `expiry` / `bucket_start`    | `ticker`                                                                                        | none          | none        | checks_day; tape_columns `underlying_price`; ignore `acknowledged` (user action flag)                                                                                                                                                                                                                                                                                 |
| `lottery_finder_fires`   | `date` / `trigger_time_ct`   | `CASE WHEN underlying_symbol IN ('SPXW','NDXP','RUTW') THEN underlying_symbol ELSE 'other' END` | none          | none        | checks_day; tape_columns `realized_flow_inversion_pct`, `inversion_source`; signed other: `trigger_delta`; ignore `alert_seq` (per-chain fire counter), `outcome_version` (version), `inversion_version` (version), `outcome_tape_version` (version), `is_isolated_leg` (retired classifier, no live writer), `match_confidence` (retired classifier, no live writer) |
| `market_alerts`          | `date` / `timestamp`         | `type`                                                                                          | none          | none        | checks_day; ignore `acknowledged` (user action flag), `sms_sent` (no writer sets it)                                                                                                                                                                                                                                                                                  |
| `market_snapshots`       | `date` / `created_at`        | `CASE WHEN entry_time = 'pre-market' THEN 'pre-market' ELSE 'session' END`                      | none          | none        | checks_day; lag 1; silent off; where `is_backtest IS NOT TRUE` (a replay is created on another day); ignore `is_backtest` (save-mode flag), `is_early_close` (calendar flag, true few days a year), `skew_pct` (owner's calculator setting)                                                                                                                           |
| `silent_boom_alerts`     | `date` / `bucket_ct`         | `CASE WHEN underlying_symbol IN ('SPXW','NDXP','RUTW') THEN underlying_symbol ELSE 'other' END` | none          | none        | checks_day; ignore `outcome_version` (version), `outcome_tape_version` (version), `is_isolated_leg` (retired classifier, no live writer), `match_confidence` (retired classifier, no live writer)                                                                                                                                                                     |
| `tracker_alerts`         | – / `fired_at`               | none                                                                                            | none          | none        | silent off; ignore `contract_id` (foreign key id), `acknowledged` (user action flag)                                                                                                                                                                                                                                                                                  |
| `tracker_contract_ticks` | – / `fetched_at`             | none                                                                                            | none          | none        | silent off; ignore `contract_id` (foreign key id)                                                                                                                                                                                                                                                                                                                     |
| `vega_spike_events`      | `date` / `timestamp`         | `ticker`                                                                                        | none          | none        | checks_day; ignore `bars_elapsed` (count of bars since open)                                                                                                                                                                                                                                                                                                          |
| `ws_flow_alerts`         | – / `created_at`             | none                                                                                            | none          | none        | none                                                                                                                                                                                                                                                                                                                                                                  |

**`SKIPPED` (48)**, name and reason:

- `alert_config`: config, seeded by a migration
- `analyses`: rows only when the owner runs an analysis
- `current_day_snapshot`: no writer in code
- `dark_pool_snapshots`: written only when the owner runs an analysis
- `day_analog_windows`: no writer yet; planned in day-analogs P1b
- `day_features`: only a hand-run backfill script writes it
- `day_labels`: only filled when the owner writes a review
- `flow_alerts`: no automatic writer; one manual backfill script
- `flow_data_revisions`: revision log
- `futures_options_daily`: no writer since the Databento sidecar left Neon
- `futures_options_trades`: no writer since the Databento sidecar left Neon
- `futures_top_of_book`: no production writer
- `futures_trade_ticks`: no production writer
- `gexbot_archive_audit`: export bookkeeping written by archive-gexbot
- `greek_flow_per_ticker_history`: no automatic writer; one-off backfill script only
- `index_candles_1m_revisions`: append-only revision log of index_candles_1m
- `interval_ba_live_settings`: bookkeeping: one row per uw-stream process start
- `interval_ba_tape_days`: bookkeeping: nightly done-marker and per-day health counts
- `iv_monitor`: replaced by the live IV feed; only manual scripts write
- `lesson_reports`: weekly curation run report (bookkeeping)
- `lessons`: weekly curation of owner reviews; not per session
- `lottery_fire_value_snapshots`: undo log written only on a rescore or promotion
- `lottery_kept_tickers`: written only when someone loads the Lottery Finder feed
- `lottery_score_pointers`: config: moves only on a weights promotion
- `lottery_score_versions`: revision log of scoring weights
- `lottery_ticker_stats`: current-state table; live write switched off (PROMOTE_TO_LIVE false)
- `ml_findings`: ML pipeline disabled since 2026-04-17
- `ml_plot_analyses`: pipeline disabled; otherwise only an owner-triggered re-run
- `nope_ticks_revisions`: revision log
- `option_intraday_nbbo`: no writer in code
- `option_intraday_nbbo_fetches`: no writer in code; was fetch bookkeeping
- `panel_prefs`: user action
- `periscope_analyses`: its writers are retired; old rows only
- `periscope_grades`: manual grading script, no schedule
- `periscope_lessons`: weekly curation and owner approvals; no session column
- `periscope_lottery_fires`: detect crons paused on GEXBot data; no live writer
- `positions`: user action: saved through api/positions.ts
- `predictions`: no writer in code
- `push_subscriptions`: user action: one row per device that allows notifications
- `regime_monitor_state`: singleton state row; no writer in code
- `schema_migrations`: migration bookkeeping
- `theta_option_eod`: writer removed with the Theta terminal; never ran
- `tracker_contracts`: user action: contracts typed in by the owner
- `vega_flow_etf_revisions`: revision log
- `volume_per_strike_0dte`: no automatic writer; fetch-vol-0dte cron was removed
- `ws_gamma_setup_fires`: detector paused on GEXBot data; no new rows
- `ws_interpolated_iv`: no writer yet; planned 2026-12-31
- `ws_iv_term_structure`: no writer yet; planned 2026-12-31
