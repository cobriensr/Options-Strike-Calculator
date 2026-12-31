"""The hand-run command of the stored-values check.

Neon is the four reads of `stored_values_figures`, answered with made-up figures over a
connection that holds nothing; R2 is a dict; the clock is made up. No test reaches either.
"""

from __future__ import annotations

import gzip
import json
from collections import Counter
from contextlib import contextmanager
from dataclasses import replace
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import psycopg2
import pytest
from botocore.exceptions import EndpointConnectionError

import stored_values_cli as cli
import stored_values_figures as figures
import stored_values_files as files
import stored_values_judge as judge
import stored_values_run as run
from calendar_nyse import recent_sessions, trading_days
from stored_values_accepted import Exemptions, Restart
from stored_values_figures import Column, GroupRows, PairDay, SessionFigures
from stored_values_tables import SKIPPED, TABLES
from tests._stored_values import col

CT = ZoneInfo("America/Chicago")
NOW = datetime(2026, 6, 30, 10, 0, tzinfo=CT)  # a Tuesday
END = date(2026, 6, 29)  # the last completed session then
RANGE = recent_sessions(END, 30)
TABLE = "flow_regime_0dte_daily"  # one row a day, no group, nothing trimmed
FIRES = "lottery_finder_fires"  # has tape columns
COLUMNS = (Column("id", "number"), Column("price", "number"), Column("flag", "boolean"))
URL = "postgresql://made-up:hidden-word@made-up-host.invalid/neondb"
HISTORY = "research/stored-values/history/2026-06-29.json.gz"


def healthy(session: date, name: str):
    """40 rows of one column, a little different each day."""
    day = session.toordinal()
    if name == "flag":
        ones = 22 + day % 5  # less than half zero
        return col(
            0, rows=40, zero=40 - ones, negative=0, low=0.0, high=1.0, total=float(ones),
            size=ones / 40, moments=0, zero_moments=0,
        )  # fmt: skip
    return col(0, rows=40, zero=1, negative=4, total=500.0 + day % 17, moments=0, zero_moments=0)


class Conn:
    closed = 0


class Neon:
    """The reads of `stored_values_figures`, answered with made-up figures."""

    def __init__(self, clock: Clock) -> None:
        self.clock = clock
        self.opened: list[tuple[str, int, bool]] = []
        self.calls: list[tuple[str, date]] = []
        self.asked: dict[tuple[str, date], frozenset[str]] = {}
        self.columns = dict.fromkeys([*TABLES, *SKIPPED], COLUMNS)
        self.figure = healthy
        self.minutes = 0  # how long each read takes on the made-up clock
        self.cannot_connect: Exception | None = None
        self.fail: dict[str, Exception] = {}  # by table or "etf_ratio" or "pairs"
        self.drops: set[str] = set()  # tables whose read loses the connection

    @contextmanager
    def open_db(self, url, *, statement_timeout_ms, read_only):
        self.opened.append((url, statement_timeout_ms, read_only))
        if self.cannot_connect:
            raise self.cannot_connect
        yield Conn()

    def _took(self, conn: Conn, name: str) -> None:
        self.clock.advance(timedelta(minutes=self.minutes))
        if name in self.drops:
            conn.closed = 1
            raise psycopg2.OperationalError("made-up-host went away")
        if name in self.fail:
            raise self.fail[name]

    def load_columns(self, conn):
        self.calls.append(("columns", date.min))
        self._took(conn, "columns")
        return self.columns

    def read_session(self, conn, table, columns, session, *, stop_at, only=None):
        self.calls.append((table.name, session))
        self.asked[table.name, session] = frozenset(only)
        self._took(conn, table.name)
        if not figures.readable(table, session, self.clock.now):  # the trim has run
            return SessionFigures(session, {}, {}, 0, frozenset())
        wanted = figures.wanted_columns(table, columns, only)
        return SessionFigures(
            session,
            {"": GroupRows(rows=40)},
            {("", column.name): self.figure(session, column.name) for column in wanted},
            0,
            frozenset(column.name for column in wanted if column.kind == "boolean"),
        )

    def read_etf_ratio(self, conn, session):
        self.calls.append(("etf_ratio", session))
        self._took(conn, "etf_ratio")
        return {"SPX": (390, 12), "NDX": (390, 9)}

    def read_pairs(self, conn, session):
        self.calls.append(("pairs", session))
        self._took(conn, "pairs")
        return PairDay(session, frozenset({"AAA"}), frozenset({"AAA"}), frozenset({"AAA"}))

    def sessions(self, name: str) -> list[date]:
        return [session for called, session in self.calls if called == name]


class Clock:
    def __init__(self, now: datetime) -> None:
        self.now = now
        self.elapsed = 0.0

    def monotonic(self) -> float:
        return 1000.0 + self.elapsed

    def advance(self, passed: timedelta) -> None:
        self.now += passed
        self.elapsed += passed.total_seconds()


class Store:
    """R2, as much of `ResearchStore` as the command uses."""

    def __init__(self) -> None:
        self.keys: list[str] = []
        self.uploaded: dict[str, bytes] = {}
        self.listed = 0
        self.fail: Exception | None = None
        self.appears: str | None = None  # a key that is there from the second listing on
        self.fail_upload: Exception | None = None

    def list(self, prefix: str) -> dict[str, int]:
        if self.fail:
            raise self.fail
        self.listed += 1
        keys = [*self.keys, *([self.appears] if self.appears and self.listed > 1 else [])]
        return {key: 1 for key in keys if key.startswith(prefix)}

    def put_file(self, key: str, path: Path) -> int:
        if self.fail_upload:
            raise self.fail_upload
        self.uploaded[key] = path.read_bytes()
        return len(self.uploaded[key])


class Rig:
    def __init__(self, tmp_path: Path) -> None:
        self.clock = Clock(NOW)
        self.neon = Neon(self.clock)
        self.store = Store()
        self.out = tmp_path / "out"
        self.env = tmp_path / "env"
        self.env.write_text("# made up\n", encoding="utf-8")

    def __call__(self, *args: str, out: Path | None = None) -> int:
        return cli.main(["--out", str(out or self.out), "--env-file", str(self.env), *args])

    def one(self, *args: str, out: Path | None = None) -> int:
        return self("--table", TABLE, *args, out=out)

    def json(self, name: str, out: Path | None = None) -> dict:
        return json.loads(((out or self.out) / name).read_text(encoding="utf-8"))

    def report(self, out: Path | None = None) -> str:
        return ((out or self.out) / "report.md").read_text(encoding="utf-8")

    def figures_file(self, name: str, session: date) -> Path:
        return self.out / "figures" / name / f"{session.isoformat()}.json.gz"


@pytest.fixture
def rig(monkeypatch, tmp_path) -> Rig:
    rig = Rig(tmp_path)
    for name in ("load_columns", "read_session", "read_etf_ratio", "read_pairs"):
        monkeypatch.setattr(figures, name, getattr(rig.neon, name))
    monkeypatch.setattr(cli, "open_db", rig.neon.open_db)
    monkeypatch.setattr(cli, "ResearchStore", lambda settings: rig.store)
    monkeypatch.setattr(cli, "_now", lambda: rig.clock.now)
    monkeypatch.setattr(cli, "monotonic", rig.clock.monotonic)
    monkeypatch.setattr(figures, "monotonic", rig.clock.monotonic)
    monkeypatch.setattr(run, "monotonic", lambda: 0.0)  # its seconds go into the report
    readable = figures.readable
    monkeypatch.setattr(
        figures, "readable", lambda table, session, now: readable(table, session, rig.clock.now)
    )
    monkeypatch.setattr(cli, "DEFAULT_ENV_FILE", tmp_path / "no-env-file")
    monkeypatch.setenv("DATABASE_URL", URL)
    monkeypatch.setenv("DATABASE_URL_UNPOOLED", "")  # so that what an env file sets is undone
    monkeypatch.delenv("DATABASE_URL_UNPOOLED")
    return rig


# ---------------------------------------------------------------------------
# What it writes
# ---------------------------------------------------------------------------


def test_a_run_writes_the_run_file_the_figures_and_the_four_files(rig):
    assert rig.one() == 0

    assert sorted(path.name for path in rig.out.iterdir()) == [
        "figures",
        "findings.json",
        "history.json.gz",
        "report.md",
        "run.json",
        "timings.json",
    ]
    saved = sorted(path.name for path in (rig.out / "figures" / TABLE).iterdir())
    assert saved == [f"{session.isoformat()}.json.gz" for session in RANGE]
    assert (rig.out / "figures" / "columns.json.gz").is_file()
    assert files.load_history(rig.out / "history.json.gz").tables[TABLE].judged == END
    assert rig.json("run.json") == {
        "from": RANGE[0].isoformat(),
        "to": "2026-06-29",
        "table": [TABLE],
        "sessions": {},
        "refilled": [],
    }
    timing = rig.json("timings.json")[TABLE]
    assert sorted(timing) == [session.isoformat() for session in RANGE]
    assert timing["2026-06-29"] == {"seconds": 0.0, "rows": 40}


def test_the_saved_figures_load_back_as_they_were_read(rig):
    assert rig.one() == 0

    table = TABLES[TABLE]
    saved = files.load_figures(rig.figures_file(TABLE, END), END, figures.sql_hash(table, COLUMNS))

    assert saved.figures == rig.neon.read_session(
        Conn(), table, COLUMNS, END, stop_at=0, only=frozenset({"price", "flag"})
    )
    assert saved.figures.booleans == frozenset({"flag"})
    assert saved.read == frozenset({"price", "flag"})


def test_timings_keep_the_seconds_of_the_read_from_neon(rig):
    rig.neon.minutes = 1
    assert rig.one("--from", "2026-06-26") == 0
    rig.neon.minutes = 0

    assert rig.one("--judge-only") == 0

    assert rig.json("timings.json")[TABLE]["2026-06-29"] == {"seconds": 60.0, "rows": 40}


def test_the_report_lists_a_column_more_than_half_empty_or_zero_throughout(rig):
    def figure(session, name):
        found = healthy(session, "price")
        if name == "gap":
            return replace(found, empty=24)
        if name == "nil":
            return replace(found, zero=21)
        if name == "half":
            return replace(found, empty=20, zero=20)  # not more than half
        return healthy(session, name)

    rig.neon.columns[TABLE] = (*COLUMNS, *(Column(n, "number") for n in ("gap", "nil", "half")))
    rig.neon.figure = figure

    assert rig.one() == 0

    listed = rig.report().split("## Columns more than half empty or zero")[1].strip()
    assert listed.splitlines() == [
        f"- {TABLE} · gap: 60.0% empty, 2.5% zero, 30 sessions",
        f"- {TABLE} · nil: 0.0% empty, 52.5% zero, 30 sessions",
    ]


def test_a_report_with_no_such_column_says_none(rig):
    assert rig.one() == 0

    assert rig.report().split("## Columns more than half empty or zero")[1].strip() == "none"


def test_no_stored_value_reaches_the_terminal_or_the_readable_files(rig, capsys):
    values = ("7777.25", "88888.5", "90000", "54321.25")

    def figure(session, name):
        found = healthy(session, name)
        if name != "price":
            return found
        total = 9_000_000.0625 + session.day
        found = replace(found, low=-7777.25, high=88888.5, total=total, size=54321.25)
        if session >= RANGE[-3]:
            return replace(found, zero=40, negative=0, low=0.0, high=0.0, total=0.0, size=0.0)
        return found

    rig.neon.figure = figure

    assert rig.one() == 0

    assert rig.json("findings.json")["findings"]  # there is something to leak into
    said = capsys.readouterr()
    for text in (said.out, said.err, rig.report(), *(
        (rig.out / name).read_text(encoding="utf-8") for name in ("findings.json", "timings.json")
    )):  # fmt: skip
        assert not [value for value in values if value in text]


def test_findings_json_holds_every_finding_and_the_open_ones_with_their_days(rig):
    broken = RANGE[-2:]

    def figure(session, name):
        found = healthy(session, name)
        if name == "price" and session in broken:
            return replace(
                found, empty=40, zero=0, negative=0, low=None, high=None, total=None, size=None
            )
        return found

    rig.neon.figure = figure

    assert rig.one() == 0

    found = rig.json("findings.json")
    assert found["version"] == 1
    assert found["findings"] == [
        {
            "table": TABLE,
            "group": "",
            "column": "price",
            "rule": "empty",
            "session": session.isoformat(),
            "note": found["findings"][at]["note"],
        }
        for at, session in enumerate(broken)
    ]
    assert found["open"] == [
        {
            **found["findings"][-1],
            "first": broken[0].isoformat(),
            "last": broken[1].isoformat(),
        }
    ]
    assert f"{TABLE} · price" in rig.report()


def test_a_progress_line_is_printed_for_each_table(rig, capsys):
    assert rig("--table", TABLE, FIRES, "--from", "2026-06-25") == 0
    first = capsys.readouterr().out.splitlines()

    assert rig("--table", TABLE, FIRES) == 0
    again = capsys.readouterr().out.splitlines()

    assert f"{TABLE}: 3 sessions read, 0 from files, 0.0 s" in first
    assert f"{FIRES}: 3 sessions read, 0 from files, 0.0 s" in first
    assert f"{TABLE}: 0 sessions read, 3 from files, 0.0 s" in again


# ---------------------------------------------------------------------------
# The dates and options of a DIR
# ---------------------------------------------------------------------------


def test_today_cannot_be_the_last_session_before_its_tape(rig, capsys):
    rig.clock.now = datetime(2026, 6, 30, 15, 45, tzinfo=CT)

    assert rig.one("--to", "2026-06-30") == 2

    assert "--to 2026-06-30 is after 2026-06-29" in capsys.readouterr().err
    assert rig.neon.opened == []
    assert not rig.out.exists()


def test_without_to_the_run_ends_at_the_day_before(rig):
    rig.clock.now = datetime(2026, 6, 30, 15, 45, tzinfo=CT)

    assert rig.one() == 0

    assert rig.json("run.json")["to"] == "2026-06-29"
    assert rig.neon.sessions(TABLE) == RANGE  # 30 sessions back


def test_a_weekend_to_means_the_session_before_it(rig):
    assert rig.one("--from", "2026-06-25", "--to", "2026-06-28") == 0

    assert rig.json("run.json")["to"] == "2026-06-26"


def test_run_again_the_next_day_without_dates_keeps_the_first_days_range(rig):
    assert rig.one() == 0
    before = rig.json("run.json")
    rig.neon.calls.clear()
    rig.clock.now = NOW + timedelta(days=1)

    assert rig.one() == 0

    assert rig.json("run.json") == before
    assert rig.neon.sessions(TABLE) == []  # all from files
    assert rig.report().startswith("# Stored values, 2026-06-29\n")


@pytest.mark.parametrize(
    "args",
    [
        ("--from", "2026-06-01"),
        ("--to", "2026-06-26"),
        ("--table", TABLE, FIRES),
        ("--sessions", f"{TABLE}=3"),
        ("--refilled", "2026-06-01", "2026-06-02"),
    ],
)
def test_another_range_or_option_for_the_same_folder_exits_2(rig, capsys, args):
    assert rig.one() == 0
    before = rig.json("run.json")
    rig.neon.opened.clear()
    given = args if args[0] == "--table" else ("--table", TABLE, *args)

    assert rig(*given) == 2

    assert "a new --out" in capsys.readouterr().err
    assert rig.neon.opened == []
    assert rig.json("run.json") == before


def test_the_order_of_the_table_names_makes_no_other_run(rig):
    assert rig("--table", TABLE, "--table", FIRES, "--from", "2026-06-25") == 0

    assert rig("--table", FIRES, TABLE) == 0


def test_a_damaged_run_file_exits_2(rig, capsys):
    rig.out.mkdir()
    (rig.out / "run.json").write_text('{"from": "soon"}', encoding="utf-8")

    assert rig.one() == 2

    assert "run.json" in capsys.readouterr().err
    assert rig.neon.opened == []


@pytest.mark.parametrize(
    ("args", "said"),
    [
        (("--from", "2026-06-29", "--to", "2026-06-26"), "--from is after --to"),
        (("--from", "2024-01-02"), "holiday table"),
        (("--refilled", "2026-06-10", "2026-06-05"), "--refilled"),
        (("--from", "2026-06-01", "--refilled", "2026-05-29", "2026-06-02"), "--refilled"),
        (("--refilled", "2026-06-25", "2026-06-30"), "--refilled"),
        (("--refilled", "2026-07-06", "2026-07-07"), "--refilled"),
        (("--table", "nope"), "nope"),
        (("--sessions", "nope=3"), "nope"),
        (("--sessions", f"{TABLE}=1000"), "holiday table"),
        (("--table", TABLE, "--sessions", f"{FIRES}=3"), f"--sessions {FIRES}: --table"),
    ],
)
def test_bad_dates_and_names_exit_2_before_anything_is_opened(rig, capsys, args, said):
    assert rig(*args) == 2

    assert said in capsys.readouterr().err
    assert rig.neon.opened == []
    assert not rig.out.exists()


@pytest.mark.parametrize(
    "args",
    [
        ("--sessions", f"{TABLE}=0"),
        ("--sessions", TABLE),
        ("--sessions", f"{TABLE}=three"),
        ("--refilled", "2026-06-01"),
        ("--from", "June"),
        ("--until", "25:00"),
    ],
)
def test_unreadable_arguments_exit_2(rig, args):
    with pytest.raises(SystemExit) as stopped:
        rig(*args)

    assert stopped.value.code == 2
    assert rig.neon.opened == []


# ---------------------------------------------------------------------------
# When Neon may be read
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("clock", ["04:59", "18:00", "19:00"])
def test_neon_is_not_read_outside_0500_to_1800_ct(rig, capsys, clock):
    hour, minute = (int(part) for part in clock.split(":"))
    rig.clock.now = datetime(2026, 6, 30, hour, minute, tzinfo=CT)

    assert rig.one() == 2

    assert "05:00 to 18:00 CT" in capsys.readouterr().err
    assert rig.neon.opened == []


@pytest.mark.parametrize("clock", ["05:00", "17:00"])
def test_neon_is_read_from_0500_ct(rig, clock):
    hour, minute = (int(part) for part in clock.split(":"))
    rig.clock.now = datetime(2026, 6, 30, hour, minute, tzinfo=CT)

    assert rig.one("--from", "2026-06-26") == 0


@pytest.mark.parametrize("until", ["09:59", "10:00", "18:01"])
def test_until_must_be_later_than_now_and_not_after_1800(rig, capsys, until):
    assert rig.one("--until", until) == 2

    assert "--until" in capsys.readouterr().err
    assert rig.neon.opened == []


def test_until_after_1800_is_refused_under_judge_only_too(rig):
    assert rig.one("--judge-only", "--until", "19:00") == 2


def test_judge_only_runs_at_any_hour(rig):
    assert rig.one("--from", "2026-06-26") == 0
    rig.clock.now = datetime(2026, 6, 30, 19, 0, tzinfo=CT)

    assert rig.one("--judge-only", "--until", "08:00") == 0


# ---------------------------------------------------------------------------
# Stopping and carrying on
# ---------------------------------------------------------------------------


def test_no_query_starts_once_the_clock_reaches_1758(rig, capsys):
    rig.clock.now = datetime(2026, 6, 30, 17, 55, tzinfo=CT)
    rig.neon.minutes = 1

    assert rig.one() == 3

    assert len(rig.neon.calls) == 3  # at 17:55, 17:56 and 17:57
    assert (rig.out / "history.json.gz").is_file()
    assert capsys.readouterr().out.splitlines()[-1].endswith("run the same command again")


def test_the_same_command_again_reads_only_what_was_missing(rig, tmp_path):
    rig.neon.minutes = 1
    assert rig.one("--until", "10:10") == 3
    assert rig.neon.sessions(TABLE) == RANGE[:7]  # the column list and 7 sessions in 8 minutes
    assert files.load_history(rig.out / "history.json.gz").tables[TABLE].judged == RANGE[6]
    assert "ran out of time" in rig.report()
    rig.neon.calls.clear()
    rig.neon.minutes = 0

    assert rig.one() == 0

    assert rig.neon.sessions(TABLE) == RANGE[7:]
    assert rig.one(out=tmp_path / "long") == 0
    assert rig.report() == rig.report(tmp_path / "long")


def test_out_of_time_at_the_column_list_writes_nothing_and_exits_3(rig, capsys):
    rig.clock.now = datetime(2026, 6, 30, 17, 59, tzinfo=CT)

    assert rig.one() == 3

    assert rig.neon.calls == []
    assert not (rig.out / "history.json.gz").exists()
    assert capsys.readouterr().out.splitlines()[-1].endswith("run the same command again")


# ---------------------------------------------------------------------------
# Judging again
# ---------------------------------------------------------------------------


def larger_on_the_last_day(session, name):
    found = healthy(session, name)
    if name == "price" and session == END:
        return replace(found, size=2 * found.size)
    return found


def test_judge_only_judges_the_saved_figures_with_a_changed_threshold(rig, monkeypatch):
    rig.neon.figure = larger_on_the_last_day
    assert rig.one() == 0
    assert rig.json("findings.json")["findings"] == []
    rig.neon.opened.clear()
    monkeypatch.setattr(judge, "SIZE_FACTOR", 1.5)

    assert rig.one("--judge-only") == 0

    assert [found["rule"] for found in rig.json("findings.json")["findings"]] == ["size"]
    assert rig.neon.opened == []


def test_judge_only_needs_no_env_file_and_no_database_url(rig, monkeypatch):
    assert rig.one("--from", "2026-06-26") == 0
    monkeypatch.delenv("DATABASE_URL")
    rig.env.unlink()

    assert rig.one("--judge-only") == 0


def test_a_table_whose_sql_changed_is_read_again(rig, monkeypatch, capsys):
    assert rig.one("--from", "2026-06-26") == 0
    rig.neon.calls.clear()
    changed = TABLES | {TABLE: replace(TABLES[TABLE], where="price > 0")}
    monkeypatch.setattr(cli, "TABLES", changed)

    assert rig.one("--judge-only") == 2

    assert f"no saved figures for: {TABLE}" in capsys.readouterr().err
    assert rig.one() == 0
    assert rig.neon.sessions(TABLE) == [date(2026, 6, 26), END]


def test_a_table_whose_columns_changed_is_read_again(rig):
    assert rig.one("--from", "2026-06-26") == 0
    rig.neon.calls.clear()
    rig.neon.columns[TABLE] = (*COLUMNS, Column("more", "number"))

    assert rig.one() == 0

    assert rig.neon.sessions(TABLE) == [date(2026, 6, 26), END]


def test_judge_only_on_a_new_folder_writes_nothing_there(rig):
    assert rig.one("--judge-only", "--from", "2026-06-25") == 2

    assert not rig.out.exists()
    assert rig.one("--from", "2026-06-26") == 0  # so the refused run pinned no dates


def test_judge_only_names_a_table_without_a_file_and_writes_nothing(rig, capsys):
    assert rig.one("--from", "2026-06-25") == 0
    rig.figures_file(TABLE, date(2026, 6, 26)).unlink()
    (rig.out / "report.md").write_text("as it was", encoding="utf-8")

    assert rig.one("--judge-only") == 2

    assert f"no saved figures for: {TABLE}" in capsys.readouterr().err
    assert rig.report() == "as it was"


def test_a_damaged_figures_file_counts_as_missing(rig, capsys):
    assert rig.one("--from", "2026-06-26") == 0
    rig.figures_file(TABLE, END).write_bytes(b"not gzip")
    rig.neon.calls.clear()

    assert rig.one("--judge-only") == 2
    assert rig.one() == 0

    assert rig.neon.sessions(TABLE) == [END]


def test_judge_only_uses_the_saved_column_list_and_needs_it(rig, capsys):
    assert rig.one("--from", "2026-06-26") == 0
    listed = rig.out / "figures" / "columns.json.gz"
    listed.write_bytes(gzip.compress(b"{}"))

    assert rig.one("--judge-only") == 2

    assert "no saved figures for: the column list" in capsys.readouterr().err


def test_a_live_run_reads_the_column_list_again_and_replaces_the_file(rig):
    assert rig.one("--from", "2026-06-26") == 0
    listed = rig.out / "figures" / "columns.json.gz"
    rig.neon.columns[TABLE] = (Column("price", "number"),)
    rig.clock.now = NOW + timedelta(days=1)

    assert rig.one() == 0

    assert files.load_column_list(listed)[TABLE] == (Column("price", "number"),)
    assert json.loads(gzip.decompress(listed.read_bytes()))["read"] == "2026-07-01"


def test_the_named_rules_are_saved_and_judged_again_from_their_files(rig):
    assert rig("--from", "2026-06-26") == 0
    assert (rig.out / "figures" / "etf_ratio" / "2026-06-29.json.gz").is_file()
    assert (rig.out / "figures" / "pairs" / "2026-06-29.json.gz").is_file()
    rig.neon.opened.clear()

    assert rig("--judge-only") == 0

    assert rig.neon.opened == []


# ---------------------------------------------------------------------------
# Rows that Neon trims
# ---------------------------------------------------------------------------

TRIMMED = "gexbot_snapshots"  # the rows of END go on Wednesday 2026-07-01, 07:15 CT
LEFT_OUT = (
    "judged without 1 of its sessions (2026-06-29): their files are damaged or were made by "
    "other SQL, and their rows are gone from Neon"
)


def break_the_file(rig, monkeypatch, how: str) -> None:
    """Make the saved read of `TRIMMED` for END unusable."""
    if how == "damaged":
        rig.figures_file(TRIMMED, END).write_bytes(b"not gzip")
    else:
        changed = TABLES | {TRIMMED: replace(TABLES[TRIMMED], where="price > 0")}
        monkeypatch.setattr(cli, "TABLES", changed)


def test_the_tables_neon_trims_are_read_first(rig):
    rig.clock.now = datetime(2026, 6, 30, 5, 0, tzinfo=CT)  # before any of END's rows go

    assert rig("--from", "2026-06-29") == 0

    read = [name for name, _ in rig.neon.calls if name in TABLES]
    trimmed = [name for name, table in TABLES.items() if table.keeps]
    assert read[: len(trimmed)] == trimmed


def test_rows_trimmed_while_they_are_read_are_never_saved(rig):
    rig.clock.now = datetime(2026, 7, 1, 7, 12, tzinfo=CT)
    rig.neon.minutes = 2  # the column list is read by 07:14, the session by 07:16
    args = ("--table", TRIMMED, "--from", "2026-06-29", "--to", "2026-06-29")

    assert rig(*args) == 1

    assert not rig.figures_file(TRIMMED, END).exists()
    found = rig.json("findings.json")["findings"]
    assert [(f["rule"], f["note"]) for f in found] == [("not checked", "RowsGoneError")]
    rig.neon.calls.clear()
    assert rig(*args) == 0
    assert rig.neon.sessions(TRIMMED) == []
    assert rig.json("findings.json")["findings"] == []


@pytest.mark.parametrize("how", ["damaged", "other SQL"])
@pytest.mark.parametrize("mode", [("--judge-only",), ()], ids=["judge-only", "live"])
def test_an_unusable_file_of_rows_that_are_gone_is_listed(rig, monkeypatch, capsys, how, mode):
    args = ("--table", TRIMMED, "--from", "2026-06-29")
    assert rig(*args) == 0
    break_the_file(rig, monkeypatch, how)
    rig.clock.now = NOW + timedelta(days=7)
    rig.neon.calls.clear()
    capsys.readouterr()

    assert rig(*args, *mode) == 0

    assert f"{TRIMMED}: {LEFT_OUT}" in capsys.readouterr().out.splitlines()
    assert f"## Sessions judged without their files\n\n- {TRIMMED}: {LEFT_OUT}\n" in rig.report()
    assert rig.neon.sessions(TRIMMED) == []


def test_the_sessions_left_out_are_printed_when_the_run_is_refused_too(rig, monkeypatch, capsys):
    args = ("--table", TRIMMED, TABLE, "--from", "2026-06-29")
    assert rig(*args) == 0
    break_the_file(rig, monkeypatch, "damaged")
    rig.figures_file(TABLE, END).unlink()  # Neon still holds these rows
    rig.clock.now = NOW + timedelta(days=7)
    capsys.readouterr()

    assert rig(*args, "--judge-only") == 2

    assert f"{TRIMMED}: {LEFT_OUT}" in capsys.readouterr().out.splitlines()


def end_of_the_trades(rig, how: str, name: str) -> None:
    """Damage or remove one of the two saved reads that END's trades and fires rest on."""
    path = rig.figures_file(name, END)
    if how == "damaged":
        path.write_bytes(b"not gzip")
    elif how == "missing":
        path.unlink()


@pytest.mark.parametrize(
    ("pairs_file", "table_file", "listed"),
    [
        # The rule's line, then the table's.
        pytest.param("damaged", "usable", (True, False), id="pairs unusable"),
        pytest.param("damaged", "damaged", (True, True), id="both unusable"),
        pytest.param("damaged", "missing", (True, False), id="pairs unusable, no table"),
        pytest.param("usable", "damaged", (True, True), id="table unusable"),
        pytest.param("usable", "missing", (False, False), id="nothing unusable"),
    ],
)
@pytest.mark.parametrize("mode", [("--judge-only",), ()], ids=["judge-only", "live"])
def test_the_rule_says_which_days_an_unusable_file_cost_it(
    rig, capsys, pairs_file, table_file, listed, mode
):
    assert rig("--from", "2026-06-29") == 0
    end_of_the_trades(rig, pairs_file, "pairs")
    end_of_the_trades(rig, table_file, "ws_option_trades")
    rig.clock.now = NOW + timedelta(days=7)
    capsys.readouterr()

    assert rig(*mode) == 0

    said = capsys.readouterr().out.splitlines()
    rule, table = f"trades and fires: {LEFT_OUT}", f"ws_option_trades: {LEFT_OUT}"
    assert (rule in said, table in said) == listed


def test_a_trimmed_session_with_no_file_is_passed_over_without_a_line(rig, capsys):
    assert rig("--table", TRIMMED, "--from", "2026-06-25") == 0  # 25 and 26 are gone by now

    assert rig.neon.sessions(TRIMMED) == [END]
    assert "judged without" not in capsys.readouterr().out
    assert "judged without" not in rig.report()


# ---------------------------------------------------------------------------
# Options
# ---------------------------------------------------------------------------


def test_sessions_narrows_one_table_and_still_runs_the_named_rules(rig):
    last_four = recent_sessions(END, 4)

    assert rig("--from", last_four[0].isoformat(), "--sessions", "flow_data=2") == 0

    assert rig.neon.sessions("flow_data") == last_four[-2:]
    assert rig.neon.sessions("etf_candles_1m") == last_four
    assert rig.neon.sessions("etf_ratio") == last_four
    assert rig.neon.sessions("pairs") != []


def test_table_leaves_the_named_rules_out(rig):
    assert rig.one("--from", "2026-06-26") == 0

    assert rig.neon.sessions("etf_ratio") == []
    assert rig.neon.sessions("pairs") == []


def test_every_session_but_the_latest_counts_as_having_its_tape(rig):
    rig.neon.columns[FIRES] = (Column("price", "number"), Column("inversion_source", "number"))
    three = trading_days(date(2026, 6, 25), END)

    assert rig("--table", FIRES, "--from", "2026-06-25") == 0

    assert [rig.neon.asked[FIRES, session] for session in three] == [
        {"price", "inversion_source"},
        {"price", "inversion_source"},
        {"price"},
    ]


def test_tape_columns_of_sessions_before_from_are_judged_for_a_wider_table(rig):
    rig.neon.columns[FIRES] = (Column("price", "number"), Column("inversion_source", "number"))

    assert rig("--table", FIRES, "--from", "2026-06-26", "--sessions", f"{FIRES}=4") == 0

    assert rig.neon.asked[FIRES, date(2026, 6, 24)] == {"price", "inversion_source"}


def test_refilled_sessions_are_judged_again_after_the_others(rig):
    assert rig.one("--from", "2026-06-22", "--refilled", "2026-06-23", "2026-06-23") == 0

    assert rig.neon.sessions(TABLE)[-1] == date(2026, 6, 23)


def test_a_missing_env_file_exits_2_and_names_the_flag(rig, capsys):
    rig.env.unlink()

    assert rig.one() == 2

    assert "--env-file" in capsys.readouterr().err
    assert rig.neon.opened == []


def test_the_env_file_is_the_repo_roots_unless_given():
    assert Path(__file__).resolve().parents[2] / ".env.local" == cli.DEFAULT_ENV_FILE


def test_without_env_file_the_default_is_used(rig, capsys):
    assert cli.main(["--out", str(rig.out), "--table", TABLE]) == 2

    assert "no-env-file" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("lines", "url"),
    [
        ("DATABASE_URL_UNPOOLED=postgresql://made-up/unpooled\n", "postgresql://made-up/unpooled"),
        ("DATABASE_URL_UNPOOLED=\n", URL),
        ("", URL),
    ],
)
def test_the_unpooled_url_is_taken_first(rig, lines, url):
    rig.env.write_text(lines, encoding="utf-8")

    assert rig.one("--from", "2026-06-26") == 0

    assert rig.neon.opened[0][0] == url


def test_no_database_url_exits_2(rig, monkeypatch, capsys):
    monkeypatch.delenv("DATABASE_URL")

    assert rig.one() == 2

    assert "DATABASE_URL" in capsys.readouterr().err
    assert rig.neon.opened == []


# ---------------------------------------------------------------------------
# The database
# ---------------------------------------------------------------------------


def test_the_connection_is_read_only_with_a_60_s_timeout(rig):
    assert rig.one("--from", "2026-06-26") == 0

    assert rig.neon.opened == [(URL, 60_000, True)]


@pytest.mark.parametrize("where", ["connect", "read"])
def test_a_database_error_exits_1_with_its_class_and_never_the_url(rig, capsys, where):
    error = psycopg2.OperationalError(f"could not connect to made-up-host.invalid with {URL}")
    if where == "connect":
        rig.neon.cannot_connect = error
    else:
        rig.neon.fail = {TABLE: error}

    assert rig.one("--from", "2026-06-26") == 1

    said = capsys.readouterr()
    text = said.out + said.err
    text += rig.report() if where == "read" else ""
    assert "OperationalError" in text
    assert "made-up-host" not in text
    assert "hidden-word" not in text
    assert rig.json("run.json")["table"] == [TABLE]  # written before the first read


def test_a_failed_table_still_writes_the_files_and_says_to_run_again(rig, capsys):
    rig.neon.fail = {TABLE: ValueError("made up")}

    assert rig("--table", TABLE, FIRES, "--from", "2026-06-26") == 1

    assert files.load_history(rig.out / "history.json.gz").tables[FIRES].judged == END
    assert "not checked (ValueError)" in rig.report()
    last = capsys.readouterr().out.splitlines()[-1]
    assert TABLE in last
    assert last.endswith("run the same command again")


def test_a_lost_database_exits_1(rig, capsys):
    rig.neon.drops = {TABLE}

    assert rig.one() == 1

    assert "lost the database" in capsys.readouterr().out.splitlines()[-1]


@pytest.mark.parametrize("rule", ["etf_ratio", "pairs"])
def test_a_named_rule_that_could_not_be_checked_exits_1(rig, rule):
    rig.neon.fail = {rule: ValueError("made up")}

    assert rig("--from", "2026-06-26", "--sessions", "flow_data=1") == 1


def test_a_failed_table_wins_over_out_of_time(rig):
    rig.neon.fail = {TABLE: ValueError("made up")}
    rig.neon.minutes = 1

    assert rig("--table", TABLE, FIRES, "--until", "10:10") == 1


def test_a_run_that_raises_writes_no_files_and_exits_1(rig, monkeypatch, capsys):
    def broken(*_args, **_kwargs):
        raise ZeroDivisionError("made-up-host.invalid")

    monkeypatch.setattr(run, "judge_session", broken)

    assert rig.one("--from", "2026-06-26") == 1

    said = capsys.readouterr()
    assert "ZeroDivisionError" in said.err
    assert "made-up-host" not in said.out + said.err
    assert sorted(path.name for path in rig.out.iterdir()) == ["figures", "run.json"]


def test_a_file_that_cannot_be_written_exits_1(rig, capsys):
    (rig.out / "report.md").mkdir(parents=True)

    assert rig.one("--from", "2026-06-26") == 1

    assert "error:" in capsys.readouterr().err


# ---------------------------------------------------------------------------
# Publishing
# ---------------------------------------------------------------------------


def test_publish_uploads_the_history_of_a_finished_run(rig, capsys):
    assert rig("--publish", "--from", "2026-06-26") == 0

    assert rig.store.uploaded == {HISTORY: (rig.out / "history.json.gz").read_bytes()}
    assert HISTORY in capsys.readouterr().out


def test_publish_works_with_judge_only(rig):
    assert rig("--from", "2026-06-26") == 0
    rig.clock.now = datetime(2026, 6, 30, 19, 0, tzinfo=CT)

    assert rig("--judge-only", "--publish") == 0

    assert list(rig.store.uploaded) == [HISTORY]


@pytest.mark.parametrize("case", ["history", "table", "refilled", "settings", "env"])
def test_publish_is_refused_before_anything_is_read(rig, monkeypatch, capsys, case):
    args = ["--publish", "--from", "2026-06-26"]
    if case == "history":
        rig.store.keys = ["research/stored-values/history/2026-01-02.json.gz"]
    elif case == "table":
        args += ["--table", TABLE]
    elif case == "refilled":
        args += ["--refilled", "2026-06-26", "2026-06-26"]
    elif case == "settings":
        monkeypatch.delenv("R2_BUCKET_FULLTAPE")
    else:
        rig.env.unlink()

    assert rig(*args) == 2

    said = capsys.readouterr().err
    assert {"history": "already", "table": "--table", "refilled": "--refilled",
            "settings": "r2_bucket_fulltape", "env": "--env-file"}[case] in said  # fmt: skip
    assert rig.neon.opened == []
    assert rig.store.uploaded == {}
    assert not rig.out.exists()


@pytest.mark.parametrize(("case", "code"), [("time", 3), ("table", 1)])
def test_nothing_is_uploaded_after_a_run_that_did_not_finish(rig, case, code):
    if case == "time":
        rig.neon.minutes = 1
    else:
        rig.neon.fail = {"flow_data": ValueError("made up")}

    assert rig("--publish", "--from", "2026-06-26", "--until", "10:10") == code

    assert rig.store.uploaded == {}


def test_a_history_that_appeared_during_the_run_is_left_alone(rig, capsys):
    rig.store.appears = "research/stored-values/history/2026-06-28.json.gz"

    assert rig("--publish", "--from", "2026-06-26") == 2

    assert "already" in capsys.readouterr().err
    assert rig.store.uploaded == {}


@pytest.mark.parametrize(
    ("table", "since", "stuck"),
    [
        pytest.param("made_up_nothing", date(2026, 6, 26), True, id="not a checked table"),
        pytest.param(TABLE, date(2026, 7, 6), False, id="waits for a later session"),
    ],
)
def test_an_unfinished_restart_stops_the_upload(rig, monkeypatch, capsys, table, since, stuck):
    restart = Restart(table, None, None, since, "made up", date(2026, 6, 26))
    monkeypatch.setattr(cli, "EXEMPTIONS", Exemptions(restarts=(restart,)))

    assert rig("--publish", "--from", "2026-06-26") == 2

    said = capsys.readouterr()
    line = f"restarts not finished: 1 ({table} since {since.isoformat()})"
    assert (line in said.out) is stuck  # one that only waits is not printed
    assert "restart" in said.err
    assert rig.store.uploaded == {}


def test_a_restart_in_the_exemptions_gives_no_false_finding_and_is_published(rig, monkeypatch):
    since = RANGE[18]

    def in_a_new_unit(session, name):
        found = healthy(session, name)
        if name == "price" and session >= since:
            return replace(found, size=100 * found.size)
        return found

    rig.neon.figure = in_a_new_unit  # in every table, and the restart names one of them
    restart = Restart(TABLE, "price", None, since, "made up", since)
    monkeypatch.setattr(cli, "EXEMPTIONS", Exemptions(restarts=(restart,)))

    assert rig("--publish") == 0

    sized = {f["table"] for f in rig.json("findings.json")["findings"] if f["rule"] == "size"}
    assert TABLE not in sized
    assert "flow_regime_slot_daily" in sized  # what the same figures give without a restart
    assert list(rig.store.uploaded) == [HISTORY]


def test_a_run_without_a_restart_prints_no_restart_line(rig, capsys):
    assert rig.one("--from", "2026-06-26") == 0

    assert "restarts not finished" not in capsys.readouterr().out


def test_a_failed_upload_exits_1_and_says_nothing_was_published(rig, capsys):
    rig.store.fail_upload = EndpointConnectionError(endpoint_url="https://made-up-host.invalid")

    assert rig("--publish", "--from", "2026-06-26") == 1

    said = capsys.readouterr()
    assert "error: EndpointConnectionError" in said.err
    assert "published" not in said.out + said.err
    assert "made-up-host" not in said.out + said.err
    assert said.out.splitlines()[-1] == "run the same command again"


@pytest.mark.parametrize("name", [TABLE, "pairs", "etf_ratio"])
def test_a_saved_read_that_cannot_be_written_exits_1(rig, name):
    (rig.out / "figures").mkdir(parents=True)
    (rig.out / "figures" / name).write_text("in the way", encoding="utf-8")

    assert rig("--from", "2026-06-26") == 1

    assert "not checked (FileExistsError)" in rig.report()


def test_an_r2_error_exits_1_before_anything_is_read(rig, capsys):
    rig.store.fail = EndpointConnectionError(endpoint_url="https://made-up-host.invalid")

    assert rig("--publish") == 1

    said = capsys.readouterr()
    assert "EndpointConnectionError" in said.err
    assert "made-up-host" not in said.out + said.err
    assert rig.neon.opened == []


# ---------------------------------------------------------------------------
# The saved source
# ---------------------------------------------------------------------------


class Live:
    """A live source of one table's made-up figures."""

    def __init__(self, *columns: str) -> None:
        self._columns = tuple(
            Column(name, "boolean" if name == "flag" else "number") for name in columns
        )
        self.there = True
        self.asked: list[frozenset[str]] = []
        self.zero_rows = False

    def columns(self):
        return {TABLE: self._columns}

    def has(self, table, session):
        return self.there

    def session(self, table, session, *, only=None):
        self.asked.append(frozenset(only))
        found = {("", name): healthy(session, name) for name in only}
        groups = {"": GroupRows(rows=40)}
        if self.zero_rows:
            found["away", "price"] = replace(healthy(session, "price"), rows=0)
            groups["away"] = GroupRows(rows=0)
        return SessionFigures(session, groups, found, 2, frozenset(only) & {"flag"})

    def pairs(self, session):
        raise AssertionError("the trades of a trimmed day can't be read")


def saved_source(tmp_path, live) -> cli.SavedSource:
    source = cli.SavedSource(tmp_path, live)
    source.columns()
    return source


def test_a_saved_file_answers_for_fewer_columns_and_returns_those(tmp_path):
    live = Live("price", "flag")
    source = saved_source(tmp_path, live)
    source.session(TABLES[TABLE], END)

    got = source.session(TABLES[TABLE], END, only={"price"})

    assert set(got.columns) == {("", "price")}
    assert got.booleans == frozenset()
    assert got.empty_windows == 2
    assert live.asked == [{"price", "flag"}]


def test_a_file_without_a_column_asked_for_is_read_again_with_the_old_ones(tmp_path):
    live = Live("price", "flag")
    source = saved_source(tmp_path, live)
    source.session(TABLES[TABLE], END, only={"price"})

    got = source.session(TABLES[TABLE], END, only={"flag"})
    kept = source.session(TABLES[TABLE], END)

    assert live.asked == [{"price"}, {"price", "flag"}]
    assert set(got.columns) == {("", "flag")}
    assert got.booleans == frozenset({"flag"})
    assert set(kept.columns) == {("", "price"), ("", "flag")}


def test_a_trimmed_session_is_not_read_again_over_its_file(tmp_path):
    live = Live("price", "flag")
    source = saved_source(tmp_path, live)
    source.session(TABLES[TABLE], END, only={"price"})
    live.there = False

    got = source.session(TABLES[TABLE], END)

    assert source.has(TABLES[TABLE], END)
    assert set(got.columns) == {("", "price")}
    assert live.asked == [{"price"}]


def test_a_trimmed_session_without_a_file_is_passed_over(tmp_path):
    live = Live("price")
    live.there = False
    source = saved_source(tmp_path, live)

    assert not source.has(TABLES[TABLE], END)


def test_a_trimmed_day_without_saved_trades_holds_none(tmp_path):
    live = Live("price")
    live.there = False

    got = saved_source(tmp_path, live).pairs(END)

    assert got == PairDay(END, frozenset(), frozenset(), frozenset())
    assert not (tmp_path / "pairs").exists()


def test_a_trimmed_day_with_saved_trades_keeps_them(tmp_path):
    live = Live("price")
    day = PairDay(END, frozenset({"AAA"}), frozenset(), frozenset())
    files.save_pairs(day, 1.0, figures.sql_hash("pairs"), tmp_path / "pairs" / f"{END}.json.gz")
    live.there = False

    assert saved_source(tmp_path, live).pairs(END) == day


def test_a_trimmed_table_is_judged_from_its_files_and_passed_over_without_one(rig):
    trimmed = "gexbot_snapshots"  # rows go 2 weekdays after the session, at 12:15 UTC
    assert rig("--table", trimmed, "--from", "2026-06-25") == 0
    assert rig.neon.sessions(trimmed) == [END]
    rig.clock.now = NOW + timedelta(days=7)

    assert rig("--table", trimmed, "--judge-only") == 0

    assert files.load_history(rig.out / "history.json.gz").tables[trimmed].judged == END
    assert sorted(rig.json("timings.json")[trimmed]) == ["2026-06-29"]


def test_entries_of_no_rows_are_neither_saved_nor_given_back(tmp_path):
    live = Live("price")
    live.zero_rows = True
    source = saved_source(tmp_path, live)

    got = source.session(TABLES[TABLE], END)

    path = tmp_path / TABLE / f"{END.isoformat()}.json.gz"
    raw = json.loads(gzip.decompress(path.read_bytes()))
    assert set(got.groups) == {""}
    assert set(got.columns) == {("", "price")}
    assert list(raw["groups"]) == [""]
    assert [row[:2] for row in raw["columns"]] == [["", "price"]]


def test_entries_of_no_rows_in_a_file_are_not_given_back(tmp_path):
    source = saved_source(tmp_path, Live("price"))
    source.session(TABLES[TABLE], END)
    path = tmp_path / TABLE / f"{END.isoformat()}.json.gz"
    raw = json.loads(gzip.decompress(path.read_bytes()))
    raw["groups"]["away"] = {**raw["groups"][""], "rows": 0}
    raw["columns"].append(["away", "price", {**raw["columns"][0][2], "rows": 0}])
    path.write_bytes(gzip.compress(json.dumps(raw).encode()))

    got = source.session(TABLES[TABLE], END)

    assert set(got.groups) == {""}
    assert set(got.columns) == {("", "price")}


# ---------------------------------------------------------------------------
# The files and the hashes
# ---------------------------------------------------------------------------


def test_ratios_pairs_and_the_column_list_load_back(tmp_path):
    day = PairDay(END, frozenset({"BB", "AA"}), frozenset(), frozenset({"CC"}))
    listed = {"one": (Column("x", "array"), Column("y", "other"))}

    files.save_ratios({"SPX": (390, 12)}, 1.5, "made-up", tmp_path / "r")
    files.save_pairs(day, 2.5, "made-up", tmp_path / "p")
    files.save_column_list(listed, END, tmp_path / "c")

    assert files.load_ratios(tmp_path / "r", "made-up") == ({"SPX": (390, 12)}, 1.5)
    assert files.load_pairs(tmp_path / "p", "made-up") == (day, 2.5)
    assert files.load_column_list(tmp_path / "c") == listed


def saved_ratios(tmp_path) -> Path:
    path = tmp_path / "ratios"
    files.save_ratios({"SPX": (390, 12)}, 1.0, "made-up", path)
    return path


@pytest.mark.parametrize(
    "break_it",
    [
        lambda payload: payload | {"version": 2},
        lambda payload: payload | {"sql": "other"},
        lambda payload: payload | {"ratios": {"SPX": [390]}},
        lambda payload: payload | {"ratios": {"SPX": [390, 12.5]}},
        lambda payload: payload | {"seconds": float("nan")},
        lambda payload: payload | {"more": 1},
    ],
)
def test_a_saved_read_of_another_kind_is_refused(tmp_path, break_it):
    path = saved_ratios(tmp_path)
    payload = json.loads(gzip.decompress(path.read_bytes()))
    path.write_bytes(gzip.compress(json.dumps(break_it(payload)).encode()))

    with pytest.raises(ValueError):
        files.load_ratios(path, "made-up")


def test_a_cut_off_saved_read_is_refused(tmp_path):
    path = saved_ratios(tmp_path)
    path.write_bytes(path.read_bytes()[:-9])

    with pytest.raises(ValueError):
        files.load_ratios(path, "made-up")


def test_a_column_of_an_unknown_kind_is_refused(tmp_path):
    path = tmp_path / "c"
    path.write_bytes(
        gzip.compress(
            json.dumps(
                {"version": 1, "read": "2026-06-29", "tables": {"one": [["x", "text"]]}}
            ).encode()
        )
    )

    with pytest.raises(ValueError):
        files.load_column_list(path)


def test_the_hash_follows_the_sql_of_every_column(monkeypatch):
    table = TABLES["ws_option_trades"]
    before = figures.sql_hash(table, COLUMNS)

    assert figures.sql_hash(table, COLUMNS) == before
    assert figures.sql_hash(table, COLUMNS[:2]) != before
    assert figures.sql_hash(table, (*COLUMNS[:2], Column("flag", "number"))) != before
    assert figures.sql_hash(replace(table, where="price > 0"), COLUMNS) != before
    assert figures.sql_hash(replace(table, ignore={"flag": "made up"}), COLUMNS) != before
    assert figures.sql_hash(replace(table, sampled=False), COLUMNS) != before
    assert figures.sql_hash(replace(table, signed=()), COLUMNS) == before


def test_the_hash_follows_the_parameters_that_no_session_sets(monkeypatch):
    table = TABLES["etf_candles_1m"]
    before = figures.sql_hash(table, COLUMNS)

    assert figures.sql_hash(replace(table, window=("03:01", "15:04")), COLUMNS) != before
    assert figures.sql_hash(replace(table, cut="cme"), COLUMNS) != before


@pytest.mark.parametrize(
    ("rule", "name", "change"),
    [
        ("etf_ratio", "index_candles_1m", {"day": "trade_date"}),
        ("pairs", "ws_option_trades", {"where": "price > 0"}),
    ],
)
def test_the_named_rules_hash_their_own_sql(monkeypatch, rule, name, change):
    before = figures.sql_hash(rule)
    assert figures.sql_hash(rule) == before

    monkeypatch.setitem(figures.TABLES, name, replace(TABLES[name], **change))

    assert figures.sql_hash(rule) != before


def test_the_hash_follows_the_walk_that_finds_the_tickers(monkeypatch):
    table = TABLES["etf_candles_1m"]
    before = figures.sql_hash(table, COLUMNS)

    monkeypatch.setattr(figures, "_walk_sql", lambda _: ("SELECT 'another walk'", {}))

    assert figures.sql_hash(table, COLUMNS) != before


def test_the_columns_a_read_takes():
    table = replace(TABLES[TABLE], ignore={"flag": "made up"})

    assert [column.name for column in figures.wanted_columns(table, COLUMNS)] == ["price"]
    assert figures.wanted_columns(table, COLUMNS, only=set()) == []


def test_the_history_is_the_state_of_the_run(rig):
    assert rig("--from", "2026-06-25") == 0

    state = files.load_history(rig.out / "history.json.gz")

    assert state.ratio_judged == END
    assert state.pairs_judged == END
    assert Counter(day.session for day in state.pairs)[END] == 1
