"""A synthetic strike_exposures table and a runner for pin_analysis.main.

A helper module, not a test module: test_pin_golden.py, test_pin_loading.py
and capture_pin_goldens.py import it (ml/conftest.py puts ml/tests on
sys.path) and pytest collects nothing here. Nothing here reaches a database,
a store or the network.

`FakeStrikeDb` takes the place of `pandas.read_sql_query` for the
`strike_exposures JOIN outcomes` read in `pin_analysis.load_strike_data`. It
serves the rows the way psycopg2 and pandas would: NUMERIC values as Decimal
and NULLs as None, built into frames by `DataFrame.from_records` with
`coerce_float`, which is what `pandas.io.sql` does with the driver's rows.
Without `chunksize` every row of the result exists as a Python tuple before
the frame is built (pandas' `fetchall` path); with `chunksize` one chunk's
tuples at a time (its `fetchmany` path). The rows are generated day by day on
demand, never stored, so a memory measurement sees what the reader holds, not
the fake's table.

`synthetic_oi_day` takes the place of `pin_0dte_cache.load_day` the same way:
a small made-up cache of SPXW 0DTE open interest, so no run of main() reads
the real folder ml/data/pin_0dte.

The WHERE clause picks the DTE mode, as the three clauses of
`load_strike_data` do, and the rows come in the query's ORDER BY. Rows that tie
on (date, timestamp, strike), which the database returns in no set order, come
in expiry order.
"""

from __future__ import annotations

import datetime as dt
import io
import re
import sys
from collections.abc import Iterator
from contextlib import ExitStack, redirect_stdout
from dataclasses import dataclass, field
from decimal import Decimal
from itertools import islice
from pathlib import Path
from unittest.mock import MagicMock, patch
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

UTC = dt.UTC
#: The market clock, and how far behind UTC it is in daylight time (hours).
CENTRAL = ZoneInfo("America/Chicago")
_DAYLIGHT_UTC_OFFSET = 5

#: The WHERE clause of each DTE mode in load_strike_data, and the expiries it
#: keeps, as a test on (date, expiry).
_MODE_CLAUSES = {
    "se.expiry = se.date": lambda date, expiry: expiry == date,
    (
        "se.expiry > se.date AND se.expiry <= se.date + INTERVAL '3 days'"
    ): lambda date, expiry: date < expiry <= date + dt.timedelta(days=3),
    (
        "se.expiry >= se.date AND se.expiry <= se.date + INTERVAL '3 days'"
    ): lambda date, expiry: date <= expiry <= date + dt.timedelta(days=3),
}
_MODE_NAMES = dict(zip(_MODE_CLAUSES, ("0dte", "1dte", "combined"), strict=True))
_ORDER_BY = "ORDER BY se.date, se.timestamp, se.strike"
#: The ticker filter load_strike_data puts before its DTE clause. Every row
#: the fake serves is an SPX row, so a read with or without it gets the same
#: rows: the module the goldens come from (58dc80249) has no filter.
_SPX_ONLY = "se.ticker = 'SPX' AND "


@dataclass(frozen=True)
class Day:
    """One trading day: its outcome and the snapshots stored per expiry.

    `snapshots` maps an expiry, as days after the date (0 is 0DTE), to the
    times ("HH:MM:SS") of the snapshots stored for it, each a daylight-time UTC
    time (a session from 15:30Z to 20:10Z): FakeStrikeDb stores it at the same
    market-clock time on the day, so on a standard-time day it sits an hour
    later in UTC. `zero_gamma` names (expiry offset, time) snapshots whose
    gamma is all zero, and `null_charm` marks a day whose charm is NULL on
    every third strike.
    """

    date: dt.date
    settlement: Decimal | None
    day_open: Decimal
    snapshots: dict[int, tuple[str, ...]]
    zero_gamma: frozenset[tuple[int, str]] = frozenset()
    null_charm: bool = False


@dataclass(frozen=True)
class Read:
    """One call of the fake: the DTE mode, and what the caller passed."""

    mode: str
    con: object
    chunksize: int | None
    dtype: object


@dataclass
class FakeStrikeDb:
    """Serves `days` to load_strike_data in place of pandas.read_sql_query.

    `chunk_rows`, when set, caps every chunk below the chunksize the caller
    asks for, so a small table still crosses many chunk boundaries, some
    inside a snapshot. `calls` records each read.
    """

    days: list[Day]
    strikes: tuple[float, ...] = tuple(5700.0 + 10 * i for i in range(21))
    chunk_rows: int | None = None
    calls: list[Read] = field(default_factory=list)

    def __call__(self, sql, con, params=None, chunksize=None, dtype=None, **kwargs):
        text = " ".join(str(sql).split())
        if "FROM strike_exposures" not in text:
            raise AssertionError(f"FakeStrikeDb serves only the strike read: {text}")
        if _ORDER_BY not in text:
            raise AssertionError("the strike read must keep its ORDER BY")
        where = text.split(" WHERE ", 1)[1].split(" ORDER BY ", 1)[0]
        where = where.removeprefix(_SPX_ONLY)
        if where not in _MODE_CLAUSES:
            raise AssertionError(f"unknown DTE clause: {where}")
        self.calls.append(Read(_MODE_NAMES[where], con, chunksize, dtype))
        select = text.split("SELECT ", 1)[1].split(" FROM ", 1)[0]
        columns = re.findall(r"\b(?:se|o)\.(\w+)", select)
        rows = self._rows(_MODE_CLAUSES[where], columns)
        if chunksize is None:
            return _frame(list(rows), columns, dtype)
        return self._chunks(
            rows, columns, dtype, min(chunksize, self.chunk_rows or chunksize)
        )

    def mode_frame(self, mode: str) -> pd.DataFrame:
        """Every row one mode's read returns, as the unchunked read builds it."""
        clause = next(c for c, name in _MODE_NAMES.items() if name == mode)
        columns = list(_ALL_COLUMNS)
        return _frame(list(self._rows(_MODE_CLAUSES[clause], columns)), columns, None)

    @staticmethod
    def _chunks(rows, columns, dtype, size) -> Iterator[pd.DataFrame]:
        served = False
        while True:
            chunk = list(islice(rows, size))
            if not chunk:
                if not served:
                    yield _frame([], columns, dtype)
                return
            served = True
            yield _frame(chunk, columns, dtype)

    def _rows(self, keeps_expiry, columns) -> Iterator[tuple]:
        """The read's rows in its ORDER BY, one snapshot time at a time.

        Rows that tie on (date, timestamp, strike) come in expiry order.
        """
        for day in sorted(self.days, key=lambda d: d.date):
            offsets_at: dict[str, list[int]] = {}
            for offset, times in sorted(day.snapshots.items()):
                if keeps_expiry(day.date, day.date + dt.timedelta(days=offset)):
                    for time in times:
                        offsets_at.setdefault(time, []).append(offset)
            for time in sorted(offsets_at):  # "HH:MM:SS" sorts by time
                snapshots = [
                    self._snapshot_rows(day, offset, time, columns)
                    for offset in offsets_at[time]
                ]
                for by_strike in zip(*snapshots, strict=True):
                    yield from by_strike

    def _snapshot_rows(
        self, day: Day, offset: int, time: str, columns: list[str]
    ) -> list[tuple]:
        """One snapshot's rows, by strike, with the columns the read selects."""
        hour, minute, second = (int(x) for x in time.split(":"))
        # The string is a daylight-time UTC time. Store the snapshot at that
        # time on the market clock, on its own day: a standard-time day's
        # snapshots then sit an hour later in UTC, as a live day's do. The
        # draws below stay keyed on the string.
        market_clock = dt.datetime.combine(
            day.date, dt.time(hour, minute, second)
        ) - dt.timedelta(hours=_DAYLIGHT_UTC_OFFSET)
        timestamp = market_clock.replace(tzinfo=CENTRAL).astimezone(UTC)
        rng = np.random.default_rng(
            [day.date.toordinal(), offset, hour * 3600 + minute * 60 + second]
        )
        n = len(self.strikes)
        strikes = np.asarray(self.strikes)
        price = Decimal(f"{float(day.settlement or 5800) + rng.uniform(-25, 25):.2f}")
        pull = 1.0 / (1.0 + np.abs(strikes - rng.choice(strikes)) / 20.0)
        zero = (offset, time) in day.zero_gamma
        values = {
            "call_gamma_oi": np.zeros(n) if zero else rng.uniform(0, 60, n) * pull,
            "put_gamma_oi": np.zeros(n)
            if zero
            else -rng.uniform(0, 45, n) * (1.2 - pull),
            "call_delta_oi": rng.uniform(0, 100, n),
            "put_delta_oi": -rng.uniform(0, 100, n),
            "call_charm_oi": rng.uniform(-20, 20, n),
            "put_charm_oi": rng.uniform(-20, 20, n),
        }
        fixed = {
            "date": day.date,
            "timestamp": timestamp,
            "price": price,
            "settlement": day.settlement,
            "day_open": day.day_open,
        }
        rows = []
        for i, strike in enumerate(self.strikes):
            null_charm = day.null_charm and i % 3 == 0
            row = []
            for column in columns:
                if column in fixed:
                    row.append(fixed[column])
                elif column == "strike":
                    row.append(Decimal(f"{strike:.2f}"))
                elif null_charm and column.endswith("_charm_oi"):
                    row.append(None)
                else:
                    row.append(_dec(values[column][i]))
            rows.append(tuple(row))
        return rows

    # ── The other read, as the frame the patched loader returns ──

    def regime_context(self) -> pd.DataFrame:
        """load_regime_context's frame: a row per day, some with no context."""
        days = self._dated()
        zones = ["GREEN", "YELLOW", "RED", None]
        frame = pd.DataFrame(
            {
                "date": [d.date for d in days],
                "vix": [
                    np.nan if i % 6 == 4 else 14.0 + i * 0.7 for i in range(len(days))
                ],
                "vix1d": 12.0,
                "agg_net_gamma": [
                    (-1) ** i * 1e9 * (1 + i % 3) for i in range(len(days))
                ],
                "gamma_asymmetry": [0.1 * (i % 5) - 0.2 for i in range(len(days))],
                "dte0_net_charm": 1.0,
                "regime_zone": [zones[i % 4] for i in range(len(days))],
                "is_friday": [d.date.weekday() == 4 for d in days],
                "is_opex": [d.date.day in (20, 6) for d in days],
                "gex_oi_t1": 1.0,
                "gex_oi_t2": 1.0,
            }
        )
        frame["date"] = pd.to_datetime(frame["date"])
        return frame

    def _dated(self) -> list[Day]:
        return sorted(self.days, key=lambda d: d.date)


_ALL_COLUMNS = (
    "date",
    "timestamp",
    "strike",
    "price",
    "call_gamma_oi",
    "put_gamma_oi",
    "call_delta_oi",
    "put_delta_oi",
    "call_charm_oi",
    "put_charm_oi",
    "settlement",
    "day_open",
)


def _dec(value: float) -> Decimal:
    """A DECIMAL(20,4) value as psycopg2 returns it."""
    return Decimal(f"{value:.4f}")


def _frame(rows: list[tuple], columns: list[str], dtype) -> pd.DataFrame:
    """The frame pandas.io.sql builds from the driver's rows."""
    frame = (
        pd.DataFrame.from_records(rows, columns=columns, coerce_float=True)
        if rows
        else pd.DataFrame(columns=columns)
    )
    return frame.astype(dtype) if dtype else frame


# ── The golden dataset ──────────────────────────────────────


def _every_15_min(shift_min: int, shift_sec: int) -> tuple[str, ...]:
    """Snapshots every 15 minutes, 15:30 to 20:00 plus 20:10, shifted.

    The strings are daylight-time UTC times, 10:30 AM to 3:10 PM CT.
    """
    start = dt.datetime(2026, 1, 1, 15, 30) + dt.timedelta(
        minutes=shift_min, seconds=shift_sec
    )
    times = [start + dt.timedelta(minutes=15 * k) for k in range(19)]
    times.append(dt.datetime(2026, 1, 1, 20, 10, shift_sec))
    return tuple(t.strftime("%H:%M:%S") for t in times)


#: Only after 3:05 PM CT (20:05 in daylight-time UTC), as the backfilled days are.
#: The Final snapshot (3:00 PM CT) reads 3:08 PM CT; nothing is near 2:30 or
#: 2:00 PM CT, so sections 6 to 8 and Plot 3 leave the day out.
LATE_ONLY = ("20:08:00", "20:12:30")
#: Nothing within 15 minutes of any time an analysis looks up.
MORNING_ONLY = ("14:30:00", "15:00:00", "15:20:00")
#: Ties at 1:00 PM CT (17:58 and 18:02) and inside the 2:29 PM CT minute (19:29),
#: a 2:44 PM CT snapshot (19:44) that is 14 minutes from 2:30 PM and 16 from
#: 3:00 PM, and nothing near 2:00 PM.
GAPPY = ("16:05:00", "17:58:00", "18:02:00", "19:29:10", "19:29:50", "19:44:00")
#: An 11:00 AM CT snapshot (16:00) and one at 3:20 PM CT (20:20), after the
#: close: nothing within 15 minutes of 2:30 PM, 2:00 PM or 3:00 PM CT (19:30,
#: 19:00 or 20:00). Only T-4hr reads the day, and sections 6 to 8 and Plot 3
#: leave it out. No time the module reads is near 20:20, so the cut drops it.
#: Before SNAP_CASCADE stopped at 2:00 PM CT, its last step, 3:15 PM CT, read it.
AFTER_CLOSE = ("16:00:00", "20:20:00")


def golden_days(with_1dte: str = "all") -> list[Day]:
    """Sixteen trading days that reach every branch the loading change touches.

    `with_1dte` is "all" (1DTE rows on most days, one day with none and one
    date with only 1DTE rows), "none" (no 1DTE rows at all) or "two" (1DTE
    rows on only two days).
    """
    dates = [d.date() for d in pd.bdate_range("2026-03-02", periods=16)]
    rng = np.random.default_rng(20261220)
    days = []
    for i, date in enumerate(dates):
        settlement = Decimal(f"{5800 + rng.uniform(-30, 30):.2f}")
        day_open = Decimal(f"{float(settlement) + rng.uniform(-25, 25):.2f}")
        full = _every_15_min(i % 4, (i * 7) % 60)
        later = _every_15_min((i + 1) % 4, (i * 11) % 60)
        zero_dte = {
            2: LATE_ONLY,
            3: GAPPY,
            8: MORNING_ONLY,
            15: AFTER_CLOSE,
        }.get(i, full)
        snapshots: dict[int, tuple[str, ...]] = {}
        if i != 14:  # one date has only 1DTE rows
            snapshots[0] = zero_dte
        if i != 7:  # one day has no 1DTE rows
            next_expiry = 3 if date.weekday() == 4 else 1
            snapshots[next_expiry] = {
                2: LATE_ONLY,
                15: AFTER_CLOSE,
            }.get(i, full if i % 2 == 0 else later)
            if i == 5:  # two later expiries inside the 3-day window
                snapshots[2] = later
        if with_1dte == "none":
            snapshots = {k: v for k, v in snapshots.items() if k == 0}
        elif with_1dte == "two":
            snapshots = {k: v for k, v in snapshots.items() if k == 0 or i in (0, 1)}
        if not snapshots:
            continue
        days.append(
            Day(
                date=date,
                settlement=settlement,
                day_open=day_open,
                snapshots=snapshots,
                zero_gamma=frozenset({(0, full[-3])}) if i == 6 else frozenset(),
                null_charm=i == 11,
            )
        )
    return days


# ── The SPXW 0DTE open-interest cache, as pin_0dte_cache.load_day gives it ──

#: The sixteen dates of golden_days, in order.
_GOLDEN_DATES = [d.date() for d in pd.bdate_range("2026-03-02", periods=16)]
#: By position among them: the days that have no cache file, the day cached as
#: empty, a day whose open interest all lies outside the gamma strikes
#: (5700 to 5900), a day whose strikes inside them hold none, a day whose
#: open interest is all zero, and the days with a huge open interest on the
#: strike nearest settlement, which the three predictors can win.
_NO_FILE = frozenset({1, 5, 12})
_EMPTY = frozenset({4})
_ALL_OUTSIDE = frozenset({6})
_NONE_INSIDE = frozenset({9})
_ALL_ZERO = frozenset({10})
_PINNED = frozenset({0, 7, 13})
_GOLDEN_SETTLEMENT = {d.date: float(d.settlement) for d in golden_days()}
_CACHE_COLUMNS = {
    "option_symbol": "str",
    "strike": "float64",
    "side": "str",
    "open_interest": "int64",
    "prev_oi": "Int64",
}


def synthetic_oi_day(day: dt.date) -> pd.DataFrame | None:
    """A made-up cached day for a golden date, in load_day's shape.

    It stands in for `pin_0dte_cache.load_day` in `run_main`, so no run of
    main() reads ml/data/pin_0dte. A golden date is treated by its position
    among the sixteen (see _NO_FILE and the sets after it): no file, empty,
    open interest only outside the gamma strikes, none inside them, all
    zero, or a huge open interest on the strike nearest settlement. Any
    other day gets a chain from 5600 to 6000 in steps of 5 with random open
    interest, the same on every run. `prev_oi` is made up too, and differs
    from `open_interest`: the predictors must not read it.
    """
    position = _GOLDEN_DATES.index(day) if day in _GOLDEN_DATES else -1
    if position in _NO_FILE:
        return None
    rng = np.random.default_rng([day.toordinal(), 8])
    strikes = np.arange(5600, 6001, 5, dtype=float)
    if position in _ALL_OUTSIDE:
        strikes = np.arange(5000, 5101, 5, dtype=float)
    if position in _EMPTY:
        strikes = strikes[:0]
    pinned = round(_GOLDEN_SETTLEMENT[day] / 5) * 5 if position in _PINNED else None
    rows = []
    for side in ("C", "P"):
        for strike in strikes:
            open_interest = int(rng.uniform(0, 1) ** 3 * 5000)
            if position in _ALL_ZERO or (
                position in _NONE_INSIDE and 5700 <= strike <= 5900
            ):
                open_interest = 0
            if strike == pinned:
                open_interest += 20000
            symbol = f"SPXW{day:%y%m%d}{side}{int(strike * 1000):08d}"
            rows.append((symbol, strike, side, open_interest, open_interest + 7))
    frame = pd.DataFrame(
        rows,
        columns=["option_symbol", "strike", "side", "open_interest", "prev_oi"],
    )
    return frame.astype(_CACHE_COLUMNS)


# ── Running main() against the fake ─────────────────────────


#: The golden scenarios: name -> (which 1DTE rows golden_days keeps, --plot).
GOLDEN_SCENARIOS = {
    "all_1dte_with_plots": ("all", True),
    "no_1dte_with_plots": ("none", True),
    "two_1dte_days": ("two", False),
}


def run_golden_scenario(module, name: str, plot_dir: Path) -> dict:
    """One golden scenario of `module.main()`, the fake serving 37-row chunks.

    test_pin_golden.py checks the module under test with it, and
    capture_pin_goldens.py captures the goldens from an older module with it,
    so both run the same scenario. Chunks this small split days and snapshots.
    """
    with_1dte, plot = GOLDEN_SCENARIOS[name]
    db = FakeStrikeDb(golden_days(with_1dte), chunk_rows=37)
    return run_main(module, db, plot=plot, plot_dir=plot_dir)


def run_main(
    module,
    db: FakeStrikeDb,
    *,
    plot: bool,
    plot_dir: Path,
    oi_cache=synthetic_oi_day,
) -> dict:
    """Run `module.main()` on `db`; return its stdout, findings and plot data.

    Every read and write main reaches is replaced: the strike read by `db`,
    the regime-context loader by `db`'s frame, the cached open interest by
    `oi_cache` (a function of a date, as pin_0dte_cache.load_day is),
    save_section_findings by a recorder, and PLOT_DIR by `plot_dir`. The data
    each scatter, line and bar plot draws is recorded, then drawn as usual.
    """
    findings: list[list] = []
    plots: list[list] = []
    out = io.StringIO()
    with ExitStack() as stack:
        enter = stack.enter_context
        enter(
            patch.object(
                module, "load_env", return_value={"DATABASE_URL": "postgresql://fake"}
            )
        )
        enter(patch.object(module, "make_engine", return_value=MagicMock()))
        enter(patch.object(module.pd, "read_sql_query", db))
        enter(
            patch.object(
                module, "load_regime_context", return_value=db.regime_context()
            )
        )
        enter(
            patch.object(
                module,
                "save_section_findings",
                side_effect=lambda name, data: findings.append([name, data]),
            )
        )
        # create=True: capture_pin_goldens.py runs this on modules as of older
        # commits too, and those predate the cache and have no load_day.
        enter(patch.object(module, "load_day", oi_cache, create=True))
        enter(patch.object(module, "PLOT_DIR", plot_dir))
        enter(
            patch.object(
                sys, "argv", ["pin_analysis.py", *(["--plot"] if plot else [])]
            )
        )
        if plot:
            _record_plots(stack, plots)
        enter(redirect_stdout(out))
        module.main()
    return {"stdout": out.getvalue(), "findings": findings, "plots": plots}


def _record_plots(stack: ExitStack, plots: list[list]) -> None:
    from matplotlib.axes import Axes

    for name in ("scatter", "plot", "bar"):
        original = getattr(Axes, name)

        def recorder(self, *args, _name=name, _original=original, **kwargs):
            plots.append([_name, [_plain(a) for a in args]])
            return _original(self, *args, **kwargs)

        stack.enter_context(patch.object(Axes, name, recorder))


def _plain(value):
    """A plotted argument as JSON: a list of floats or strings."""
    return [v if isinstance(v, str) else float(v) for v in list(value)]


def split_sections(stdout: str) -> dict[str, str]:
    """Stdout cut at each section() banner, keyed by the banner's title."""
    parts: dict[str, str] = {}
    title = "(preamble)"
    lines: list[str] = []
    banner = "=" * 70
    it = iter(stdout.splitlines())
    for line in it:
        if line == banner:
            parts[title] = "\n".join(lines)
            title = next(it).strip()
            next(it)  # the closing banner
            lines = []
        else:
            lines.append(line)
    parts[title] = "\n".join(lines)
    return parts
