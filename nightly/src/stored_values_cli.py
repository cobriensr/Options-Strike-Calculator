"""Run the stored-values check by hand.

From `nightly/` (the README section "Check stored values by hand" says when):

    PYTHONPATH="src;../scripts;../ml/src" .venv/Scripts/python.exe -m stored_values_cli --out DIR
        [--from 2026-10-01] [--to 2026-12-28] [--until 08:00] [--table NAME ...]
        [--sessions NAME=N ...] [--refilled FROM TO] [--env-file PATH] [--judge-only] [--publish]

It judges every session of a range in order, from an empty history, so it knows nothing from
before `--from`. It only reads Neon. Every read is saved under DIR and the files are used before
Neon, so a run that stopped goes on when the same command is run again, and a changed threshold
needs no new read (`--judge-only`).

DIR holds:

    run.json         the dates and options; another value for the same DIR is refused
    figures/         the saved reads, one file a table and session, and the column list
    history.json.gz  the histories after the last session
    findings.json    every finding raised, and those open at the end
    report.md        the findings, and the columns mostly empty or zero
    timings.json     seconds and rows per table and session

The figure files and the history hold stored values (lowest, highest, sums), so DIR belongs
under `docs/tmp/` and is never committed. Nothing else holds one.

Neon trims some tables. A session whose rows are gone is judged from its file, and passed over
when it has none. One with a damaged file, or one made by other SQL, is passed over too, and the
run says which.

Exit codes: 0 done, findings or not; 1 a read or write failed; 2 bad arguments or settings, or
a file `--judge-only` lacks for rows Neon still holds; 3 out of time, run the same command
again. An error is its class name only, because its message can carry a host.

Spec: docs/superpowers/specs/2026-12-29-stored-values-check-design.md
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections import defaultdict
from collections.abc import Callable, Container, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import UTC, date, datetime, time, timedelta
from functools import partial
from pathlib import Path
from time import monotonic
from typing import Any, NoReturn

from _cli_paths import load_env_file
from pydantic import ValidationError

from calendar_nyse import (
    CalendarExhausted,
    last_completed_session,
    previous_trading_day,
    recent_sessions,
    trading_days,
)
from config import load_settings
from research_store import ResearchStore
from resources import open_db
from stored_values_accepted import EXEMPTIONS
from stored_values_figures import (
    CENTRAL,
    STATEMENT_TIMEOUT_MS,
    Column,
    NeonSource,
    OutOfTime,
    PairDay,
    SessionFigures,
    Source,
    readable,
    sql_hash,
    wanted_columns,
)
from stored_values_files import (
    VERSION,
    SavedFigures,
    load_column_list,
    load_figures,
    load_pairs,
    load_ratios,
    save_column_list,
    save_figures,
    save_history,
    save_pairs,
    save_ratios,
)
from stored_values_judge import Finding
from stored_values_run import (
    ETF_RATIO,
    SEED_SESSIONS,
    TRADES_AND_FIRES,
    RunResult,
    State,
    run_check,
)
from stored_values_tables import TABLES, Table
from stored_values_text import report_markdown

NEON_OPENS = time(5)  # CT. Neon sleeps overnight, and a query would wake it
NEON_CLOSES = time(18)
STOP_MARGIN_SECONDS = 120  # no query starts this close to `--until`
HISTORY_PREFIX = "research/stored-values/history/"
DEFAULT_ENV_FILE = Path(__file__).resolve().parents[2] / ".env.local"

_AGAIN = "run the same command again"
_PAIR_TABLE = "ws_option_trades"  # the trimmed table behind the rule of trades and fires


def _now() -> datetime:
    return datetime.now(UTC)


class NoSavedFiguresError(Exception):
    """Under `--judge-only`, a read that no usable file holds."""


class RefusedError(Exception):
    """Bad arguments or settings: the message is printed and the exit code is 2."""


class RowsGoneError(Exception):
    """Neon trimmed a session's rows between `has` and the end of its read."""


# ---------------------------------------------------------------------------
# The source
# ---------------------------------------------------------------------------


def _usable(load: Callable[..., Any], *args: object) -> Any:
    """What `load` gives, or None for a file that is missing, damaged or made by other SQL."""
    try:
        return load(*args)
    except (OSError, ValueError):
        return None


class SavedSource:
    """A `Source` over `folder`. It answers from the files, and reads through `live` what they
    lack and saves it. Without `live` it opens nothing, and `missing` names what had no file.

    It also keeps what the run's files need (`timings`, `mostly_empty`, `left_out_lines`) and
    prints a progress line for each table and named rule; `finish` prints the last one.
    """

    def __init__(self, folder: Path, live: Source | None) -> None:
        self._folder = folder
        self._live = live
        self._columns: Mapping[str, tuple[Column, ...]] | None = None
        self.missing: set[str] = set()
        # By table or rule: sessions with an unusable file, whose rows Neon no longer holds.
        self._left_out: defaultdict[str, set[date]] = defaultdict(set)
        self.timings: defaultdict[str, dict[str, dict[str, float]]] = defaultdict(dict)
        self._counts: defaultdict[tuple[str, str], list[int]] = defaultdict(lambda: [0, 0, 0])
        self._sessions: defaultdict[tuple[str, str], set[date]] = defaultdict(set)
        self._name = ""  # the table or rule being read
        self._began = 0.0
        self._from_neon = self._from_files = 0

    def columns(self) -> Mapping[str, tuple[Column, ...]]:
        """A live run reads the list again; without `live` it is the saved one."""
        if self._columns is None:
            path = self._folder / "columns.json.gz"
            if self._live is None:
                self._columns = _usable(load_column_list, path) or self._lack("the column list")
            else:
                self._columns = self._live.columns()
                save_column_list(self._columns, _now().astimezone(CENTRAL).date(), path)
        return self._columns

    def has(self, table: Table, session: date) -> bool:
        if self._in_neon(table, session) or self._saved(table, session) is not None:
            return True
        self._leave_out(table.name, table.name, session)
        # The rule of trades and fires loses the day with the trades. Say so for it too when an
        # unusable file is why: its own, or the trades'.
        if table.name == _PAIR_TABLE and (
            self._saved_pairs(session) is None or self._path(table.name, session).exists()
        ):
            self._leave_out(TRADES_AND_FIRES, "pairs", session)
        return False

    def session(
        self, table: Table, session: date, *, only: Container[str] | None = None
    ) -> SessionFigures:
        """From the file when it holds every column asked for, or when the rows are gone from
        Neon. Otherwise the old columns and the new are read together."""
        self._progress(table.name)
        columns = self.columns().get(table.name, ())
        wanted = frozenset(column.name for column in wanted_columns(table, columns, only))
        saved = self._saved(table, session)
        if saved is not None and (wanted <= saved.read or not self._in_neon(table, session)):
            self._from_files += 1
        elif self._live is None:
            self._lack(table.name)
        else:
            read = wanted if saved is None else wanted | saved.read
            began = monotonic()
            figures = self._live.session(table, session, only=read)
            saved = SavedFigures(figures, read, monotonic() - began)
            if not self._in_neon(table, session):  # trimmed since `has`: it may hold none
                raise RowsGoneError(table.name)
            save_figures(saved, sql_hash(table, columns), self._path(table.name, session))
            self._from_neon += 1
        return self._give(table, saved, wanted)

    def etf_ratio(self, session: date) -> dict[str, tuple[int, int]]:
        return self._rule(
            ETF_RATIO,
            "etf_ratio",
            session,
            load_ratios,
            save_ratios,
            lambda live: live.etf_ratio(session),
        )

    def pairs(self, session: date) -> PairDay:
        if not self._in_neon(TABLES[_PAIR_TABLE], session) and self._saved_pairs(session) is None:
            # A saved file of the table made the day count, but its trades are gone from Neon:
            # a read now would hold none, and must not be saved as what the day held.
            self._leave_out(TRADES_AND_FIRES, "pairs", session)
            return PairDay(session, frozenset(), frozenset(), frozenset())
        return self._rule(
            TRADES_AND_FIRES,
            "pairs",
            session,
            load_pairs,
            save_pairs,
            lambda live: live.pairs(session),
        )

    def finish(self) -> None:
        """Print the line of the table or rule read last."""
        if self._name:
            print(
                f"{self._name}: {self._from_neon} sessions read, {self._from_files} from files, "
                f"{monotonic() - self._began:.1f} s",
                flush=True,
            )
        self._name = ""
        self._from_neon = self._from_files = 0

    def mostly_empty(self) -> list[str]:
        """The columns that are more than half empty, or half zero, over all sessions given."""
        lines = []
        for (table, column), (rows, empty, zero) in sorted(self._counts.items()):
            if 2 * empty > rows or 2 * zero > rows:
                lines.append(
                    f"{table} · {column}: {empty / rows:.1%} empty, {zero / rows:.1%} zero, "
                    f"{len(self._sessions[table, column])} sessions"
                )
        return lines

    def left_out_lines(self) -> list[str]:
        """A line for each table or rule that was judged without sessions it has a file of."""
        return [
            f"{name}: judged without {len(days)} of its sessions "
            f"({', '.join(day.isoformat() for day in sorted(days))}): their files are damaged "
            "or were made by other SQL, and their rows are gone from Neon"
            for name, days in sorted(self._left_out.items())
        ]

    def _leave_out(self, name: str, kind: str, session: date) -> None:
        """Note a session without usable figures: one with a file, as that file is unusable.
        One without any is the ordinary trimmed session."""
        if self._path(kind, session).exists():
            self._left_out[name].add(session)

    def _saved_pairs(self, session: date) -> tuple[PairDay, float] | None:
        return _usable(load_pairs, self._path("pairs", session), sql_hash("pairs"))

    def _progress(self, name: str) -> None:
        if name != self._name:
            self.finish()
            self._name, self._began = name, monotonic()

    def _lack(self, name: str) -> NoReturn:
        self.missing.add(name)
        raise NoSavedFiguresError(name)

    def _in_neon(self, table: Table, session: date) -> bool:
        if self._live is None:
            return readable(table, session, _now())
        return self._live.has(table, session)

    def _path(self, name: str, session: date) -> Path:
        return self._folder / name / f"{session.isoformat()}.json.gz"

    def _saved(self, table: Table, session: date) -> SavedFigures | None:
        digest = sql_hash(table, self.columns().get(table.name, ()))
        return _usable(load_figures, self._path(table.name, session), session, digest)

    def _give(self, table: Table, saved: SavedFigures, wanted: frozenset[str]) -> SessionFigures:
        """The wanted columns, without entries of no rows, counted for the run's files."""
        figures = saved.figures
        groups = {label: found for label, found in figures.groups.items() if found.rows}
        columns = {
            key: found for key, found in figures.columns.items() if found.rows and key[1] in wanted
        }
        for (_, column), found in columns.items():
            counts = self._counts[table.name, column]
            for at, more in enumerate((found.rows, found.empty, found.zero)):
                counts[at] += more
            self._sessions[table.name, column].add(figures.session)
        self.timings[table.name][figures.session.isoformat()] = {
            "seconds": round(saved.seconds, 3),
            "rows": sum(found.rows for found in groups.values()),
        }
        return replace(figures, groups=groups, columns=columns, booleans=figures.booleans & wanted)

    def _rule[T](
        self,
        name: str,
        kind: str,
        session: date,
        load: Callable[[Path, str], tuple[T, float]],
        save: Callable[[T, float, str, Path], None],
        read: Callable[[Source], T],
    ) -> T:
        """One session of a named rule, from its file or else from Neon."""
        self._progress(name)
        path, digest = self._path(kind, session), sql_hash(kind)
        saved = _usable(load, path, digest)
        if saved is not None:
            self._from_files += 1
        elif self._live is None:
            self._lack(name)
        else:
            began = monotonic()
            found = read(self._live)
            saved = found, monotonic() - began
            save(*saved, digest, path)
            self._from_neon += 1
        self.timings[name][session.isoformat()] = {"seconds": round(saved[1], 3)}
        return saved[0]


# ---------------------------------------------------------------------------
# The arguments and settings
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RunSettings:
    """What `run.json` holds."""

    first: date
    last: date
    tables: tuple[str, ...]  # of `--table`, sorted; empty for all
    sessions: Mapping[str, int]
    refilled: tuple[date, date] | None

    def to_json(self) -> dict[str, object]:
        return {
            "from": self.first.isoformat(),
            "to": self.last.isoformat(),
            "table": list(self.tables),
            "sessions": dict(self.sessions),
            "refilled": [day.isoformat() for day in self.refilled or ()],
        }


def _session_count(value: str) -> tuple[str, int]:
    name, _, count = value.partition("=")
    if not count.isdecimal() or int(count) < 1:
        raise argparse.ArgumentTypeError("expected NAME=N, with N of 1 or more")
    return name, int(count)


def _clock(value: str) -> time:
    return datetime.strptime(value, "%H:%M").time()


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="stored_values_cli", description="Check stored values by hand. Only reads Neon."
    )
    add = parser.add_argument
    add("--out", type=Path, required=True, help="the folder of this run")
    add("--from", dest="first", type=date.fromisoformat, help="default: 30 sessions back")
    add("--to", type=date.fromisoformat, help="default: the last completed session")
    add("--until", type=_clock, default=NEON_CLOSES, help="HH:MM CT to stop reading by")
    add("--table", nargs="+", action="extend", default=[], metavar="NAME", help="only these")
    add(
        "--sessions",
        nargs="+",
        action="extend",
        default=[],
        type=_session_count,
        metavar="NAME=N",
        help="go back only N sessions for this table",
    )
    add("--refilled", nargs=2, type=date.fromisoformat, metavar=("FROM", "TO"))
    add("--env-file", type=Path, default=DEFAULT_ENV_FILE)
    add("--judge-only", action="store_true", help="judge the saved figures; open no connection")
    add("--publish", action="store_true", help="upload the history to R2, if it holds none")
    return parser


def _saved_run(path: Path) -> tuple[object, date, date] | None:
    """`run.json`, and the two dates it holds."""
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
        return saved, date.fromisoformat(saved["from"]), date.fromisoformat(saved["to"])
    except FileNotFoundError:
        return None
    except (OSError, ValueError, KeyError, TypeError):
        raise RefusedError(f"{path} can't be read") from None


def _settings(
    args: argparse.Namespace, saved: tuple[object, date, date] | None, now: datetime
) -> RunSettings:
    """The dates and options of this run: those given, else the DIR's, else the defaults."""
    for name in [*args.table, *(name for name, _ in args.sessions)]:
        if name not in TABLES:
            raise RefusedError(f"{name} is not a checked table")
    for name, _ in args.sessions:
        if args.table and name not in args.table:
            raise RefusedError(f"--sessions {name}: --table leaves it out")
    latest = last_completed_session(now)
    last = args.to or (saved[2] if saved else latest)
    if last > latest:
        raise RefusedError(f"--to {last} is after {latest}, the last completed session")
    try:
        last = previous_trading_day(last)
        first = args.first or (saved[1] if saved else recent_sessions(last, SEED_SESSIONS)[0])
        trading_days(first, last)
        for _, count in args.sessions:
            recent_sessions(last, count)
    except CalendarExhausted:
        raise RefusedError("the NYSE holiday table does not cover these dates") from None
    if first > last:
        raise RefusedError("--from is after --to")
    refilled = None if args.refilled is None else (args.refilled[0], args.refilled[1])
    if refilled and not first <= refilled[0] <= refilled[1] <= last:
        raise RefusedError(f"--refilled must be a range from {first} to {last}")
    if args.publish and (args.table or refilled):
        raise RefusedError("--publish needs a run without --table or --refilled")
    if args.until > NEON_CLOSES:
        raise RefusedError(f"--until can't be later than {NEON_CLOSES:%H:%M} CT")
    tables = tuple(sorted(set(args.table)))
    return RunSettings(first, last, tables, dict(args.sessions), refilled)


def _stop_at(until: time, now: datetime) -> float:
    """The `monotonic()` time from which no query starts, for a run that reads Neon now."""
    local = now.astimezone(CENTRAL)
    if not NEON_OPENS <= local.time() < NEON_CLOSES:
        raise RefusedError(
            f"Neon is read from {NEON_OPENS:%H:%M} to {NEON_CLOSES:%H:%M} CT only, as it sleeps "
            f"overnight, and it is {local:%H:%M} CT. --judge-only reads nothing."
        )
    end = datetime.combine(local.date(), until, CENTRAL)
    if end <= local:
        raise RefusedError(f"--until {until:%H:%M} is not later than now, {local:%H:%M} CT")
    return monotonic() + (end - local).total_seconds() - STOP_MARGIN_SECONDS


def _publishing_store() -> ResearchStore:
    """R2, after checking the settings and that it holds no history yet."""
    try:
        settings = load_settings()
    except ValidationError as error:
        # The fields by name and error type: never a value, which may be a secret.
        found = error.errors(include_input=False, include_url=False, include_context=False)
        fields = ", ".join(f"{'.'.join(map(str, e['loc']))} ({e['type']})" for e in found)
        raise RefusedError(f"invalid settings: {fields}") from None
    store = ResearchStore(settings)
    if store.list(HISTORY_PREFIX):
        raise RefusedError("R2 already holds a history")
    return store


def _database_url() -> str:
    """The direct URL if there is one, as the enrich scripts choose it."""
    url = os.environ.get("DATABASE_URL_UNPOOLED") or os.environ.get("DATABASE_URL")
    if not url:
        raise RefusedError("DATABASE_URL is not set, in the env file or the environment")
    return url


# ---------------------------------------------------------------------------
# The run and its files
# ---------------------------------------------------------------------------


def _judge(source: SavedSource, settings: RunSettings) -> tuple[State, RunResult]:
    # The tables Neon trims are read first: their rows can go while the run reads.
    trimmed_first = sorted(TABLES.items(), key=lambda item: item[1].keeps is None)
    tables = {
        name: table
        for name, table in trimmed_first
        if not settings.tables or name in settings.tables
    }
    since = dict.fromkeys([*tables, ETF_RATIO, TRADES_AND_FIRES], settings.first)
    since |= {
        name: recent_sessions(settings.last, count)[0] for name, count in settings.sessions.items()
    }
    tape_days = frozenset(trading_days(min(since.values()), settings.last - timedelta(days=1)))
    # Read here: `has` needs the list, and `run_check` asks `has` before it reads anything.
    source.columns()
    state = State()
    result = run_check(
        source,
        state,
        EXEMPTIONS,
        last_session=settings.last,
        tape_days=tape_days,
        since=since,
        refilled=settings.refilled,
        tables=tables,
    )
    return state, result


def _lacking(source: SavedSource) -> RefusedError:
    names = ", ".join(sorted(source.missing))
    return RefusedError(f"no saved figures for: {names}; run without --judge-only")


def _finding(finding: Finding) -> dict[str, object]:
    return asdict(finding) | {"session": finding.session.isoformat()}


def _write_json(path: Path, payload: object) -> None:
    path.write_text(json.dumps(payload, indent=1, allow_nan=False) + "\n", encoding="utf-8")


def _write_files(
    out: Path, source: SavedSource, state: State, result: RunResult, last: date
) -> None:
    save_history(state, out / "history.json.gz")
    still_open = [
        _finding(entry.finding) | {"first": entry.first.isoformat(), "last": entry.last.isoformat()}
        for _, entry in sorted(state.open.items())
    ]
    raised = [_finding(finding) for finding in result.findings]
    _write_json(out / "findings.json", {"version": VERSION, "findings": raised, "open": still_open})
    _write_json(out / "timings.json", source.timings)
    listed = "\n".join(f"- {line}" for line in source.mostly_empty()) or "none"
    report = f"{report_markdown(result, last)}\n## Columns more than half empty or zero\n\n"
    report += f"{listed}\n"
    if left_out := source.left_out_lines():
        report += "\n## Sessions judged without their files\n\n"
        report += "".join(f"- {line}\n" for line in left_out)
    (out / "report.md").write_text(report, encoding="utf-8")


def _exit_code(result: RunResult) -> int:
    rules = (ETF_RATIO, TRADES_AND_FIRES)
    unchecked = any(
        found.rule == "not checked" and found.group in rules for found in result.findings
    )
    if result.stopped == "lost the database" or result.failed or unchecked:
        return 1
    return 3 if result.stopped else 0


def _why(result: RunResult) -> str:
    """Why a run ends with 1 or 3."""
    if result.stopped == "lost the database":
        return result.stopped
    if result.failed:
        return f"failed: {', '.join(result.failed)}"
    return result.stopped or "a named rule was not checked"


def _publish(store: ResearchStore, history: Path, last: date, result: RunResult) -> None:
    if result.restarting:
        raise RefusedError("not published: a restart is not finished")
    if store.list(HISTORY_PREFIX):  # again: another run may have published since the first look
        raise RefusedError("not published: R2 already holds a history")
    key = f"{HISTORY_PREFIX}{last.isoformat()}.json.gz"
    store.put_file(key, history)
    print(f"published {key}")


def _run(args: argparse.Namespace) -> int:
    now = _now()
    run_file = args.out / "run.json"
    saved = _saved_run(run_file)
    settings = _settings(args, saved, now)
    if saved is not None and saved[0] != settings.to_json():
        raise RefusedError(
            f"{run_file} holds other dates or options; give the same ones, or a new --out"
        )
    stop_at = None if args.judge_only else _stop_at(args.until, now)
    if args.publish or not args.judge_only:
        if not args.env_file.is_file():
            raise RefusedError(f"no env file at {args.env_file}; name one with --env-file")
        load_env_file(args.env_file)
    store = _publishing_store() if args.publish else None
    live = None
    if stop_at is not None:
        connect = partial(
            open_db, _database_url(), statement_timeout_ms=STATEMENT_TIMEOUT_MS, read_only=True
        )
        live = NeonSource(connect, stop_at=stop_at)
        # Before the first read. A run that only judges writes nothing until it has a result.
        args.out.mkdir(parents=True, exist_ok=True)
        if saved is None:
            _write_json(run_file, settings.to_json())

    source = SavedSource(args.out / "figures", live)
    try:
        state, result = _judge(source, settings)
    except OutOfTime:
        print(f"ran out of time before anything was read; {_AGAIN}")
        return 3
    except NoSavedFiguresError:
        raise _lacking(source) from None
    finally:
        source.finish()
        for line in source.left_out_lines():
            print(line)
        if live is not None:
            live.close()
    if source.missing:
        raise _lacking(source)

    _write_files(args.out, source, state, result, settings.last)
    code = _exit_code(result)
    print(f"findings: {len(state.open)} open, {len(result.passed)} opened and passed")
    if result.stuck:
        print(f"restarts not finished: {len(result.stuck)} ({', '.join(result.stuck)})")
    if code:
        print(f"{_why(result)}; {_AGAIN}")
        return code
    if store is not None:
        _publish(store, args.out / "history.json.gz", settings.last, result)
    print(f"report: {args.out / 'report.md'}")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        return _run(args)
    except RefusedError as refused:
        print(f"error: {refused}", file=sys.stderr)
        return 2
    except Exception as error:
        # The class only: a psycopg2 or botocore message can carry a host.
        print(f"error: {type(error).__name__}", file=sys.stderr)
        print(_AGAIN)
        return 1


if __name__ == "__main__":
    sys.exit(main())
