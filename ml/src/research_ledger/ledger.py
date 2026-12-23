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

Records use the checkout this package sits in (`constants.REPO_ROOT`), never the
current folder. The package looks `REPO_ROOT`, `store.open_store`,
`store.check_lock` and `redact.secret_values` up through their modules at call
time, so a test can replace each one by module path.

pandas, polars and numpy are never imported here. A value of one of their types can
only reach this module if the caller already imported it, so the code asks
`sys.modules` for each and recognises their values only when it is there.
"""

from __future__ import annotations

import functools
import hashlib
import json
import math
import numbers
import os
import platform
import secrets
import socket
import subprocess
import sys
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import UTC, date, datetime
from pathlib import Path, PurePath
from typing import Any, Literal
from zoneinfo import ZoneInfo

from . import constants, redact, store
from .redact import JsonValue
from .store import LedgerError

Mode = Literal["exploratory", "scheduled"]
DateLike = date | datetime | str

_MESSAGE_LIMIT = 2000  # characters of an error message kept in finish.json
_GIT_TIMEOUT_SECONDS = 10
_UNKNOWN = "unknown"
_EXCLUDED_MODULE_FOLDERS = frozenset({".venv", "site-packages"})

# The run this process is in, if any. One slot, set once a start record is
# written and cleared by a `finally`: nothing else lives between runs.
_active: Run | None = None


class LedgerWindowError(LedgerError):
    """A study read a date outside the window it declared."""


# ── dates ───────────────────────────────────────────────────────────────────


def _new_york() -> ZoneInfo:
    # Built on use, not at import: ZoneInfo reads its zone file when it is made,
    # and importing the package reads no file. ZoneInfo caches by name itself.
    return ZoneInfo("America/New_York")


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


def _session_date(value: Any) -> date | None:
    """The session date of one value: its America/New_York date when it carries a
    time zone, its own date when it does not, and None for a null.

    A string is read as ISO 8601. Anything that is not a date raises `TypeError`
    (`ValueError` for a string that is not ISO, and for a `numpy.datetime64`
    outside the years 1 to 9999 or with a unit multiplier): a number is never
    taken for an epoch time.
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
            raise ValueError(f"{value[:40]!r} is not an ISO date") from None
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


def _observed_bounds(values: Any) -> tuple[date, date] | None:
    """The earliest and latest session date in `values`; None when it holds none."""
    days = [
        day
        for candidate in _date_candidates(values)
        if (day := _session_date(candidate)) is not None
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


def _normalise(value: Any, where: str) -> JsonValue:
    """`value` as plain JSON values: str, int, float, bool, None, list, dict.

    A numpy scalar becomes its `.item()`, a non-finite float becomes None, a date
    or datetime becomes its ISO string, a Path its posix string, a tuple a list.
    A dict key must be text or a whole number (a number becomes its text), and two
    keys that end as the same text are refused. Anything else raises `TypeError`
    naming the place (`where`) and the type, never the value.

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
        for key, entry in value.items():
            text = _normalise_key(key, where)
            if text in entries:
                raise TypeError(f"{where} has two keys that are the same text")
            entries[text] = _normalise(entry, f"{where}[{key!r}]")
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


def _split_status(output: str) -> tuple[list[str], list[str]]:
    """Paths from `git status --porcelain=v1 -z`: (modified, untracked).

    Each entry is `XY path`; `??` marks an untracked file and every other entry a
    change to a tracked one. A rename or copy is followed by one more field, the
    path it came from, which is also a tracked path that changed.
    """
    modified: list[str] = []
    untracked: list[str] = []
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


def _repo_modules() -> dict[str, str]:
    """Every repo file loaded as a module, by repo-relative path, with its git blob sha1.

    A file under `REPO_ROOT` and not under a `.venv` or `site-packages` folder
    counts. The hash is of the bytes on disk, as `git hash-object --no-filters`
    gives: for review only, no rule compares it.
    """
    root = constants.REPO_ROOT.resolve()
    found: dict[str, str] = {}
    for module in list(sys.modules.values()):
        try:
            file = module.__file__
        except Exception:  # a lazy module can raise on any attribute
            continue
        if not isinstance(file, str):
            continue
        try:
            path = Path(file).resolve(strict=True)
            relative = path.relative_to(root)
            if _EXCLUDED_MODULE_FOLDERS & set(relative.parts):
                continue
            data = path.read_bytes()
        except (OSError, ValueError):
            continue
        blob = hashlib.sha1(b"blob %d\0" % len(data) + data, usedforsecurity=False)
        found[relative.as_posix()] = blob.hexdigest()
    return dict(sorted(found.items()))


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


def put_record(
    ledger_store: store.LedgerStore,
    key: str,
    record: Mapping[str, JsonValue],
    known_secrets: Mapping[str, str],
) -> Literal["written", "already"]:
    """Write one record, once, as canonical JSON that holds no secret.

    The one place a record is written, so every record passes the same two
    steps. `record` is plain JSON values already (`_normalise`). First every
    secret value in it is replaced (`redact.redact`). Then the bytes are read back
    and every dict key, every string and `str()` of every number, and the object
    key itself, is checked once more: redaction leaves a number alone, and a
    record is permanent. A value that is still there raises `LedgerError` naming
    the variable, never the value.
    """
    body = _canonical_json(redact.redact(dict(record), known_secrets))
    # One scan of everything: a NUL cannot be inside an environment value, so no
    # secret can match across two of the joined strings.
    everything = "\0".join((key, *_strings_of(json.loads(body))))
    found = redact.find_secret(everything, known_secrets)
    if found is not None:
        raise LedgerError(
            f"{key.rsplit('/', 1)[-1]} holds the value of {found}; refusing to write it"
        )
    return ledger_store.put_new(key, body, content_type="application/json")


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


def _utc_text(moment: datetime) -> str:
    return f"{moment:%Y-%m-%dT%H:%M:%S}.{moment.microsecond // 1000:03d}Z"


class Run:
    """The run a `research_run` block yields: what a study tells the ledger.

    Built by `research_run` only. A method that raises on bad input also marks the
    run failed, so catching the exception does not hide it from the record.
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
        ledger_store: store.LedgerStore,
        known_secrets: Mapping[str, str],
        environ: Mapping[str, str],
    ) -> None:
        self.run_id = run_id
        self.study = study
        self.mode = mode
        self._window = window
        self._store = ledger_store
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
        bounds = _observed_bounds(values)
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
            self._variants[name] = recorded
        elif known != recorded:
            raise LedgerError(f"variant {name!r} is already recorded with other params")

    @_fails_the_run
    def metrics(self, values: Mapping[str, Any]) -> None:
        """Merge headline numbers into the run's metrics, for display only.

        Normalised at the call: numpy scalars by `.item()`, non-finite floats to
        None, dates to ISO strings, a Path to its posix text. Anything else raises
        `TypeError`, and the call changes nothing.
        """
        self._metrics.update(_normalise_mapping(values, "metrics"))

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
            if error.code is None or error.code == 0:
                return "ok", None
            return "error", ("SystemExit", str(error.code))
        if isinstance(error, KeyboardInterrupt):
            return "interrupted", ("KeyboardInterrupt", str(error))
        return "error", (type(error).__name__, str(error))

    def _finish(self, error: BaseException | None) -> None:
        """Write finish.json for a body that ended with `error` (None: it returned).

        A write that fails leaves the run `running`, then `abandoned`. If the body
        raised, its exception stays the one that propagates, with a note (and a
        second note with the reason, when the helper itself refused); if not, the
        failure is raised. The same holds for an `OSError` from the finished line,
        printed after the record is complete: it becomes a note on the body's
        exception, and a clean body raises it.

        The finish scans the environment again, whatever it did at the last
        variant: a secret that arrived or left during the run is redacted too.
        """
        try:
            self._learn_secrets(force=True)
            known = self._secrets
            status, cause = self._outcome(error)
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
                "modules": _repo_modules(),
                "attachments": [],
                "client_time_utc": _utc_text(datetime.now(UTC)),
            }
            put_record(self._store, f"{self._key_prefix}finish.json", record, known)
        except Exception as failure:
            if error is None:
                raise
            error.add_note(
                "research-ledger: finish.json was not written "
                f"({type(failure).__name__}); the run will show as abandoned"
            )
            if isinstance(failure, LedgerError):  # its text names no secret value
                error.add_note(str(failure))
            return
        try:
            _say(f"run {self.run_id} finished ({status})")
        except OSError as failure:
            # The record is complete; the study's own error is the one that matters.
            if error is None:
                raise
            error.add_note(
                "research-ledger: the finished line could not be printed "
                f"({type(failure).__name__})"
            )

    def _observed_window(self) -> dict[str, JsonValue] | None:
        if self._all_history or self._first is None or self._last is None:
            return None
        return {"start": self._first.isoformat(), "end": self._last.isoformat()}


def current_mode() -> Mode | None:
    """The mode of the run this process is in, or None outside one."""
    return None if _active is None else _active.mode


def _checked_slug(study: Any) -> str:
    if not isinstance(study, str) or not constants.STUDY_SLUG_RE.fullmatch(study):
        raise LedgerError(
            f"study slug {str(study)[:60]!r} must match {constants.STUDY_SLUG_RE.pattern}"
        )
    return study


def _mint_run_id(moment: datetime) -> str:
    return f"{moment:%Y%m%dT%H%M%S}{moment.microsecond // 1000:03d}Z-{secrets.token_hex(4)}"


@contextmanager
def research_run(
    study: str,
    *,
    params: Mapping[str, Any],
    declared_window: tuple[DateLike | None, DateLike | None],
    seed: int | Sequence[int] | None,
) -> Iterator[Run]:
    """Record a study run: `start.json` before the body, `finish.json` after it.

    1. Validate the slug, the window and the params, and read the seed; any
       failure raises here, before anything is read or written.
    2. Read the secret values, open the store, check the bucket's lock.
    3. Mint the run id and put `start.json`.
    4. Run the body, after the started line. A failure of the print is the run's
       error: `finish.json` records it and the body never starts.

    Any failure before the put raises before the body runs. A lock check that
    answers "can be overwritten" does not stop the run: `start.json` records
    `lock_verified: false` and a warning goes to stderr. When the body ends, in
    whatever way, `finish.json` is written and then the body's exception, if
    any, is raised again. If that write fails the body's exception still
    propagates, with a note; a clean body raises the failure instead.
    """
    global _active
    if _active is not None:
        raise LedgerError(f"a run is already active: {_active.run_id}")
    slug = _checked_slug(study)
    window = _parse_window(declared_window)
    recorded_params = _normalise_mapping(params, "params")
    seeds = _seeds(seed)

    environ = dict(os.environ)  # what `known` was read from, for `_learn_secrets`
    known = redact.secret_values()
    ledger_store = store.open_store()
    lock_verified = store.check_lock(ledger_store)
    if not lock_verified:
        _say(
            "WARNING the lock check failed: ledger objects can be overwritten "
            "(run verify-lock)"
        )

    moment = datetime.now(UTC)
    run = Run(
        run_id=_mint_run_id(moment),
        study=slug,
        mode="exploratory",
        window=window,
        ledger_store=ledger_store,
        known_secrets=known,
        environ=environ,
    )
    start: dict[str, JsonValue] = {
        "schema": constants.SCHEMA_VERSION,
        "run_id": run.run_id,
        "study": slug,
        "mode": run.mode,
        "argv": [str(argument) for argument in sys.argv],
        "params": recorded_params,
        "declared_window": {
            "start": None if window[0] is None else window[0].isoformat(),
            "end": None if window[1] is None else window[1].isoformat(),
        },
        "seeds": seeds,
        "git": _git_state(),
        "python": platform.python_version(),
        "hostname": socket.gethostname(),
        "claudecode": os.environ.get("CLAUDECODE"),
        "railway_deployment_id": os.environ.get("RAILWAY_DEPLOYMENT_ID"),
        "lock_verified": lock_verified,
        "client_time_utc": _utc_text(moment),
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
