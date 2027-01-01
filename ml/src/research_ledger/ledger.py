"""`research_run`: a write-once start record before a study's body, a finish record after.

A study wraps its work in `with research_run(...) as run:`. Before the body runs,
the helper puts `start.json` (what was run, from which commit, with which
arguments). After the body ends, however it ends, it puts `finish.json` (the
status, the variants tried, the dates actually read, the metrics, the repo files
loaded). Both go to R2 through `LedgerStore.put_new`, so neither can change. If
`start.json` cannot be written the body never runs: there is no offline mode.

Everything a record holds is turned into plain JSON values first (`_normalise`),
then every secret value of the environment is replaced (`redact.redact`), then the
bytes are scanned once more and refused if any secret value is still in them
(`put_record`). Redaction leaves a number alone, and a record is permanent.

A run lives in the module-level `_active`. One run at a time per process: a nested
`research_run` is refused, and a `finally` clears `_active` on every path.

A run is `exploratory`, unless `research_run` is given `plan=`: then it is
`confirmatory`, a run under a locked, signed plan. It starts only from the locked
commit, with that commit's code loaded and the plan's settings (`_confirm`), and
it ends `error` unless the code it loaded by the finish was still that commit's
(`_locked_code_problem`) and its daily rows cover every variant and holdout
session a verdict needs. With `forward=True` too it is a `forward` run: it passes
the same checks, needs the plan's counted confirmatory run and a fill check that
runs, and records only the candidates picked from that run and the plan's rivals,
each with the params that run recorded for it. Its rows must cover each of them for
every eligible session, and it ends `incomplete`, which never counts, while a
candidate's set is still growing or a session of a set was not settled at its start
or at its finish (`_check_forward`).

Reports and results go in as files under the run's own key prefix. `Run.attach`
reads a report's bytes at the call and scans a text file's bytes, and every file's
name, for secrets; `Run.add_daily` collects the per-day results of a variant,
which finish writes as one `daily.parquet`. A run under a plan must add them, and
nothing in `add_daily` itself limits it to such a run. Finish scans again against
every secret known by then, one that entered the environment mid-run included: each
attachment's name (it becomes part of the R2 key), each text attachment's bytes,
and each variant name that has daily rows (it sits inside the binary Parquet file,
which no record scan reads). A hit drops that file, or the whole `daily.parquet`,
and ends the run `error`, with `SecretInAttachment` as the type unless an earlier
cause was already marked (the first cause wins). Finish then uploads the files
first, and lists the ones that landed in `finish.json`.

`scheduled_run` is the nightly parent's run: it records the child command and
attaches from one root. The child process sets `PARENT_RUN_ENV`, and
`research_run` then records nothing: it validates as a recorded run does and, at
exit, writes a small summary (window, variants, metrics and its own error, if
any) that the parent reads back with `adopt_child_summary`.

A run's study must be in `registry.STUDIES`: `research_run` and `scheduled_run`
call `registry.require_registered` right after the slug check, before any secret is
read or the store is opened, in child mode too.

Records use the checkout this package sits in (`constants.REPO_ROOT`), never the
current folder. The package looks `REPO_ROOT`, `ATTACHMENT_ROOTS`, the size caps,
`store.open_store`, `store.check_lock`, `redact.secret_values` and
`registry.require_registered` up through their modules at call time, so a test can
replace each one by module path.

pandas, polars and numpy are never imported here. A value of one of their types can
only reach this module if the caller already imported it, so the code asks
`sys.modules` for each and recognises their values only when it is there. pyarrow
is imported inside the functions that build the daily file. The plan modules, and
numpy with them, are imported only inside the functions a confirmatory or forward
run reaches: the nightly image copies none of them.
"""

from __future__ import annotations

import copy
import functools
import hashlib
import io
import json
import math
import numbers
import os
import platform
import secrets
import socket
import stat
import subprocess
import sys
import sysconfig
from collections.abc import (
    Callable,
    Collection,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path, PurePath
from typing import TYPE_CHECKING, Any, Literal, cast
from zoneinfo import ZoneInfo

from . import constants, redact, registry, store
from .redact import JsonValue
from .store import LedgerError

if TYPE_CHECKING:
    from .plan import LockedPlan, Plan

Mode = Literal["exploratory", "scheduled", "confirmatory", "forward"]
DateLike = date | datetime | str

_MESSAGE_LIMIT = 2000  # characters of an error message kept in finish.json
# A metrics or params key that a message may name as it is: short, printable and
# free of the characters `repr` escapes. Any other key is named by its position.
_PLAIN_KEY_LIMIT = 60
_GIT_TIMEOUT_SECONDS = 10
_UNKNOWN = "unknown"
_EXCLUDED_MODULE_FOLDERS = frozenset({".venv", "site-packages"})
_DAILY_COLUMNS = ("date", "n_trades", "sum_return_pct", "n_wins")
_SUMMARY_FIELDS = frozenset(
    {
        "schema",
        "parent_id",
        "observed_window",
        "all_history",
        "variants",
        "metrics",
        "error",
    }
)
_SUMMARY_ERROR_TYPE_LIMIT = 200  # characters of a child's error type; a class name
_TEXT_TYPE = "text/plain; charset=utf-8"
_BINARY_TYPE = "application/octet-stream"
_FINISHED_LINE_NOTE = "research-ledger: the finished line could not be printed ({name})"
# `verdict.DailyIncomplete`'s name, written out: no module of the nightly image may
# import `verdict`.
_DAILY_INCOMPLETE = "DailyIncomplete"

# The run this process is in, if any. One slot, set once a start record is
# written and cleared by a `finally`: nothing else lives between runs.
_active: Run | None = None


class LedgerWindowError(LedgerError):
    """A study read a date outside the window it declared."""


class AttachmentTooLarge(LedgerError):
    """A file is over the per-file cap, or would take the run past its total cap.

    Apart from `LedgerError` so the nightly parent can tell a refused file from an
    outage.
    """


# ── dates ───────────────────────────────────────────────────────────────────


def _new_york() -> ZoneInfo:
    # Built on use, not at import: ZoneInfo reads its zone file when it is made,
    # and importing the package reads no file. ZoneInfo caches by name itself.
    return ZoneInfo("America/New_York")


def _now() -> datetime:
    """The current time, tz-aware UTC. This module reads the clock only here."""
    return datetime.now(UTC)


def _is_null(value: Any) -> bool:
    """None, NaN, and pandas' and numpy's missing-date markers."""
    if value is None:
        return True
    if isinstance(value, float):
        return math.isnan(value)
    pandas = sys.modules.get("pandas")
    if pandas is not None and (value is pandas.NaT or value is pandas.NA):
        return True
    numpy = sys.modules.get("numpy")
    return (
        numpy is not None
        and isinstance(value, numpy.datetime64)
        and bool(numpy.isnat(value))
    )


# Each unit finer than a microsecond, and how many of it make one microsecond.
_PER_MICROSECOND = {"ns": 10**3, "ps": 10**6, "fs": 10**9, "as": 10**12}


def _numpy_datetime(value: Any) -> date | datetime | None:
    """A `numpy.datetime64` as a `date` (a unit of a day or coarser), a `datetime`
    (a finer one), or None for NaT.

    NaT is checked first, in any unit: its int64 is -2^63, which read as a count
    would be a real date (1677-09-21 in nanoseconds).

    A unit with a multiplier (`10D`, `1000000ns`) then raises `ValueError`, before
    any conversion: numpy's own cast to microseconds and its `.item()` both wrap
    such a value past the int64 range with no error.

    A unit finer than a microsecond (`.item()` gives a bare int for one) is
    floored to whole microseconds by dividing its int64 count in Python ints,
    which cannot overflow, and read as `datetime64[us]`. numpy's own cast is not
    used: it overflows for a count just above int64's minimum and wraps with no
    error, so `pd.Timestamp.min` read as 2262-04-11. A count of such a unit spans
    at most 1677 to 2262, inside the years 1 to 9999, so it reads as a `datetime`.

    Any other unit goes straight to `.item()`, because a cast of a coarse unit to
    microseconds wraps past the int64 range without an error. An int from
    `.item()` means the date is outside the years 1 to 9999, and raises
    `ValueError`.
    """
    numpy = sys.modules["numpy"]
    if numpy.isnat(value):
        return None
    unit, count = numpy.datetime_data(value.dtype)
    if count != 1:
        raise ValueError("a numpy date with a unit multiplier")
    per_microsecond = _PER_MICROSECOND.get(unit)
    if per_microsecond is not None:
        microseconds = int(value.astype("int64")) // per_microsecond
        value = numpy.datetime64(microseconds, "us")
    item = value.item()
    if isinstance(item, int):
        raise ValueError("a numpy date outside the years 1 to 9999")
    return item


def _quoted(text: str, limit: int, known: Mapping[str, str]) -> str:
    """`text` as a message quotes it: the `repr` of its first `limit` characters.

    The whole text is checked for a secret value first, because a message ends
    in a permanent record: a cut or an escape (`repr` doubles a backslash and
    escapes a quote) would leave a secret in a form that finish can no longer
    find. A text that holds one is left out, and only the variable's name is
    given, as `variant` does.
    """
    found = redact.find_secret(text, known)
    if found is not None:
        return f"<text holding the value of {found}>"
    return repr(text[:limit])


def _fill_reason(text: str, known: Mapping[str, str]) -> str:
    """The text of a `FillsUnavailable` as a message quotes it (`_quoted`), without
    the opening `fills` gives some of them: the message around it has said that."""
    reason = text.removeprefix("the fill check could not run: ")
    return _quoted(reason, _MESSAGE_LIMIT, known)


def _session_date(value: Any, known: Mapping[str, str] | None = None) -> date | None:
    """The session date of one value: its America/New_York date when it carries a
    time zone, its own date when it does not, and None for a null.

    A string is read as ISO 8601. Anything that is not a date raises `TypeError`
    (`ValueError` for a string that is not ISO, and for a `numpy.datetime64`
    outside the years 1 to 9999 or with a unit multiplier): a number is never
    taken for an epoch time. A string that is not ISO is quoted in the message
    unless it holds one of the `known` secrets (see `_quoted`); the declared window, which
    is checked before any secret is read, passes none, and its message goes to
    the caller and into no record.
    """
    if _is_null(value):
        return None
    numpy = sys.modules.get("numpy")
    if numpy is not None and isinstance(value, numpy.datetime64):
        value = _numpy_datetime(value)
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            value = value.astimezone(_new_york())
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value)
        except ValueError:
            raise ValueError(
                f"{_quoted(value, 40, known or {})} is not an ISO date"
            ) from None
        return _session_date(parsed)
    raise TypeError(f"cannot read a date from a {type(value).__name__}")


def _date_candidates(values: Any) -> Iterable[Any]:
    """What to read of `values`: both ends of a time column, else its distinct values.

    A time column's earliest and latest values give the earliest and latest
    session dates (a time zone converts in step with time), so nothing is read
    row by row. Any other column is reduced to its distinct values first.
    """
    pandas = sys.modules.get("pandas")
    polars = sys.modules.get("polars")
    numpy = sys.modules.get("numpy")
    if isinstance(values, (str, bytes, date)):
        raise TypeError(
            f"observe_dates takes a collection of dates, not a {type(values).__name__}"
        )
    if pandas is not None and isinstance(values, pandas.DataFrame):
        raise TypeError("observe_dates takes one column of dates, not a DataFrame")
    if polars is not None and isinstance(values, polars.DataFrame):
        raise TypeError("observe_dates takes one column of dates, not a DataFrame")
    if pandas is not None and isinstance(values, (pandas.Series, pandas.Index)):
        if values.dtype.kind == "M":
            return (values.min(), values.max())
        return values.dropna().unique().tolist()
    if polars is not None and isinstance(values, polars.Series):
        if values.dtype.is_temporal():
            return (values.min(), values.max())
        return values.drop_nulls().unique().to_list()
    if numpy is not None and isinstance(values, numpy.ndarray):
        if values.dtype.kind == "M":
            known = values[~numpy.isnat(values)]
            return (known.min(), known.max()) if known.size else ()
        return list(dict.fromkeys(values.ravel().tolist()))
    try:
        return iter(values)
    except TypeError:
        raise TypeError(
            f"observe_dates takes a collection of dates, not a {type(values).__name__}"
        ) from None


def _observed_bounds(values: Any, known: Mapping[str, str]) -> tuple[date, date] | None:
    """The earliest and latest session date in `values`; None when it holds none."""
    days = [
        day
        for candidate in _date_candidates(values)
        if (day := _session_date(candidate, known)) is not None
    ]
    return (min(days), max(days)) if days else None


def _window_end(value: Any, which: str) -> date | None:
    if value is None:
        return None
    try:
        day = _session_date(value)
    except (TypeError, ValueError) as error:
        raise LedgerError(f"declared_window {which} is not a date: {error}") from None
    if day is None:
        raise LedgerError(f"declared_window {which} is a null, not a date or None")
    return day


def _parse_window(window: Any) -> tuple[date | None, date | None]:
    if not isinstance(window, (tuple, list)) or len(window) != 2:
        raise LedgerError("declared_window must be a (start, end) pair")
    start = _window_end(window[0], "start")
    end = _window_end(window[1], "end")
    if start is not None and end is not None and start > end:
        raise LedgerError(f"declared_window starts after it ends: {start} > {end}")
    return start, end


def _window_text(start: date | None, end: date | None) -> str:
    return f"{start or 'open'} to {end or 'open'}"


# ── JSON values ─────────────────────────────────────────────────────────────


def _normalise_key(key: Any, where: str) -> str:
    if isinstance(key, str):
        return key
    if isinstance(key, numbers.Integral) and not isinstance(key, bool):
        return str(int(key))
    raise TypeError(
        f"{where} has a key of type {type(key).__name__}; keys must be text or "
        "whole numbers"
    )


def _place(key: str, index: int) -> str:
    """How a message names one entry of a dict: its key as `repr` writes it, or
    `key {index}` for a key that is long or that `repr` would change (a quote, a
    backslash, a control character).

    A message ends in a record, where a key cut or escaped by the message would
    leave any secret it held in a form that finish can no longer find, and
    `_normalise` has no secrets to check against, because the params are
    checked before any is read. A key shown whole is found by finish.
    """
    plain = (
        len(key) <= _PLAIN_KEY_LIMIT
        and key.isprintable()
        and not any(char in key for char in "'\"\\")
    )
    return repr(key) if plain else f"key {index}"


def _normalise(value: Any, where: str) -> JsonValue:
    """`value` as plain JSON values: str, int, float, bool, None, list, dict.

    A numpy scalar becomes its `.item()`, a non-finite float becomes None, a date
    or datetime becomes its ISO string, a Path its posix string, a tuple a list.
    A dict key must be text or a whole number (a number becomes its text), and two
    keys that end as the same text are refused. Anything else raises `TypeError`
    naming the place (`where`, see `_place`) and the type, never the value.

    This runs before redaction: `redact.redact` leaves a Path, a datetime or a
    numpy scalar as it found it, secret and all.
    """
    numpy = sys.modules.get("numpy")
    pandas = sys.modules.get("pandas")
    if numpy is not None and isinstance(value, numpy.generic):
        if value.dtype.kind == "m":
            raise TypeError(f"{where} is a numpy timedelta, which a record cannot hold")
        if value.dtype.kind == "M":
            try:
                moment = _numpy_datetime(value)
            except ValueError as error:
                raise TypeError(
                    f"{where} is {error}, which a record cannot hold"
                ) from None
            return _normalise(moment, where)
        item = value.item()
        if isinstance(item, numpy.generic):  # a longdouble's `.item()` is itself
            if item.dtype.kind != "f":
                raise TypeError(
                    f"{where} is a numpy {item.dtype.name}, which a record cannot hold"
                )
            item = float(item)
        return _normalise(item, where)
    if pandas is not None and (value is pandas.NaT or value is pandas.NA):
        return None
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, PurePath):
        return value.as_posix()
    if isinstance(value, Mapping):
        entries: dict[str, JsonValue] = {}
        for index, (key, entry) in enumerate(value.items()):
            text = _normalise_key(key, where)
            if text in entries:
                raise TypeError(f"{where} has two keys that are the same text")
            entries[text] = _normalise(entry, f"{where}[{_place(text, index)}]")
        return entries
    if isinstance(value, (list, tuple)):
        return [
            _normalise(entry, f"{where}[{index}]") for index, entry in enumerate(value)
        ]
    raise TypeError(
        f"{where} holds a {type(value).__name__}, which a record cannot hold"
    )


def _normalise_mapping(value: Any, where: str) -> dict[str, JsonValue]:
    if not isinstance(value, Mapping):
        raise TypeError(f"{where} must be a mapping, not a {type(value).__name__}")
    normalised = _normalise(value, where)
    assert isinstance(normalised, dict)
    return normalised


def _is_whole_number(value: Any) -> bool:
    return isinstance(value, numbers.Integral) and not isinstance(value, bool)


def _seeds(seed: Any) -> list[int] | None:
    if seed is None:
        return None
    if _is_whole_number(seed):
        return [int(seed)]
    if isinstance(seed, (str, bytes)) or not isinstance(seed, Iterable):
        raise TypeError(
            f"seed must be a whole number, a list of them or None, not {seed!r:.40}"
        )
    items = list(seed)
    if not all(_is_whole_number(item) for item in items):
        raise TypeError("seed must hold only whole numbers")
    return [int(item) for item in items]


# ── what a record says about the checkout ───────────────────────────────────


def _git(*args: str) -> str | None:
    """The output of `git -C <REPO_ROOT> <args>`; None on any failure.

    `GIT_OPTIONAL_LOCKS=0` keeps `git status` from taking the index lock to
    refresh it, which could make another session's commit fail.
    """
    try:
        done = subprocess.run(
            ["git", "-C", str(constants.REPO_ROOT), *args],
            capture_output=True,
            check=False,
            timeout=_GIT_TIMEOUT_SECONDS,
            stdin=subprocess.DEVNULL,
            env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"},
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    return done.stdout.decode("utf-8", errors="replace")


def _split_status(output: str) -> tuple[list[JsonValue], list[JsonValue]]:
    """Paths from `git status --porcelain=v1 -z`: (modified, untracked).

    Each entry is `XY path`; `??` marks an untracked file and every other entry a
    change to a tracked one. A rename or copy is followed by one more field, the
    path it came from, which is also a tracked path that changed.
    """
    modified: list[JsonValue] = []
    untracked: list[JsonValue] = []
    fields = iter(output.split("\0"))
    for entry in fields:
        if not entry:
            continue
        marks, path = entry[:2], entry[3:]
        if marks == "??":
            untracked.append(path)
            continue
        modified.append(path)
        if "R" in marks or "C" in marks:
            origin = next(fields, "")
            if origin:
                modified.append(origin)
    return modified, untracked


def _git_state() -> dict[str, JsonValue]:
    head = _git("rev-parse", "HEAD")
    status = _git("status", "--porcelain=v1", "-z", "--untracked-files=all")
    modified: JsonValue = _UNKNOWN
    untracked: JsonValue = _UNKNOWN
    if status is not None:
        found_modified, found_untracked = _split_status(status)
        modified, untracked = found_modified, found_untracked
    return {
        "head": head.strip() if head is not None and head.strip() else _UNKNOWN,
        "modified": modified,
        "untracked": untracked,
    }


def _module_file(module: object) -> str | None:
    """The file `module` says it was loaded from, or None: a built-in or frozen
    module has none, or a name that is not a path."""
    try:
        file = getattr(module, "__file__", None)
    except Exception:  # a lazy module can raise on any attribute
        return None
    if isinstance(file, str) and (os.path.isabs(file) or os.path.exists(file)):
        return file
    return None


def _repo_files() -> Iterator[tuple[str, Path]]:
    """(repo-relative posix path, file) of each loaded module whose file lies under
    `REPO_ROOT`, and not under a `.venv` or `site-packages` folder, whether or not
    the file can still be read."""
    root = constants.REPO_ROOT.resolve()
    for module in list(sys.modules.values()):
        file = _module_file(module)
        if file is None:
            continue
        try:
            path = Path(file).resolve()
            relative = path.relative_to(root)
        except (OSError, RuntimeError, ValueError):
            continue
        if not _EXCLUDED_MODULE_FOLDERS & set(relative.parts):
            yield relative.as_posix(), path


def _repo_modules() -> dict[str, str]:
    """Every repo file loaded as a module, by repo-relative path, with its git blob sha1.

    The files are `_repo_files`, less the ones that cannot be read. The hash is of
    the bytes on disk, as `git hash-object --no-filters` gives. The finish record
    keeps it for review, and the code check of a run under a plan compares it with
    the locked commit's.
    """
    found: dict[str, str] = {}
    for relative, path in _repo_files():
        try:
            data = path.read_bytes()
        except (OSError, ValueError):  # ValueError: a NUL in the name
            continue
        blob = hashlib.sha1(b"blob %d\0" % len(data) + data, usedforsecurity=False)
        found[relative] = blob.hexdigest()
    return dict(sorted(found.items()))


def _unread_repo_files() -> tuple[str, ...]:
    """The loaded repo files that cannot be read, such as one removed after its
    import. `_repo_modules` leaves them out, so the code check asks for them."""
    unread: set[str] = set()
    for relative, path in _repo_files():
        try:
            path.read_bytes()
        except (OSError, ValueError):
            unread.add(relative)
    return tuple(sorted(unread))


# ── writing a record ────────────────────────────────────────────────────────


def _canonical_json(record: Mapping[str, Any]) -> bytes:
    return json.dumps(
        record,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def _strings_of(value: Any) -> Iterator[str]:
    """Every dict key and string of a JSON value, and `str()` of each number."""
    if isinstance(value, dict):
        for key, entry in value.items():
            yield key
            yield from _strings_of(entry)
    elif isinstance(value, list):
        for entry in value:
            yield from _strings_of(entry)
    elif isinstance(value, str):
        yield value
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        yield str(value)


def _clean_body(
    record: Mapping[str, JsonValue], key: str, known_secrets: Mapping[str, str]
) -> bytes:
    """`record` as canonical JSON that holds no secret, ready to be written as `key`.

    Every record the helper writes, and the child's summary, passes the same two
    steps. `record` is plain JSON values already (`_normalise`). First every
    secret value in it is replaced (`redact.redact`). Then the bytes are read back
    and every dict key, every string and `str()` of every number, and the object
    key itself, is checked once more: redaction leaves a number alone, and a
    record is permanent. A value that is still there raises `LedgerError` naming
    the variable, never the value.
    """
    clean = redact.redact(dict(record), known_secrets)
    body = _canonical_json(cast(dict[str, JsonValue], clean))
    # One scan of everything: a NUL cannot be inside an environment value, so no
    # secret can match across two of the joined strings.
    everything = "\0".join((key, *_strings_of(json.loads(body))))
    found = redact.find_secret(everything, known_secrets)
    if found is not None:
        raise LedgerError(
            f"{key.rsplit('/', 1)[-1]} holds the value of {found}; refusing to write it"
        )
    return body


def put_record(
    ledger_store: store.LedgerStore,
    key: str,
    record: Mapping[str, JsonValue],
    known_secrets: Mapping[str, str],
) -> Literal["written", "already"]:
    """Write one record, once, as canonical JSON that holds no secret
    (`_clean_body`). The one place a record is written to the ledger."""
    body = _clean_body(record, key, known_secrets)
    return ledger_store.put_new(key, body, content_type="application/json")


# ── the daily results file ──────────────────────────────────────────────────


def _arrow() -> tuple[Any, Any]:
    """pyarrow and its compute module, imported on first use, never at import."""
    import pyarrow as pa
    import pyarrow.compute as pc

    return pa, pc


def _cast(column: Any, kind: Any, name: str) -> Any:
    """`column` as `kind`; a value that does not fit it raises `LedgerError`."""
    pa, _ = _arrow()
    try:
        return column.cast(kind)
    except pa.ArrowInvalid:
        raise LedgerError(f"{name} is out of range") from None


def _iso_day(text: str) -> date:
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        raise LedgerError("date has a value that is not an ISO date") from None
    if moment.tzinfo is not None:
        raise LedgerError("date holds a time zone, which a daily row cannot take")
    return moment.date()


def _daily_dates(column: Any) -> Any:
    """The `date` column as date32: a date, a naive datetime or an ISO string."""
    pa, _ = _arrow()
    if column.null_count:
        raise LedgerError("date has a missing value")
    kind = column.type
    if pa.types.is_date32(kind):
        return column
    if pa.types.is_date64(kind):
        return _cast(column, pa.date32(), "date")
    if pa.types.is_timestamp(kind):
        if kind.tz is not None:
            raise LedgerError("date holds a time zone, which a daily row cannot take")
        return _cast(column, pa.date32(), "date")  # the time of day is floored away
    if (
        pa.types.is_string(kind)
        or pa.types.is_large_string(kind)
        or pa.types.is_string_view(kind)  # what polars hands over
    ):
        days = [_iso_day(text) for text in column.to_pylist()]
        return pa.chunked_array([pa.array(days, type=pa.date32())])
    raise LedgerError("date must hold dates, naive datetimes or ISO date strings")


def _owned(column: Any) -> Any:
    """`column` in buffers of its own. pyarrow reads a numpy array or a pandas
    column without copying, and a cast to the same type hands the buffer back, so
    a later edit in place by the caller would change what finish writes."""
    pa, _ = _arrow()
    return pa.concat_arrays(column.chunks)


def _daily_counts(column: Any, name: str) -> Any:
    """A count column as int64: whole numbers, none missing, none negative."""
    pa, pc = _arrow()
    if column.null_count:
        raise LedgerError(f"{name} has a missing value")
    if not pa.types.is_integer(column.type):
        raise LedgerError(f"{name} must hold whole numbers")
    counts = _cast(column, pa.int64(), name)
    if pc.min(counts).as_py() < 0:
        raise LedgerError(f"{name} must not be negative")
    return counts


def _daily_returns(column: Any) -> Any:
    """`sum_return_pct` as float64: numbers, all finite."""
    pa, pc = _arrow()
    name = "sum_return_pct"
    if column.null_count:
        raise LedgerError(f"{name} has a missing or non-finite value")
    if not (pa.types.is_integer(column.type) or pa.types.is_floating(column.type)):
        raise LedgerError(f"{name} must hold numbers")
    returns = _cast(column, pa.float64(), name)
    if not pc.all(pc.is_finite(returns)).as_py():
        raise LedgerError(f"{name} has a missing or non-finite value")
    return returns


def _daily_table(
    variant: str, frame: Any, window: tuple[date | None, date | None]
) -> tuple[Any, list[int]] | None:
    """The rows of `frame` as a table in the daily file's layout, and the days
    (since the epoch) they cover; None when the frame has no rows.

    Every rule of `Run.add_daily` is checked here, before anything is kept.
    """
    pa, pc = _arrow()
    try:
        table = pa.table(frame)
    except Exception as error:  # a foreign frame type can fail in its own way
        raise LedgerError(
            f"the daily frame could not be read as a table ({type(error).__name__})"
        ) from None
    if sorted(table.column_names) != sorted(_DAILY_COLUMNS):
        raise LedgerError(
            f"the daily frame's columns must be exactly {', '.join(_DAILY_COLUMNS)}"
        )
    if table.num_rows == 0:
        return None
    dates = _daily_dates(table.column("date"))
    trades = _daily_counts(table.column("n_trades"), "n_trades")
    wins = _daily_counts(table.column("n_wins"), "n_wins")
    returns = _daily_returns(table.column("sum_return_pct"))
    if pc.any(pc.greater(wins, trades)).as_py():
        raise LedgerError("n_wins exceeds n_trades on a row")
    # With wins held to at most the trades, a row with no trades has no wins.
    if pc.any(pc.and_(pc.equal(trades, 0), pc.not_equal(returns, 0.0))).as_py():
        raise LedgerError("a row with no trades must have a sum_return_pct of 0")
    start, end = window
    if (start is not None and pc.min(dates).as_py() < start) or (
        end is not None and pc.max(dates).as_py() > end
    ):
        raise LedgerError(
            f"a daily date is outside the declared window {_window_text(start, end)}"
        )
    days = _cast(dates, pa.int32(), "date").to_pylist()
    if len(set(days)) != len(days):
        raise LedgerError(f"a date is repeated for variant {variant!r}")
    rows = pa.table(
        {
            "date": _owned(dates),
            "variant": pa.repeat(variant, table.num_rows),
            "n_trades": _owned(trades),
            "sum_return_pct": _owned(returns),
            "n_wins": _owned(wins),
        }
    )
    return rows, days


def _daily_parquet(tables: list[Any]) -> bytes:
    """Every added row, sorted by variant then date, as Parquet bytes in memory."""
    pa, _ = _arrow()
    import pyarrow.parquet as pq

    rows = pa.concat_tables(tables).sort_by(
        [("variant", "ascending"), ("date", "ascending")]
    )
    sink = io.BytesIO()
    pq.write_table(rows, sink)
    return sink.getvalue()


# ── attachments ─────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class _Attachment:
    body: bytes
    text: bool  # a suffix in `constants.TEXT_SUFFIXES`: scanned for secrets


def _shown(path: str | Path, known: Mapping[str, str]) -> str:
    """The first 200 characters of `path` for a message, or, when the whole path
    holds a secret value, the variable's name alone (see `_quoted`)."""
    text = str(path)
    found = redact.find_secret(text, known)
    if found is not None:
        return f"<text holding the value of {found}>"
    return text[:200]


def _resolve_file(path: str | Path, known: Mapping[str, str]) -> Path:
    """`path` resolved to the file it names; anything else raises `LedgerError`."""
    try:
        target = Path(path).resolve(strict=True)
    except (OSError, RuntimeError, ValueError) as error:
        raise LedgerError(
            f"cannot attach {_shown(path, known)}: the path cannot be resolved "
            f"({type(error).__name__})"
        ) from None
    if not target.is_file():
        raise LedgerError(f"cannot attach {_shown(path, known)}: it is not a file")
    return target


def _inside_a_root(path: Path, roots: Iterable[Path]) -> bool:
    """Whether `path` lies in one of `roots`, compared as `os.path.normcase` gives
    them, so a Windows drive letter in either case matches."""
    here = Path(os.path.normcase(path))
    return any(here.is_relative_to(Path(os.path.normcase(root))) for root in roots)


# ── a child's summary ───────────────────────────────────────────────────────


@dataclass(frozen=True)
class _ChildSummary:
    parent_id: str  # the run the child was told it belongs to
    window: tuple[date, date] | None
    all_history: bool
    variants: list[tuple[str, dict[str, JsonValue]]]
    metrics: dict[str, JsonValue]
    error: tuple[str, str] | None  # the child's own cause: (type, message)


def _summary_error(value: Any) -> tuple[str, str] | None:
    if value is None:
        return None
    if (
        not isinstance(value, dict)
        or set(value) != {"type", "message"}
        or not isinstance(value["type"], str)
        or not isinstance(value["message"], str)
    ):
        raise ValueError("has an error that is not null or {type, message} text")
    if len(value["type"]) > _SUMMARY_ERROR_TYPE_LIMIT:
        raise ValueError(
            f"has an error type longer than {_SUMMARY_ERROR_TYPE_LIMIT} characters"
        )
    return value["type"], value["message"]


def _summary_window(value: Any) -> tuple[date, date] | None:
    problem = ValueError(
        "has an observed_window that is not null or {start, end} ISO dates, start first"
    )
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != {"start", "end"}:
        raise problem
    try:
        start = date.fromisoformat(value["start"])
        end = date.fromisoformat(value["end"])
    except (TypeError, ValueError):
        raise problem from None
    if start > end:
        raise problem
    return start, end


def _summary_mapping(value: Any, where: str) -> dict[str, JsonValue]:
    """A summary's params or metrics as plain JSON values. A parser can read a
    nesting that `_normalise` cannot, so too deep is invalid, not a crash."""
    try:
        return _normalise_mapping(value, where)
    except RecursionError:
        raise ValueError(f"has {where} nested too deeply") from None


def _summary_variants(value: Any) -> list[tuple[str, dict[str, JsonValue]]]:
    shape = ValueError("has variants that are not a list of {name, params} objects")
    if not isinstance(value, list):
        raise shape
    found: list[tuple[str, dict[str, JsonValue]]] = []
    for entry in value:
        if not isinstance(entry, dict) or set(entry) != {"name", "params"}:
            raise shape
        name, params = entry["name"], entry["params"]
        if not isinstance(name, str) or not isinstance(params, dict):
            raise shape
        if not constants.VARIANT_RE.fullmatch(name):
            raise ValueError(
                f"has a variant name that must match {constants.VARIANT_RE.pattern}"
            )
        found.append((name, _summary_mapping(params, f"the params of variant {name}")))
    return found


def _parse_child_summary(raw: bytes) -> _ChildSummary:
    """The child's summary file, checked. Raises `ValueError` naming the first
    problem, in words that follow "the child summary"."""
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        raise ValueError("is not valid JSON") from None
    if not isinstance(data, dict):
        raise ValueError("is not a JSON object")
    schema = data.get("schema")
    if not (_is_whole_number(schema) and schema == constants.SCHEMA_VERSION):
        raise ValueError("has an unknown schema")
    if set(data) != _SUMMARY_FIELDS:
        raise ValueError(
            f"must hold exactly the fields {', '.join(sorted(_SUMMARY_FIELDS))}"
        )
    parent_id = data["parent_id"]
    if not (isinstance(parent_id, str) and constants.RUN_ID_RE.fullmatch(parent_id)):
        raise ValueError("has a parent_id that is not a run id")
    window = _summary_window(data["observed_window"])
    all_history = data["all_history"]
    if not isinstance(all_history, bool):
        raise ValueError("has an all_history that is not true or false")
    variants = _summary_variants(data["variants"])
    metrics = data["metrics"]
    if not isinstance(metrics, dict):
        raise ValueError("has metrics that are not an object")
    kept = _summary_mapping(metrics, "metrics")
    return _ChildSummary(
        parent_id, window, all_history, variants, kept, _summary_error(data["error"])
    )


def _read_summary(path: Path) -> bytes:
    """The bytes of a child's summary file, at most `constants.SUMMARY_MAX_BYTES`.

    The child writes the file, so the parent does not trust it to be small or to
    be a file: a link is not followed (`O_NOFOLLOW`), the open does not wait for
    a writer on a named pipe (`O_NONBLOCK`), anything that is not a regular file
    is refused, and no more than the cap and one byte is read. A problem that
    is the file's own is a `ValueError` worded to follow "the child summary"; a
    file that is not there is `FileNotFoundError`, and any other failure to open it
    an `OSError`.
    """
    flags = os.O_RDONLY
    for name in ("O_NOFOLLOW", "O_NONBLOCK", "O_BINARY"):  # not on every platform
        flags |= getattr(os, name, 0)
    cap = constants.SUMMARY_MAX_BYTES
    descriptor = os.open(path, flags)
    try:
        # The kind is read off the raw descriptor, before `os.fdopen` wraps it: on Linux
        # a folder opens, and wrapping one raises, which would leave the descriptor open
        # and word the refusal as a read error.
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ValueError("is not a regular file")
        handle = os.fdopen(descriptor, "rb")
    except BaseException:
        with suppress(OSError):  # the failure that matters is the one raised
            os.close(descriptor)
        raise
    with handle:  # owns the descriptor from here
        raw = handle.read(cap + 1)
    if len(raw) > cap:
        raise ValueError(f"is larger than {cap} bytes")
    return raw


# ── a run under a locked plan ───────────────────────────────────────────────
#
# Only a confirmatory or forward run reaches these, so they import the plan
# modules inside.


@dataclass(frozen=True)
class _ForwardStart:
    """What a forward run's own start checks established."""

    locked_at: datetime  # R2's time of the plan object
    counted_run_id: str  # the confirmatory run the candidates were picked from
    candidates: tuple[str, ...]
    # Each candidate, then each rival, with the params that run recorded for it.
    params: Mapping[str, dict[str, JsonValue]]
    # The sessions that opened after the lock, through the window's end.
    eligible: tuple[date, ...]
    # Those of them the fill check found pending before the study read anything.
    pending_at_start: tuple[date, ...]


@dataclass(frozen=True)
class _Confirmation:
    """A locked plan that passed every start check, and what the checks read."""

    plan: Plan
    plan_sha256: str
    locked_sha: str
    git: dict[str, JsonValue]  # the state the checks passed on; start.json records it
    holdout_sessions: tuple[date, ...]  # empty with no holdout, and in forward mode
    forward: _ForwardStart | None  # None for a confirmatory run


def _refusal(mode: Mode, why: str) -> LedgerError:
    return LedgerError(f"{mode} run refused: {why}")


def _confirm(
    ledger_store: store.LedgerStore,
    mode: Mode,
    study: str,
    plan_id: str,
    *,
    window: tuple[date | None, date | None],
    params: Mapping[str, JsonValue],
    seeds: list[int] | None,
    known: Mapping[str, str],
) -> _Confirmation:
    """Every check a run under a plan passes before its start record, in order. In
    both modes: the plan object, its signature, the checkout's plan file, HEAD, the
    loaded modules, a clean tree, the loaded code against the locked commit, the
    seeds and the params. Then the mode's own checks (`_holdout_sessions`,
    `_forward_start`). Any failure raises a `LedgerError`, with nothing written.

    The code is compared here as well as at the finish, because by then the study
    has read its holdout: a checkout with CRLF line endings, a gitignored module or
    one from a nested worktree would use the holdout up.

    The session calendar is read only once HEAD is the locked commit and the tree
    is clean, so the days come from that commit's own copy.
    """
    from . import family, records, signing
    from . import plan as plan_module

    key = records.plan_key(study, plan_id)
    info = ledger_store.head(key)
    if info is None:
        raise _refusal(mode, f"no locked plan at {key}")
    try:
        stored = json.loads(ledger_store.get(key))
    except (ValueError, RecursionError):
        raise _refusal(mode, f"{key} is not JSON") from None
    locked = plan_module.parse_plan_object(stored, study=study, plan_id=plan_id)

    if ledger_store.head(constants.SIGNER_KEY) is None:
        raise _refusal(mode, "no signer key is stored, so no plan can be verified")
    signer = ledger_store.get(constants.SIGNER_KEY)
    message = signing.lock_message(
        study, plan_id, locked.plan_sha256, locked.locked_sha
    )
    if not signing.verify(message, locked.signature, signer):
        raise _refusal(mode, f"the signature of {key} does not verify")

    where = f"ml/plans/{study}/{plan_id}.yaml"
    try:
        text = (constants.REPO_ROOT / where).read_bytes().decode("utf-8")
    except (OSError, UnicodeDecodeError) as error:
        why = f"{where} cannot be read ({type(error).__name__})"
        raise _refusal(mode, why) from None
    if plan_module.plan_sha256(plan_module.parse_plan(text)) != locked.plan_sha256:
        why = f"{where} is not the locked plan: its plan_sha256 differs"
        raise _refusal(mode, why)

    state = _git_state()
    if state["head"] != locked.locked_sha:
        raise _refusal(
            mode,
            f"HEAD is {str(state['head'])[:12]}, not the locked commit "
            f"{locked.locked_sha[:12]}: run from its checkout "
            "(python -m research_ledger checkout)",
        )
    foreign = _foreign_modules()
    if foreign:
        raise _refusal(
            mode,
            "modules are loaded from outside this checkout and the interpreter's "
            f"own install: {', '.join(foreign)}",
        )
    if not family._is_clean(state):
        raise _refusal(
            mode,
            f"the tree is not clean outside {', '.join(constants.OUTPUT_PATHS)} "
            "(see git status), or git could not say",
        )
    problem = _locked_code_problem(locked.locked_sha)
    if problem is not None:
        raise _refusal(
            mode,
            f"{problem} (files must match byte for byte, so CRLF line endings differ)",
        )

    plan = locked.plan
    if (seeds or []) != list(plan.seeds):
        raise _refusal(mode, "the seeds are not the plan's")
    _check_params(mode, plan, params)

    holdout_sessions: tuple[date, ...] = ()
    forward = None
    if mode == "forward":
        forward = _forward_start(
            ledger_store, locked, info.last_modified, window, known
        )
    else:
        holdout_sessions = _holdout_sessions(plan, window)
    return _Confirmation(
        plan=plan,
        plan_sha256=locked.plan_sha256,
        locked_sha=locked.locked_sha,
        git=state,
        holdout_sessions=holdout_sessions,
        forward=forward,
    )


def _holdout_sessions(
    plan: Plan, window: tuple[date | None, date | None]
) -> tuple[date, ...]:
    """Confirmatory mode's own checks: the window is the plan's history, from the
    tune start to the holdout's end (the tune's with no holdout). Returns the
    holdout's sessions."""
    from . import sessions

    holdout = plan.holdout
    end = (holdout or plan.tune).end
    if window != (plan.tune.start, end):
        why = f"declared_window must be {plan.tune.start} to {end}"
        raise _refusal("confirmatory", why)
    if holdout is None:
        return ()
    return tuple(sessions.trading_days(holdout.start, holdout.end))


def _forward_start(
    ledger_store: store.LedgerStore,
    locked: LockedPlan,
    locked_at: datetime,
    window: tuple[date | None, date | None],
    known: Mapping[str, str],
) -> _ForwardStart:
    """Forward mode's own checks, in order: the plan's fill check is one this code
    knows, the window, a counted confirmatory run to pick the candidates from, and
    that the fill check runs. `locked`'s signature has verified:
    `forward_candidates` takes it on trust.

    The fill check is asked here as well as at the finish, before the study reads
    anything, so that a session not settled then stays pending even if a tape pass
    settles it while the study computes (F20). `known` holds the secrets a refusal
    must not quote.

    The window starts at the tune start, as a confirmatory run's does, so a study
    can read the history its features need; only the eligible sessions, all after
    the lock, are for the sets and the verdict. The 16:00 New York close of its
    end has passed, so no session still trading can pass for one with no trade.
    It is the test the report puts to the run (`family.unaccountable_reasons`).
    """
    from . import family, fills, forward, sessions

    plan = locked.plan
    # `parse_plan_object` never runs `check_policy`, so a stored plan can name a
    # check that does not exist.
    if plan.fill_check not in fills._CHECKS:
        why = f"the plan's fill check {plan.fill_check!r:.80} is not known"
        raise _refusal("forward", why)
    start, end = window
    if start != plan.tune.start:
        why = f"declared_window must start at {plan.tune.start}"
        raise _refusal("forward", why)
    if end is None:
        raise _refusal("forward", "declared_window needs an end")
    if family._new_york_close(end) >= _now():
        why = f"declared_window ends {end}, whose 16:00 New York close has not passed"
        raise _refusal("forward", why)
    # From the lock's day: no earlier one opened after the lock, and a tune start
    # can lie before the first year of the holiday table.
    try:
        days = sessions.trading_days(forward.lock_day(locked_at), end)
    except sessions.CalendarOutOfRange as error:
        raise _refusal("forward", str(error)) from error
    try:
        picked = family.forward_candidates(ledger_store, locked, locked_at)
    except store.LedgerUnavailable:
        raise  # R2 failed, which says nothing about the runs
    except LedgerError as error:
        raise _refusal("forward", str(error)) from error
    eligible = forward.eligible_sessions(locked_at, days)
    # Last, because it wakes the database. No chain: a traceback would print the
    # driver's text, which can hold the database URL.
    try:
        pending = fills.pending_sessions(plan.fill_check, eligible)
    except fills.FillsUnavailable as error:
        why = _fill_reason(str(error), known)
        raise _refusal("forward", f"the fill check could not run: {why}") from None
    except Exception as error:  # the type only, as at the finish
        why = f"the fill check could not run: {type(error).__name__}"
        raise _refusal("forward", why) from None
    return _ForwardStart(
        locked_at=locked_at,
        counted_run_id=picked.run.run_id,
        candidates=picked.names,
        params=picked.params,
        eligible=eligible,
        pending_at_start=tuple(sorted(pending)),
    )


def _check_params(mode: Mode, plan: Plan, params: Mapping[str, JsonValue]) -> None:
    """The run's params are the plan's (plan decision P4): each pinned one is there
    and equal as canonical JSON, so 5 and 5.0 differ, and any other is listed in
    `unpinned_params`, because studies pass `vars(args)` with this machine's paths
    in it. A refusal names a key, never a value."""
    for key, pinned in plan.params.items():
        if key not in params:
            raise _refusal(mode, f"the pinned param {key!r:.80} is missing")
        if _canonical_json({key: params[key]}) != _canonical_json({key: pinned}):
            raise _refusal(mode, f"the param {key!r:.80} differs from the plan's")
    for key in params:
        if key not in plan.params and key not in plan.unpinned_params:
            raise _refusal(
                mode,
                f"the param {key!r:.80} is not one the plan pins or lists in "
                "unpinned_params",
            )


def _foreign_modules() -> tuple[str, ...]:
    """The loaded modules whose file lies outside this checkout and the
    interpreter's own install, by name (plan decision P8).

    A study's own edited code reached through `PYTHONPATH`, `sys.path` or a `.pth`
    file shows here and nowhere else, because `_repo_modules` drops what is outside
    `REPO_ROOT` without a word.
    """
    paths = sysconfig.get_paths()
    roots = tuple(
        Path(root).resolve()
        for root in (
            constants.REPO_ROOT,
            sys.base_prefix,
            paths["stdlib"],
            paths["platstdlib"],
            paths["purelib"],
            paths["platlib"],
        )
    )
    found: list[str] = []
    for name, module in list(sys.modules.items()):
        file = _module_file(module)
        if file is None:
            continue
        try:
            inside = _inside_a_root(Path(file).resolve(), roots)
        except (OSError, RuntimeError, ValueError):
            inside = False  # not shown to be inside
        if not inside:
            found.append(name)
    return tuple(sorted(found))


def _locked_code_problem(locked_sha: str) -> str | None:
    """Why the code this process loaded is not the locked commit's, or None (plan
    decision P7).

    Every repo file loaded as a module must be readable and in `locked_sha` as the
    same blob, and no module may come from outside (`_foreign_modules`). A git that
    fails or hangs raises, so the check never passes by default.
    """
    from . import cli

    unread = _unread_repo_files()
    if unread:
        return f"cannot be read: {', '.join(unread)}"
    loaded = _repo_modules()
    listed = cli._git_run(
        "ls-tree", "-z", locked_sha, "--", *loaded, timeout=cli._GIT_SECONDS
    )
    locked: dict[str, str] = {}
    for entry in listed.decode("utf-8", errors="replace").split("\0"):
        about, tab, path = entry.partition("\t")  # `<mode> <type> <blob>\t<path>`
        if tab:
            locked[path] = about.split()[-1]
    changed = [path for path, blob in loaded.items() if locked.get(path) != blob]
    if changed:
        return f"not the locked commit's copy: {', '.join(changed)}"
    foreign = _foreign_modules()
    if foreign:
        return f"loaded from outside the checkout: {', '.join(foreign)}"
    return None


def _code_check(
    locked_sha: str, known: Mapping[str, str]
) -> tuple[str, BaseException | None]:
    """A finish record's `code_check`, and the interrupt to raise once the record
    is written (None almost always). Nothing the check raises may cost the finish.

    The record names only the type of what stopped a check. The words of a
    `LedgerError`, such as git's, go to stderr, quoted so that they cannot put a
    control character on the terminal, and left out when they hold one of the
    `known` secrets.
    """
    try:
        problem = _locked_code_problem(locked_sha)
    except BaseException as failure:
        if isinstance(failure, LedgerError):
            with suppress(Exception):  # the line must not cost the finish
                why = _quoted(str(failure), _MESSAGE_LIMIT, known)
                _say(f"the code check could not run: {why}")
        stopped = None if isinstance(failure, Exception) else failure
        return f"could not check: {type(failure).__name__}", stopped
    return ("passed" if problem is None else f"failed: {problem}"), None


def _absent_part(rivals: Collection[str], names: Collection[str]) -> str | None:
    """What a verdict's variants lack among `names`: a rival, or any candidate."""
    for rival in rivals:
        if rival not in names:
            return f"the rival {rival!r} is not"
    if all(name in rivals for name in names):
        return "no candidate is"
    return None


# ── the run ─────────────────────────────────────────────────────────────────


def _fails_the_run[M: Callable[..., Any]](method: M) -> M:
    """Mark the run failed when a method raises on bad input, then raise as before.

    A study that catches the exception, as `lottery_exit_study.run_verify` does
    per date, still ends `error`.
    """

    @functools.wraps(method)
    def marked(self: Run, *args: Any, **kwargs: Any) -> Any:
        try:
            return method(self, *args, **kwargs)
        except Exception as error:
            self.mark_error(type(error).__name__, str(error))
            raise

    return marked  # type: ignore[return-value]


def _say(text: str) -> None:
    """One of the helper's own lines. They go to stderr: stdout is the study's."""
    print(f"research-ledger: {text}", file=sys.stderr)


def utc_text(moment: datetime) -> str:
    """`moment` (UTC) as a record's time text: ISO-8601 to the millisecond, then `Z`."""
    return f"{moment:%Y-%m-%dT%H:%M:%S}.{moment.microsecond // 1000:03d}Z"


def _not_stored_note(failure: Exception) -> str:
    return (
        f"research-ledger: an attachment was not stored ({type(failure).__name__}); "
        "finish.json lists only the files that landed"
    )


def _add_notes(target: BaseException, headline: str, failure: BaseException) -> None:
    """Note a problem on the exception that is propagating anyway."""
    target.add_note(headline)
    if isinstance(failure, LedgerError):  # its text names no secret value
        target.add_note(str(failure))


def _is_clean_exit(error: BaseException) -> bool:
    """Whether `error` is `sys.exit()`, `sys.exit(None)` or `sys.exit(0)`."""
    return isinstance(error, SystemExit) and (error.code is None or error.code == 0)


def _report(error: BaseException | None, problems: list[tuple[str, Exception]]) -> None:
    """Surface what went wrong after the study's own work.

    The study's exception, if it raised one, stays the one that propagates and
    carries a note for each problem. With none, the first problem is raised,
    carrying notes for the rest. Each problem is a note's first line and the
    failure behind it.

    A clean exit (`SystemExit` with code 0 or None) is a body that did not fail,
    so it counts as no exception here: Python prints no note of a `SystemExit`,
    so a problem that stayed a note on one would be seen by nobody and the
    process would exit 0. A `SystemExit` with any other code stays the exception
    that propagates, because its status is the study's, and each headline is also
    printed to stderr (Python prints no note of a `SystemExit` either). The
    headlines already start with `research-ledger: `, so they are not passed
    through `_say`. A stderr that fails does not replace the exit.
    """
    if not problems:
        return
    if error is not None and not _is_clean_exit(error):
        for headline, failure in problems:
            _add_notes(error, headline, failure)
            if isinstance(error, SystemExit):
                with suppress(OSError):
                    print(headline, file=sys.stderr)
        return
    (_, raised), *rest = problems
    for headline, failure in rest:
        _add_notes(raised, headline, failure)
    raise raised


class Run:
    """The run a `research_run` block yields: what a study tells the ledger.

    Built by `research_run` only. A method that raises on bad input also marks the
    run failed, so catching the exception does not hide it from the record.

    A child run (the nightly parent's subprocess) has no store: it validates as a
    recorded run does and records nothing, and `_store` being None is what tells
    the two apart.
    """

    run_id: str
    study: str
    mode: Mode

    def __init__(
        self,
        *,
        run_id: str,
        study: str,
        mode: Mode,
        window: tuple[date | None, date | None],
        ledger_store: store.LedgerStore | None,
        known_secrets: Mapping[str, str],
        environ: Mapping[str, str],
        attach_root: Path | None = None,
        confirmation: _Confirmation | None = None,
    ) -> None:
        self.run_id = run_id
        self.study = study
        self.mode = mode
        self._confirmation = confirmation  # set for a run under a plan only
        self._window = window
        self._store = ledger_store
        self._attach_root = attach_root  # a scheduled run's one root, resolved
        # What the run knows to be secret: `_learn_secrets` replaces it with a
        # larger mapping and never changes one in place, so the caller's is safe.
        self._secrets: Mapping[str, str] = known_secrets
        self._environ: Mapping[str, str] = environ  # as of the last scan
        self._first: date | None = None
        self._last: date | None = None
        self._all_history = False
        self._variants: dict[str, dict[str, JsonValue]] = {}
        self._metrics: dict[str, JsonValue] = {}
        self._failure: tuple[str, str] | None = None
        self._daily: list[Any] = []  # the tables `add_daily` accepted
        self._daily_days: dict[str, set[int]] = {}  # variant -> days with a row
        self._attachments: dict[str, _Attachment] = {}
        # A forward run's finish only (`_check_forward`).
        self._forward_block: dict[str, JsonValue] | None = None  # finish.json's
        self._incomplete = False
        self._interrupt: BaseException | None = None  # of the fill check

    @property
    def _key_prefix(self) -> str:
        return f"{constants.RUNS_PREFIX}{self.study}/{self.run_id}/"

    def _learn_secrets(self, *, force: bool) -> None:
        """Add the secrets the environment holds now to the ones the run knows.

        A secret that left the environment since the run began stays known: the
        run may still hold it in a message. A scan costs about 25 ms, so without
        `force` it is skipped while `os.environ` is what it was at the last scan.
        A scan that fails raises, and leaves the run's state as it was.
        """
        environ = dict(os.environ)
        if force or environ != self._environ:
            fresh = redact.secret_values()
            self._environ = environ
            self._secrets = {**self._secrets, **fresh}

    @_fails_the_run
    def observe_dates(self, values: Any) -> None:
        """Record the session dates a load returned, and widen the observed window.

        Takes a pandas Series or Index, a polars Series, a numpy array, or any
        iterable of dates, datetimes, ISO strings, `numpy.datetime64` and pandas
        Timestamps. Nulls are skipped. A value with a time zone counts on its
        America/New_York date; one without counts on its own date.

        A date outside a bounded side of the declared window raises
        `LedgerWindowError` and fails the run. The window records the date first,
        because the study did read it.
        """
        self._learn_secrets(force=False)  # a bad date's message must not quote one
        bounds = _observed_bounds(values, self._secrets)
        if bounds is None:
            return
        low, high = bounds
        self._first = low if self._first is None else min(self._first, low)
        self._last = high if self._last is None else max(self._last, high)
        start, end = self._window
        outside = None
        if start is not None and low < start:
            outside = low
        elif end is not None and high > end:
            outside = high
        if outside is not None:
            raise LedgerWindowError(
                f"observed date {outside.isoformat()} is outside the declared "
                f"window {_window_text(start, end)}"
            )

    def observe_all_history(self) -> None:
        """Make `observed_window` null, whatever `observe_dates` saw.

        A study calls it after any load with no date bound. Null means "all
        history up to the run's start" to whatever reads the record.
        """
        self._all_history = True

    @_fails_the_run
    def variant(self, name: str, *, params: Mapping[str, Any] | None = None) -> None:
        """Record one candidate the study compared. A repeat with the same params
        is a no-op; the same name with other params raises `LedgerError`."""
        if not isinstance(name, str):
            raise LedgerError(
                f"a variant name must be text, not a {type(name).__name__}"
            )
        self._learn_secrets(force=False)
        found = redact.find_secret(name, self._secrets)
        if found is not None:
            raise LedgerError(f"a variant name holds the value of {found}")
        if not constants.VARIANT_RE.fullmatch(name):
            raise LedgerError(
                f"variant name {name[:60]!r} must match {constants.VARIANT_RE.pattern}"
            )
        recorded = (
            {}
            if params is None
            else _normalise_mapping(params, f"variant {name} params")
        )
        known = self._variants.get(name)
        if known is None:
            self._check_room_for(name, recorded)
            self._variants[name] = recorded
        elif known != recorded:
            raise LedgerError(f"variant {name!r} is already recorded with other params")

    @property
    def forward_variants(self) -> dict[str, dict[str, JsonValue]] | None:
        """In a forward run, what the study is to record: each candidate, in pick
        order, then each rival, in the plan's order, with the params the counted
        confirmatory run recorded for it. A fresh copy at each read; None in any
        other mode."""
        confirmation = self._confirmation
        if confirmation is None or confirmation.forward is None:
            return None
        return copy.deepcopy(dict(confirmation.forward.params))

    def _check_room_for(self, name: str, params: Mapping[str, JsonValue]) -> None:
        """A confirmatory run records at most the plan's `max_variants` names, and
        at most `max_variants - len(rivals)` that are not rivals, so that a skipped
        rival cannot give its slot to one more candidate. A forward run records only
        its candidates and the rivals, each with the counted confirmatory run's
        params (compared as canonical JSON, so 2 and 2.0 differ), so it tries
        nothing new on forward sessions."""
        if self._confirmation is None:
            return
        plan = self._confirmation.plan
        rivals = dict(plan.rivals)
        forward = self._confirmation.forward
        if forward is not None:
            if name not in forward.params:
                raise LedgerError(
                    f"variant {name!r} is not a forward candidate or rival of the plan"
                )
            if _canonical_json(params) != _canonical_json(forward.params[name]):
                raise LedgerError(
                    f"variant {name!r} has params other than the counted "
                    "confirmatory run's"
                )
            return
        if len(self._variants) >= plan.max_variants:
            raise LedgerError(
                f"variant {name!r} is one too many: the plan's max_variants is "
                f"{plan.max_variants}"
            )
        room = plan.max_variants - len(rivals)
        taken = sum(known not in rivals for known in self._variants)
        if name not in rivals and taken >= room:
            raise LedgerError(
                f"variant {name!r} is one too many: the plan leaves room for {room} "
                "variants that are not rivals"
            )

    @_fails_the_run
    def metrics(self, values: Mapping[str, Any]) -> None:
        """Merge headline numbers into the run's metrics, for display only.

        Normalised at the call: numpy scalars by `.item()`, non-finite floats to
        None, dates to ISO strings, a Path to its posix text. Anything else raises
        `TypeError`, and the call changes nothing.
        """
        self._metrics.update(_normalise_mapping(values, "metrics"))

    @_fails_the_run
    def add_daily(self, variant: str, frame: Any) -> None:
        """Add one variant's per-day results to the run's daily file.

        `frame` is a pandas or polars frame, a pyarrow table or a dict of lists,
        with exactly the columns `date`, `n_trades`, `sum_return_pct` and
        `n_wins`. A pandas index counts as a column of its own: reset it first.
        `date` holds dates, naive datetimes or ISO date strings, all inside the
        declared window; `n_trades` and `n_wins` are whole numbers of at least 0,
        with the wins at most the trades; `sum_return_pct` is finite, and 0 on a
        day with no trades. A variant may have one row for a date.

        The variant must be declared with `variant()` first. A call that raises
        adds none of its rows. Finish writes every row as one `daily.parquet`
        sorted by variant, then date.
        """
        if not isinstance(variant, str) or variant not in self._variants:
            self._learn_secrets(force=False)
            raise LedgerError(
                "add_daily needs a variant declared with variant(); "
                f"{_quoted(str(variant), 60, self._secrets)} is not one"
            )
        added = _daily_table(variant, frame, self._window)
        if added is None:
            return
        rows, days = added
        known = self._daily_days.get(variant, set())
        if not known.isdisjoint(days):
            raise LedgerError(f"a date is repeated for variant {variant!r}")
        self._daily_days[variant] = known | set(days)
        self._daily.append(rows)

    def _attach_roots(self) -> tuple[Path, ...]:
        """The folders this run may attach from: a scheduled run's one root, else
        `constants.ATTACHMENT_ROOTS` as it is now (a test replaces it)."""
        if self._attach_root is None:
            return constants.ATTACHMENT_ROOTS
        return (self._attach_root,)

    @_fails_the_run
    def attach(self, path: str | Path) -> None:
        """Keep a report or plot with the run, as it is at this call.

        The path must resolve to a file inside one of `constants.ATTACHMENT_ROOTS`
        (a scheduled run: inside its `attach_root`). The file name must match
        `ATTACHMENT_NAME_RE`, not be `daily.parquet`, and not repeat one already
        attached. At most `ATTACHMENT_MAX_BYTES` a file and
        `RUN_ATTACHMENTS_MAX_BYTES` a run, else `AttachmentTooLarge`. The bytes
        are read now; finish uploads what was read, whatever the file holds by
        then. A text file (`TEXT_SUFFIXES`) that holds a secret value raises
        `SecretInAttachment` naming the variable, as does a name that holds one.

        In a child run the parent attaches from its own root: this only checks
        that the file exists.
        """
        # First, so that no message below quotes a path or a name that holds a secret.
        self._learn_secrets(force=False)
        target = _resolve_file(path, self._secrets)
        if self._store is None:
            return
        if not _inside_a_root(target, self._attach_roots()):
            raise LedgerError(
                f"cannot attach {_shown(path, self._secrets)}: it resolves outside "
                "the folders this run may attach from"
            )
        name = target.name
        if not constants.ATTACHMENT_NAME_RE.fullmatch(name):
            raise LedgerError(
                f"cannot attach {_quoted(name, 60, self._secrets)}: a name must "
                f"match {constants.ATTACHMENT_NAME_RE.pattern}"
            )
        if name == constants.DAILY_NAME:
            raise LedgerError(
                f"cannot attach a file named {name}: it is the daily results "
                "file's name"
            )
        if name in self._attachments:
            raise LedgerError(
                f"cannot attach {name!r}: this run already has a file of that name"
            )
        found = redact.find_secret(name, self._secrets)
        if found is not None:
            raise redact.SecretInAttachment(
                f"a file name holds the value of {found}; refusing to attach it"
            )
        cap = constants.ATTACHMENT_MAX_BYTES
        with target.open("rb") as handle:
            body = handle.read(cap + 1)
        if len(body) > cap:
            raise AttachmentTooLarge(
                f"{name} is larger than the {cap}-byte limit for one attachment"
            )
        run_cap = constants.RUN_ATTACHMENTS_MAX_BYTES
        held = sum(len(item.body) for item in self._attachments.values())
        if held + len(body) > run_cap:
            raise AttachmentTooLarge(
                f"attaching {name} would take this run past the {run_cap}-byte "
                "limit for attachments"
            )
        text = target.suffix.lower() in constants.TEXT_SUFFIXES
        if text:
            found = redact.find_secret(
                body.decode("utf-8", errors="replace"), self._secrets
            )
            if found is not None:
                raise redact.SecretInAttachment(
                    f"{name} holds the value of {found}; refusing to attach it"
                )
        self._attachments[name] = _Attachment(body, text)

    @_fails_the_run
    def require_attachable_dir(self, path: str | Path) -> None:
        """Raise `LedgerError` unless `path` lies inside a folder `attach` takes from.

        A study that writes its reports to a folder given as an argument calls
        this first thing in the run block, so no report is written somewhere the
        ledger would then refuse to keep. The folder need not exist yet. A child
        run does nothing: the parent attaches from its own root.
        """
        if self._store is None:
            return
        if not _inside_a_root(Path(path).resolve(), self._attach_roots()):
            # A scheduled run has one root of its own: the three fixed folders
            # are not where its reports may go, so they are not named.
            where = (
                "docs/tmp/, ml/experiments/ and ml/plots/"
                if self._attach_root is None
                else "this scheduled run's attachment folder"
            )
            raise LedgerError(
                f"{path} is outside {where}: "
                "the ledger could not keep this run's reports"
            )

    @_fails_the_run
    def adopt_child_summary(self, path: Path) -> None:
        """Merge the summary a child process wrote into this scheduled run.

        The child's observed window widens this run's (earliest start, latest
        end), `all_history` is true if either side said so, its variants join
        this run's by name (one name with two sets of params is invalid), and its
        metrics update this run's. If the child ended in an error (it marked one,
        or its body raised), this run is marked with that error too, the first
        cause still winning. A file that is not there changes nothing. One
        that cannot be read or checked marks the run `ChildSummaryInvalid` with
        the first problem and merges nothing: the run carries on, so its
        attachments are still recorded.
        """
        if self.mode != "scheduled":
            raise LedgerError("adopt_child_summary works in a scheduled run only")
        try:
            raw = _read_summary(Path(path))
        except FileNotFoundError:
            return
        except OSError as error:
            self.mark_error(
                "ChildSummaryInvalid",
                f"the child summary could not be read ({type(error).__name__})",
            )
            return
        except ValueError as problem:  # not a regular file, or over the cap
            self.mark_error("ChildSummaryInvalid", f"the child summary {problem}")
            return
        try:
            adopted = _parse_child_summary(raw)
            if adopted.parent_id != self.run_id:
                raise ValueError("has a parent_id that is not this run's")
            variants = dict(self._variants)
            for name, params in adopted.variants:
                if variants.setdefault(name, params) != params:
                    raise ValueError(
                        f"has variant {name!r}, already recorded with other params"
                    )
        except ValueError as problem:
            self.mark_error("ChildSummaryInvalid", f"the child summary {problem}")
            return
        if adopted.window is not None:
            low, high = adopted.window
            self._first = low if self._first is None else min(self._first, low)
            self._last = high if self._last is None else max(self._last, high)
        self._all_history = self._all_history or adopted.all_history
        self._variants = variants
        self._metrics.update(adopted.metrics)
        if adopted.error is not None:
            self.mark_error(*adopted.error)

    @property
    def failure(self) -> tuple[str, str] | None:
        """The cause this run has been marked with so far, as `(type, message)`, or
        None. Read-only: `mark_error` is the one way to set it, and the first
        cause wins. The nightly parent reads it to see that a child that exited
        cleanly named an error of its own (or left a summary that was invalid)."""
        return self._failure

    def mark_error(self, error_type: str, message: str) -> None:
        """End the run as `error` with this type and message, without an exception.

        The first cause wins: a later mark, and the exception a body raises after
        a mark, leave the record naming the root cause.
        """
        if self._failure is None:
            self._failure = (str(error_type), str(message))

    def _outcome(
        self, error: BaseException | None
    ) -> tuple[str, tuple[str, str] | None]:
        """The finish status, and the error type and message when there is one."""
        if self._failure is not None:
            return "error", self._failure
        if error is None:
            return "ok", None
        if isinstance(error, SystemExit):
            if _is_clean_exit(error):
                return "ok", None
            return "error", ("SystemExit", str(error.code))
        if isinstance(error, KeyboardInterrupt):
            return "interrupted", ("KeyboardInterrupt", str(error))
        return "error", (type(error).__name__, str(error))

    def _mark_late(
        self, error: BaseException | None, error_type: str, message: str
    ) -> None:
        """Mark a cause found at finish, after the body: the first cause still wins.

        If the body raised and nothing was marked, the body's own error is the
        first cause, so it is marked before this one (and an interrupted body then
        ends `error`, as the record could not be completed). A clean body, and
        `SystemExit(0)`, have no cause of their own.
        """
        if self._failure is None:
            cause = self._outcome(error)[1]
            if cause is not None:
                self.mark_error(*cause)
        self.mark_error(error_type, message)

    def _daily_file(
        self, known: Mapping[str, str], error: BaseException | None
    ) -> tuple[str, bytes, str] | None:
        """`daily.parquet` as `(name, body, content type)`, or None when the run has
        no daily rows or the file must not go (the run is marked): over
        `DAILY_MAX_BYTES`, or a variant name with rows that holds a secret value
        known by now. Such a name sits inside the binary file, which the scan of a
        record never reads."""
        if not self._daily:
            return None
        leaked = next(
            filter(None, (redact.find_secret(v, known) for v in self._daily_days)),
            None,
        )
        if leaked is not None:
            self._mark_late(
                error,
                "SecretInAttachment",
                f"{constants.DAILY_NAME} was left out of the ledger: a variant name "
                f"holds the value of {leaked}",
            )
            return None
        body = _daily_parquet(self._daily)
        cap = constants.DAILY_MAX_BYTES
        if len(body) > cap:
            self._mark_late(
                error, "LedgerError", f"daily file over {cap / 2**20:g} MiB"
            )
            return None
        return constants.DAILY_NAME, body, _BINARY_TYPE

    def _daily_gap(self) -> tuple[str, str] | None:
        """(type, message) for the first thing a verdict would miss in the daily
        rows of a run under a plan, or None. A run with a gap ends `error`, so it is
        never the counted run, the one a verdict reads."""
        confirmation = self._confirmation
        assert confirmation is not None
        if confirmation.forward is not None:
            return self._forward_gap(confirmation.plan, confirmation.forward)
        if not self._daily:
            return "MissingDaily", "a confirmatory run needs add_daily rows"
        rivals = dict(confirmation.plan.rivals)
        part = _absent_part(rivals, self._variants)
        if part is not None:
            return _DAILY_INCOMPLETE, f"{part} among the run's variants"
        for name in self._variants:
            have = self._daily_days.get(name, set())
            for session in confirmation.holdout_sessions:
                if (session - date(1970, 1, 1)).days not in have:
                    return _DAILY_INCOMPLETE, (
                        f"variant {name!r} has no daily row for the holdout session "
                        f"{session.isoformat()}"
                    )
        # With no holdout, a variant may be recorded and still have no row.
        part = _absent_part(rivals, self._daily_days)
        if part is not None:
            return _DAILY_INCOMPLETE, f"{part} among the variants with daily rows"
        return None

    def _trade_counts(self, name: str) -> dict[date, int]:
        """Variant `name`'s daily rows as `n_trades` by date. `to_pylist` gives
        Python's own `date` and `int`, which `forward.select_set` asks for."""
        counts: dict[date, int] = {}
        for table in self._daily:  # one `add_daily` call each, so of one variant
            if table.column("variant")[0].as_py() == name:
                dates = table.column("date").to_pylist()
                trades = table.column("n_trades").to_pylist()
                counts.update(zip(dates, trades, strict=True))
        return counts

    def _forward_gap(
        self, plan: Plan, started: _ForwardStart
    ) -> tuple[str, str] | None:
        """`_daily_gap` for a forward run: every candidate and rival is recorded
        and has a row, with or without a trade, for every eligible session."""
        for name in (*started.candidates, *dict(plan.rivals)):
            have = self._trade_counts(name)
            for session in started.eligible:
                if session not in have:
                    return _DAILY_INCOMPLETE, (
                        f"variant {name!r} has no daily row for the eligible session "
                        f"{session.isoformat()}"
                    )
            if name not in self._variants:
                why = f"variant {name!r} is not among the run's variants"
                return _DAILY_INCOMPLETE, why
        return None

    def _check_forward(
        self, error: BaseException | None, plan: Plan, started: _ForwardStart
    ) -> None:
        """For a forward run with no daily gap: walk each candidate's set, ask the
        fill check again, and keep what finish.json shows in `forward`. A session
        pending at the start or now is pending. Only one pending now can be stuck:
        one that settled since the start is used by the next run.

        The run is `incomplete` while a set is growing, while a session of a set
        is pending, or when the fill check could not run (`FillsUnavailable`). Any
        other failure of the check marks the run, and nothing it raises may cost
        the finish: an interrupt is kept, to be raised once the record is written.
        """
        from . import fills, forward

        sets = {}
        for name in started.candidates:
            counts = self._trade_counts(name)
            sets[name] = forward.select_set(
                [(session, counts[session]) for session in started.eligible],
                n_sessions=plan.n_sessions,
                min_trades=plan.min_trades,
            )
        pending_now: frozenset[date] = frozenset()
        fill_error = None
        try:
            pending_now = fills.pending_sessions(plan.fill_check, started.eligible)
        except BaseException as failure:
            fill_error = type(failure).__name__
            if isinstance(failure, fills.FillsUnavailable):
                # The record keeps the type alone, so the reason goes to stderr, as
                # `_code_check`'s does.
                with suppress(Exception):  # the line must not cost the finish
                    why = _fill_reason(str(failure), self._secrets)
                    _say(f"the fill check is unavailable: {why}")
            else:
                # The type only: a driver's own text can hold the database URL.
                why = f"the fill check could not run: {fill_error}"
                self._mark_late(error, fill_error, why)
                if not isinstance(failure, Exception):
                    self._interrupt = failure
        pending = pending_now | frozenset(started.pending_at_start)
        # A set's sessions are the eligible ones up to its end, so a pending
        # session past the furthest end changes nothing.
        self._incomplete = fill_error is not None or any(
            chosen.state == "growing" or not pending.isdisjoint(chosen.sessions)
            for chosen in sets.values()
        )
        stuck = forward.stuck(pending_now, started.eligible)
        for session in stuck:
            after = forward.sessions_after(session, started.eligible)
            with suppress(Exception):  # the line must not cost the finish
                _say(
                    f"{session.isoformat()} has fires not settled {after} sessions "
                    "after it closed (stuck)"
                )
        eligible = started.eligible
        self._forward_block = {
            "eligible_through": eligible[-1].isoformat() if eligible else None,
            "fill_check": plan.fill_check,
            "candidates": [
                {
                    "name": name,
                    "state": chosen.state,
                    "with_trades": chosen.with_trades,
                    "trades": chosen.trades,
                    "last_session": chosen.sessions[-1].isoformat()
                    if chosen.sessions
                    else None,
                }
                for name, chosen in sets.items()
            ],
            "pending": [session.isoformat() for session in sorted(pending)],
            "stuck": [session.isoformat() for session in stuck],
            "fill_error": fill_error,
        }

    def _mark_unconfirmed(self, error: BaseException | None, code_check: str) -> None:
        """Mark the causes only a run under a plan has: first the code it loaded,
        then its daily rows, then, for a forward run with no gap in them, its fill
        check (`_check_forward`). The run's first cause still wins."""
        if code_check != "passed":
            self._mark_late(
                error,
                "CodeNotLocked",
                f"the code this run loaded is not shown to be the locked code, so "
                f"{constants.DAILY_NAME} was not uploaded ({code_check})",
            )
        confirmation = self._confirmation
        assert confirmation is not None
        gap = self._daily_gap()
        if gap is not None:
            self._mark_late(error, *gap)
        elif confirmation.forward is not None:
            self._check_forward(error, confirmation.plan, confirmation.forward)

    def _files_to_store(
        self,
        known: Mapping[str, str],
        error: BaseException | None,
        *,
        with_daily: bool,
    ) -> list[tuple[str, bytes, str]]:
        """The files finish uploads, in order: `daily.parquet`, then the attachments.

        A file that must not go is left out and the run marked (see `_daily_file`),
        or an attachment whose name, or text, holds a secret value known by now
        (one that entered the environment after the file was attached). A name
        becomes part of the R2 key, so every name is checked, text or not.
        `with_daily` is False for a run under a plan that failed its code check.
        """
        daily = self._daily_file(known, error) if with_daily else None
        files = [] if daily is None else [daily]
        for name, item in self._attachments.items():
            found = redact.find_secret(name, known)
            if found is not None:
                self._mark_late(
                    error,
                    "SecretInAttachment",
                    "an attachment was left out of the ledger: its name holds the "
                    f"value of {found}",
                )
                continue
            found = (
                redact.find_secret(item.body.decode("utf-8", errors="replace"), known)
                if item.text
                else None
            )
            if found is not None:
                self._mark_late(
                    error,
                    "SecretInAttachment",
                    f"{name} was left out of the ledger: it holds the value of {found}",
                )
                continue
            files.append((name, item.body, _TEXT_TYPE if item.text else _BINARY_TYPE))
        return files

    def _upload(
        self,
        ledger_store: store.LedgerStore,
        files: list[tuple[str, bytes, str]],
        error: BaseException | None,
    ) -> tuple[list[JsonValue], Exception | None]:
        """Put each file once, in order, and list the ones that landed.

        The first failure stops the uploads and marks the run, so `finish.json`
        still gets written, listing only what is in R2.
        """
        landed: list[JsonValue] = []
        for name, body, content_type in files:
            try:
                ledger_store.put_new(
                    f"{self._key_prefix}files/{name}", body, content_type=content_type
                )
            except Exception as failure:
                self._mark_late(error, type(failure).__name__, str(failure))
                return landed, failure
            landed.append(
                {
                    "name": name,
                    "size": len(body),
                    "sha256": hashlib.sha256(body).hexdigest(),
                }
            )
        return landed, None

    def _finish(self, error: BaseException | None) -> None:
        """Finish a run whose body ended with `error` (None: it returned).

        Every run under a plan checks its code here, however its body ended,
        because a study may import modules after the start.
        """
        if self._confirmation is None:
            self._write_finish(error, None)
            return
        code_check, stopped = _code_check(self._confirmation.locked_sha, self._secrets)
        try:
            self._write_finish(error, code_check)
        finally:
            # A Ctrl+C during the code check or the fill check still stops the
            # process.
            interrupt = stopped or self._interrupt
            if interrupt is not None:
                raise interrupt

    def _write_finish(
        self, error: BaseException | None, code_check: str | None
    ) -> None:
        """Upload the run's files, then write finish.json. `code_check` is None
        for a run under no plan.

        A file that fails to upload stops the uploads and ends the run `error`;
        finish.json is still written and lists the files that landed. A finish.json
        write that fails leaves the run `running`, then `abandoned`. Each problem
        is raised if the body returned or ended in a clean `sys.exit(0)` (the
        first one, with notes for the others), and is a note on the body's
        exception if the body raised, with a second note carrying the reason when
        the helper itself refused (see `_report`). An `OSError`
        from the finished line, printed after the record is complete, is one more
        such problem.

        The finish scans the environment again, whatever it did at the last
        variant: a secret that arrived or left during the run is redacted too.
        """
        ledger_store = self._store
        assert ledger_store is not None  # a child ends in `_finish_child`
        upload_failure: Exception | None = None
        try:
            self._learn_secrets(force=True)
            known = self._secrets
            if code_check is not None:
                self._mark_unconfirmed(error, code_check)
            files = self._files_to_store(
                known, error, with_daily=code_check in (None, "passed")
            )
            landed, upload_failure = self._upload(ledger_store, files, error)
            status, cause = self._outcome(error)
            if status == "ok" and self._incomplete:
                status = "incomplete"
            record: dict[str, JsonValue] = {
                "schema": constants.SCHEMA_VERSION,
                "run_id": self.run_id,
                "study": self.study,
                "status": status,
                "error": None
                if cause is None
                else {
                    "type": cause[0],
                    # Redacted before it is cut, so a cut cannot leave half a secret.
                    "message": str(redact.redact(cause[1], known))[:_MESSAGE_LIMIT],
                },
                "metrics": self._metrics,
                "variants": [
                    {"name": name, "params": params}
                    for name, params in self._variants.items()
                ],
                "observed_window": self._observed_window(),
                "modules": cast(JsonValue, _repo_modules()),
                "attachments": landed,
                "client_time_utc": utc_text(_now()),
            }
            if code_check is not None:
                # Redacted before it is cut, as the message is.
                record["code_check"] = str(redact.redact(code_check, known))[
                    :_MESSAGE_LIMIT
                ]
            if self._forward_block is not None:
                record["forward"] = self._forward_block
            put_record(ledger_store, f"{self._key_prefix}finish.json", record, known)
        except Exception as failure:
            problems: list[tuple[str, Exception]] = [
                (
                    "research-ledger: finish.json was not written "
                    f"({type(failure).__name__}); the run will show as abandoned",
                    failure,
                )
            ]
            if upload_failure is not None:
                problems.append((_not_stored_note(upload_failure), upload_failure))
            _report(error, problems)
            return
        problems = []
        if upload_failure is not None:
            problems.append((_not_stored_note(upload_failure), upload_failure))
        try:
            _say(f"run {self.run_id} finished ({status})")
        except OSError as failure:
            # The record is complete; the study's own error is the one that matters.
            problems.append(
                (_FINISHED_LINE_NOTE.format(name=type(failure).__name__), failure)
            )
        _report(error, problems)

    def _finish_child(
        self, summary_path: str | None, error: BaseException | None
    ) -> None:
        """Write the child's summary where the parent said, whatever the status.

        A write that fails is raised if the body returned, and a note on the
        body's exception if it raised.
        """
        if summary_path is None:
            return
        try:
            self._write_summary(Path(summary_path), error)
        except Exception as failure:
            _report(
                error,
                [
                    (
                        "research-ledger: the child summary could not be written "
                        f"({type(failure).__name__}); the parent will not see this "
                        "run's variants",
                        failure,
                    )
                ],
            )

    def _write_summary(self, path: Path, error: BaseException | None) -> None:
        """Write `{schema, parent_id, observed_window, all_history, variants,
        metrics, error}` as canonical JSON, through a temp file in the target's
        folder and a rename, so the parent never reads half a file. `error` is the
        run's own cause as `_outcome` gives it for the body's `error`: a marked
        failure first, else the body's exception, else null. A write that fails
        removes its temp file.

        The summary is a file on disk that another process reads, and its metrics
        and error hold what the child's study and its libraries printed, so it is
        redacted like a record, with the secrets the child's environment holds
        now (`_clean_body`)."""
        self._learn_secrets(force=True)
        cause = self._outcome(error)[1]
        summary: dict[str, JsonValue] = {
            "schema": constants.SCHEMA_VERSION,
            "parent_id": self.run_id,  # a child's run id is its parent's
            "observed_window": self._bounds(),
            "all_history": self._all_history,
            "variants": [
                {"name": name, "params": params}
                for name, params in self._variants.items()
            ],
            "metrics": self._metrics,
            "error": None if cause is None else {"type": cause[0], "message": cause[1]},
        }
        body = _clean_body(summary, path.name, self._secrets)
        temp = path.with_name(f"{path.name}.{secrets.token_hex(4)}.tmp")
        try:
            temp.write_bytes(body)
            os.replace(temp, path)
        except BaseException:
            with suppress(OSError):  # the failure that matters is the one raised
                temp.unlink(missing_ok=True)
            raise

    def _bounds(self) -> dict[str, JsonValue] | None:
        """The earliest and latest date observed, whatever `observe_all_history` said."""
        if self._first is None or self._last is None:
            return None
        return {"start": self._first.isoformat(), "end": self._last.isoformat()}

    def _observed_window(self) -> dict[str, JsonValue] | None:
        return None if self._all_history else self._bounds()


def current_mode() -> Mode | None:
    """The mode of the run this process is in, or None outside one."""
    return None if _active is None else _active.mode


def _checked_slug(study: Any) -> str:
    if not isinstance(study, str) or not constants.STUDY_SLUG_RE.fullmatch(study):
        raise LedgerError(
            f"study slug {str(study)[:60]!r} must match {constants.STUDY_SLUG_RE.pattern}"
        )
    return study


def mint_run_id(moment: datetime) -> str:
    """A run id: `moment` (UTC) to the millisecond, then four random bytes.

    A note's file name has the same shape.
    """
    return f"{moment:%Y%m%dT%H%M%S}{moment.microsecond // 1000:03d}Z-{secrets.token_hex(4)}"


def _refuse_nested() -> None:
    if _active is not None:
        raise LedgerError(f"a run is already active: {_active.run_id}")


@contextmanager
def _recorded_run(
    slug: str,
    mode: Mode,
    argv: list[str],
    recorded_params: dict[str, JsonValue],
    window: tuple[date | None, date | None],
    seeds: list[int] | None,
    attach_root: Path | None,
    child_environ: Mapping[str, str] | None = None,
    plan_id: str | None = None,
) -> Iterator[Run]:
    """The recorded half of `research_run` and `scheduled_run`, once the input is
    checked: open the store, check the lock, put `start.json`, run the body, put
    `finish.json`. `child_environ` is the environment of the child process that
    this run records: its secrets are known to the run, with this process's own
    winning where both name a value. With `plan_id` the run is under a plan,
    `confirmatory` or `forward` as `mode` says: the plan's checks come first
    (`_confirm`), and a failed lock check refuses it."""
    global _active
    environ = dict(os.environ)  # what `known` was read from, for `_learn_secrets`
    known = redact.secret_values()
    if child_environ is not None:
        known = {**redact.environ_secret_values(child_environ), **known}
    ledger_store = store.open_store()
    confirmation = (
        None
        if plan_id is None
        else _confirm(
            ledger_store,
            mode,
            slug,
            plan_id,
            window=window,
            params=recorded_params,
            seeds=seeds,
            known=known,
        )
    )
    lock_verified = store.check_lock(ledger_store)
    if not lock_verified:
        if confirmation is not None:
            raise _refusal(
                mode,
                "the lock check failed: ledger objects can be overwritten "
                "(run verify-lock)",
            )
        _say(
            "WARNING the lock check failed: ledger objects can be overwritten "
            "(run verify-lock)"
        )

    moment = _now()
    run = Run(
        run_id=mint_run_id(moment),
        study=slug,
        mode=mode,
        window=window,
        ledger_store=ledger_store,
        known_secrets=known,
        environ=environ,
        attach_root=attach_root,
        confirmation=confirmation,
    )
    start: dict[str, JsonValue] = {
        "schema": constants.SCHEMA_VERSION,
        "run_id": run.run_id,
        "study": slug,
        "mode": run.mode,
        "argv": cast(JsonValue, argv),
        "params": recorded_params,
        "declared_window": {
            "start": None if window[0] is None else window[0].isoformat(),
            "end": None if window[1] is None else window[1].isoformat(),
        },
        "seeds": cast(JsonValue, seeds),
        "git": _git_state() if confirmation is None else confirmation.git,
        "python": platform.python_version(),
        "hostname": socket.gethostname(),
        "claudecode": os.environ.get("CLAUDECODE"),
        "railway_deployment_id": os.environ.get("RAILWAY_DEPLOYMENT_ID"),
        "lock_verified": lock_verified,
        "client_time_utc": utc_text(moment),
    }
    if confirmation is not None:
        start["plan_id"] = plan_id
        start["plan_sha256"] = confirmation.plan_sha256
        found = confirmation.forward
        if found is not None:
            start["forward"] = {
                "locked_at_utc": utc_text(found.locked_at),
                "counted_run_id": found.counted_run_id,
                "candidates": cast(JsonValue, list(found.candidates)),
                "pending_at_start": [
                    session.isoformat() for session in found.pending_at_start
                ],
            }
    put_record(ledger_store, f"{run._key_prefix}start.json", start, known)

    _active = run
    try:
        try:
            _say(f"run {run.run_id} started ({slug}, {run.mode})")
            yield run
        except BaseException as error:
            run._finish(error)
            raise
        else:
            run._finish(None)
    finally:
        _active = None


@contextmanager
def _child_run(
    slug: str, window: tuple[date | None, date | None], parent_id: str
) -> Iterator[Run]:
    """The run of a nightly child process: it records nothing in R2.

    The parent's run id names it. It validates what the study tells it as a
    recorded run does (it learns the secrets, for `variant`), says on stderr that
    the parent records it, and at exit writes its summary where
    `CHILD_SUMMARY_ENV` says, if it names a path.
    """
    global _active
    if not constants.RUN_ID_RE.fullmatch(parent_id):
        raise LedgerError(f"{constants.PARENT_RUN_ENV} does not hold a run id")
    summary_path = os.environ.get(constants.CHILD_SUMMARY_ENV) or None
    environ = dict(os.environ)
    run = Run(
        run_id=parent_id,
        study=slug,
        mode="scheduled",
        window=window,
        ledger_store=None,
        known_secrets=redact.secret_values(),
        environ=environ,
    )
    _active = run
    try:
        try:
            _say(f"child of run {parent_id} ({slug}), recorded by the parent")
            yield run
        except BaseException as error:
            run._finish_child(summary_path, error)
            raise
        else:
            run._finish_child(summary_path, None)
    finally:
        _active = None


@contextmanager
def research_run(
    study: str,
    *,
    params: Mapping[str, Any],
    declared_window: tuple[DateLike | None, DateLike | None],
    seed: int | Sequence[int] | None,
    plan: str | None = None,
    forward: bool = False,
) -> Iterator[Run]:
    """Record a study run: `start.json` before the body, `finish.json` after it.

    With `plan`, a plan id of this study, the run is confirmatory: before anything
    is written the locked plan must verify, the checkout must be its locked commit,
    clean, and the window, params and seed must be the plan's (`_confirm`).

    With `forward=True` as well it is a forward run, and `plan` is required. It
    passes the same checks, except that its window starts at the plan's tune start
    and ends on a day whose 16:00 New York close has passed, and the plan needs a
    counted confirmatory run, from which its candidates are picked
    (`_forward_start`). It records each candidate and rival with the params that
    run recorded (`Run.forward_variants`). At its finish they need a daily row for
    every eligible session (else `error`), and it ends `incomplete`, which never
    counts, while its sets or their fills are not all in (`_check_forward`).

    1. Validate the slug and check it is in `registry.STUDIES`, then validate the
       window and the params and read the seed; any failure raises here, before
       anything is read or written. An unregistered study is refused before the
       environment is read, so child mode answers it too.
    2. Read the secret values, open the store, check the bucket's lock.
    3. Mint the run id and put `start.json`.
    4. Run the body, after the started line. A failure of the print is the run's
       error: `finish.json` records it and the body never starts.

    Any failure before the put raises before the body runs. A lock check that
    answers "can be overwritten" does not stop the run: `start.json` records
    `lock_verified: false` and a warning goes to stderr. When the body ends, in
    whatever way, the run's files are uploaded and `finish.json` is written, and
    then the body's exception, if any, is raised again. If that write fails the
    body's exception still propagates, with a note; a clean body, a
    `sys.exit(0)` included, raises the failure instead.

    A run under a plan differs in two places: a failed lock check refuses it, and
    when its code check does not pass at the finish, `daily.parquet` is not
    uploaded.

    Inside the nightly parent's child process (`PARENT_RUN_ENV` holds the
    parent's run id) nothing is recorded: see `_child_run`. Only the nightly
    parent sets that variable.
    """
    _refuse_nested()
    slug = _checked_slug(study)
    registry.require_registered(slug)  # before any env read: child mode included
    window = _parse_window(declared_window)
    recorded_params = _normalise_mapping(params, "params")
    seeds = _seeds(seed)
    if plan is not None and not (
        isinstance(plan, str) and constants.PLAN_ID_RE.fullmatch(plan)
    ):
        raise LedgerError(
            f"plan id {str(plan)[:60]!r} must match {constants.PLAN_ID_RE.pattern}"
        )
    if forward and plan is None:
        raise LedgerError("forward=True needs plan=: only a locked plan runs forward")
    parent_id = os.environ.get(constants.PARENT_RUN_ENV)
    if parent_id is not None:
        if plan is not None:
            raise LedgerError(
                "a nightly child runs no plan: the nightly parent never runs one"
            )
        with _child_run(slug, window, parent_id) as run:
            yield run
        return
    mode: Mode = "exploratory"
    if plan is not None:
        mode = "forward" if forward else "confirmatory"
    arguments = [str(argument) for argument in sys.argv]
    with _recorded_run(
        slug, mode, arguments, recorded_params, window, seeds, None, plan_id=plan
    ) as run:
        yield run


def _argv_texts(argv: Any) -> list[str]:
    if isinstance(argv, (str, bytes)) or not isinstance(argv, Sequence):
        raise TypeError(
            f"argv must be a list of arguments, not a {type(argv).__name__}"
        )
    return [str(argument) for argument in argv]


@contextmanager
def scheduled_run(
    study: str,
    *,
    argv: Sequence[str],
    params: Mapping[str, Any],
    attach_root: Path,
    child_environ: Mapping[str, str],
) -> Iterator[Run]:
    """Record a nightly step the parent runs as a child process, in mode `scheduled`.

    `argv` is the child's command line, recorded as given. No window is declared
    and there are no seeds, so both record null; the parent adopts what the child
    observed with `Run.adopt_child_summary`. Attachments must lie under
    `attach_root`, resolved once here. `child_environ` is the environment the
    parent gives the child: the secrets it holds that the parent's own does not
    (a direct database URL beside the parent's pooled one) are redacted from the
    record and refused in an attachment, as the parent's are, and the parent's
    `os.environ` is not changed. It has no default: a caller that forgot it would
    lose that redaction without a sign (pass `{}` for a child with no variables of
    its own). Everything else is as in `research_run`.
    """
    _refuse_nested()
    slug = _checked_slug(study)
    registry.require_registered(slug)
    recorded_params = _normalise_mapping(params, "params")
    arguments = _argv_texts(argv)
    root = Path(attach_root).resolve()
    with _recorded_run(
        slug,
        "scheduled",
        arguments,
        recorded_params,
        (None, None),
        None,
        root,
        child_environ,
    ) as run:
        yield run
