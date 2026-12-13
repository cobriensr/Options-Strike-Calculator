"""Tests for src.spread_regime.extract: the per-day SPXW extract from the UW tape.

Nothing here reaches R2 or a network. The module boundaries are replaced:
`boto3.client` returns a fake lister, `utils.r2.fulltape_connection` returns a
plain in-memory DuckDB connection, and `utils.r2.r2_url` points at a local
parquet file. The SQL, the normalizer and the writer therefore run for real
over synthetic tape files in both layouts (39 columns of decimals with a naive
UTC clock; 42 columns of doubles with a UTC clock).
"""

from __future__ import annotations

import csv
import os
import re
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

import boto3
import duckdb
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from src.spread_regime import extract
from src.utils import r2

CHICAGO = ZoneInfo("America/Chicago")
REPO_ROOT = Path(__file__).resolve().parents[2]

# What a first-class output day looks like.
OUTPUT_COLUMNS = [*extract.TAPE_COLUMNS, "ct_ts", "is_0dte"]


# ── Synthetic tape rows ─────────────────────────────────────────────────────


def ct(day: str, clock: str) -> datetime:
    """An aware Chicago wall-clock instant, e.g. ct('2026-03-09', '08:30:02')."""
    return datetime.fromisoformat(f"{day}T{clock}").replace(tzinfo=CHICAGO)


def trade(
    day: str,
    clock: str,
    *,
    symbol: str = "SPXW",
    expiry: str | None = None,
    strike: float = 5700.0,
    kind: str = "put",
    price: float = 1.25,
    size: int = 2,
    canceled: bool = False,
    spot: float | None = 5710.5,
) -> dict:
    return {
        "executed_at": ct(day, clock).astimezone(UTC),
        "underlying_symbol": symbol,
        "expiry": date.fromisoformat(expiry or day),
        "strike": strike,
        "option_type": kind,
        "price": price,
        "size": size,
        "nbbo_bid": price - 0.05,
        "nbbo_ask": price + 0.05,
        "delta": -0.1 if kind == "put" else 0.1,
        "gamma": 0.01,
        "implied_volatility": 0.15,
        "open_interest": 10,
        "underlying_price": spot,
        "canceled": canceled,
    }


# Spelled out here, not read from the module, so a change to the threshold fails
# test_the_busy_minute_threshold_is_100 instead of quietly moving every fixture.
BUSY_TRADES = 100


def busy_minute(
    day: str,
    minute: str,
    count: int = BUSY_TRADES,
    *,
    canceled: bool = False,
    expiry: str | None = None,
) -> list[dict]:
    """`count` SPXW trades inside one CT minute ('14:58'), spread over its seconds."""
    return [
        trade(
            day,
            f"{minute}:{i % 60:02d}",
            strike=5000.0 + i,
            canceled=canceled,
            expiry=expiry,
        )
        for i in range(count)
    ]


def good_day(day: str) -> list[dict]:
    """A day that passes the time-zone check, with one row for every filter.

    SPXW rows read: 8 plus a busy 14:58 minute of BUSY_TRADES 0DTE trades. Kept
    after the 08:30-15:05 filter: 6 plus the busy minute. 0DTE among the kept: 4
    plus the busy minute.
    """
    later = f"{day[:8]}28"  # a later expiry in the same month
    return [
        trade(day, "08:30:02"),
        trade(day, "08:45:10", kind="call", strike=5800.0, spot=None),
        trade(day, "10:00:00", expiry=later),
        trade(day, "10:10:00", canceled=True),
        trade(day, "14:59:58", kind="call", strike=5800.0),
        trade(day, "15:03:00", expiry=later),
        *busy_minute(day, "14:58"),
        # SPXW rows the session filter drops, and the time-zone check must ignore
        # (a canceled print is not a trade that happened):
        trade(day, "08:29:30", canceled=True),
        trade(day, "15:10:00", expiry=later),
        # Not SPXW: the SQL filter drops them before anything reads them.
        trade(day, "08:20:00", symbol="SPX"),
        trade(day, "15:30:00", symbol="SPY"),
    ]


GOOD_DAY_ROWS_READ = 8 + BUSY_TRADES
GOOD_DAY_ROWS_KEPT = 6 + BUSY_TRADES
GOOD_DAY_ROWS_0DTE = 4 + BUSY_TRADES


def _decimal(value: float | None, scale: int) -> Decimal | None:
    return None if value is None else Decimal(f"{value:.{scale}f}")


def tape_table(rows: list[dict], layout: str) -> pa.Table:
    """A tape file in one of the two R2 layouts, padded to its column count."""
    legacy = layout == "legacy"
    numeric = ("strike", "price", "nbbo_bid", "nbbo_ask", "delta", "gamma")
    numeric += ("implied_volatility", "underlying_price")
    columns: dict[str, pa.Array] = {}
    for name in extract.TAPE_COLUMNS:
        values = [r[name] for r in rows]
        if name == "executed_at":
            if legacy:  # tz-naive, holding UTC
                naive = [v.astimezone(UTC).replace(tzinfo=None) for v in values]
                columns[name] = pa.array(naive, pa.timestamp("us"))
            else:
                columns[name] = pa.array(values, pa.timestamp("us", tz="UTC"))
        elif name in numeric and legacy:
            columns[name] = pa.array(
                [_decimal(v, 4) for v in values], pa.decimal128(14, 4)
            )
        elif name in numeric:
            columns[name] = pa.array(values, pa.float64())
        elif name in ("size", "open_interest"):
            columns[name] = pa.array(values, pa.int32())
        elif name == "expiry":
            columns[name] = pa.array(values, pa.date32())
        elif name == "canceled":
            columns[name] = pa.array(values, pa.bool_())
        else:
            columns[name] = pa.array(values, pa.string())
    width = 39 if legacy else 42
    for i in range(width - len(columns)):
        columns[f"filler_{i:02d}"] = pa.array(["x"] * len(rows), pa.string())
    assert len(columns) == width
    return pa.table(columns)


def write_tape(path: Path, rows: list[dict], layout: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(tape_table(rows, layout), path)


# ── normalize ───────────────────────────────────────────────────────────────


def raw_frame(layout: str) -> pd.DataFrame:
    """What the SQL read hands normalize, built by hand for each layout."""
    legacy = layout == "legacy"
    num = (lambda v: Decimal(str(v))) if legacy else float
    utc_clock = [
        datetime(2026, 1, 2, 14, 30, 2),  # 08:30:02 CST
        datetime(2026, 3, 9, 13, 30, 2),  # 08:30:02 CDT
        datetime(2026, 3, 9, 13, 30, 1),  # earlier than the row above
    ]
    frame = pd.DataFrame(
        {
            "executed_at": (
                pd.Series(utc_clock, dtype="datetime64[us]")
                if legacy
                else pd.Series(utc_clock, dtype="datetime64[us]").dt.tz_localize("UTC")
            ),
            "underlying_symbol": ["SPXW"] * 3,
            "expiry": [date(2026, 1, 2), date(2026, 3, 9), date(2026, 3, 13)],
            "strike": [num(5700.5), num(5800.0), num(5750.0)],
            "option_type": ["put", "call", "put"],
            "price": [num(1.25), num(2.5), num(0.75)],
            "size": pd.Series([3, 1, 2], dtype="int32"),
            "nbbo_bid": [num(1.2), None, num(0.7)],
            "nbbo_ask": [num(1.3), num(2.6), None],
            "delta": [num(-0.1), num(0.1), None],
            "gamma": [num(0.01), None, num(0.02)],
            "implied_volatility": [num(0.15), num(0.16), num(0.17)],
            "open_interest": pd.Series([10, 0, 5], dtype="int32"),
            "underlying_price": [num(5710.1), None, num(5712.2)],
            "canceled": [False, True, False],
        }
    )
    width = 39 if legacy else 42
    for i in range(width - frame.shape[1]):
        frame[f"filler_{i:02d}"] = "x"
    return frame


@pytest.mark.parametrize("layout", ["legacy", "modern"])
def test_normalize_gives_one_schema_for_both_layouts(layout):
    out = extract.normalize(raw_frame(layout))

    assert list(out.columns) == OUTPUT_COLUMNS
    for name in extract.NUMERIC_COLUMNS:
        assert out[name].dtype == "float64", name
    assert out["canceled"].dtype == bool
    assert out["is_0dte"].dtype == bool
    assert str(out["executed_at"].dtype) == "datetime64[us, UTC]"
    assert str(out["ct_ts"].dtype) == "datetime64[us]"
    assert str(out["expiry"].dtype) == "datetime64[us]"

    # Sorted by executed_at: the 13:30:01 row moves ahead of the 13:30:02 one.
    assert out["executed_at"].is_monotonic_increasing
    assert out["strike"].tolist() == [5700.5, 5750.0, 5800.0]
    # The CT clock is the UTC instant under each date's own offset.
    assert [t.isoformat() for t in out["ct_ts"]] == [
        "2026-01-02T08:30:02",  # CST, UTC-6
        "2026-03-09T08:30:01",  # CDT, UTC-5
        "2026-03-09T08:30:02",
    ]
    # 0DTE = expiry equals the CT trade date. The 03-09 call expires that day.
    assert out["is_0dte"].tolist() == [True, False, True]
    # Nulls stay NaN; nothing is invented.
    assert out["nbbo_bid"].isna().sum() == 1
    assert out["underlying_price"].isna().sum() == 1


def test_normalize_accepts_a_clock_in_the_session_time_zone():
    # DuckDB hands back a TIMESTAMPTZ in its session zone, not in UTC.
    frame = raw_frame("modern")
    frame["executed_at"] = frame["executed_at"].dt.tz_convert("America/New_York")
    out = extract.normalize(frame)
    assert str(out["executed_at"].dtype) == "datetime64[us, UTC]"
    assert out["ct_ts"].iloc[0].isoformat() == "2026-01-02T08:30:02"


def test_normalize_uses_the_ct_date_for_zero_dte_near_midnight_utc():
    # 02:00 UTC on 03-10 is 21:00 CDT on 03-09: the trade date is 03-09.
    frame = raw_frame("modern").iloc[:1].copy()
    frame["executed_at"] = pd.Series(
        [datetime(2026, 3, 10, 2, 0, 0)], dtype="datetime64[us]"
    ).dt.tz_localize("UTC")
    frame["expiry"] = [date(2026, 3, 9)]
    out = extract.normalize(frame)
    assert out["is_0dte"].tolist() == [True]


def test_normalize_orders_ties_the_same_way_every_time():
    frame = raw_frame("modern")
    frame["executed_at"] = frame["executed_at"].iloc[0]  # all three tie
    forward = extract.normalize(frame)
    backward = extract.normalize(frame.iloc[::-1].reset_index(drop=True))
    pd.testing.assert_frame_equal(forward, backward)


def test_normalize_names_a_missing_column():
    frame = raw_frame("modern").drop(columns=["delta", "gamma"])
    with pytest.raises(ValueError, match=r"missing.*delta.*gamma"):
        extract.normalize(frame)


def test_normalize_refuses_a_null_executed_at():
    frame = raw_frame("modern")
    frame.loc[1, "executed_at"] = pd.NaT
    with pytest.raises(ValueError, match="executed_at.*null"):
        extract.normalize(frame)


def test_normalize_reads_text_canceled_flags():
    frame = raw_frame("modern")
    frame["canceled"] = pd.Series(["f", "t", None], dtype="object")
    out = extract.normalize(frame)
    # A null flag is "not canceled". The row sort puts the 13:30:01 row first.
    assert out["canceled"].tolist() == [False, False, True]


def test_normalize_refuses_a_canceled_flag_it_cannot_read():
    frame = raw_frame("modern")
    frame["canceled"] = pd.Series(["f", "maybe", "f"], dtype="object")
    with pytest.raises(ValueError, match="canceled"):
        extract.normalize(frame)


# ── time-zone check ─────────────────────────────────────────────────────────


def normalized(day: str, rows: list[dict] | None = None) -> pd.DataFrame:
    """A normalized day (SPXW rows only), as extract_day sees it after the read."""
    rows = [r for r in (rows or good_day(day)) if r["underlying_symbol"] == "SPXW"]
    frame = pd.DataFrame(rows)
    return extract.normalize(frame)


def shifted(day: str, hours: float, *, first: bool, close: bool) -> pd.DataFrame:
    """The day with its first trade and/or its closing trades moved by some hours.

    `first` moves the one earliest non-canceled trade. `close` moves every trade
    from 14:00 CT on, so the busy minutes go with it.
    """
    frame = normalized(day)
    moved_rows = pd.Series(False, index=frame.index)
    if first:
        live = frame.index[~frame["canceled"]]
        moved_rows[frame.loc[live, "executed_at"].idxmin()] = True
    if close:
        moved_rows |= frame["ct_ts"].dt.hour >= 14
    moved = frame.copy()
    delta = pd.Timedelta(hours=hours)
    moved.loc[moved_rows, "executed_at"] += delta
    moved.loc[moved_rows, "ct_ts"] += delta
    return moved


def clock_off(day: str, hours: float) -> pd.DataFrame:
    """The whole day written `hours` off, as a time-zone mix-up does it."""
    frame = normalized(day)
    delta = pd.Timedelta(hours=hours)
    frame["executed_at"] += delta
    frame["ct_ts"] += delta
    return frame


def zero_dte_burst(day: str, minute: str, count: int, **kwargs) -> list[dict]:
    """The first-trade row a day needs, then `count` 0DTE trades in one minute."""
    return [trade(day, "08:30:05"), *busy_minute(day, minute, count, **kwargs)]


def zone_reason(day: str, rows: list[dict]) -> str | None:
    return extract.check_time_zone(normalized(day, rows), day)


def test_the_busy_minute_threshold_is_100():
    assert extract.BUSY_MINUTE_MIN_TRADES == 100


def test_a_good_day_passes_the_time_zone_check():
    assert extract.check_time_zone(normalized("2026-03-09"), "2026-03-09") is None


def test_stray_late_prints_do_not_sink_a_good_day():
    # Busy close minutes, then a few stray prints long after the close.
    day = "2026-03-09"
    rows = [
        trade(day, "08:30:02"),
        *busy_minute(day, "10:00"),  # an earlier busy minute is no problem
        *busy_minute(day, "14:58", 250),
        *busy_minute(day, "14:59", 400),
        trade(day, "15:04:10"),
        trade(day, "15:44:30"),
        trade(day, "16:55:00"),
    ]
    assert zone_reason(day, rows) is None


@pytest.mark.parametrize("hours", [5, -5])
def test_a_day_shifted_five_hours_fails_at_both_ends(hours):
    reason = extract.check_time_zone(clock_off("2026-03-09", hours), "2026-03-09")
    assert reason is not None
    assert "first trade" in reason
    assert "last busy 0DTE minute" in reason


@pytest.mark.parametrize("hours", [5, -5])
def test_a_shifted_first_trade_alone_fails(hours):
    day = shifted("2026-03-09", hours, first=True, close=False)
    reason = extract.check_time_zone(day, "2026-03-09")
    assert reason is not None
    assert "first trade" in reason
    assert "last busy 0DTE minute" not in reason


@pytest.mark.parametrize("hours", [5, -5])
def test_shifted_busy_minutes_alone_fail(hours):
    day = shifted("2026-03-09", hours, first=False, close=True)
    reason = extract.check_time_zone(day, "2026-03-09")
    assert reason is not None
    assert "last busy 0DTE minute" in reason
    assert "first trade" not in reason


@pytest.mark.parametrize(
    ("clock", "passes"),
    [
        ("08:29:59", False),
        ("08:30:00", True),
        ("08:35:59", True),  # the 08:35 minute is inside the window
        ("08:36:00", False),
    ],
)
def test_first_trade_window_edges(clock, passes):
    day = "2026-03-09"
    reason = zone_reason(day, [trade(day, clock), *busy_minute(day, "14:58")])
    assert (reason is None) is passes
    if not passes:
        assert "first trade" in reason


@pytest.mark.parametrize(
    ("minute", "passes"),
    [
        ("14:54", False),
        ("14:55", True),
        ("15:01", True),  # the end minute is inside the window
        ("15:02", False),
    ],
)
def test_last_busy_minute_window_edges(minute, passes):
    day = "2026-03-09"
    reason = zone_reason(day, zero_dte_burst(day, minute, 100))
    assert (reason is None) is passes
    if not passes:
        assert f"last busy 0DTE minute {minute} CT" in reason
        assert "14:55-15:01" in reason


@pytest.mark.parametrize(
    ("minute", "passes"),
    [
        ("11:54", False),
        ("11:55", True),
        ("11:59", True),
        ("12:01", True),  # close 12:00 CT: the 12:01 minute is inside
        ("12:02", False),
    ],
)
def test_last_busy_minute_window_edges_on_an_early_close(minute, passes):
    day = "2026-11-27"
    reason = zone_reason(day, zero_dte_burst(day, minute, 100))
    assert (reason is None) is passes
    if not passes:
        assert f"last busy 0DTE minute {minute} CT" in reason
        assert "11:55-12:01" in reason


def test_a_busy_minute_is_100_trades_not_99():
    day = "2026-03-09"
    assert zone_reason(day, zero_dte_burst(day, "14:58", 100)) is None
    reason = zone_reason(day, zero_dte_burst(day, "14:58", 99))
    assert reason is not None
    assert "no busy 0DTE minute" in reason
    # The reason names the busiest minute and its count.
    assert "14:58" in reason
    assert "99" in reason


def test_a_minute_of_99_is_skipped_for_the_last_minute_of_100():
    # 14:58 holds 99 (not busy); 14:50 holds 100. The last busy minute is 14:50.
    day = "2026-03-09"
    rows = [*zero_dte_burst(day, "14:58", 99), *busy_minute(day, "14:50")]
    reason = zone_reason(day, rows)
    assert reason is not None
    assert "last busy 0DTE minute 14:50 CT" in reason


def test_the_last_busy_minute_is_the_latest_not_the_first():
    day = "2026-03-09"
    rows = [*zero_dte_burst(day, "09:15", 100), *busy_minute(day, "14:59")]
    assert zone_reason(day, rows) is None


def test_trades_in_one_wall_clock_minute_make_a_busy_minute_not_a_100_second_span():
    # 60 trades at the end of 14:58 and 60 at the start of 14:59 sit within a few
    # seconds of each other, yet no CT minute holds 100.
    day = "2026-03-09"
    rows = [trade(day, "08:30:05")]
    rows += [trade(day, "14:58:59", strike=5000.0 + i) for i in range(60)]
    rows += [trade(day, "14:59:00", strike=6000.0 + i) for i in range(60)]
    reason = zone_reason(day, rows)
    assert reason is not None
    assert "no busy 0DTE minute" in reason


def test_canceled_trades_do_not_count_toward_a_busy_minute():
    day = "2026-03-09"
    # 99 real trades and one canceled print: 99 non-canceled, not busy.
    rows = [*zero_dte_burst(day, "14:58", 99), trade(day, "14:58:30", canceled=True)]
    reason = zone_reason(day, rows)
    assert reason is not None
    assert "no busy 0DTE minute" in reason


def test_a_canceled_burst_after_the_close_cannot_move_the_last_busy_minute():
    day = "2026-03-09"
    rows = [
        *zero_dte_burst(day, "14:58", 100),
        *busy_minute(day, "15:30", 150, canceled=True),
    ]
    assert zone_reason(day, rows) is None


def test_later_expiry_trades_do_not_make_a_busy_minute():
    # 60 0DTE and 60 later-expiry trades: 120 SPXW trades, 60 of them 0DTE.
    day = "2026-03-09"
    rows = [
        *zero_dte_burst(day, "14:58", 60),
        *busy_minute(day, "14:58", 60, expiry="2026-03-13"),
    ]
    reason = zone_reason(day, rows)
    assert reason is not None
    assert "no busy 0DTE minute" in reason


def test_a_day_with_no_busy_minute_fails_and_says_so():
    day = "2026-03-09"
    reason = zone_reason(day, [trade(day, "08:30:05"), trade(day, "14:58:00")])
    assert reason is not None
    assert "no busy 0DTE minute" in reason
    assert str(extract.BUSY_MINUTE_MIN_TRADES) in reason


def test_a_day_whose_busy_minutes_end_at_1440_fails():
    day = "2026-03-09"
    rows = [
        trade(day, "08:30:05"),
        *busy_minute(day, "14:39", 300),
        *busy_minute(day, "14:40", 300),
        # Sparse trades after, one or a few a minute, some of them in the window.
        trade(day, "14:56:10"),
        trade(day, "14:58:20"),
        trade(day, "15:00:30"),
    ]
    reason = zone_reason(day, rows)
    assert reason is not None
    assert "last busy 0DTE minute 14:40 CT" in reason
    assert "14:55-15:01" in reason
    assert "last 0DTE trade 15:00:30 CT" in reason  # labelled as the last trade


def test_a_canceled_print_cannot_fail_the_check():
    # good_day carries a canceled 08:29:30 print; the check reads real trades only.
    rows = [*good_day("2026-03-09"), trade("2026-03-09", "03:00:00", canceled=True)]
    assert extract.check_time_zone(normalized("2026-03-09", rows), "2026-03-09") is None


def test_a_day_with_no_zero_dte_trade_fails():
    rows = [trade("2026-03-09", "08:30:05", expiry="2026-03-13")]
    reason = extract.check_time_zone(normalized("2026-03-09", rows), "2026-03-09")
    assert reason is not None
    assert "no 0DTE" in reason


def test_a_day_with_only_canceled_trades_fails():
    rows = [trade("2026-03-09", "08:30:05", canceled=True)]
    reason = extract.check_time_zone(normalized("2026-03-09", rows), "2026-03-09")
    assert reason is not None
    assert "no non-canceled" in reason


def test_a_full_day_trade_pattern_fails_on_an_early_close_day():
    day = "2026-11-27"
    reason = zone_reason(day, zero_dte_burst(day, "14:58", 100))
    assert reason is not None
    assert "last busy 0DTE minute 14:58 CT" in reason


def test_stray_prints_after_an_early_close_do_not_sink_the_day():
    day = "2026-11-27"
    rows = [*zero_dte_burst(day, "11:58", 100), trade(day, "12:30:00")]
    assert zone_reason(day, rows) is None


def test_early_close_map_matches_the_app_calendar():
    """EARLY_CLOSE_CT is a copy of EARLY_CLOSE_DATES (src/data/marketHours.ts)."""
    source = (REPO_ROOT / "src" / "data" / "marketHours.ts").read_text()
    block = source.split("export const EARLY_CLOSE_DATES", 1)[1].split("\n]);", 1)[0]
    in_ts = {
        day: int(hour_et) - 1  # ET close hour -> CT close hour
        for day, hour_et in re.findall(r"\['(2026-\d\d-\d\d)',\s*(\d+)\]", block)
    }
    ours = {day: close.hour for day, close in extract.EARLY_CLOSE_CT.items()}
    assert in_ts, "the parser found no 2026 early closes in marketHours.ts"
    assert ours == in_ts
    assert all(close.minute == 0 for close in extract.EARLY_CLOSE_CT.values())


# ── session filter ──────────────────────────────────────────────────────────


def test_session_filter_keeps_0830_through_1505_and_every_flag():
    day = "2026-03-09"
    clocks = [
        "08:29:59.999999",
        "08:30:00",
        "12:00:00",
        "15:05:00",
        "15:05:00.000001",
    ]
    rows = [trade(day, c, canceled=(c == "12:00:00")) for c in clocks]
    kept = extract.keep_session(normalized(day, rows))
    assert [t.strftime("%H:%M:%S.%f") for t in kept["ct_ts"]] == [
        "08:30:00.000000",
        "12:00:00.000000",
        "15:05:00.000000",
    ]
    assert kept["canceled"].tolist() == [False, True, False]  # flag survives


# ── atomic write ────────────────────────────────────────────────────────────


def test_write_atomic_leaves_only_the_final_file(tmp_path):
    target = tmp_path / "2026-03-09.parquet"
    frame = normalized("2026-03-09")
    extract.write_atomic(frame, target)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["2026-03-09.parquet"]
    back = pd.read_parquet(target)
    assert list(back.columns) == OUTPUT_COLUMNS
    assert len(back) == len(frame)
    assert str(back["executed_at"].dtype) == "datetime64[us, UTC]"
    assert str(back["ct_ts"].dtype) == "datetime64[us]"


def test_a_failed_write_leaves_no_final_file_and_no_temp(tmp_path, monkeypatch):
    target = tmp_path / "2026-03-09.parquet"

    def die_midway(self, path, **kwargs):
        Path(path).write_bytes(b"PAR1-half-a-file")
        raise OSError("disk full")

    monkeypatch.setattr(pd.DataFrame, "to_parquet", die_midway)
    with pytest.raises(OSError, match="disk full"):
        extract.write_atomic(normalized("2026-03-09"), target)
    assert list(tmp_path.iterdir()) == []


def test_a_failed_rewrite_keeps_the_previous_file(tmp_path, monkeypatch):
    target = tmp_path / "2026-03-09.parquet"
    extract.write_atomic(normalized("2026-03-09"), target)
    before = target.read_bytes()

    def die_midway(self, path, **kwargs):
        Path(path).write_bytes(b"torn")
        raise OSError("killed")

    monkeypatch.setattr(pd.DataFrame, "to_parquet", die_midway)
    with pytest.raises(OSError, match="killed"):
        extract.write_atomic(normalized("2026-03-09"), target)
    assert target.read_bytes() == before
    assert [p.name for p in tmp_path.iterdir()] == ["2026-03-09.parquet"]


def test_a_temp_file_left_by_a_killed_run_is_overwritten(tmp_path):
    target = tmp_path / "2026-03-09.parquet"
    (tmp_path / "2026-03-09.parquet.tmp").write_bytes(b"left by a killed run")
    extract.write_atomic(normalized("2026-03-09"), target)
    assert [p.name for p in tmp_path.iterdir()] == ["2026-03-09.parquet"]
    assert len(pd.read_parquet(target)) > 0


# ── trading-hours guard ─────────────────────────────────────────────────────


def utc(year, month, day, hour, minute) -> datetime:
    return datetime(year, month, day, hour, minute, tzinfo=UTC)


@pytest.mark.parametrize(
    ("moment", "stops"),
    [
        # Monday 2026-01-05, CST (UTC-6): 07:59 CT is 13:59 UTC.
        (utc(2026, 1, 5, 13, 59), False),
        (utc(2026, 1, 5, 14, 0), True),  # 08:00 CT
        (utc(2026, 1, 5, 21, 29), True),  # 15:29 CT
        (utc(2026, 1, 5, 21, 30), False),  # 15:30 CT
        # Saturday 2026-01-10 at 10:00 CT: inside the hours, but not a weekday.
        (utc(2026, 1, 10, 16, 0), False),
        (utc(2026, 1, 11, 16, 0), False),  # Sunday
        # DST begins Sunday 2026-03-08. Monday 03-09 is CDT (UTC-5): 08:00 CT is
        # 13:00 UTC. A fixed UTC-6 clock would read 13:00 UTC as 07:00 and run.
        (utc(2026, 3, 9, 12, 59), False),  # 07:59 CT
        (utc(2026, 3, 9, 13, 0), True),  # 08:00 CT
        (utc(2026, 3, 9, 20, 29), True),  # 15:29 CT
        (utc(2026, 3, 9, 20, 30), False),  # 15:30 CT
        # DST ends Sunday 2026-11-01. Monday 11-02 is CST (UTC-6): 08:00 CT is
        # 14:00 UTC. A fixed UTC-5 clock would read 13:00 UTC as 08:00 and stop.
        (utc(2026, 11, 2, 13, 0), False),  # 07:00 CT
        (utc(2026, 11, 2, 13, 59), False),  # 07:59 CT
        (utc(2026, 11, 2, 14, 0), True),  # 08:00 CT
        (utc(2026, 11, 2, 21, 29), True),  # 15:29 CT
        (utc(2026, 11, 2, 21, 30), False),  # 15:30 CT
    ],
)
def test_trading_hours_guard(moment, stops):
    assert extract.in_trading_hours(moment) is stops


def test_the_guard_reads_a_moment_in_any_zone():
    ny = ZoneInfo("America/New_York")
    assert extract.in_trading_hours(datetime(2026, 3, 9, 9, 0, tzinfo=ny)) is True
    assert extract.in_trading_hours(datetime(2026, 3, 9, 8, 59, tzinfo=ny)) is False


def test_the_guard_refuses_a_naive_moment():
    with pytest.raises(ValueError, match="time zone"):
        extract.in_trading_hours(datetime(2026, 3, 9, 9, 0))


# ── manifest ────────────────────────────────────────────────────────────────


def entry(etag="abc", status="ok", reason="") -> dict[str, str]:
    return {
        "date": "2026-03-09",
        "etag": etag,
        "size_bytes": "123",
        "rows_read": "8",
        "rows": "6",
        "rows_0dte": "4",
        "status": status,
        "reason": reason,
    }


def tape_object(day="2026-03-09", etag="abc") -> extract.TapeObject:
    return extract.TapeObject(
        date=day, key=f"fulltape/{day}-fulltape.parquet", etag=etag, size=123
    )


def test_manifest_round_trips_and_leaves_no_temp(tmp_path):
    path = tmp_path / "manifest.csv"
    entries = {"2026-03-09": entry(), "2026-03-10": entry(reason='a, quoted "why"')}
    entries["2026-03-10"]["date"] = "2026-03-10"
    extract.save_manifest(path, entries)
    assert extract.load_manifest(path) == entries
    assert [p.name for p in tmp_path.iterdir()] == ["manifest.csv"]
    with path.open(newline="") as handle:
        assert next(csv.reader(handle)) == list(extract.MANIFEST_COLUMNS)


def test_a_failed_manifest_write_keeps_the_old_manifest(tmp_path, monkeypatch):
    path = tmp_path / "manifest.csv"
    extract.save_manifest(path, {"2026-03-09": entry()})
    before = path.read_bytes()

    def die(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(extract.os, "replace", die)
    with pytest.raises(OSError, match="disk full"):
        extract.save_manifest(path, {"2026-03-09": entry(etag="new")})
    assert path.read_bytes() == before
    assert [p.name for p in tmp_path.iterdir()] == ["manifest.csv"]


def test_utc_now_is_an_aware_utc_instant():
    now = extract.utc_now()
    assert now.utcoffset() == timedelta(0)
    assert abs(datetime.now(UTC) - now) < timedelta(seconds=5)


def test_a_missing_manifest_loads_empty(tmp_path):
    assert extract.load_manifest(tmp_path / "manifest.csv") == {}


def test_a_manifest_with_the_wrong_header_is_refused(tmp_path):
    path = tmp_path / "manifest.csv"
    path.write_text("date,etag\n2026-03-09,abc\n")
    with pytest.raises(ValueError, match="manifest"):
        extract.load_manifest(path)


def make_extract_file(data_dir: Path, day="2026-03-09") -> Path:
    path = extract.extract_path(data_dir, day)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x")
    return path


def test_a_new_day_is_extracted(tmp_path):
    assert extract.why_extract(tape_object(), {}, tmp_path) == "new"


def test_a_day_with_an_unchanged_etag_and_file_is_skipped(tmp_path):
    make_extract_file(tmp_path)
    assert extract.why_extract(tape_object(), {"2026-03-09": entry()}, tmp_path) is None


def test_a_day_whose_etag_moved_is_re_extracted(tmp_path):
    make_extract_file(tmp_path)
    manifest = {"2026-03-09": entry(etag="old")}
    reason = extract.why_extract(tape_object(etag="new"), manifest, tmp_path)
    assert reason is not None
    assert "etag changed" in reason


def test_a_day_whose_file_is_gone_is_re_extracted(tmp_path):
    reason = extract.why_extract(tape_object(), {"2026-03-09": entry()}, tmp_path)
    assert reason == "file missing"


def test_a_file_the_manifest_does_not_know_is_re_extracted(tmp_path):
    # With no ETag on record there is nothing to prove the file is current.
    make_extract_file(tmp_path)
    assert extract.why_extract(tape_object(), {}, tmp_path) == "new"


def test_a_malformed_day_with_an_unchanged_etag_is_skipped(tmp_path):
    manifest = {"2026-03-09": entry(status="malformed", reason="first trade late")}
    assert extract.why_extract(tape_object(), manifest, tmp_path) is None


def test_a_malformed_day_whose_etag_moved_is_looked_at_again(tmp_path):
    manifest = {"2026-03-09": entry(etag="old", status="malformed")}
    reason = extract.why_extract(tape_object(etag="new"), manifest, tmp_path)
    assert reason is not None
    assert "etag changed" in reason


# ── credentials ─────────────────────────────────────────────────────────────


def test_load_r2_env_copies_the_four_names_and_prints_nothing(monkeypatch, capsys):
    secret = "s3cr3t-value-that-must-never-print"
    names = (
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
        "R2_ENDPOINT_URL",
        "R2_BUCKET_FULLTAPE",
    )
    for name in names:
        monkeypatch.setenv(name, "stale")  # registers the restore
    fake = {name: f"{secret}-{name}" for name in names} | {"DATABASE_URL": "nope"}
    monkeypatch.setattr(extract, "load_env", lambda: fake)

    extract.load_r2_env()

    for name in names:
        assert os.environ[name] == f"{secret}-{name}"
    assert "DATABASE_URL" not in os.environ  # only the R2 names are copied
    assert secret not in capsys.readouterr().out


def test_load_r2_env_names_what_is_missing(monkeypatch):
    monkeypatch.setattr(extract, "load_env", lambda: {"R2_ENDPOINT_URL": "https://x"})
    with pytest.raises(RuntimeError, match="R2_ACCESS_KEY_ID") as err:
        extract.load_r2_env()
    assert "https://x" not in str(err.value)


# ── end to end: listing, real DuckDB over local files, manifest ─────────────


class FakeS3:
    """boto3's S3 client for one `list_objects_v2` paginator, over fixed pages."""

    def __init__(self, pages: list[list[dict]]):
        self.pages = pages
        self.calls: list[dict] = []

    def get_paginator(self, name: str) -> FakeS3:
        assert name == "list_objects_v2"
        return self

    def paginate(self, **kwargs):
        self.calls.append(kwargs)
        return [{"Contents": page} for page in self.pages]


def listed(day: str, etag: str, size: int = 1000) -> dict:
    return {
        "Key": f"fulltape/{day}-fulltape.parquet",
        "ETag": f'"{etag}"',
        "Size": size,
    }


@pytest.fixture
def lab(tmp_path, monkeypatch):
    """Fake R2 listing, a local tape folder, a recording connection factory."""
    for name, value in (
        ("R2_ACCESS_KEY_ID", "key-id"),
        ("R2_SECRET_ACCESS_KEY", "secret"),
        ("R2_ENDPOINT_URL", "https://acct.example.invalid"),
        ("R2_BUCKET_FULLTAPE", "bucket"),
    ):
        monkeypatch.setenv(name, value)
    r2._r2_storage_options.cache_clear()

    class Lab:
        tape_dir = tmp_path / "tape"
        data_dir = tmp_path / "out"
        s3 = FakeS3([])
        connections: list[dict] = []
        opened: list[str] = []
        pauses: list[float] = []

    Lab.connections = []
    Lab.opened = []
    Lab.pauses = []

    def client(service, **kwargs):
        assert service == "s3"
        Lab.client_kwargs = kwargs
        return Lab.s3

    def connection(threads=None, memory_limit=None):
        Lab.connections.append({"threads": threads, "memory_limit": memory_limit})
        return duckdb.connect()

    def url(day: str) -> str:
        Lab.opened.append(day)
        return str(Lab.tape_dir / f"{day}-fulltape.parquet")

    monkeypatch.setattr(boto3, "client", client)
    monkeypatch.setattr(r2, "fulltape_connection", connection)
    monkeypatch.setattr(r2, "r2_url", url)
    # The pause before a read retry is recorded, never slept.
    monkeypatch.setattr(extract, "sleep", Lab.pauses.append)
    # A Sunday: the hours guard stays out of the way unless a test moves it.
    monkeypatch.setattr(extract, "utc_now", lambda: utc(2026, 3, 8, 15, 0))
    yield Lab
    r2._r2_storage_options.cache_clear()


def run(lab, start="2026-01-01", end="2026-12-31", force=False) -> int:
    return extract.run(start, end, lab.data_dir, force=force)


def test_listing_keeps_landed_days_in_range_with_etag_and_size(lab):
    lab.s3.pages = [
        [
            listed("2026-03-10", "bbb", 20),
            {
                "Key": "fulltape/_superseded/2026-03-09-abc.parquet",
                "ETag": '"x"',
                "Size": 1,
            },
            {"Key": "fulltape/_unavailable/2026-03-11.json", "ETag": '"y"', "Size": 1},
            # Only the exact landed-day key counts, not a stray copy beside it.
            {
                "Key": "fulltape/2026-03-12-fulltape.parquet.bak",
                "ETag": '"z"',
                "Size": 1,
            },
        ],
        [
            listed("2026-03-09", "aaa", 10),
            listed("2025-12-31", "old"),
            listed("2027-01-04", "new"),
        ],
    ]
    days = extract.list_tape_days("2026-01-02", "2026-12-10")
    assert days == [
        extract.TapeObject(
            "2026-03-09", "fulltape/2026-03-09-fulltape.parquet", "aaa", 10
        ),
        extract.TapeObject(
            "2026-03-10", "fulltape/2026-03-10-fulltape.parquet", "bbb", 20
        ),
    ]
    assert lab.s3.calls == [{"Bucket": "bucket", "Prefix": "fulltape/"}]


def test_the_client_is_built_for_r2_from_the_loaded_credentials(lab):
    extract.list_tape_days("2026-01-02", "2026-12-10")
    kwargs = lab.client_kwargs
    assert kwargs["endpoint_url"] == "https://acct.example.invalid"
    assert kwargs["aws_access_key_id"] == "key-id"
    assert kwargs["aws_secret_access_key"] == "secret"
    assert kwargs["region_name"] == "auto"
    assert kwargs["config"].s3["addressing_style"] == "path"


def test_a_listing_failure_surfaces_and_writes_nothing(lab):
    class Broken:
        def get_paginator(self, name):
            raise RuntimeError("R2 listing failed")

    lab.s3 = Broken()
    with pytest.raises(RuntimeError, match="R2 listing failed"):
        run(lab)
    assert not lab.data_dir.exists() or list(lab.data_dir.rglob("*")) == []


def test_run_extracts_both_layouts_and_records_the_manifest(lab, capsys):
    write_tape(
        lab.tape_dir / "2026-03-09-fulltape.parquet", good_day("2026-03-09"), "legacy"
    )
    write_tape(
        lab.tape_dir / "2026-05-04-fulltape.parquet", good_day("2026-05-04"), "modern"
    )
    lab.s3.pages = [
        [listed("2026-03-09", "aaa", 111), listed("2026-05-04", "bbb", 222)]
    ]

    assert run(lab) == 0

    # One day at a time through the capped connection.
    assert lab.connections == [{"threads": 4, "memory_limit": "6GiB"}] * 2
    spxw = lab.data_dir / "spxw"
    assert sorted(p.name for p in spxw.iterdir()) == [
        "2026-03-09.parquet",
        "2026-05-04.parquet",
    ]
    for day in ("2026-03-09", "2026-05-04"):
        out = pd.read_parquet(spxw / f"{day}.parquet")
        assert list(out.columns) == OUTPUT_COLUMNS
        assert set(out["underlying_symbol"]) == {"SPXW"}  # SPX and SPY are gone
        assert len(out) == GOOD_DAY_ROWS_KEPT
        assert int(out["is_0dte"].sum()) == GOOD_DAY_ROWS_0DTE
        assert int(out["canceled"].sum()) == 1  # the canceled print is kept, flagged
        assert out["executed_at"].is_monotonic_increasing
        assert out["ct_ts"].min().time() >= time(8, 30)
        assert out["ct_ts"].max().time() <= time(15, 5)
        for name in extract.NUMERIC_COLUMNS:
            assert out[name].dtype == "float64"
        # The NULL spot survives as NaN for the readings to filter.
        assert out["underlying_price"].isna().sum() == 1
        assert out["ct_ts"].iloc[0] == pd.Timestamp(f"{day} 08:30:02")

    manifest = extract.load_manifest(lab.data_dir / "manifest.csv")
    assert manifest["2026-03-09"] == {
        "date": "2026-03-09",
        "etag": "aaa",
        "size_bytes": "111",
        "rows_read": str(GOOD_DAY_ROWS_READ),
        "rows": str(GOOD_DAY_ROWS_KEPT),
        "rows_0dte": str(GOOD_DAY_ROWS_0DTE),
        "status": "ok",
        "reason": "",
    }
    assert manifest["2026-05-04"]["etag"] == "bbb"

    log = capsys.readouterr().out
    assert (
        f"2026-03-09 ok rows={GOOD_DAY_ROWS_KEPT} rows_0dte={GOOD_DAY_ROWS_0DTE} "
        "time_check=pass secs="
    ) in log
    assert "R2_" not in log
    assert "secret" not in log


def test_run_skips_days_already_extracted_and_opens_no_connection(lab, capsys):
    write_tape(
        lab.tape_dir / "2026-03-09-fulltape.parquet", good_day("2026-03-09"), "legacy"
    )
    lab.s3.pages = [[listed("2026-03-09", "aaa")]]
    assert run(lab) == 0
    lab.connections.clear()
    capsys.readouterr()

    assert run(lab) == 0
    assert lab.connections == []
    assert "2026-03-09 skip" in capsys.readouterr().out


def test_run_re_extracts_a_day_whose_etag_changed(lab, capsys):
    path = lab.tape_dir / "2026-03-09-fulltape.parquet"
    write_tape(path, good_day("2026-03-09"), "legacy")
    lab.s3.pages = [[listed("2026-03-09", "aaa")]]
    assert run(lab) == 0
    first = pd.read_parquet(lab.data_dir / "spxw" / "2026-03-09.parquet")

    # UW re-lands the day with one more trade; the ETag moves.
    extra = good_day("2026-03-09") + [trade("2026-03-09", "13:00:00", strike=5600.0)]
    write_tape(path, extra, "legacy")
    lab.s3.pages = [[listed("2026-03-09", "bbb")]]
    capsys.readouterr()
    assert run(lab) == 0

    second = pd.read_parquet(lab.data_dir / "spxw" / "2026-03-09.parquet")
    assert len(second) == len(first) + 1
    manifest = extract.load_manifest(lab.data_dir / "manifest.csv")
    assert manifest["2026-03-09"]["etag"] == "bbb"
    assert manifest["2026-03-09"]["rows"] == str(len(first) + 1)
    assert "etag changed" in capsys.readouterr().out


def test_run_flags_a_shifted_day_malformed_and_writes_nothing(lab, capsys):
    day = "2026-03-09"
    # The clock is five hours off: the CT wall clock was written as UTC.
    rows = []
    for row in good_day(day):
        row = dict(row)
        row["executed_at"] = row["executed_at"] + pd.Timedelta(hours=5).to_pytimedelta()
        rows.append(row)
    write_tape(lab.tape_dir / f"{day}-fulltape.parquet", rows, "modern")
    lab.s3.pages = [[listed(day, "aaa")]]

    assert run(lab) == 0

    assert not (lab.data_dir / "spxw" / f"{day}.parquet").exists()
    manifest = extract.load_manifest(lab.data_dir / "manifest.csv")
    assert manifest[day]["status"] == "malformed"
    assert "first trade" in manifest[day]["reason"]
    assert "last busy 0DTE minute" in manifest[day]["reason"]
    assert manifest[day]["rows"] == "0"
    assert manifest[day]["rows_read"] == str(GOOD_DAY_ROWS_READ)
    out = capsys.readouterr().out
    assert f"{day} MALFORMED" in out
    # The summary lists it, with its reason.
    assert out.rstrip().splitlines()[-1].startswith(f"  malformed {day}:")

    # An unchanged ETag is not looked at again.
    lab.connections.clear()
    assert run(lab) == 0
    assert lab.connections == []


def test_run_extracts_a_day_with_stray_late_prints(lab):
    # A busy close, then a few stray 0DTE prints long after it.
    day = "2026-03-09"
    strays = [trade(day, "15:04:00"), trade(day, "15:44:00"), trade(day, "16:55:00")]
    write_tape(
        lab.tape_dir / f"{day}-fulltape.parquet", [*good_day(day), *strays], "modern"
    )
    lab.s3.pages = [[listed(day, "aaa")]]

    assert run(lab) == 0

    row = extract.load_manifest(lab.data_dir / "manifest.csv")[day]
    assert row["status"] == extract.STATUS_OK
    assert row["reason"] == ""
    assert row["rows_read"] == str(GOOD_DAY_ROWS_READ + 3)
    # The 15:04 print is inside the kept hours; 15:44 and 16:55 are not.
    assert row["rows"] == str(GOOD_DAY_ROWS_KEPT + 1)
    assert (lab.data_dir / "spxw" / f"{day}.parquet").exists()


def test_the_time_check_runs_before_the_time_filter(lab):
    # The 08:20 print is outside the kept hours. Were the filter to run first it
    # would vanish and the day would pass; the check sees it and flags the day.
    day = "2026-03-09"
    rows = [
        trade(day, "08:20:00"),
        trade(day, "08:31:00"),
        *busy_minute(day, "14:59"),
    ]
    write_tape(lab.tape_dir / f"{day}-fulltape.parquet", rows, "modern")
    lab.s3.pages = [[listed(day, "aaa")]]

    assert run(lab) == 0

    row = extract.load_manifest(lab.data_dir / "manifest.csv")[day]
    assert row["status"] == extract.STATUS_MALFORMED
    assert "first trade 08:20:00" in row["reason"]


def test_a_day_that_turns_malformed_loses_its_old_extract(lab):
    day = "2026-03-09"
    path = lab.tape_dir / f"{day}-fulltape.parquet"
    write_tape(path, good_day(day), "modern")
    lab.s3.pages = [[listed(day, "aaa")]]
    assert run(lab) == 0
    assert (lab.data_dir / "spxw" / f"{day}.parquet").exists()

    bad = [
        dict(r, executed_at=r["executed_at"] + pd.Timedelta(hours=-5).to_pytimedelta())
        for r in good_day(day)
    ]
    write_tape(path, bad, "modern")
    lab.s3.pages = [[listed(day, "bbb")]]
    assert run(lab) == 0
    # A file in spxw/ always means the day passed its check.
    assert not (lab.data_dir / "spxw" / f"{day}.parquet").exists()
    assert (
        extract.load_manifest(lab.data_dir / "manifest.csv")[day]["status"]
        == "malformed"
    )


def test_a_malformed_day_whose_manifest_row_is_gone_is_extracted_again(lab):
    day = "2026-03-09"
    path = lab.tape_dir / f"{day}-fulltape.parquet"
    five_hours = timedelta(hours=5)
    shifted_rows = [
        dict(r, executed_at=r["executed_at"] + five_hours) for r in good_day(day)
    ]
    write_tape(path, shifted_rows, "modern")
    lab.s3.pages = [[listed(day, "aaa")]]
    manifest_path = lab.data_dir / "manifest.csv"
    assert run(lab) == 0
    manifest = extract.load_manifest(manifest_path)
    assert manifest[day]["status"] == extract.STATUS_MALFORMED

    # The day has no file to delete, and it stays skipped while its ETag holds.
    lab.connections.clear()
    assert run(lab) == 0
    assert lab.connections == []

    # Deleting its manifest row is what redoes it.
    del manifest[day]
    extract.save_manifest(manifest_path, manifest)
    write_tape(path, good_day(day), "modern")  # same ETag, now a good tape
    assert run(lab) == 0
    assert len(lab.connections) == 1
    assert extract.load_manifest(manifest_path)[day]["status"] == extract.STATUS_OK
    assert (lab.data_dir / "spxw" / f"{day}.parquet").exists()


def test_help_says_a_day_is_redone_by_deleting_its_manifest_row(capsys):
    with pytest.raises(SystemExit) as err:
        extract.main(["--help"])
    assert err.value.code == 0
    text = " ".join(capsys.readouterr().out.split())
    assert "delete its row from manifest.csv" in text
    assert "delete its file" not in text


def test_the_listing_pattern_matches_the_key_r2_url_reads(monkeypatch):
    # One prefix for the listing and for the read: r2.KEY_PREFIX.
    monkeypatch.setenv("R2_BUCKET_FULLTAPE", "bucket")
    key = r2.r2_url("2026-03-09").removeprefix("s3://bucket/")
    assert key.startswith(r2.KEY_PREFIX)
    assert extract._LANDED_KEY.fullmatch(key)


class FlakyConnection:
    """A real DuckDB connection whose reads of chosen days fail a set number of times."""

    def __init__(self, inner, fails_by_day: dict[str, int]):
        self.inner = inner
        self.fails_by_day = fails_by_day

    def execute(self, sql, params=None):
        for day, left in self.fails_by_day.items():
            if left > 0 and day in params[0]:
                self.fails_by_day[day] = left - 1
                raise duckdb.IOException("HTTP GET error: connection reset by peer")
        return self.inner.execute(sql, params)

    def close(self):
        self.inner.close()


def flaky_reads(
    lab, monkeypatch, fails_by_day: dict[str, int]
) -> list[FlakyConnection]:
    opened: list[FlakyConnection] = []

    def connection(threads=None, memory_limit=None):
        lab.connections.append({"threads": threads, "memory_limit": memory_limit})
        opened.append(FlakyConnection(duckdb.connect(), fails_by_day))
        return opened[-1]

    monkeypatch.setattr(r2, "fulltape_connection", connection)
    return opened


def test_a_read_that_fails_once_is_retried_after_a_pause(lab, monkeypatch, capsys):
    two_days(lab)
    flaky_reads(lab, monkeypatch, {"2026-03-10": 1})

    assert run(lab) == 0

    # Day 1 read once; day 2 read twice. One pause, between its two reads.
    assert len(lab.connections) == 3
    assert lab.pauses == [extract.READ_RETRY_PAUSE_SECS]
    assert 0 < extract.READ_RETRY_PAUSE_SECS <= 10
    manifest = extract.load_manifest(lab.data_dir / "manifest.csv")
    assert {d: manifest[d]["status"] for d in manifest} == {
        "2026-03-09": extract.STATUS_OK,
        "2026-03-10": extract.STATUS_OK,
    }
    assert (lab.data_dir / "spxw" / "2026-03-10.parquet").exists()
    out = capsys.readouterr().out
    assert "2026-03-10 read failed (IOException), retrying" in out
    assert "2026-03-10 ok" in out


def test_a_read_that_fails_twice_aborts_with_the_same_error(lab, monkeypatch):
    two_days(lab)
    flaky_reads(lab, monkeypatch, {"2026-03-10": 2})

    with pytest.raises(duckdb.IOException, match="connection reset by peer"):
        run(lab)

    # One retry, not more; the earlier day is kept; the failed day leaves nothing.
    assert lab.pauses == [extract.READ_RETRY_PAUSE_SECS]
    assert (lab.data_dir / "spxw" / "2026-03-09.parquet").exists()
    assert not (lab.data_dir / "spxw" / "2026-03-10.parquet").exists()
    assert list(extract.load_manifest(lab.data_dir / "manifest.csv")) == ["2026-03-09"]
    assert not list(lab.data_dir.rglob("*.tmp"))


def test_a_failed_read_keeps_earlier_days_and_records_nothing_for_the_failed_one(lab):
    write_tape(
        lab.tape_dir / "2026-03-09-fulltape.parquet", good_day("2026-03-09"), "legacy"
    )
    # 2026-03-10 has no file: DuckDB fails to open it, as a dropped R2 read would.
    lab.s3.pages = [[listed("2026-03-09", "aaa"), listed("2026-03-10", "bbb")]]

    with pytest.raises(duckdb.IOException):
        run(lab)

    assert (lab.data_dir / "spxw" / "2026-03-09.parquet").exists()
    assert not (lab.data_dir / "spxw" / "2026-03-10.parquet").exists()
    manifest = extract.load_manifest(lab.data_dir / "manifest.csv")
    assert list(manifest) == ["2026-03-09"]
    # The tmp file of the failed day is not left behind.
    assert not list(lab.data_dir.rglob("*.tmp"))


def test_a_tape_missing_a_column_fails_the_day_by_name(lab):
    path = lab.tape_dir / "2026-03-09-fulltape.parquet"
    write_tape(path, good_day("2026-03-09"), "modern")
    table = pq.read_table(path).drop_columns(["delta"])
    pq.write_table(table, path)
    lab.s3.pages = [[listed("2026-03-09", "aaa")]]
    with pytest.raises(duckdb.BinderException, match="delta"):
        run(lab)
    assert not (lab.data_dir / "spxw" / "2026-03-09.parquet").exists()


def test_a_tape_with_no_spxw_rows_is_malformed_not_a_crash(lab):
    day = "2026-03-09"
    rows = [trade(day, "09:00:00", symbol="SPY"), trade(day, "10:00:00", symbol="SPX")]
    write_tape(lab.tape_dir / f"{day}-fulltape.parquet", rows, "legacy")
    lab.s3.pages = [[listed(day, "aaa")]]

    assert run(lab) == 0

    row = extract.load_manifest(lab.data_dir / "manifest.csv")[day]
    assert (row["status"], row["rows_read"], row["rows"]) == (
        extract.STATUS_MALFORMED,
        "0",
        "0",
    )
    assert "no non-canceled SPXW trades" in row["reason"]
    assert not (lab.data_dir / "spxw" / f"{day}.parquet").exists()


def test_an_empty_range_is_an_error_not_a_quiet_success(lab, capsys):
    lab.s3.pages = [[listed("2025-06-02", "old")]]
    assert run(lab, "2026-01-02", "2026-12-10") == 1
    assert "no tape days" in capsys.readouterr().out


# ── the guard inside the run ────────────────────────────────────────────────


def two_days(lab):
    for day in ("2026-03-09", "2026-03-10"):
        write_tape(lab.tape_dir / f"{day}-fulltape.parquet", good_day(day), "modern")
    lab.s3.pages = [[listed("2026-03-09", "aaa"), listed("2026-03-10", "bbb")]]


def test_run_checks_the_clock_before_each_day(lab, monkeypatch, capsys):
    two_days(lab)
    clock = iter([utc(2026, 3, 9, 12, 59), utc(2026, 3, 9, 13, 0)])  # 07:59, 08:00 CDT
    monkeypatch.setattr(extract, "utc_now", lambda: next(clock))

    code = run(lab)

    assert code == extract.EXIT_TRADING_HOURS
    # The first day ran; the second never started.
    assert (lab.data_dir / "spxw" / "2026-03-09.parquet").exists()
    assert not (lab.data_dir / "spxw" / "2026-03-10.parquet").exists()
    assert list(extract.load_manifest(lab.data_dir / "manifest.csv")) == ["2026-03-09"]
    out = capsys.readouterr().out
    assert "trading hours" in out
    assert "2026-03-10" in out.rstrip().splitlines()[-1]


def test_run_stops_before_the_first_day_when_started_in_hours(lab, monkeypatch):
    two_days(lab)
    monkeypatch.setattr(extract, "utc_now", lambda: utc(2026, 3, 9, 15, 0))  # 10:00 CDT
    assert run(lab) == extract.EXIT_TRADING_HOURS
    assert lab.connections == []


def test_force_runs_through_the_trading_hours(lab, monkeypatch):
    two_days(lab)
    monkeypatch.setattr(extract, "utc_now", lambda: utc(2026, 3, 9, 15, 0))
    assert run(lab, force=True) == 0
    assert len(lab.connections) == 2


def test_a_finished_range_exits_clean_even_inside_the_hours(lab, monkeypatch):
    two_days(lab)
    assert run(lab) == 0
    monkeypatch.setattr(extract, "utc_now", lambda: utc(2026, 3, 9, 15, 0))
    assert run(lab) == 0  # nothing left to extract, so nothing to guard


# ── command line ────────────────────────────────────────────────────────────


def test_main_passes_the_flags_through_and_loads_credentials(monkeypatch, tmp_path):
    seen = {}
    monkeypatch.setattr(extract, "load_r2_env", lambda: seen.setdefault("env", True))

    def fake_run(start, end, data_dir, force=False):
        seen.update(start=start, end=end, data_dir=data_dir, force=force)
        return 7

    monkeypatch.setattr(extract, "run", fake_run)
    code = extract.main(
        [
            "--start",
            "2026-02-02",
            "--end",
            "2026-02-06",
            "--force",
            "--data-dir",
            str(tmp_path),
        ]
    )
    assert code == 7
    assert seen == {
        "env": True,
        "start": "2026-02-02",
        "end": "2026-02-06",
        "data_dir": tmp_path,
        "force": True,
    }


def test_main_reports_missing_credentials_without_a_traceback(monkeypatch, capsys):
    def no_credentials():
        raise RuntimeError("Missing R2 settings: R2_ACCESS_KEY_ID")

    def must_not_run(*args, **kwargs):
        raise AssertionError("must not run without credentials")

    monkeypatch.setattr(extract, "load_r2_env", no_credentials)
    monkeypatch.setattr(extract, "run", must_not_run)
    assert extract.main([]) == extract.EXIT_ERROR
    assert "Missing R2 settings: R2_ACCESS_KEY_ID" in capsys.readouterr().err


def test_main_defaults_to_the_study_range_and_the_repo_data_dir(monkeypatch):
    seen = {}
    monkeypatch.setattr(extract, "load_r2_env", lambda: None)
    monkeypatch.setattr(
        extract,
        "run",
        lambda start, end, data_dir, force=False: (
            seen.update(start=start, end=end, data_dir=data_dir, force=force) or 0
        ),
    )
    extract.main([])
    assert seen["start"] == "2026-01-02"
    assert seen["end"] == "2026-12-10"
    assert seen["force"] is False
    assert seen["data_dir"] == REPO_ROOT / "ml" / "data" / "spread_regime"


@pytest.mark.parametrize(
    "argv",
    [
        ["--start", "2026-13-01"],
        ["--end", "soon"],
        ["--start", "2026-06-02", "--end", "2026-06-01"],
    ],
)
def test_main_refuses_a_bad_date_range_before_touching_r2(monkeypatch, argv):
    def explode():
        raise AssertionError("must not load credentials for a bad range")

    monkeypatch.setattr(extract, "load_r2_env", explode)
    with pytest.raises(SystemExit) as err:
        extract.main(argv)
    assert err.value.code == 2
