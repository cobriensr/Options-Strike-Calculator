"""The files of the stored-values check: the history, the open findings and the saved reads.

The history is gzipped strict JSON, so NaN and infinity can't reach it, and holds the whole
`State` but its open findings, which have their own file. The hand-run command also saves what
it reads from Neon, one file a read, so it can judge again without reading. A saved read holds
the hash of the SQL that made it, and is refused under another.

Every file is of `VERSION`. Loading refuses anything else with `ValueError`: a damaged file must
never read as an empty one, or every table would be seeded again in silence.

Spec: docs/superpowers/specs/2026-12-29-stored-values-check-design.md
"""

from __future__ import annotations

import gzip
import json
import math
import os
import zlib
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass
from datetime import date
from pathlib import Path
from typing import Any, get_args

from stored_values_figures import Column, ColumnFigures, GroupRows, PairDay, SessionFigures
from stored_values_judge import Entry, Finding, Rule, Series, TableHistory
from stored_values_run import Key, OpenFinding, State

VERSION = 1

Parse = Callable[[object], Any]

# ---------------------------------------------------------------------------
# Strict reading of parsed JSON
# ---------------------------------------------------------------------------


def _of(kind: type, value: object) -> Any:
    """`value` when its type is exactly `kind`: true is not a number here."""
    if type(value) is not kind:
        raise ValueError(f"a {kind.__name__} was expected")
    return value


def _number(value: object) -> float:
    if type(value) not in (int, float) or (type(value) is float and not math.isfinite(value)):
        raise ValueError("a finite number was expected")
    return value


def _int(value: object) -> int:
    return _of(int, value)


def _bool(value: object) -> bool:
    return _of(bool, value)


def _str(value: object) -> str:
    return _of(str, value)


def _date(value: object) -> date:
    return date.fromisoformat(_str(value))


def _or_none(parse: Parse) -> Parse:
    return lambda value: None if value is None else parse(value)


def _list(parse: Parse) -> Parse:
    return lambda value: [parse(item) for item in _of(list, value)]


def _record(parsers: Mapping[str, Parse], value: object) -> dict[str, Any]:
    """An object with exactly these keys, each read by its parser."""
    found = _of(dict, value)
    if found.keys() != parsers.keys():
        raise ValueError(f"expected the keys {', '.join(parsers)}")
    return {key: parse(found[key]) for key, parse in parsers.items()}


def _unique(pairs: list[tuple[Any, Any]]) -> dict[Any, Any]:
    found = dict(pairs)
    if len(found) != len(pairs):
        raise ValueError("an entry is there twice")
    return found


def _versioned(value: object, parsers: Mapping[str, Parse]) -> dict[str, Any]:
    """A file's top object: `version` first, so another version is named as such."""
    found = _of(dict, value)
    if _of(int, found.get("version")) != VERSION:
        raise ValueError(f"not a version {VERSION} file")
    return _record({"version": _number, **parsers}, found)


def _by_column(parse: Parse) -> Parse:
    """`[group, column, value]` rows as a dict by (group, column)."""

    def row(value: object) -> tuple[tuple[str, str], Any]:
        group, column, found = _of(list, value)
        return (_str(group), _str(column)), parse(found)

    return lambda rows: _unique(_list(row)(rows))


# ---------------------------------------------------------------------------
# A gzipped file of strict JSON
# ---------------------------------------------------------------------------


def _write_gzipped(payload: object, path: Path) -> None:
    """A run killed while writing, or a figure that is NaN or infinite (`ValueError`), leaves
    the file that was there."""
    data = json.dumps(payload, allow_nan=False, separators=(",", ":")).encode()
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{path.name}.part")
    partial.write_bytes(gzip.compress(data))
    os.replace(partial, path)


def _refuse(token: str) -> None:
    raise ValueError(f"{token} is not strict JSON")


def _read_gzipped(path: Path) -> object:
    """A missing file raises `FileNotFoundError`, a damaged one `ValueError`."""
    raw = path.read_bytes()
    try:
        data = gzip.decompress(raw)
    except (OSError, EOFError, zlib.error) as error:
        raise ValueError(f"not a whole gzip file: {type(error).__name__}") from None
    return json.loads(data, parse_constant=_refuse)


# ---------------------------------------------------------------------------
# The history
# ---------------------------------------------------------------------------

_GROUP_ROWS: Mapping[str, Parse] = {
    "rows": _int,
    "moments": _int,
    "first_min": _or_none(_int),
    "last_min": _or_none(_int),
    "wrong_day": _int,
    "outside": _int,
}
_COLUMN_FIGURES: Mapping[str, Parse] = {
    "rows": _int,
    "empty": _int,
    "zero": _int,
    "negative": _int,
    "low": _or_none(_number),
    "high": _or_none(_number),
    "total": _or_none(_number),
    "size": _or_none(_number),
    "moments": _int,
    "zero_moments": _int,
}


def _series_to_json(series: Series) -> dict[str, object]:
    def entries(found: list[Entry]) -> list[dict[str, object]]:
        return [
            {
                "session": entry.session.isoformat(),
                "flagged": entry.flagged,
                "early_close": entry.early_close,
                "figures": asdict(entry.figures),
            }
            for entry in found
        ]

    return {"recent": entries(series.recent), "healthy": entries(series.healthy)}


def _series(figures: type, parsers: Mapping[str, Parse]) -> Parse:
    def entry(value: object) -> Entry:
        found = _record(
            {
                "session": _date,
                "flagged": _bool,
                "early_close": _bool,
                "figures": lambda one: figures(**_record(parsers, one)),
            },
            value,
        )
        return Entry(**found)

    return lambda value: Series(**_record({"recent": _list(entry), "healthy": _list(entry)}, value))


def _history_to_json(history: TableHistory) -> dict[str, object]:
    return {
        "judged": _day_to_json(history.judged),
        "tape_judged": _day_to_json(history.tape_judged),
        "seed_through": _day_to_json(history.seed_through),
        "groups": {label: _series_to_json(series) for label, series in history.groups.items()},
        "columns": [
            [group, column, _series_to_json(series)]
            for (group, column), series in history.columns.items()
        ],
    }


def _history(value: object) -> TableHistory:
    group_series = _series(GroupRows, _GROUP_ROWS)
    column_series = _series(ColumnFigures, _COLUMN_FIGURES)
    found = _record(
        {
            "judged": _or_none(_date),
            "tape_judged": _or_none(_date),
            "seed_through": _or_none(_date),
            "groups": lambda groups: {
                label: group_series(series) for label, series in _of(dict, groups).items()
            },
            "columns": _by_column(column_series),
        },
        value,
    )
    return TableHistory(**found)


def _histories(value: object) -> dict[str, TableHistory]:
    return {name: _history(history) for name, history in _of(dict, value).items()}


def _day_to_json(day: date | None) -> str | None:
    return None if day is None else day.isoformat()


def _names(value: object) -> frozenset[str]:
    return frozenset(_list(_str)(value))


_PAIR_DAY: Mapping[str, Parse] = {
    "session": _date,
    "traded": _names,
    "lottery": _names,
    "silent_boom": _names,
}


def _pair_day(value: object) -> PairDay:
    return PairDay(**_record(_PAIR_DAY, value))


def _pair_day_to_json(day: PairDay) -> dict[str, object]:
    return {
        "session": day.session.isoformat(),
        "traded": sorted(day.traded),
        "lottery": sorted(day.lottery),
        "silent_boom": sorted(day.silent_boom),
    }


def save_history(state: State, path: Path) -> None:
    """Write everything but the open findings. A run killed while writing, or a figure that is
    NaN or infinite (`ValueError`), leaves the file that was there."""
    payload = {
        "version": VERSION,
        "tables": {name: _history_to_json(found) for name, found in state.tables.items()},
        "restarting": {key: _history_to_json(found) for key, found in state.restarting.items()},
        "restarts_done": sorted(state.restarts_done),
        "pairs": [_pair_day_to_json(day) for day in state.pairs],
        "ratio_judged": _day_to_json(state.ratio_judged),
        "ratio_seed_through": _day_to_json(state.ratio_seed_through),
        "pairs_judged": _day_to_json(state.pairs_judged),
    }
    _write_gzipped(payload, path)


def load_history(path: Path) -> State:
    """The state of a history file, with no open findings. A missing file raises
    `FileNotFoundError`, a damaged or malformed one `ValueError`."""
    found = _versioned(
        _read_gzipped(path),
        {
            "tables": _histories,
            "restarting": _histories,
            "restarts_done": _list(_str),
            "pairs": _list(_pair_day),
            "ratio_judged": _or_none(_date),
            "ratio_seed_through": _or_none(_date),
            "pairs_judged": _or_none(_date),
        },
    )
    del found["version"]
    found["restarts_done"] = set(found["restarts_done"])
    return State(**found)


# ---------------------------------------------------------------------------
# The saved reads
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SavedFigures:
    figures: SessionFigures
    read: frozenset[str]  # the columns that were read
    seconds: float  # how long Neon took


def _write_read(payload: Mapping[str, object], seconds: float, sql: str, path: Path) -> None:
    _write_gzipped({"version": VERSION, "sql": sql, "seconds": seconds, **payload}, path)


def _load_read(path: Path, sql: str, parsers: Mapping[str, Parse]) -> dict[str, Any]:
    """A saved read made by the SQL of this hash, else `ValueError`."""
    found = _versioned(_read_gzipped(path), {"sql": _str, "seconds": _number, **parsers})
    if found["sql"] != sql:
        raise ValueError("made by other SQL")
    return found


def save_figures(saved: SavedFigures, sql: str, path: Path) -> None:
    """One table's session, without the groups and columns of no rows."""
    figures = saved.figures
    payload = {
        "read": sorted(saved.read),
        "empty_windows": figures.empty_windows,
        "booleans": sorted(figures.booleans),
        "groups": {label: asdict(found) for label, found in figures.groups.items() if found.rows},
        "columns": [
            [group, column, asdict(found)]
            for (group, column), found in figures.columns.items()
            if found.rows
        ],
    }
    _write_read(payload, saved.seconds, sql, path)


def _groups(value: object) -> dict[str, GroupRows]:
    return {
        label: GroupRows(**_record(_GROUP_ROWS, rows)) for label, rows in _of(dict, value).items()
    }


def _column_figures(value: object) -> ColumnFigures:
    return ColumnFigures(**_record(_COLUMN_FIGURES, value))


def load_figures(path: Path, session: date, sql: str) -> SavedFigures:
    found = _load_read(
        path,
        sql,
        {
            "read": _names,
            "empty_windows": _int,
            "booleans": _names,
            "groups": _groups,
            "columns": _by_column(_column_figures),
        },
    )
    figures = SessionFigures(
        session, found["groups"], found["columns"], found["empty_windows"], found["booleans"]
    )
    return SavedFigures(figures, found["read"], found["seconds"])


def save_ratios(
    ratios: Mapping[str, tuple[int, int]], seconds: float, sql: str, path: Path
) -> None:
    found = {name: list(ratio) for name, ratio in ratios.items()}
    _write_read({"ratios": found}, seconds, sql, path)


def _ratios(value: object) -> dict[str, tuple[int, int]]:
    def ratio(one: object) -> tuple[int, int]:
        minutes, commonest = _list(_int)(one)
        return minutes, commonest

    return {name: ratio(found) for name, found in _of(dict, value).items()}


def load_ratios(path: Path, sql: str) -> tuple[dict[str, tuple[int, int]], float]:
    found = _load_read(path, sql, {"ratios": _ratios})
    return found["ratios"], found["seconds"]


def save_pairs(day: PairDay, seconds: float, sql: str, path: Path) -> None:
    _write_read(_pair_day_to_json(day), seconds, sql, path)


def load_pairs(path: Path, sql: str) -> tuple[PairDay, float]:
    found = _load_read(path, sql, _PAIR_DAY)
    return PairDay(**{key: found[key] for key in _PAIR_DAY}), found["seconds"]


def _column(value: object) -> Column:
    name, kind = _list(_str)(value)
    if kind not in ("number", "boolean", "array", "other"):
        raise ValueError("an unknown kind of column")
    return Column(name, kind)


def save_column_list(columns: Mapping[str, tuple[Column, ...]], read: date, path: Path) -> None:
    """The columns of every table, with the day they were read."""
    tables = {
        table: [[column.name, column.kind] for column in found] for table, found in columns.items()
    }
    _write_gzipped({"version": VERSION, "read": read.isoformat(), "tables": tables}, path)


def load_column_list(path: Path) -> dict[str, tuple[Column, ...]]:
    def tables(value: object) -> dict[str, tuple[Column, ...]]:
        return {name: tuple(_list(_column)(found)) for name, found in _of(dict, value).items()}

    return _versioned(_read_gzipped(path), {"read": _date, "tables": tables})["tables"]


# ---------------------------------------------------------------------------
# The open findings
# ---------------------------------------------------------------------------


def open_to_json(state: State) -> dict[str, object]:
    return {
        "version": VERSION,
        "open": [
            asdict(entry.finding)
            | {
                "session": entry.finding.session.isoformat(),
                "first": entry.first.isoformat(),
                "last": entry.last.isoformat(),
                "mailed": entry.mailed,
            }
            for _, entry in sorted(state.open.items())
        ],
    }


def _rule(value: object) -> str:
    if value not in get_args(Rule):
        raise ValueError("an unknown rule")
    return value


def _open_finding(value: object) -> tuple[Key, OpenFinding]:
    found = _record(
        {
            "table": _str,
            "group": _str,
            "column": _str,
            "rule": _rule,
            "session": _date,
            "note": _str,
            "first": _date,
            "last": _date,
            "mailed": _bool,
        },
        value,
    )
    held = {name: found.pop(name) for name in ("first", "last", "mailed")}
    finding = Finding(**found)
    return finding.key, OpenFinding(finding, **held)


def open_from_json(obj: object) -> dict[Key, OpenFinding]:
    """The open findings of `open_to_json`'s object. Anything else raises `ValueError`."""
    found = _versioned(obj, {"open": _list(_open_finding)})
    return _unique(found["open"])
