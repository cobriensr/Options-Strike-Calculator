"""Phase 1 of the credit-spread backtest: one SPXW parquet per tape day.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Phase 1: extract SPXW from the tape").

For each UW Full Tape day in R2 this reads only the 15 columns the study uses,
for `underlying_symbol = 'SPXW'`, and writes `<data-dir>/spxw/YYYY-MM-DD.parquet`.
Phases 2 and 3 read those files. A file in `spxw/` always means the day passed
its time-zone check.

Run from `ml/` (the real run needs the main checkout's `.env`):

    .venv/Scripts/python -m src.spread_regime.extract
    .venv/Scripts/python -m src.spread_regime.extract --start 2026-06-08 --end 2026-06-12

Extract schema (one row per SPXW trade, every expiry, sorted by `executed_at`):

    executed_at          datetime64[us, UTC]   the tape's clock, UTC in every layout
    underlying_symbol    str                   always 'SPXW'
    expiry               datetime64[us]        a date, at 00:00
    strike, price, size, nbbo_bid, nbbo_ask, delta, gamma, implied_volatility,
    open_interest, underlying_price            float64, NaN where the tape has none
    option_type          str
    canceled             bool                  canceled prints are KEPT, flagged
    ct_ts                datetime64[us]        executed_at as tz-naive Chicago wall clock
    is_0dte              bool                  expiry equals the CT trade date

Rows run 08:30:00 to 15:05:00 CT inclusive. The study's readings drop canceled
prints when they read; this file keeps them.

Time-zone check, on the converted times before the time filter. A day that fails
is flagged `malformed` in the manifest, gets no extract and is never reinterpreted:
  - its first non-canceled SPXW trade must fall in the 08:30-08:35 CT minutes;
  - its last busy minute must fall in the 14:55-15:01 CT minutes (close - 5 min
    to close + 1 min on an early-close day). A busy minute is a CT wall-clock
    minute holding at least BUSY_MINUTE_MIN_TRADES (100) non-canceled SPXW 0DTE
    trades; the last busy minute is the latest one. A day with no busy minute
    fails.
The bounds are whole minutes, end minute included: a first trade at 08:35:59
passes and 08:36:00 fails; a last busy minute of 15:01 passes and 15:02 fails (on
an early close at 12:00 the window is 11:55-12:01). The last busy minute, not the
last trade, decides the close: the first full run flagged 12 good days on the
last trade, each with busy close minutes and then a few stray prints a minute long
after the close. A 5-hour shift moves the busy minutes too, so it still fails. A
failure's reason names the last busy minute and the window, and gives the last
0DTE trade time, labelled as such.

Running it:
  - One day at a time, in one process, on `fulltape_connection(threads=4,
    memory_limit='6GiB')`. A day takes a few seconds to a minute. A failed R2
    read is tried once more after a short pause; a second failure aborts the run
    with the same error, and the days already written stay.
  - Files land through a temp file and a rename, so a killed run leaves no
    truncated extract. `manifest.csv` records each day's R2 ETag, size and row
    counts. A re-run skips a day whose ETag matches and whose file exists (or
    that is recorded malformed), and re-extracts a day whose ETag moved (nightly
    re-lands any of the newest five days whose UW copy changed). To redo a day
    by hand, delete its row from manifest.csv: that works for a malformed day,
    which has no file to delete.
  - The trading-hours guard checks the clock before each day it has to extract
    (Mon-Fri, 08:00 up to 15:30 CT) and stops cleanly instead of starting the
    next one. `--force` turns the guard off; it does not re-extract anything.

Exit codes: 0 every day in range is extracted, skipped as unchanged or flagged
malformed; 1 an error, or no tape day in range; 2 a bad argument; 3 stopped by
the trading-hours guard with days left (re-run later, it resumes).

R2 credentials come from `load_env()` (os.environ plus the repo-root `.env`) and
are copied into os.environ for `utils.r2`. They are never printed.
"""

from __future__ import annotations

import argparse
import csv
import os
import re
import sys
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from time import monotonic, sleep
from zoneinfo import ZoneInfo

import boto3
import pandas as pd
from botocore.client import Config

from src.utils import load_env, r2

REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DATA_DIR = REPO_ROOT / "ml" / "data" / "spread_regime"

# The study window: 237 tape days, 2026-01-02 to 2026-12-10.
STUDY_START = "2026-01-02"
STUDY_END = "2026-12-10"

# Landed-day keys are `<r2.KEY_PREFIX>YYYY-MM-DD-fulltape.parquet`, the same shape
# `r2.r2_url` reads, so the listing and the read cannot drift apart.
_LANDED_KEY = re.compile(
    re.escape(r2.KEY_PREFIX) + r"(\d{4}-\d{2}-\d{2})-fulltape\.parquet"
)
R2_ENV_NAMES = (
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_ENDPOINT_URL",
    "R2_BUCKET_FULLTAPE",
)

# The owner's CPU rule: one day at a time, on a fixed share of the machine.
THREADS = 4
MEMORY_LIMIT = "6GiB"
# One transient R2 read error must not end a run of over an hour: a failed read
# is tried once more after this pause (seconds).
READ_RETRY_PAUSE_SECS = 5

CHICAGO = ZoneInfo("America/Chicago")

TAPE_COLUMNS = (
    "executed_at",
    "underlying_symbol",
    "expiry",
    "strike",
    "option_type",
    "price",
    "size",
    "nbbo_bid",
    "nbbo_ask",
    "delta",
    "gamma",
    "implied_volatility",
    "open_interest",
    "underlying_price",
    "canceled",
)
NUMERIC_COLUMNS = (
    "strike",
    "price",
    "size",
    "nbbo_bid",
    "nbbo_ask",
    "delta",
    "gamma",
    "implied_volatility",
    "open_interest",
    "underlying_price",
)
# Rows tied on `executed_at` are ordered by these, so a re-extract of the same
# tape is byte-for-byte the same file.
_SORT_KEYS = ("executed_at", "expiry", "strike", "option_type", "price", "size")

# Kept rows, CT wall clock, both ends included.
SESSION_START = time(8, 30)
SESSION_END = time(15, 5)

# Time-zone check windows, CT, whole minutes with the end minute included.
FIRST_TRADE_WINDOW = (time(8, 30), time(8, 35))
FULL_DAY_CLOSE_CT = time(15, 0)
# A CT minute is busy when it holds at least this many non-canceled SPXW 0DTE
# trades. The close is judged by the day's last busy minute, not its last trade:
# a few stray 0DTE prints a minute arrive long after the close, while a real
# clock shift moves the busy minutes too.
BUSY_MINUTE_MIN_TRADES = 100
# NYSE early-close days in the study window, as the CT close. A copy of
# EARLY_CLOSE_DATES in src/data/marketHours.ts (its value is the ET close hour,
# 13 here, so 12 CT). test_early_close_map_matches_the_app_calendar fails when
# the two differ. uw-stream/ keeps its own copy; this one does not import it.
EARLY_CLOSE_CT: dict[str, time] = {
    "2026-11-27": time(12, 0),  # Black Friday
    "2026-12-24": time(12, 0),  # Christmas Eve
}

# The trading-hours guard: Mon-Fri, from GUARD_START up to GUARD_END, CT.
GUARD_START = time(8, 0)
GUARD_END = time(15, 30)

EXIT_ERROR = 1
EXIT_TRADING_HOURS = 3

MANIFEST_COLUMNS = (
    "date",
    "etag",
    "size_bytes",
    "rows_read",
    "rows",
    "rows_0dte",
    "status",
    "reason",
)
STATUS_OK = "ok"
STATUS_MALFORMED = "malformed"

_SELECT_SPXW = (
    f"SELECT {', '.join(TAPE_COLUMNS)} FROM read_parquet(?) "
    "WHERE underlying_symbol = 'SPXW'"
)


@dataclass(frozen=True)
class TapeObject:
    """One landed tape day in R2, as the listing reports it."""

    date: str
    key: str
    etag: str
    size: int


@dataclass(frozen=True)
class DayResult:
    status: str
    reason: str
    rows_read: int
    rows: int
    rows_0dte: int
    secs: float


# ── Credentials and listing ─────────────────────────────────────────────────


def load_r2_env() -> None:
    """Copy the four R2 settings from `load_env()` into os.environ.

    `utils.r2` reads os.environ only, and `load_env()` is what merges the
    repo-root `.env` over it. Names a missing value, never prints one.
    """
    env = load_env()
    missing = [name for name in R2_ENV_NAMES if not env.get(name, "").strip()]
    if missing:
        raise RuntimeError(
            f"Missing R2 settings: {', '.join(missing)}. "
            "Set them in the repo-root .env or the environment."
        )
    for name in R2_ENV_NAMES:
        os.environ[name] = env[name].strip()


def list_tape_days(start: str, end: str) -> list[TapeObject]:
    """Landed tape days in R2 between two ISO dates, both included, oldest first.

    Only `fulltape/YYYY-MM-DD-fulltape.parquet` keys count: the `_superseded/`
    and `_unavailable/` folders under the prefix don't match. One client on one
    thread, so the one-client-per-thread TLS rule in the r2-storage skill holds.
    """
    storage = r2._r2_storage_options()
    client = boto3.client(
        "s3",
        endpoint_url=storage["client_kwargs"]["endpoint_url"],
        aws_access_key_id=storage["key"],
        aws_secret_access_key=storage["secret"],
        region_name="auto",
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            retries={"max_attempts": 5, "mode": "standard"},
        ),
    )
    pages = client.get_paginator("list_objects_v2").paginate(
        Bucket=r2._must_env("R2_BUCKET_FULLTAPE"), Prefix=r2.KEY_PREFIX
    )
    found: dict[str, TapeObject] = {}
    for page in pages:
        for item in page.get("Contents", []):
            match = _LANDED_KEY.fullmatch(item["Key"])
            if match and start <= match[1] <= end:
                found[match[1]] = TapeObject(
                    date=match[1],
                    key=item["Key"],
                    etag=item["ETag"].strip('"'),
                    size=int(item["Size"]),
                )
    return [found[day] for day in sorted(found)]


# ── Reading and normalizing a day ───────────────────────────────────────────


def read_day(con, url: str) -> pd.DataFrame:
    """The 15 columns of one tape file for SPXW, as the file stores them.

    DuckDB hands DECIMAL back as float64, a naive TIMESTAMP as a naive clock and
    a TIMESTAMPTZ in its own session zone; `normalize` settles all three.
    """
    return con.execute(_SELECT_SPXW, [url]).df()


def _to_bool(flags: pd.Series) -> pd.Series:
    """The `canceled` flag as bool. Text 't'/'f' reads; a null is "not canceled"."""
    if flags.dtype == bool:
        return flags
    text = {"t": True, "true": True, "1": True, "f": False, "false": False, "0": False}
    out = flags.map(
        lambda v: False if pd.isna(v) else text.get(str(v).strip().lower(), pd.NA)
    )
    if out.isna().any():
        raise ValueError("canceled has values other than t/f/true/false/1/0")
    return out.astype(bool)


def normalize(raw: pd.DataFrame) -> pd.DataFrame:
    """One schema for every tape layout; see the module docstring.

    Numerics become float64 (the 39-column layout stores decimals), the UTC
    `executed_at` becomes tz-aware whether the file held it naive or tz-aware,
    and `ct_ts` and `is_0dte` are added. Rows are sorted by `executed_at`.
    """
    missing = [name for name in TAPE_COLUMNS if name not in raw.columns]
    if missing:
        raise ValueError(f"tape is missing columns: {', '.join(missing)}")
    frame = raw.loc[:, list(TAPE_COLUMNS)]

    for name in NUMERIC_COLUMNS:
        frame[name] = pd.to_numeric(frame[name]).astype("float64")

    stamp = pd.to_datetime(frame["executed_at"])
    nulls = int(stamp.isna().sum())
    if nulls:
        raise ValueError(f"executed_at has {nulls} null value(s)")
    stamp = (
        stamp.dt.tz_localize("UTC")
        if stamp.dt.tz is None
        else stamp.dt.tz_convert("UTC")
    )
    frame["executed_at"] = stamp.astype("datetime64[us, UTC]")
    frame["expiry"] = pd.to_datetime(frame["expiry"]).astype("datetime64[us]")
    frame["underlying_symbol"] = frame["underlying_symbol"].astype("str")
    frame["option_type"] = frame["option_type"].astype("str")
    frame["canceled"] = _to_bool(frame["canceled"])

    ct_clock = frame["executed_at"].dt.tz_convert(CHICAGO).dt.tz_localize(None)
    frame["ct_ts"] = ct_clock.astype("datetime64[us]")
    frame["is_0dte"] = frame["expiry"] == frame["ct_ts"].dt.normalize()
    return frame.sort_values(list(_SORT_KEYS), ignore_index=True)


def _span(clock: time) -> timedelta:
    return timedelta(hours=clock.hour, minutes=clock.minute, seconds=clock.second)


def _time_of_day(stamps: pd.Series) -> pd.Series:
    return stamps - stamps.dt.normalize()


def _in_minutes(stamp: pd.Timestamp, first: time, last: time) -> bool:
    """Whether the stamp's time of day is in [first, last + 1 minute)."""
    clock = stamp - stamp.normalize()
    return _span(first) <= clock < _span(last) + timedelta(minutes=1)


def _close_problem(zero_dte: pd.DataFrame, trade_date: str) -> str | None:
    """Why the day's last busy 0DTE minute is off the close, or None when it fits.

    `zero_dte` holds the day's non-canceled SPXW 0DTE trades. A busy minute is a
    CT wall-clock minute with at least BUSY_MINUTE_MIN_TRADES of them.
    """
    if zero_dte.empty:
        return "no 0DTE SPXW trades"
    per_minute = zero_dte["ct_ts"].dt.floor("min").value_counts()
    busy = per_minute[per_minute >= BUSY_MINUTE_MIN_TRADES]
    if busy.empty:
        return (
            f"no busy 0DTE minute: the busiest, {per_minute.idxmax():%H:%M} CT, "
            f"holds {per_minute.max()} non-canceled 0DTE trades, under "
            f"{BUSY_MINUTE_MIN_TRADES}"
        )
    close = EARLY_CLOSE_CT.get(trade_date, FULL_DAY_CLOSE_CT)
    start = (datetime.combine(date.min, close) - timedelta(minutes=5)).time()
    end = (datetime.combine(date.min, close) + timedelta(minutes=1)).time()
    last_busy = busy.index.max()
    if _in_minutes(last_busy, start, end):
        return None
    return (
        f"last busy 0DTE minute {last_busy:%H:%M} CT is outside "
        f"{start:%H:%M}-{end:%H:%M} "
        f"(last 0DTE trade {zero_dte['ct_ts'].max():%H:%M:%S} CT)"
    )


def check_time_zone(frame: pd.DataFrame, trade_date: str) -> str | None:
    """None when the day's clock is right, else why it is not.

    Reads real trades only: a canceled print did not happen. `frame` is a
    normalized day before the time filter.
    """
    live = frame.loc[~frame["canceled"]]
    if live.empty:
        return "no non-canceled SPXW trades"
    problems = []

    first = live["ct_ts"].min()
    lo, hi = FIRST_TRADE_WINDOW
    if not _in_minutes(first, lo, hi):
        problems.append(
            f"first trade {first:%H:%M:%S} CT is outside {lo:%H:%M}-{hi:%H:%M}"
        )

    close_problem = _close_problem(live.loc[live["is_0dte"]], trade_date)
    if close_problem is not None:
        problems.append(close_problem)
    return "; ".join(problems) or None


def keep_session(frame: pd.DataFrame) -> pd.DataFrame:
    """The rows from 08:30:00 to 15:05:00 CT, both included. Canceled rows stay."""
    clock = _time_of_day(frame["ct_ts"])
    inside = (clock >= _span(SESSION_START)) & (clock <= _span(SESSION_END))
    return frame.loc[inside].reset_index(drop=True)


# ── Files: extract, manifest ────────────────────────────────────────────────


def extract_path(data_dir: Path, day: str) -> Path:
    return data_dir / "spxw" / f"{day}.parquet"


def write_atomic(frame: pd.DataFrame, target: Path) -> None:
    """Write the parquet to `<target>.tmp`, then rename it over `target`.

    A reader, or a killed run, never sees a half-written `target`; a failed
    write leaves the previous file (if any) untouched and removes the temp.
    """
    tmp = target.with_name(target.name + ".tmp")
    try:
        frame.to_parquet(tmp, engine="pyarrow", compression="zstd", index=False)
        os.replace(tmp, target)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def load_manifest(path: Path) -> dict[str, dict[str, str]]:
    """The manifest rows by date; empty when there is no manifest yet."""
    if not path.exists():
        return {}
    with path.open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        if tuple(reader.fieldnames or ()) != MANIFEST_COLUMNS:
            raise ValueError(f"manifest {path} has an unexpected header")
        return {row["date"]: dict(row) for row in reader}


def save_manifest(path: Path, entries: dict[str, dict[str, str]]) -> None:
    """Rewrite the manifest through a temp file and a rename."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    try:
        with tmp.open("w", newline="", encoding="utf-8") as handle:
            writer = csv.DictWriter(handle, fieldnames=MANIFEST_COLUMNS)
            writer.writeheader()
            for day in sorted(entries):
                writer.writerow(entries[day])
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def why_extract(
    tape: TapeObject, manifest: dict[str, dict[str, str]], data_dir: Path
) -> str | None:
    """Why this day needs work, or None when its extract is current.

    With no ETag on record there is nothing to prove an existing file is
    current, so a file the manifest does not know is extracted again.
    """
    row = manifest.get(tape.date)
    if row is None:
        return "new"
    if row["etag"] != tape.etag:
        return f"etag changed: {row['etag']} -> {tape.etag}"
    if row["status"] == STATUS_OK and not extract_path(data_dir, tape.date).exists():
        return "file missing"
    return None


# ── The guard and the run ───────────────────────────────────────────────────


def utc_now() -> datetime:
    return datetime.now(UTC)


def in_trading_hours(moment: datetime) -> bool:
    """Whether the owner is trading: Mon-Fri, 08:00 up to 15:30 Chicago time.

    Every weekday counts, holidays included, so no calendar is needed.
    """
    if moment.tzinfo is None:
        raise ValueError("moment must carry a time zone")
    local = moment.astimezone(CHICAGO)
    return local.weekday() < 5 and GUARD_START <= local.time() < GUARD_END


def _read_once(tape: TapeObject) -> pd.DataFrame:
    con = r2.fulltape_connection(threads=THREADS, memory_limit=MEMORY_LIMIT)
    try:
        return read_day(con, r2.r2_url(tape.date))
    finally:
        con.close()


def _read_with_one_retry(tape: TapeObject) -> pd.DataFrame:
    """The day's rows from R2; a failed read is tried once more after a pause.

    A second failure raises as the first would have, so the run aborts with the
    same named error. Only the read is retried: normalizing and checking are
    deterministic.
    """
    try:
        return _read_once(tape)
    except Exception as error:
        _log(
            f"{tape.date} read failed ({type(error).__name__}), retrying in "
            f"{READ_RETRY_PAUSE_SECS}s"
        )
        sleep(READ_RETRY_PAUSE_SECS)
    return _read_once(tape)


def extract_day(tape: TapeObject, data_dir: Path) -> DayResult:
    """Read, check and write one day. Raises on any read or write failure."""
    started = monotonic()
    raw = _read_with_one_retry(tape)
    frame = normalize(raw)
    del raw

    target = extract_path(data_dir, tape.date)
    problem = check_time_zone(frame, tape.date)
    if problem is not None:
        # A file in spxw/ must mean the day passed, so drop a stale one.
        target.unlink(missing_ok=True)
        return DayResult(
            STATUS_MALFORMED, problem, len(frame), 0, 0, monotonic() - started
        )

    kept = keep_session(frame)
    target.parent.mkdir(parents=True, exist_ok=True)
    write_atomic(kept, target)
    return DayResult(
        STATUS_OK,
        "",
        len(frame),
        len(kept),
        int(kept["is_0dte"].sum()),
        monotonic() - started,
    )


def _log(line: str) -> None:
    print(line, flush=True)


def run(start: str, end: str, data_dir: Path, *, force: bool = False) -> int:
    """Extract every tape day in range that needs it. Returns the exit code."""
    days = list_tape_days(start, end)
    if not days:
        _log(f"no tape days found in R2 between {start} and {end}")
        return EXIT_ERROR

    manifest_path = data_dir / "manifest.csv"
    manifest = load_manifest(manifest_path)
    extracted = skipped = 0

    for tape in days:
        why = why_extract(tape, manifest, data_dir)
        if why is None:
            skipped += 1
            kind = "malformed, " if manifest[tape.date]["status"] != STATUS_OK else ""
            _log(f"{tape.date} skip ({kind}unchanged)")
            continue
        if not force and in_trading_hours(utc_now()):
            _log(_summary(days, manifest, extracted, skipped))
            _log(
                f"stopped before {tape.date}: trading hours (Mon-Fri 08:00-15:30 "
                "CT). Re-run later, or pass --force."
            )
            return EXIT_TRADING_HOURS
        try:
            result = extract_day(tape, data_dir)
        except Exception as error:
            _log(f"{tape.date} FAILED: {type(error).__name__}")
            raise
        manifest[tape.date] = {
            "date": tape.date,
            "etag": tape.etag,
            "size_bytes": str(tape.size),
            "rows_read": str(result.rows_read),
            "rows": str(result.rows),
            "rows_0dte": str(result.rows_0dte),
            "status": result.status,
            "reason": result.reason,
        }
        save_manifest(manifest_path, manifest)
        extracted += 1
        _log(_day_line(tape.date, result, why))

    _log(_summary(days, manifest, extracted, skipped))
    for tape in days:
        row = manifest[tape.date]
        if row["status"] == STATUS_MALFORMED:
            _log(f"  malformed {tape.date}: {row['reason']}")
    return 0


def _day_line(day: str, result: DayResult, why: str) -> str:
    if result.status == STATUS_OK:
        return (
            f"{day} ok rows={result.rows} rows_0dte={result.rows_0dte} "
            f"time_check=pass secs={result.secs:.1f} ({why})"
        )
    return (
        f"{day} MALFORMED rows_read={result.rows_read} time_check=FAIL "
        f"secs={result.secs:.1f} ({why}): {result.reason}"
    )


def _summary(
    days: list[TapeObject],
    manifest: dict[str, dict[str, str]],
    extracted: int,
    skipped: int,
) -> str:
    malformed = sum(
        1
        for tape in days
        if tape.date in manifest and manifest[tape.date]["status"] == STATUS_MALFORMED
    )
    return (
        f"done: {len(days)} tape days, {extracted} extracted, {skipped} skipped, "
        f"{malformed} malformed in range"
    )


# ── Command line ────────────────────────────────────────────────────────────


def _iso_date(text: str) -> str:
    try:
        return date.fromisoformat(text).isoformat()
    except ValueError:
        raise argparse.ArgumentTypeError(f"{text!r} is not an ISO date") from None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Extract SPXW trades from the UW Full Tape in R2, one day at a time."
    )
    parser.add_argument("--start", type=_iso_date, default=STUDY_START)
    parser.add_argument("--end", type=_iso_date, default=STUDY_END)
    parser.add_argument(
        "--force",
        action="store_true",
        help="run inside the trading-hours guard (Mon-Fri 08:00-15:30 CT). "
        "It does not re-extract a day; to redo one, delete its row from manifest.csv.",
    )
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    args = parser.parse_args(argv)
    if args.start > args.end:
        parser.error(f"--start {args.start} is after --end {args.end}")
    try:
        load_r2_env()
    except RuntimeError as error:
        print(f"error: {error}", file=sys.stderr)
        return EXIT_ERROR
    return run(args.start, args.end, args.data_dir, force=args.force)


if __name__ == "__main__":
    sys.exit(main())
