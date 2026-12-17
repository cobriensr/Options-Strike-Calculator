"""Tests for src.spread_regime.features: the day readings and the old-study port.

Every reading runs on a synthetic day built so the answer is known by hand.
Nothing here reaches R2, a database or the network: the Cboe download is a
patched `requests.get`, and `get_connection` is a patched module function that
returns a fake connection (or raises if a test must not connect).

Time helpers: `at(mfo)` is the CT clock `mfo` minutes after 08:30, the
scorecard's own minute axis, so the port's minute numbers read directly.
"""

from __future__ import annotations

import csv
import math
import re
from datetime import UTC, date, datetime
from pathlib import Path

import pandas as pd
import pytest

from src.spread_regime import extract, features

REPO_ROOT = Path(__file__).resolve().parents[2]
DAY = "2026-03-10"
NAN = float("nan")


# ── Synthetic extract rows ──────────────────────────────────────────────────


def at(mfo: int, sec: int = 10) -> str:
    """The CT clock mfo minutes after 08:30, e.g. at(0) = '08:30:10'."""
    total = 510 + mfo
    return f"{total // 60:02d}:{total % 60:02d}:{sec:02d}"


def row(
    clock: str,
    *,
    kind: str = "put",
    strike: float = 7000.0,
    spot: float = 7000.0,
    gamma: float = NAN,
    oi: float = NAN,
    iv: float = NAN,
    canceled: bool = False,
    dte0: bool = True,
    day: str = DAY,
) -> dict:
    return {
        "ct_ts": f"{day} {clock}",
        "underlying_symbol": "SPXW",
        "option_type": kind,
        "strike": strike,
        "gamma": gamma,
        "implied_volatility": iv,
        "open_interest": oi,
        "underlying_price": spot,
        "canceled": canceled,
        "is_0dte": dte0,
    }


def spot_print(mfo: int, spot: float, **kw) -> dict:
    """A trade that carries only a spot: no gamma, OI or IV."""
    sec = kw.pop("sec", 10)
    return row(at(mfo, sec), spot=spot, **kw)


def iv_put(clock: str, iv: float, **kw) -> dict:
    return row(clock, iv=iv, **kw)


def frame(*groups) -> pd.DataFrame:
    """A day in the extract's dtypes, in time order (a stable sort)."""
    rows = []
    for group in groups:
        rows.extend([group] if isinstance(group, dict) else group)
    out = pd.DataFrame(rows)
    out["ct_ts"] = pd.to_datetime(out["ct_ts"], format="ISO8601").astype(
        "datetime64[us]"
    )
    for name in (
        "strike",
        "gamma",
        "implied_volatility",
        "open_interest",
        "underlying_price",
    ):
        out[name] = out[name].astype("float64")
    out["canceled"] = out["canceled"].astype(bool)
    out["is_0dte"] = out["is_0dte"].astype(bool)
    return out.sort_values("ct_ts", kind="stable", ignore_index=True)


def bracket(spot: float = 7000.0) -> list[dict]:
    """An opening print (mfo 0) and a closing one (mfo 385, 14:55).

    The scorecard returns nothing for a day with no open or close spot, so the
    port tests need both.
    """
    return [spot_print(0, spot), spot_print(385, spot)]


# 21 prints: five red 30-minute candles; the six rounded blocks are 1 green,
# 5 red. Candle k covers mfo [30k, 30k+30); rounded block b covers
# mfo 0-15, 16-44, 45-75, 76-104, 105-135, 136-149 (DuckDB rounds half to even).
# The last print (mfo 385) gives the port its close.
RED_PATH = {
    0: 7000.0,
    15: 6998.0,
    16: 6999.0,
    29: 6996.0,
    30: 6995.0,
    44: 6990.0,
    45: 6991.0,
    59: 6989.0,
    60: 6988.0,
    75: 6995.0,
    76: 6996.0,
    89: 6985.0,
    90: 6984.0,
    104: 6985.0,
    105: 6986.0,
    119: 6983.0,
    120: 6982.0,
    135: 6980.0,
    136: 6981.0,
    149: 6970.0,
    385: 6960.0,
}


def path_rows(path: dict[int, float], **kw) -> list[dict]:
    return [spot_print(mfo, spot, **kw) for mfo, spot in path.items()]


def candle_rows(moves: list[tuple[float, float]]) -> list[dict]:
    """Three prints per 30-minute candle: its open, a wild middle one, its close.

    The middle print is far from both ends, so a high/low-based reading would
    disagree with the first-and-last rule.
    """
    out = []
    for k, (opened, closed) in enumerate(moves):
        start = 30 * k
        out.append(spot_print(start, opened, sec=5))
        out.append(spot_print(start + 10, 7100.0 if k % 2 else 6900.0))
        out.append(spot_print(start + 29, closed, sec=55))
    return out


# ── S0 ──────────────────────────────────────────────────────────────────────


def test_s0_is_the_last_valid_spot_before_0850():
    day = frame(
        row("08:49:30", spot=7000.0),
        row("08:49:40", spot=NAN),  # NULL spot
        row("08:49:45", spot=0.0),  # zero spot
        row("08:49:50", spot=7050.0, canceled=True),  # a canceled print
        row("08:50:00", spot=7100.0),  # known at 08:50, not before it
    )

    assert features.opening_spot(day) == 7000.0


def test_s0_uses_every_expiry():
    day = frame(
        row("08:40:00", spot=7000.0),
        row("08:45:00", spot=7003.0, dte0=False),
    )

    assert features.opening_spot(day) == 7003.0


def test_s0_is_nan_with_no_valid_spot_before_0850():
    day = frame(row("08:30:05", spot=NAN), row("08:51:00", spot=7000.0))

    assert math.isnan(features.opening_spot(day))


# ── G, gamma at the open ────────────────────────────────────────────────────


def opt(clock, kind, strike, gamma, oi, **kw):
    return row(clock, kind=kind, strike=strike, gamma=gamma, oi=oi, **kw)


def g_rows(day: str = DAY) -> list[dict]:
    """S0 = 7000, band 6930-7070. Exposure is gamma x OI of a contract's last trade.

    Band contracts (exposure): call 7000 2.0, call 7010 2.0, call 7020 1.0,
    put 7000 1.0, put 6990 3.0, put 6980 2.0. Net by strike: 7000 +1, 7010 +2,
    7020 +1, 6990 -3, 6980 -2 = -1.0; absolute total 11.0.
    """
    return [
        row("08:49:30", spot=7000.0, day=day),
        # call 7000: the first trade is superseded by the last (08:45).
        opt("08:31:00", "call", 7000.0, 0.001, 400.0, day=day),
        opt("08:45:00", "call", 7000.0, 0.002, 1000.0, day=day),
        opt("08:40:00", "put", 7000.0, 0.002, 500.0, day=day),
        opt("08:41:00", "call", 7010.0, 0.001, 2000.0, day=day),
        opt("08:42:00", "put", 6990.0, 0.003, 1000.0, day=day),
        opt("08:43:00", "call", 7020.0, 0.0005, 2000.0, day=day),
        opt("08:44:00", "put", 6980.0, 0.002, 1000.0, day=day),
        # Outside the band: a huge call at 7100 and a huge put at 6900.
        opt("08:46:00", "call", 7100.0, 0.01, 10000.0, day=day),
        opt("08:46:30", "put", 6900.0, 0.01, 10000.0, day=day),
        # Dropped by the input rules.
        opt("08:29:59", "call", 7030.0, 0.01, 10000.0, day=day),  # before 08:30
        opt("08:47:00", "put", 6995.0, 0.002, 0.0, day=day),  # OI = 0
        opt("08:47:10", "put", 6996.0, NAN, 900.0, day=day),  # no gamma
        opt("08:47:20", "put", 6985.0, 0.0, 900.0, day=day),  # gamma = 0
        opt("08:47:30", "call", 7005.0, 0.01, 5000.0, canceled=True, day=day),
        opt("08:47:40", "call", 7003.0, 0.01, 5000.0, dte0=False, day=day),
        opt("08:50:00", "call", 7001.0, 0.01, 5000.0, day=day),  # known at 08:50
    ]


def test_g_raw_and_g_norm_on_a_band_with_known_exposure():
    day = frame(g_rows())
    s0 = features.opening_spot(day)

    g = features.gamma_at_open(day, s0)

    assert s0 == 7000.0
    assert g["g_strikes"] == 5  # strikes, not contracts: 7000 has a call and a put
    assert g["g_norm"] == pytest.approx(-1.0 / 11.0)
    # net x S0^2 x 0.01 / 1e9 = -1 x 4.9e7 x 0.01 / 1e9
    assert g["g_raw"] == pytest.approx(-4.9e-4)
    assert -1.0 <= g["g_norm"] <= 1.0


def test_g_band_edges_are_included_and_one_point_past_is_not():
    def call(strike):
        return opt("08:40:00", "call", strike, 0.001, 1000.0)

    day = frame(
        row("08:49:30", spot=7000.0),
        # 1% of 7000 is 70: 6930 and 7070 are in, 6929 and 7071 are not.
        [call(s) for s in (6930.0, 7000.0, 7005.0, 7010.0, 7070.0)],
        [call(s) for s in (6929.0, 7071.0)],
    )

    g = features.gamma_at_open(day, 7000.0)

    assert g["g_strikes"] == 5
    assert g["g_norm"] == pytest.approx(1.0)  # only calls: net equals the total
    assert g["g_raw"] == pytest.approx(5.0 * 4.9e-4)


def test_g_is_missing_below_five_band_strikes():
    day = frame(
        row("08:49:30", spot=7000.0),
        [
            opt("08:40:00", "call", s, 0.001, 1000.0)
            for s in (6990.0, 7000.0, 7010.0, 7020.0)
        ],
    )

    g = features.gamma_at_open(day, 7000.0)

    assert g["g_strikes"] == 4
    assert math.isnan(g["g_raw"]) and math.isnan(g["g_norm"])


def test_g_is_missing_when_there_is_no_opening_spot():
    day = frame(opt("08:40:00", "call", 7000.0, 0.001, 1000.0))

    g = features.gamma_at_open(day, NAN)

    assert g["g_strikes"] == 0
    assert math.isnan(g["g_raw"]) and math.isnan(g["g_norm"])


# ── R, mostly red ───────────────────────────────────────────────────────────


RED, GREEN, FLAT = (7000.0, 6995.0), (7000.0, 7005.0), (7000.0, 7000.0)


@pytest.mark.parametrize(
    ("moves", "green", "red", "fires"),
    [
        ([RED] * 5, 0, 5, True),
        ([RED, RED, GREEN, RED, RED], 1, 4, True),  # one green is allowed
        ([RED, GREEN, RED, GREEN, RED], 2, 3, False),
        ([RED, RED, RED, RED, FLAT], 0, 4, True),  # a flat candle counts as neither
        ([RED, RED, RED, FLAT, FLAT], 0, 3, False),
        ([GREEN] * 5, 5, 0, False),
    ],
)
def test_r_counts_green_and_red_candles(moves, green, red, fires):
    out = features.mostly_red(frame(candle_rows(moves)))

    assert (out["r_green"], out["r_red"], out["r_fires"]) == (green, red, fires)
    assert isinstance(out["r_fires"], bool)
    assert out["r_candles"] == 5  # a flat candle is still a candle


def test_r_ignores_null_zero_canceled_rows_and_the_1100_print():
    day = frame(
        candle_rows([RED] * 5),
        # Later prints that would turn candle 1 green if they counted.
        spot_print(59, 0.0, sec=57),
        spot_print(59, NAN, sec=58),
        spot_print(59, 7500.0, sec=59, canceled=True),
        # A canceled first print for candle 2, a green candle that sits inside the
        # 11:00 minute alone and a green pre-open one: neither belongs to the five.
        spot_print(60, 6000.0, sec=1, canceled=True),
        row("11:00:00", spot=8000.0),
        row("11:00:30", spot=9000.0),
        row("11:29:00", spot=9500.0),
        row("08:29:00", spot=7000.0),
        row("08:29:30", spot=7500.0),
    )

    out = features.mostly_red(day)

    assert (out["r_green"], out["r_red"]) == (0, 5)
    assert out["r_candles"] == 5  # the 11:00 prints do not make a sixth candle


def test_r_reads_every_expiry():
    rows = candle_rows([RED] * 5)
    for r in rows[6:9]:  # candle 2 is built from non-0DTE trades only
        r["is_0dte"] = False

    out = features.mostly_red(frame(rows))

    assert (out["r_green"], out["r_red"], out["r_candles"]) == (0, 5, 5)
    assert out["r_fires"] is True


def test_r_is_missing_when_a_candle_has_no_spot_print():
    rows = candle_rows([RED] * 5)
    rows = rows[:6] + rows[9:]  # candle 2 has no prints at all

    out = features.mostly_red(frame(rows))

    # Four red candles would fire R; a candle that was never seen is not a candle
    # that failed to turn red, so the day has no reading.
    assert (out["r_green"], out["r_red"], out["r_candles"]) == (0, 4, 4)
    assert out["r_fires"] is pd.NA


def test_r_is_missing_when_the_opening_candle_has_no_spot_print():
    # The shape of one real short morning: no spot in the first candle.
    rows = candle_rows([RED] * 5)[3:]  # the 08:30 candle is gone

    out = features.mostly_red(frame(rows))

    assert (out["r_green"], out["r_red"], out["r_candles"]) == (0, 4, 4)
    assert out["r_fires"] is pd.NA


def test_r_candle_with_only_unusable_spots_does_not_count():
    rows = candle_rows([RED] * 5)
    for r, bad in zip(rows[6:9], (NAN, 0.0, 7000.0), strict=True):
        r["underlying_price"] = bad
    rows[8]["canceled"] = True  # a canceled print, a null one and a zero one

    out = features.mostly_red(frame(rows))

    assert (out["r_green"], out["r_red"], out["r_candles"]) == (0, 4, 4)
    assert out["r_fires"] is pd.NA


def test_r_does_not_count_a_print_at_1100_as_the_fifth_candle():
    rows = [*candle_rows([RED] * 4), row("11:05:00", spot=6000.0)]

    out = features.mostly_red(frame(rows))

    assert out["r_candles"] == 4
    assert out["r_fires"] is pd.NA


def test_r_is_missing_on_a_day_with_no_spot_at_all():
    out = features.mostly_red(frame(row("08:30:05", spot=NAN)))

    assert (out["r_green"], out["r_red"], out["r_candles"]) == (0, 0, 0)
    assert out["r_fires"] is pd.NA


def test_r_a_candle_with_one_print_is_flat_but_still_a_candle():
    # The 10:30 candle holds one print: first == last, so it is neither green nor red.
    rows = [*candle_rows([RED] * 4), spot_print(120, 7000.0)]

    out = features.mostly_red(frame(rows))

    assert (out["r_green"], out["r_red"], out["r_candles"]) == (0, 4, 5)
    assert out["r_fires"] is True


def test_r_on_the_red_path_reads_five_red_candles():
    out = features.mostly_red(frame(path_rows(RED_PATH)))

    assert (out["r_green"], out["r_red"], out["r_fires"]) == (0, 5, True)


# ── I, the put IV break ─────────────────────────────────────────────────────


def minute_clock(minute_of_day: int, sec: int = 15) -> str:
    return f"{minute_of_day // 60:02d}:{minute_of_day % 60:02d}:{sec:02d}"


def iv_day(
    values: dict[int, float],
    default: float = 0.20,
    last: int = 750,
    day: str = DAY,
):
    """One put per minute from 08:30 to `last`, IV `values` overriding `default`."""
    return frame(
        [
            iv_put(minute_clock(m), values.get(m, default), day=day)
            for m in range(510, last + 1)
        ]
    )


def iv_read(day_frame: pd.DataFrame, day: str = DAY) -> dict:
    return features.put_iv_break(features.put_iv_series(day_frame), day)


def test_i_breaks_at_a_known_minute_and_is_known_one_minute_later():
    # Reference high 0.21 at 09:10 (550). Threshold 0.21 x 1.02 = 0.2142.
    # 10:03 (603) at 0.214 is below it and 10:05 (605) equals the high.
    out = iv_read(iv_day({550: 0.21, 603: 0.214, 605: 0.21, 607: 0.22}))

    assert out["i_ref_hi"] == pytest.approx(0.21)
    assert out["i_break_minute"] == "10:07"
    assert out["i_known_at"] == "10:08"
    assert out["i_missing"] is False


def test_i_needs_a_value_strictly_above_the_threshold():
    # 0.5 x 1.02 is exactly 0.51 in floating point, so 0.51 at 10:20 sits on the
    # threshold and does not fire; the next value up at 10:25 does.
    out = iv_read(iv_day({550: 0.5, 620: 0.51, 625: 0.5101}))

    assert out["i_break_minute"] == "10:25"


def test_i_does_not_fire_when_nothing_clears_the_threshold():
    out = iv_read(iv_day({550: 0.21, 640: 0.2141}))

    assert out["i_break_minute"] is None and out["i_known_at"] is None
    assert out["i_missing"] is False
    assert out["i_ref_hi"] == pytest.approx(0.21)


def test_i_reference_window_includes_1000_and_the_break_window_includes_1230():
    # 10:00 (600) at 0.30 is part of the reference high: 0.29 at 10:05 is no break.
    out = iv_read(iv_day({600: 0.30, 605: 0.29}))
    assert out["i_break_minute"] is None
    assert out["i_ref_hi"] == pytest.approx(0.30)

    # 12:30 (750) is the last minute that can fire; it is known at 12:31.
    out = iv_read(iv_day({750: 0.25}))
    assert (out["i_break_minute"], out["i_known_at"]) == ("12:30", "12:31")

    # A trade at 12:31 is outside the series.
    series = features.put_iv_series(iv_day({751: 0.99}, last=751))
    assert series.index.max() == 750
    assert iv_read(iv_day({751: 0.99}, last=751))["i_break_minute"] is None


def test_i_value_is_the_median_of_the_qualifying_puts_in_that_minute():
    m = 540  # 09:00
    day = frame(
        iv_put(minute_clock(m, 5), 0.18),
        iv_put(minute_clock(m, 20), 0.30),
        iv_put(minute_clock(m, 40), 0.22),
        # 09:01: an even count takes the mean of the middle pair.
        iv_put(minute_clock(m + 1, 5), 0.20),
        iv_put(minute_clock(m + 1, 40), 0.24),
    )

    series = features.put_iv_series(day)

    assert series.loc[m] == pytest.approx(0.22)
    assert series.loc[m + 1] == pytest.approx(0.22)


def test_i_series_keeps_a_put_exactly_five_points_from_its_own_spot():
    m = 540
    kept = frame(
        iv_put(minute_clock(m), 0.20, strike=7005.0, spot=7000.0),
        iv_put(minute_clock(m + 1), 0.20, strike=6995.0, spot=7000.0),
    )

    series = features.put_iv_series(kept)

    assert series.loc[m] == pytest.approx(0.20)
    assert series.loc[m + 1] == pytest.approx(0.20)


@pytest.mark.parametrize(
    "bad",
    [
        {"kind": "call"},
        {"strike": 7006.0},  # 6 points from its own spot
        {"spot": 7010.0},  # strike 7000 is 10 below this trade's own spot
        {"canceled": True},
        {"dte0": False},
        {"spot": NAN},
        {"spot": 0.0, "strike": 3.0},  # within 5 points of a zero spot
        {"iv": 0.0},
        {"iv": 3.0},  # the rule is 0 < IV < 3
        {"iv": 3.5},
    ],
)
def test_i_series_drops_a_trade_that_fails_any_filter(bad):
    m = 540
    clock = minute_clock(m, 5)
    good = iv_put(clock, 0.20)
    other = {"iv": 0.90, **bad}
    # With the bad row wrongly kept the median would move off 0.20.
    day = frame(good, iv_put(clock, other.pop("iv"), **other))

    assert features.put_iv_series(day).loc[m] == pytest.approx(0.20)


def test_i_carries_a_value_forward_five_minutes_then_leaves_the_rest_missing():
    # Trades every minute to 10:00 (600), then a silence until 10:21 (621).
    rows = [iv_put(minute_clock(m), 0.20) for m in range(510, 601)]
    rows.append(iv_put(minute_clock(621), 0.25))

    series = features.put_iv_series(frame(rows))

    assert series.loc[600] == pytest.approx(0.20)
    assert all(series.loc[m] == pytest.approx(0.20) for m in range(601, 606))
    assert series.loc[606:620].isna().all()  # the gap beyond five minutes
    assert series.loc[621] == pytest.approx(0.25)
    # The break is the first real value that clears 0.204, never a gap minute.
    out = features.put_iv_break(series, DAY)
    assert (out["i_break_minute"], out["i_known_at"]) == ("10:21", "10:22")


def test_i_gap_of_five_minutes_is_filled_and_the_sixth_is_not():
    series = features.put_iv_series(
        frame(iv_put(minute_clock(510), 0.20), iv_put(minute_clock(517), 0.21))
    )

    assert series.loc[511:515].notna().all()  # five carried minutes
    assert math.isnan(series.loc[516])  # the sixth minute is missing
    assert series.loc[517] == pytest.approx(0.21)


def test_i_is_missing_for_the_day_when_the_reference_window_is_empty():
    # No qualifying put until 10:01 (601): the 08:30-10:00 window holds nothing,
    # and a later value that would be a "break" must not fire.
    out = iv_read(
        frame(iv_put(minute_clock(601), 0.30), iv_put(minute_clock(610), 0.40))
    )

    assert out["i_missing"] is True
    assert math.isnan(out["i_ref_hi"])
    assert out["i_break_minute"] is None and out["i_known_at"] is None


def test_i_is_missing_when_there_are_no_puts_at_all():
    assert iv_read(frame(spot_print(0, 7000.0)))["i_missing"] is True


# The live panel's window ends IVBREAK_WIN_END_BEFORE_CLOSE (150) minutes before
# the day's real close. On a half day (12:00 CT close) that is 09:30 CT, before
# the 10:00 start, so the day has no window and no break.
EARLY_CLOSE_DAYS = sorted(extract.EARLY_CLOSE_CT)


@pytest.mark.parametrize("day", EARLY_CLOSE_DAYS)
@pytest.mark.parametrize("break_minute", [601, 660, 719])
def test_i_has_no_break_window_on_an_early_close_day(day, break_minute):
    # IV jumps from 0.21 (reference high at 09:10) to 0.30 at `break_minute`: that
    # would fire on a full day, but a half day closes before the window opens.
    out = iv_read(iv_day({550: 0.21, break_minute: 0.30}, day=day), day)

    assert out["i_break_minute"] is None and out["i_known_at"] is None
    # The reference high is still read from the real 08:30-10:00 session.
    assert out["i_ref_hi"] == pytest.approx(0.21)
    assert out["i_missing"] is False


@pytest.mark.parametrize("break_minute", [601, 660, 719])
def test_i_still_breaks_at_the_same_minute_on_a_full_day(break_minute):
    out = iv_read(iv_day({550: 0.21, break_minute: 0.30}, day=DAY), DAY)

    assert out["i_break_minute"] == f"{break_minute // 60:02d}:{break_minute % 60:02d}"
    assert out["i_known_at"] == (
        f"{(break_minute + 1) // 60:02d}:{(break_minute + 1) % 60:02d}"
    )


def test_day_row_carries_the_early_close_window_into_the_stored_reading():
    break_at_11 = {550: 0.21, 660: 0.30}
    half, full = EARLY_CLOSE_DAYS[0], DAY

    half_row = features.day_row(half, iv_day(break_at_11, day=half))
    full_row = features.day_row(full, iv_day(break_at_11, day=full))

    assert half_row["i_break_minute"] is None and half_row["i_known_at"] is None
    assert (full_row["i_break_minute"], full_row["i_known_at"]) == ("11:00", "11:01")


# ── Settlement, close and the day's range ───────────────────────────────────


def test_settle_s_is_the_last_valid_spot_before_the_1500_close():
    day = frame(
        row("08:30:05", spot=7000.0),
        row("11:00:00", spot=7050.0),
        row("14:59:59", spot=7040.0),
        row("14:59:59.5", spot=7035.0, canceled=True),
        row("14:59:59.9", spot=0.0),
        row("15:00:00", spot=7100.0),
        row("15:03:00", spot=7200.0),
    )

    out = features.settlement(day, DAY)

    assert out["settle_s"] == 7040.0
    assert out["close_ct"] == "15:00" and out["early_close"] is False
    assert (out["day_open"], out["day_high"], out["day_low"]) == (
        7000.0,
        7050.0,
        7000.0,
    )


def test_settle_s_on_an_early_close_day_stops_at_1200():
    early = "2026-11-27"
    day = frame(
        row("08:30:05", spot=7000.0, day=early),
        row("11:59:00", spot=7010.0, day=early),
        row("12:00:00", spot=7090.0, day=early),
        row("14:00:00", spot=7300.0, day=early),
    )

    out = features.settlement(day, early)

    assert out["settle_s"] == 7010.0
    assert out["close_ct"] == "12:00" and out["early_close"] is True
    assert out["day_high"] == 7010.0


def test_settle_s_is_nan_with_no_valid_spot():
    out = features.settlement(frame(row("08:30:05", spot=NAN)), DAY)

    assert math.isnan(out["settle_s"])
    assert math.isnan(out["day_open"])
    assert out["close_ct"] == "15:00"


# ── The old-study port ──────────────────────────────────────────────────────


def test_port_ohlc_uses_the_scorecards_windows_and_ignores_null_and_zero_spot():
    day = frame(
        spot_print(0, 7000.0),
        spot_print(1, NAN),
        spot_print(2, 0.0),
        spot_print(3, 7002.0),
        spot_print(6, 7999.0),  # mfo 6 is outside the open mean (0-5)
        spot_print(100, 7020.0),
        spot_print(150, 6980.0),
        spot_print(380, 7010.0),
        spot_print(392, 7012.0),
        spot_print(393, 8500.0),  # mfo 393 (15:03): outside every window
    )

    port = features.old_study_port(day)

    assert port["port_open"] == pytest.approx(7001.0)  # mean of mfo 0-5 spots
    assert port["port_close"] == pytest.approx(7011.0)  # mean of mfo 380-392 spots
    assert port["port_hi"] == pytest.approx(7999.0)  # max over mfo 0-392
    assert port["port_lo"] == pytest.approx(6980.0)  # the 0.0 spot is not a low


def test_port_keeps_canceled_trades_as_the_scorecard_did():
    day = frame(bracket(), spot_print(200, 7100.0, canceled=True))

    port = features.old_study_port(day)

    assert port["port_hi"] == pytest.approx(7100.0)  # the live readings drop it


def test_port_blocks_on_the_red_path_are_six_rounded_blocks():
    day = frame(path_rows(RED_PATH))

    port = features.old_study_port(day)

    # Blocks (mfo 0-15, 16-44, 45-75, 76-104, 105-135, 136-149) read
    # red, red, GREEN, red, red, red: not the five candles of the live rule.
    assert (port["port_green_pre11"], port["port_red_pre11"]) == (1, 5)
    assert features.mostly_red(day)["r_green"] == 0


def test_port_block_edges_round_half_to_even_like_duckdb():
    # mfo 15 is the half-way point of blocks 0 and 1 and rounds down to block 0;
    # mfo 16 starts block 1. Block 0 is 7000 -> 6990, block 1 is 6991 -> 6990.
    day = frame(
        bracket(),
        spot_print(15, 6990.0),
        spot_print(16, 6991.0),
        spot_print(44, 6990.0),
    )

    port = features.old_study_port(day)

    assert (port["port_green_pre11"], port["port_red_pre11"]) == (0, 2)


def test_port_blocks_ignore_null_and_zero_spot():
    day = frame(
        path_rows(RED_PATH),
        spot_print(149, 0.0, sec=20),
        spot_print(149, NAN, sec=30),
    )

    port = features.old_study_port(day)

    assert (port["port_green_pre11"], port["port_red_pre11"]) == (1, 5)


def test_port_blocks_stop_before_the_1100_minute():
    # mfo 150 is 11:00: not part of the six blocks, so block 5 stays red.
    day = frame(path_rows(RED_PATH), spot_print(150, 9999.0))

    port = features.old_study_port(day)

    assert (port["port_green_pre11"], port["port_red_pre11"]) == (1, 5)


def test_port_iv_buckets_use_the_scorecards_rounded_15_minute_rule():
    def put(mfo, iv, **kw):
        return iv_put(at(mfo), iv, **kw)

    day = frame(
        bracket(),
        put(2, 0.20),  # bucket 0, first trade mfo 2
        put(10, 0.22),
        put(12, 0.24),  # bucket 1: avg 0.23
        put(30, 0.90, kind="call"),  # calls never count: the port is puts only
        put(40, 0.21),  # bucket 3: avg 0.21
        put(50, 3.2),  # iv >= 3 dropped (else bucket 3 would average 1.7)
        put(60, 0.0),  # iv = 0 dropped
        put(70, 0.90, dte0=False),  # not 0DTE
        put(85, 0.235),  # bucket 6, first trade mfo 85 <= 90: in the reference
        put(100, 0.236),  # bucket 7, first trade mfo 100: 0.236 < 0.235 x 1.02
        put(120, 0.25),
        # bucket 8: iv = 0 is dropped, so the avg is 0.25 > 0.2397 (with the zero
        # it would be 0.125 and nothing would fire); first trade mfo 120
        put(121, 0.0),
    )

    port = features.old_study_port(day)

    assert port["port_iv_break_up"] is True
    assert port["port_iv_break_clock"] == "10:30"  # 08:30 + 120 minutes


def test_port_iv_buckets_round_to_the_nearest_15_minutes_rather_than_down():
    # mfo 112 is 7.47 buckets (rounds to 7) and mfo 113 is 7.53 (rounds to 8), so
    # the 0.30 print stands alone. Rounding down would merge the two to an
    # average of 0.20, which is not above 0.20 x 1.02.
    day = frame(
        bracket(),
        iv_put(at(2), 0.20),
        iv_put(at(112), 0.30),
        iv_put(at(113), 0.10),
    )

    port = features.old_study_port(day)

    assert port["port_iv_break_up"] is True
    assert port["port_iv_break_clock"] == "10:22"  # 08:30 + 112 minutes


def test_port_iv_break_keeps_a_canceled_trade_that_the_live_series_drops():
    day = frame(
        bracket(),
        iv_put(at(2), 0.20),
        iv_put(at(100), 0.30, canceled=True),
    )

    port = features.old_study_port(day)

    assert port["port_iv_break_up"] is True
    assert port["port_iv_break_clock"] == "10:10"
    assert iv_read(day)["i_break_minute"] is None


def test_port_iv_has_no_break_when_the_reference_is_empty():
    day = frame(bracket(), iv_put(at(100), 0.30))

    port = features.old_study_port(day)

    assert port["port_iv_break_up"] is False
    assert port["port_iv_break_clock"] is None


def test_port_iv_bucket_whose_first_trade_is_mfo_90_is_in_the_reference():
    # 0.30 at mfo 90 (10:00) joins the reference, so 0.305 later is no break
    # (0.305 < 0.30 x 1.02); with a reference of 0.20 it would be.
    day = frame(
        bracket(),
        iv_put(at(2), 0.20),
        iv_put(at(90), 0.30),
        iv_put(at(120), 0.305),
    )

    port = features.old_study_port(day)

    assert port["port_iv_break_up"] is False


def test_port_iv_break_window_runs_to_mfo_240_and_no_further():
    reference = [*bracket(), iv_put(at(2), 0.20)]

    inside = features.old_study_port(frame(reference, iv_put(at(240), 0.30)))
    outside = features.old_study_port(frame(reference, iv_put(at(241), 0.30)))

    assert inside["port_iv_break_clock"] == "12:30"  # 08:30 + 240 minutes
    assert outside["port_iv_break_up"] is False


def test_port_whole_day_g_averages_gamma_and_takes_the_max_oi_per_contract():
    def chain(clock, kind, strike, gamma, oi, **kw):
        # No spot of its own, so only the three prints below set port_open.
        return opt(clock, kind, strike, gamma, oi, spot=NAN, **kw)

    day = frame(
        spot_print(0, 7000.0),
        spot_print(3, 7002.0),  # port_open = 7001, band 70.01
        spot_print(385, 7001.0),
        # call 7000: avg gamma 0.002, max OI 300 -> 0.6, from trades hours apart
        chain("08:31:00", "call", 7000.0, 0.001, 100.0),
        chain("13:00:00", "call", 7000.0, 0.003, 300.0),
        chain("09:00:00", "put", 7000.0, 0.002, 500.0),  # 1.0
        chain("09:00:00", "call", 7100.0, 0.01, 1000.0),  # outside the band
        chain("09:00:00", "put", 7001.0, 0.002, 0.0),  # OI = 0
        chain("09:00:00", "put", 7002.0, 0.0, 500.0),  # gamma = 0
        chain("09:00:00", "call", 7003.0, 0.01, 500.0, dte0=False),
    )

    port = features.old_study_port(day)

    # (0.6 - 1.0) x 7001^2 x 0.01 / 1e9
    assert port["port_g_whole_day"] == pytest.approx(-0.4 * 7001.0**2 * 0.01 / 1e9)


def test_port_is_empty_when_the_day_has_no_spot():
    port = features.old_study_port(frame(row("08:30:05", spot=NAN)))

    assert set(port) == set(features.PORT_COLUMNS)
    assert all(pd.isna(v) for v in port.values())


# ── Tie-break evidence for the rounded blocks ───────────────────────────────


def tie_day(close_of_block0: float = 7000.2) -> pd.DataFrame:
    """RED_PATH with a near-flat block 0.

    Block 0's first minute (mfo 0) holds two prints, 7000.0 then 7000.4, and
    its last minute (mfo 15) one print. DuckDB's arg_min may return either
    opening print, so the block is green or red depending on the pick.
    """
    path = {m: s for m, s in RED_PATH.items() if m not in (0, 15)}
    return frame(
        path_rows(path),
        spot_print(0, 7000.0, sec=10),
        spot_print(0, 7000.4, sec=20),
        spot_print(15, close_of_block0),
    )


def test_block_evidence_flags_a_near_flat_block_as_a_tie_break():
    blocks = features.block_evidence(tie_day())

    first = blocks[0]
    assert first.block == 0
    assert (first.open_spot, first.close_spot) == (7000.0, 7000.2)
    assert first.spread_first == pytest.approx(0.4)
    assert first.spread_last == 0.0
    assert first.tie_break is True
    assert first.colors == {"green", "red"}
    # The other five are not near flat.
    assert [b.tie_break for b in blocks] == [True] + [False] * 5
    assert [b.block for b in blocks] == [0, 1, 2, 3, 4, 5]


def test_block_evidence_does_not_flag_a_block_no_pick_can_flip():
    # Close 7000.5 clears both opening prints (7000.0 and 7000.4): always green.
    first = features.block_evidence(tie_day(7000.5))[0]

    assert first.tie_break is False
    assert first.colors == {"green"}


def test_block_evidence_does_not_flag_a_flat_block_with_no_spread():
    day = frame(
        spot_print(0, 7000.0),
        spot_print(15, 7000.0),
        path_rows({m: s for m, s in RED_PATH.items() if m > 15}),
    )

    first = features.block_evidence(day)[0]

    assert first.colors == {"flat"}
    assert first.tie_break is False


def test_block_evidence_flags_every_block_whose_prints_allow_two_colors():
    # Block 0: opens {7000.0, 7000.4}, closes {7000.1, 7000.5}; the picks (first
    # open, last close) give |close - open| = 0.5, bigger than either minute's
    # 0.4 spread. A different pick still turns it red (7000.1 < 7000.4), so it is
    # a tie-break block: the old |close - open| <= spread test left it out.
    path = {m: s for m, s in RED_PATH.items() if m not in (0, 15)}
    day = frame(
        path_rows(path),
        spot_print(0, 7000.0, sec=10),
        spot_print(0, 7000.4, sec=20),
        spot_print(15, 7000.1, sec=10),
        spot_print(15, 7000.5, sec=20),
    )

    blocks = features.block_evidence(day)

    assert blocks[0].colors == {"green", "red"}
    assert blocks[0].tie_break is True
    assert features.counts_explained(blocks, (2, 4)) is True  # the picks
    assert features.counts_explained(blocks, (1, 5)) is True  # the flip


def test_block_evidence_flags_a_flip_the_old_spread_test_rejected():
    # Block 0's first minute holds 101 then 100.5 (spread 0.5); its last minute
    # holds 100.6 then 98 (spread 2.6). The extract-order picks are open 101 and
    # close 98, so |close - open| = 3 is bigger than 2.6 and the old test said no.
    # Yet the prints allow green (100.6 > 100.5) and red (98 < 101).
    path = {m: s for m, s in RED_PATH.items() if m not in (0, 15)}
    day = frame(
        path_rows(path),
        spot_print(0, 101.0, sec=10),
        spot_print(0, 100.5, sec=20),
        spot_print(15, 100.6, sec=10),
        spot_print(15, 98.0, sec=20),
    )

    blocks = features.block_evidence(day)

    first = blocks[0]
    assert (first.open_spot, first.close_spot) == (101.0, 98.0)
    assert first.spread_first == pytest.approx(0.5)
    assert first.spread_last == pytest.approx(2.6)
    assert abs(first.close_spot - first.open_spot) > max(
        first.spread_first, first.spread_last
    )
    assert first.colors == {"green", "red"}
    assert first.tie_break is True
    assert first.color == "red"  # what the picks give
    # Blocks 1-5 read red, GREEN, red, red, red on RED_PATH; block 0 either way.
    assert features.counts_explained(blocks, (1, 5)) is True  # block 0 red
    assert features.counts_explained(blocks, (2, 4)) is True  # block 0 green
    assert features.counts_explained(blocks, (3, 3)) is False
    assert features.counts_explained(blocks, (0, 6)) is False


@pytest.mark.parametrize(
    ("opens", "closes", "color"),
    [
        # Every close is above every open, though the picks (7010 then 7011) are
        # only 1 apart, well inside the first minute's 10-point spread.
        ([7010.0, 7000.0], [7011.0], "green"),
        ([7000.0, 7010.0], [6989.0, 6990.0], "red"),  # mirror: every close below
        ([7000.0, 7020.0], [7030.0, 7035.0], "green"),  # wide spreads on both sides
    ],
)
def test_block_evidence_leaves_a_one_color_block_alone_whatever_its_spreads(
    opens, closes, color
):
    path = {m: s for m, s in RED_PATH.items() if m not in (0, 15)}
    day = frame(
        path_rows(path),
        [spot_print(0, price, sec=10 + i) for i, price in enumerate(opens)],
        [spot_print(15, price, sec=10 + i) for i, price in enumerate(closes)],
    )

    first = features.block_evidence(day)[0]

    assert first.colors == {color}
    assert first.tie_break is False


@pytest.mark.parametrize(
    ("counts", "explained"),
    [
        ((2, 4), True),  # the picks: block 0 green, block 2 green
        ((1, 5), True),  # block 0 flipped to red
        ((3, 3), False),  # would need a second block to flip
        ((0, 6), False),  # block 2 is not near flat
        ((2, 3), False),  # block 0 cannot read flat
    ],
)
def test_counts_are_explained_only_by_flipping_tie_break_blocks(counts, explained):
    blocks = features.block_evidence(tie_day())

    assert features.counts_explained(blocks, counts) is explained


# ── VIX1D ───────────────────────────────────────────────────────────────────

CBOE_CSV = (
    b"DATE,OPEN,HIGH,LOW,CLOSE\r\n"
    b"01/02/2026,17.250000,18.000000,16.000000,16.500000\r\n"
    b"12/10/2026,17.660000,27.830000,16.150000,27.100000\r\n"
)


class FakeResponse:
    def __init__(self, content: bytes, status: int = 200):
        self.content = content
        self.status_code = status

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


def test_parse_vix1d_reads_the_open_column_by_iso_date():
    assert features.parse_vix1d(CBOE_CSV) == {
        "2026-01-02": 17.25,
        "2026-12-10": 17.66,
    }


@pytest.mark.parametrize(
    "content",
    [
        b"<html>Access denied</html>",
        b"DATE,CLOSE\n01/02/2026,16.5\n",  # no OPEN column
        b"DATE,OPEN\n01/02/2026,17\n01/02/2026,18\n",  # a duplicated date
        b"DATE,OPEN\n13/45/2026,17\n",  # not a date
        b"",  # an empty body
        b"\xff\xfe\xfa\xfb",  # not text
        b'DATE,OPEN\n"unterminated,3\n',  # a cut-off quoted field
    ],
)
def test_parse_vix1d_rejects_a_file_that_is_not_the_cboe_history(content):
    with pytest.raises(ValueError, match="VIX1D"):
        features.parse_vix1d(content)


def test_ensure_vix1d_downloads_once_to_the_data_dir(tmp_path, monkeypatch):
    calls = []

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        return FakeResponse(CBOE_CSV)

    monkeypatch.setattr(features.requests, "get", fake_get)

    first = features.ensure_vix1d(tmp_path)
    second = features.ensure_vix1d(tmp_path)  # the file exists: no second request

    assert first == second == {"2026-01-02": 17.25, "2026-12-10": 17.66}
    assert (tmp_path / "vix1d.csv").read_bytes() == CBOE_CSV
    assert len(calls) == 1
    url, kwargs = calls[0]
    assert url == features.VIX1D_URL
    assert kwargs.get("allow_redirects", True) is True
    agent = kwargs["headers"]["User-Agent"]
    assert agent and not re.search(r"strike|calculator|charl|claude", agent, re.I)
    assert kwargs["timeout"] > 0


def test_ensure_vix1d_saves_nothing_when_the_download_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: FakeResponse(b"nope", status=503)
    )
    with pytest.raises(RuntimeError, match="503"):
        features.ensure_vix1d(tmp_path)
    assert not (tmp_path / "vix1d.csv").exists()

    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: FakeResponse(b"<html></html>")
    )
    with pytest.raises(ValueError, match="VIX1D"):
        features.ensure_vix1d(tmp_path)
    assert not (tmp_path / "vix1d.csv").exists()
    assert not list(tmp_path.glob("*.tmp"))


def test_ensure_vix1d_leaves_no_temp_file_when_the_rename_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: FakeResponse(CBOE_CSV)
    )

    def boom(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(features.os, "replace", boom)

    with pytest.raises(OSError, match="disk full"):
        features.ensure_vix1d(tmp_path)

    assert not (tmp_path / "vix1d.csv").exists()
    assert not list(tmp_path.glob("*.tmp"))


# ── One row per day ─────────────────────────────────────────────────────────

# Phase 3 reads these by name (controller ruling 2 of the Task 2 brief).
RULING_COLUMNS = [
    "date",
    "early_close",
    "close_ct",
    "s0",
    "g_raw",
    "g_norm",
    "g_strikes",
    "r_green",
    "r_red",
    "r_fires",
    "i_ref_hi",
    "i_break_minute",
    "i_known_at",
    "i_missing",
    "settle_s",
    "vix1d_open",
    "port_open",
    "port_close",
    "port_hi",
    "port_lo",
    "port_green_pre11",
    "port_red_pre11",
    "port_iv_break_up",
    "port_iv_break_clock",
    "port_g_whole_day",
]


def test_day_columns_keep_every_name_phase_3_reads():
    assert set(RULING_COLUMNS) <= set(features.DAY_COLUMNS)
    assert len(features.DAY_COLUMNS) == len(set(features.DAY_COLUMNS))


def test_day_row_has_the_day_columns_in_order():
    out = features.day_row(DAY, frame(path_rows(RED_PATH)))

    assert list(out) == features.DAY_COLUMNS


def test_day_row_on_the_red_path_gives_known_values():
    out = features.day_row(DAY, frame(path_rows(RED_PATH)))

    assert out["date"] == DAY
    assert out["s0"] == 6999.0  # the last spot before 08:50 is the mfo 16 print
    assert out["g_strikes"] == 0 and math.isnan(out["g_raw"])
    assert (out["r_green"], out["r_red"], out["r_fires"]) == (0, 5, True)
    assert out["r_candles"] == 5
    assert out["i_missing"] is True
    assert out["settle_s"] == 6960.0  # the last print is mfo 385
    assert math.isnan(out["vix1d_open"])  # build fills it from the Cboe file
    assert out["port_open"] == pytest.approx(7000.0)
    assert out["port_close"] == pytest.approx(6960.0)
    assert (out["port_green_pre11"], out["port_red_pre11"]) == (1, 5)


def test_day_row_reads_gamma_and_candles_from_one_day():
    out = features.day_row(DAY, frame(path_rows(RED_PATH), g_rows()))

    # g_rows' 08:49:30 print (7000) is later than the path's mfo 16 print (08:46:10).
    assert out["s0"] == 7000.0
    assert out["g_strikes"] == 5
    assert out["g_norm"] == pytest.approx(-1.0 / 11.0)


SHORT_DAY = "2026-03-11"
# The 08:30 candle has no spot print (the tape's spot starts late that morning).
SHORT_MORNING_PATH = {m: s for m, s in RED_PATH.items() if m >= 30}


def short_morning() -> pd.DataFrame:
    return frame(path_rows(SHORT_MORNING_PATH, day=SHORT_DAY))


def test_day_row_on_a_short_morning_has_no_r_reading():
    out = features.day_row(SHORT_DAY, short_morning())

    assert (out["r_green"], out["r_red"], out["r_candles"]) == (0, 4, 4)
    assert out["r_fires"] is pd.NA


def test_day_frame_keeps_a_missing_r_in_a_nullable_boolean_column():
    full = features.day_row(DAY, frame(path_rows(RED_PATH)))
    short = features.day_row(SHORT_DAY, short_morning())

    both = features.day_frame([full, short])
    only_short = features.day_frame([short])

    assert both["r_fires"].dtype == "boolean"
    assert both["r_candles"].dtype == "int64"
    assert both["r_fires"].isna().tolist() == [False, True]
    assert bool(both.loc[0, "r_fires"]) is True
    assert both["r_candles"].tolist() == [5, 4]
    # A frame with no known R at all keeps the same type.
    assert only_short["r_fires"].dtype == "boolean"
    assert only_short["r_fires"].isna().all()


def test_read_extract_returns_the_rows_in_time_order(tmp_path):
    day = frame(path_rows(RED_PATH)).iloc[::-1]
    write_extract(tmp_path, DAY, day)

    out = features.read_extract(extract.extract_path(tmp_path, DAY))

    assert out["ct_ts"].is_monotonic_increasing
    assert len(out) == len(RED_PATH)


# ── build ───────────────────────────────────────────────────────────────────


def write_extract(data_dir: Path, day: str, rows: pd.DataFrame) -> None:
    """A day in the Phase 1 layout: the readings' columns plus a few others."""
    out = rows.copy()
    out["executed_at"] = (
        out["ct_ts"].dt.tz_localize("America/Chicago").dt.tz_convert("UTC")
    )
    out["price"] = 1.0
    target = extract.extract_path(data_dir, day)
    target.parent.mkdir(parents=True, exist_ok=True)
    out.to_parquet(target, engine="pyarrow", index=False)


def write_manifest(data_dir: Path, days: dict[str, tuple[str, str]]) -> None:
    entries = {
        day: {
            "date": day,
            "etag": "e",
            "size_bytes": "1",
            "rows_read": "1",
            "rows": "1",
            "rows_0dte": "1",
            "status": status,
            "reason": reason,
        }
        for day, (status, reason) in days.items()
    }
    extract.save_manifest(data_dir / "manifest.csv", entries)


@pytest.fixture
def built_dir(tmp_path, monkeypatch):
    """Two ok days, one malformed day, and a Cboe file in the data dir."""
    first, second = "2026-03-10", "2026-03-11"
    write_extract(tmp_path, first, frame(path_rows(RED_PATH, day=first), g_rows(first)))
    write_extract(tmp_path, second, frame(path_rows(RED_PATH, day=second)))
    write_manifest(
        tmp_path,
        {
            first: ("ok", ""),
            second: ("ok", ""),
            "2026-03-12": (
                "malformed",
                "first trade 13:30:02 CT is outside 08:30-08:35",
            ),
        },
    )
    (tmp_path / "vix1d.csv").write_bytes(
        b"DATE,OPEN,HIGH,LOW,CLOSE\n03/10/2026,15.5,16,15,15.8\n03/09/2026,99,99,99,99\n"
    )
    monkeypatch.setattr(
        features.requests,
        "get",
        lambda *a, **k: pytest.fail("the Cboe file exists: no download"),
    )
    return tmp_path, first, second


def test_default_data_dir_is_the_one_phase_1_writes():
    assert features.DEFAULT_DATA_DIR == extract.DEFAULT_DATA_DIR


def test_build_writes_one_row_per_ok_day_and_skips_malformed_days(built_dir, capsys):
    data_dir, first, second = built_dir

    code = features.main(["build", "--data-dir", str(data_dir)])

    assert code == 0
    out = pd.read_parquet(data_dir / "day_features.parquet")
    assert list(out.columns) == features.DAY_COLUMNS
    assert out["date"].tolist() == [
        first,
        second,
    ]  # sorted; the malformed day is absent
    by_day = out.set_index("date")
    assert by_day.loc[first, "g_strikes"] == 5
    assert by_day.loc[first, "g_norm"] == pytest.approx(-1.0 / 11.0)
    assert by_day.loc[first, "vix1d_open"] == 15.5
    assert math.isnan(by_day.loc[second, "vix1d_open"])  # not in the Cboe file
    assert bool(by_day.loc[first, "r_fires"]) is True
    assert by_day.loc[first, "r_candles"] == 5
    assert out["g_strikes"].dtype == "int64"
    assert out["r_candles"].dtype == "int64"
    assert out["r_fires"].dtype == "boolean"  # nullable: R can be missing
    assert out["port_iv_break_up"].dtype == "boolean"
    printed = capsys.readouterr().out
    assert "2026-03-12" in printed and "first trade 13:30:02" in printed
    # The cached Cboe file ends on 03-10, so the second built day has no VIX1D open.
    assert "VIX1D file: 2 dates, last 2026-03-10" in printed
    assert "VIX1D has no open for 1 built day(s): 2026-03-11" in printed


def test_vix_coverage_lines_say_when_the_file_covers_every_day():
    vix = {"2026-03-09": 14.0, "2026-03-10": 15.5}

    assert features.vix_coverage_lines(vix, ["2026-03-09", "2026-03-10"]) == [
        "VIX1D file: 2 dates, last 2026-03-10"
    ]


def test_vix_coverage_lines_name_the_days_the_file_lacks_and_cap_the_list():
    vix = {"2026-01-02": 17.0}
    days = ["2026-01-02", *[f"2026-02-{d:02d}" for d in range(1, 13)]]

    lines = features.vix_coverage_lines(vix, days)

    assert lines[0] == "VIX1D file: 1 dates, last 2026-01-02"
    # Twelve days lack an open; ten are named and the rest are elided.
    assert lines[1].startswith("VIX1D has no open for 12 built day(s): 2026-02-01, ")
    assert "2026-02-10 ... (" in lines[1]
    assert "2026-02-11" not in lines[1]
    assert "delete the file" in lines[1]


def test_vix_coverage_lines_name_exactly_ten_absent_days_in_full():
    days = [f"2026-02-{d:02d}" for d in range(1, 11)]

    lines = features.vix_coverage_lines({}, days)

    assert "2026-02-10 (delete the file" in lines[1]
    assert "..." not in lines[1]


def test_vix_coverage_lines_cope_with_an_empty_file():
    assert features.vix_coverage_lines({}, ["2026-03-10"]) == [
        "VIX1D file: 0 dates, last none",
        "VIX1D has no open for 1 built day(s): 2026-03-10 "
        "(delete the file to download a fresh one)",
    ]


def test_build_prints_the_break_minute_of_a_day_whose_put_iv_breaks(
    tmp_path, monkeypatch, capsys
):
    # A reference high of 0.21 at 09:10 and 0.22 at 10:07 (threshold 0.2142).
    values = {550: 0.21, 607: 0.22}
    puts = [iv_put(minute_clock(m), values.get(m, 0.20)) for m in range(510, 751)]
    write_extract(tmp_path, DAY, frame(path_rows(RED_PATH), puts))
    write_manifest(tmp_path, {DAY: ("ok", "")})
    (tmp_path / "vix1d.csv").write_bytes(b"DATE,OPEN\n03/10/2026,15\n")
    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: pytest.fail("no download")
    )

    assert features.main(["build", "--data-dir", str(tmp_path)]) == 0

    assert "I=10:07" in capsys.readouterr().out
    out = pd.read_parquet(tmp_path / "day_features.parquet")
    assert out.loc[0, "i_break_minute"] == "10:07"
    assert out.loc[0, "i_known_at"] == "10:08"


def test_build_names_a_missing_extract_and_writes_no_file(built_dir, capsys):
    data_dir, first, _ = built_dir
    extract.extract_path(data_dir, first).unlink()

    code = features.main(["build", "--data-dir", str(data_dir)])

    assert code == 1
    assert first in capsys.readouterr().out
    assert not (data_dir / "day_features.parquet").exists()


def test_build_with_no_ok_day_fails(tmp_path, capsys):
    write_manifest(tmp_path, {DAY: ("malformed", "bad")})

    assert features.main(["build", "--data-dir", str(tmp_path)]) == 1
    assert "no ok day" in capsys.readouterr().out
    assert not (tmp_path / "day_features.parquet").exists()


def test_build_names_a_failed_vix1d_download_and_writes_no_file(
    built_dir, monkeypatch, capsys
):
    data_dir, _, _ = built_dir
    (data_dir / "vix1d.csv").unlink()

    def down(*args, **kwargs):
        raise features.requests.ConnectionError("no route to host")

    monkeypatch.setattr(features.requests, "get", down)

    assert features.main(["build", "--data-dir", str(data_dir)]) == 1

    assert "VIX1D unavailable" in capsys.readouterr().out
    assert not (data_dir / "day_features.parquet").exists()
    assert not (data_dir / "vix1d.csv").exists()


def test_build_without_a_manifest_fails(tmp_path, capsys):
    assert features.main(["build", "--data-dir", str(tmp_path)]) == 1
    assert "manifest" in capsys.readouterr().out


def test_build_all_null_columns_round_trip_through_parquet(built_dir):
    data_dir, _, _ = built_dir
    features.main(["build", "--data-dir", str(data_dir)])

    out = pd.read_parquet(data_dir / "day_features.parquet")

    # No put IV in either day: the string columns are all null but still there.
    assert out["i_break_minute"].isna().all()
    assert out["i_known_at"].isna().all()
    assert out["i_missing"].all()
    assert out["port_iv_break_clock"].isna().all()


def test_build_marks_r_missing_on_a_short_morning_and_says_so(
    tmp_path, monkeypatch, capsys
):
    write_extract(tmp_path, DAY, frame(path_rows(RED_PATH)))
    write_extract(tmp_path, SHORT_DAY, short_morning())
    write_manifest(tmp_path, {DAY: ("ok", ""), SHORT_DAY: ("ok", "")})
    (tmp_path / "vix1d.csv").write_bytes(b"DATE,OPEN\n03/10/2026,15\n")
    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: pytest.fail("no download")
    )

    assert features.main(["build", "--data-dir", str(tmp_path)]) == 0

    printed = capsys.readouterr().out
    day_lines = {line.split()[0]: line for line in printed.splitlines() if "R=" in line}
    assert "R=0g/5r candles=5 fires=True" in day_lines[DAY]
    assert "R=0g/4r candles=4 fires=missing" in day_lines[SHORT_DAY]
    assert "R fires 1, R missing 1, " in printed
    out = pd.read_parquet(tmp_path / "day_features.parquet")
    # The file keeps the gap: a nullable boolean, not a False.
    assert out["r_fires"].dtype == "boolean"
    assert out["r_fires"].isna().tolist() == [False, True]
    assert out["r_candles"].tolist() == [5, 4]


# ── validate ────────────────────────────────────────────────────────────────

MASTER_FIELDS = [
    "date",
    "open",
    "close",
    "hi",
    "lo",
    "green_pre11",
    "red_pre11",
    "iv_break_up",
    "iv_break_clock",
    "gex_pm1pct_b",
]


def master_row(port: dict, day: str) -> dict:
    """What scorecard.py would have written for a day with this port."""
    return {
        "date": day,
        "open": f"{port['port_open']:.1f}",
        "close": f"{port['port_close']:.1f}",
        "hi": f"{port['port_hi']:.1f}",
        "lo": f"{port['port_lo']:.1f}",
        "green_pre11": str(port["port_green_pre11"]),
        "red_pre11": str(port["port_red_pre11"]),
        "iv_break_up": str(bool(port["port_iv_break_up"])),
        "iv_break_clock": (
            "" if pd.isna(port["port_iv_break_clock"]) else port["port_iv_break_clock"]
        ),
        "gex_pm1pct_b": f"{port['port_g_whole_day']:.3f}",
    }


def write_master(path: Path, rows: list[dict]) -> None:
    with path.open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=MASTER_FIELDS)
        writer.writeheader()
        writer.writerows(rows)


@pytest.fixture
def validated(built_dir):
    """The built data dir, plus a scorecard that agrees with it on both days."""
    data_dir, first, second = built_dir
    features.main(["build", "--data-dir", str(data_dir)])
    out = pd.read_parquet(data_dir / "day_features.parquet").set_index("date")
    rows = [master_row(out.loc[d].to_dict(), d) for d in (first, second)]
    scorecard = data_dir / "master_scorecard.csv"
    write_master(scorecard, rows)
    return data_dir, scorecard, rows, (first, second)


def run_validate(data_dir, scorecard, *extra):
    return features.main(
        ["validate", "--data-dir", str(data_dir), "--scorecard", str(scorecard), *extra]
    )


def test_validate_passes_when_every_field_agrees(validated, capsys):
    data_dir, scorecard, _, _ = validated

    assert run_validate(data_dir, scorecard) == 0

    printed = capsys.readouterr().out
    assert "validated 2 of 2 scorecard days" in printed
    for field in (
        "open",
        "close",
        "hi",
        "lo",
        "green_pre11",
        "red_pre11",
        "iv_break_up",
        "iv_break_clock",
        "gex_pm1pct_b",
    ):
        assert re.search(rf"^{field}\s+2\s+0\s*$", printed, re.M), field


def test_validate_accepts_ohlc_within_a_tenth_and_g_within_a_thousandth(validated):
    data_dir, scorecard, rows, _ = validated
    rows[0]["open"] = f"{float(rows[0]['open']) + 0.1:.1f}"
    rows[0]["gex_pm1pct_b"] = f"{float(rows[0]['gex_pm1pct_b']) + 0.001:.3f}"
    write_master(scorecard, rows)

    assert run_validate(data_dir, scorecard) == 0


@pytest.mark.parametrize(
    ("field", "shift"),
    [
        ("open", 0.2),
        ("close", -0.2),
        ("hi", 0.2),
        ("lo", -0.2),
        ("gex_pm1pct_b", 0.002),
    ],
)
def test_validate_fails_and_names_the_field_and_day_on_a_numeric_mismatch(
    validated, capsys, field, shift
):
    data_dir, scorecard, rows, (first, _) = validated
    rows[0][field] = f"{float(rows[0][field]) + shift:.3f}"
    write_master(scorecard, rows)

    assert run_validate(data_dir, scorecard) == 1

    printed = capsys.readouterr().out
    assert "UNEXPLAINED" in printed and first in printed and field in printed
    assert re.search(rf"^{field}\s+2\s+1\s*$", printed, re.M)


@pytest.mark.parametrize(
    ("field", "value"),
    [("iv_break_clock", "10:11"), ("iv_break_up", "True")],
)
def test_validate_fails_on_an_iv_break_mismatch(validated, capsys, field, value):
    data_dir, scorecard, rows, (first, _) = validated
    rows[0][field] = value
    write_master(scorecard, rows)

    assert run_validate(data_dir, scorecard) == 1

    printed = capsys.readouterr().out
    assert "UNEXPLAINED" in printed and first in printed and field in printed


def test_validate_counts_that_differ_with_no_tie_break_block_are_unexplained(
    validated, capsys
):
    data_dir, scorecard, rows, (first, _) = validated
    rows[0]["green_pre11"], rows[0]["red_pre11"] = "2", "4"
    write_master(scorecard, rows)

    assert run_validate(data_dir, scorecard) == 1

    printed = capsys.readouterr().out
    assert "UNEXPLAINED" in printed and first in printed and "green_pre11" in printed


def test_validate_a_scorecard_day_the_port_cannot_read_is_unexplained(
    tmp_path, monkeypatch, capsys
):
    # One early print and no close spot: the scorecard would return nothing for
    # this day, so the port is empty. A scorecard row for it must fail, not crash.
    write_extract(tmp_path, DAY, frame(spot_print(0, 7000.0)))
    write_manifest(tmp_path, {DAY: ("ok", "")})
    (tmp_path / "vix1d.csv").write_bytes(b"DATE,OPEN\n03/10/2026,15\n")
    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: pytest.fail("no download")
    )
    features.main(["build", "--data-dir", str(tmp_path)])
    master = {
        "date": DAY,
        "open": "7000.0",
        "close": "7000.0",
        "hi": "7000.0",
        "lo": "7000.0",
        "green_pre11": "0",
        "red_pre11": "1",
        "iv_break_up": "False",
        "iv_break_clock": "",
        "gex_pm1pct_b": "0.000",
    }
    scorecard = tmp_path / "master_scorecard.csv"
    write_master(scorecard, [master])

    assert run_validate(tmp_path, scorecard) == 1

    printed = capsys.readouterr().out
    assert "UNEXPLAINED" in printed and "a count is missing" in printed


def test_compare_day_rounds_the_port_to_the_scorecards_decimals():
    port = {
        "port_open": 7000.04,
        "port_close": 7000.04,
        "port_hi": 7000.04,
        "port_lo": 7000.04,
        "port_green_pre11": 1,
        "port_red_pre11": 5,
        "port_iv_break_up": False,
        "port_iv_break_clock": None,
        "port_g_whole_day": 0.0006,  # the scorecard prints it as 0.001
    }
    scorecard = {
        "open": "7000.1",
        "close": "7000.1",
        "hi": "7000.1",
        "lo": "7000.1",
        "green_pre11": "1",
        "red_pre11": "5",
        "iv_break_up": "False",
        "iv_break_clock": "",
        "gex_pm1pct_b": "0.002",
    }

    checks = features.compare_day(port, scorecard)

    # Unrounded, 0.0006 is 0.0014 from 0.002; rounded to 3 decimals it is 0.001.
    assert all(check.ok for check in checks.values())


def test_compare_day_fails_a_number_that_one_side_lacks_and_passes_two_blanks():
    port = {
        "port_open": NAN,
        "port_close": 7000.0,
        "port_hi": NAN,
        "port_lo": NAN,
        "port_green_pre11": NAN,
        "port_red_pre11": 5,
        "port_iv_break_up": False,
        "port_iv_break_clock": None,
        "port_g_whole_day": 0.0006,
    }
    scorecard = {
        "open": "7000.1",  # the port has none
        "close": "",  # the scorecard has none
        "hi": "",  # neither has one
        "lo": "",
        "green_pre11": "1",
        "red_pre11": "5",
        "iv_break_up": "False",
        "iv_break_clock": "",
        "gex_pm1pct_b": "0.001",
    }

    checks = features.compare_day(port, scorecard)

    assert {name: check.ok for name, check in checks.items()} == {
        "open": False,
        "close": False,
        "hi": True,
        "lo": True,
        "green_pre11": False,
        "red_pre11": True,
        "iv_break_up": True,
        "iv_break_clock": True,
        "gex_pm1pct_b": True,
    }


def test_validate_a_tie_break_day_with_the_extract_gone_is_unexplained(
    tmp_path, monkeypatch, capsys
):
    write_extract(tmp_path, DAY, tie_day())
    write_manifest(tmp_path, {DAY: ("ok", "")})
    (tmp_path / "vix1d.csv").write_bytes(b"DATE,OPEN\n03/10/2026,15\n")
    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: pytest.fail("no download")
    )
    features.main(["build", "--data-dir", str(tmp_path)])
    built_row = pd.read_parquet(tmp_path / "day_features.parquet").iloc[0].to_dict()
    master = master_row(built_row, DAY)
    flipped = ("1", "5") if int(built_row["port_green_pre11"]) == 2 else ("2", "4")
    master["green_pre11"], master["red_pre11"] = flipped
    scorecard = tmp_path / "master_scorecard.csv"
    write_master(scorecard, [master])
    extract.extract_path(tmp_path, DAY).unlink()  # the evidence needs the extract

    assert run_validate(tmp_path, scorecard) == 1
    assert "extract missing" in capsys.readouterr().out


def test_validate_a_scorecard_without_a_field_it_reads_fails(validated, capsys):
    data_dir, scorecard, _, _ = validated
    scorecard.write_text("date,open\n2026-03-10,7000.0\n", encoding="utf-8")

    assert run_validate(data_dir, scorecard) == 1
    printed = capsys.readouterr().out
    assert "lacks the columns" in printed and "gex_pm1pct_b" in printed


def test_validate_a_blank_scorecard_count_is_unexplained(validated, capsys):
    data_dir, scorecard, rows, _ = validated
    rows[0]["green_pre11"] = ""
    write_master(scorecard, rows)

    assert run_validate(data_dir, scorecard) == 1
    assert "a count is missing" in capsys.readouterr().out


def test_the_port_runs_duckdb_on_one_thread(monkeypatch):
    # With one thread a tie in arg_min / arg_max resolves the same way on every
    # run (checked by hand on real days with 1 and 4 threads); repeating the port
    # here could not tell, so the test pins the setting the port opens DuckDB with.
    configs = []
    real_connect = features.duckdb.connect

    def spy(*args, **kwargs):
        configs.append(kwargs.get("config"))
        return real_connect(*args, **kwargs)

    monkeypatch.setattr(features.duckdb, "connect", spy)

    features.old_study_port(tie_day())

    assert features.DUCKDB_THREADS == 1
    assert configs == [{"threads": 1}]


def test_validate_lists_a_tie_break_exception_day_with_its_evidence(
    tmp_path, monkeypatch, capsys
):
    write_extract(tmp_path, DAY, tie_day())
    write_manifest(tmp_path, {DAY: ("ok", "")})
    (tmp_path / "vix1d.csv").write_bytes(b"DATE,OPEN\n03/10/2026,15\n")
    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: pytest.fail("no download")
    )
    features.main(["build", "--data-dir", str(tmp_path)])
    built_row = pd.read_parquet(tmp_path / "day_features.parquet").iloc[0].to_dict()
    master = master_row(built_row, DAY)
    # The scorecard's DuckDB took the other opening print, so block 0 read the
    # other way: one more green and one fewer red, or the reverse.
    if int(master["green_pre11"]) == 2:
        master["green_pre11"], master["red_pre11"] = "1", "5"
    else:
        master["green_pre11"], master["red_pre11"] = "2", "4"
    scorecard = tmp_path / "master_scorecard.csv"
    write_master(scorecard, [master])
    capsys.readouterr()

    code = run_validate(tmp_path, scorecard)

    printed = capsys.readouterr().out
    assert code == 0
    assert "tie-break exception" in printed.lower()
    assert DAY in printed
    assert "block 0" in printed and "spread" in printed
    # The prints are labeled for what they are: first and last in extract order,
    # not DuckDB's arg_min / arg_max picks.
    assert "first print 7000.0 (first minute mfo 0, spread 0.400)" in printed
    assert "last print 7000.2 (last minute mfo 15, spread 0.000)" in printed
    assert "may pick another print" in printed
    assert "colors possible ['green', 'red']" in printed
    assert "UNEXPLAINED" not in printed
    # The raw per-field count still shows the disagreement.
    assert re.search(r"^green_pre11\s+1\s+1\s*$", printed, re.M)


def test_validate_accepts_a_flip_the_old_spread_test_rejected(
    tmp_path, monkeypatch, capsys
):
    # Block 0's prints allow green and red, but the extract-order picks are 3 apart
    # while the spreads are 0.5 and 2.6, so the old spread test refused the day.
    path = {m: s for m, s in RED_PATH.items() if m not in (0, 15)}
    write_extract(
        tmp_path,
        DAY,
        frame(
            path_rows(path),
            spot_print(0, 101.0, sec=10),
            spot_print(0, 100.5, sec=20),
            spot_print(15, 100.6, sec=10),
            spot_print(15, 98.0, sec=20),
        ),
    )
    write_manifest(tmp_path, {DAY: ("ok", "")})
    (tmp_path / "vix1d.csv").write_bytes(b"DATE,OPEN\n03/10/2026,15\n")
    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: pytest.fail("no download")
    )
    features.main(["build", "--data-dir", str(tmp_path)])
    built_row = pd.read_parquet(tmp_path / "day_features.parquet").iloc[0].to_dict()
    master = master_row(built_row, DAY)
    # The scorecard's DuckDB took the other pair of prints for block 0.
    if int(master["green_pre11"]) == 2:
        master["green_pre11"], master["red_pre11"] = "1", "5"
    else:
        master["green_pre11"], master["red_pre11"] = "2", "4"
    scorecard = tmp_path / "master_scorecard.csv"
    write_master(scorecard, [master])
    capsys.readouterr()

    code = run_validate(tmp_path, scorecard)

    printed = capsys.readouterr().out
    assert code == 0
    assert "UNEXPLAINED" not in printed
    assert "tie-break exceptions: 1" in printed
    assert "first print 101.0 (first minute mfo 0, spread 0.500)" in printed
    assert "last print 98.0 (last minute mfo 15, spread 2.600)" in printed
    assert "colors possible ['green', 'red']" in printed
    assert "max spread" not in printed  # the old test is no longer part of the line


def test_validate_needs_the_ports_own_counts_to_be_reachable_too(
    tmp_path, monkeypatch, capsys
):
    write_extract(tmp_path, DAY, tie_day())
    write_manifest(tmp_path, {DAY: ("ok", "")})
    (tmp_path / "vix1d.csv").write_bytes(b"DATE,OPEN\n03/10/2026,15\n")
    monkeypatch.setattr(
        features.requests, "get", lambda *a, **k: pytest.fail("no download")
    )
    features.main(["build", "--data-dir", str(tmp_path)])
    built = pd.read_parquet(tmp_path / "day_features.parquet")
    # The scorecard's counts are ones the extract's blocks can give ...
    scorecard = tmp_path / "master_scorecard.csv"
    write_master(scorecard, [master_row(built.iloc[0].to_dict(), DAY)])
    # ... but the built row says 4 green, 2 red, which no recoloring of the one
    # tie-break block reaches.
    built.loc[0, "port_green_pre11"] = 4
    built.loc[0, "port_red_pre11"] = 2
    built.to_parquet(tmp_path / "day_features.parquet", index=False)
    capsys.readouterr()

    assert run_validate(tmp_path, scorecard) == 1

    printed = capsys.readouterr().out
    assert "UNEXPLAINED" in printed and "no tie-break block explains it" in printed


def test_validate_reports_master_days_with_no_built_row(validated, capsys):
    data_dir, scorecard, rows, _ = validated
    rows.append({**rows[0], "date": "2026-03-13"})
    write_master(scorecard, rows)

    assert run_validate(data_dir, scorecard) == 0
    printed = capsys.readouterr().out
    assert "validated 2 of 3 scorecard days" in printed
    assert "scorecard days with no built row: 1" in printed
    assert "2026-03-13" in printed

    assert run_validate(data_dir, scorecard, "--require-all") == 1


def test_validate_names_ten_unbuilt_days_and_elides_the_rest(validated, capsys):
    data_dir, scorecard, rows, _ = validated
    extra = [f"2026-04-{d:02d}" for d in range(1, 13)]
    write_master(scorecard, rows + [{**rows[0], "date": d} for d in extra])

    assert run_validate(data_dir, scorecard) == 0

    printed = capsys.readouterr().out
    assert "scorecard days with no built row: 12" in printed
    assert "2026-04-10 ..." in printed
    assert "2026-04-11" not in printed


def test_validate_names_exactly_ten_unbuilt_days_in_full(validated, capsys):
    data_dir, scorecard, rows, _ = validated
    extra = [f"2026-04-{d:02d}" for d in range(1, 11)]
    write_master(scorecard, rows + [{**rows[0], "date": d} for d in extra])

    assert run_validate(data_dir, scorecard) == 0

    printed = capsys.readouterr().out
    assert "scorecard days with no built row: 10" in printed
    assert "2026-04-10" in printed
    assert "..." not in printed


def test_validate_fails_when_no_scorecard_day_has_a_built_row(validated, capsys):
    data_dir, scorecard, rows, _ = validated
    write_master(scorecard, [{**rows[0], "date": "2026-03-13"}])

    assert run_validate(data_dir, scorecard) == 1

    assert "nothing was validated" in capsys.readouterr().out


def test_validate_without_a_build_says_to_build_first(tmp_path, capsys):
    write_master(tmp_path / "m.csv", [])

    code = run_validate(tmp_path, tmp_path / "m.csv")

    assert code == 1
    assert "build" in capsys.readouterr().out


def test_validate_names_a_missing_scorecard(validated, capsys):
    data_dir, scorecard, _, _ = validated
    scorecard.unlink()

    assert run_validate(data_dir, scorecard) == 1
    assert "master_scorecard.csv" in capsys.readouterr().out


def test_default_scorecard_path_is_under_the_repo_root():
    assert features.DEFAULT_SCORECARD == (
        REPO_ROOT / "docs" / "tmp" / "crash-autopsy" / "master_scorecard.csv"
    )


# ── compare-live ────────────────────────────────────────────────────────────


class FakeCursor:
    def __init__(self, rows, names):
        self._rows = rows
        self.description = [(name,) for name in names]
        self.executed: list[tuple[str, tuple | None]] = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self.executed.append((sql, params))

    def fetchall(self):
        return self._rows


class FakeConnection:
    def __init__(self, cursor):
        self._cursor = cursor
        self.session: dict = {}
        self.closed = False

    def set_session(self, **kwargs):
        self.session = kwargs

    def cursor(self):
        return self._cursor

    def close(self):
        self.closed = True


TAPE_COLUMNS = ["date", "r_fires", "i_break_minute", "i_missing", "g_raw", "g_norm"]
LIVE_NAMES = [
    "date",
    "gate",
    "gex_open",
    "mostly_red",
    "mostly_red_at",
    "iv_break",
    "iv_break_at",
]
TAPE_DAYS = [
    ("2026-06-08", True, "10:07", False, -0.30, -0.40),
    ("2026-06-09", False, None, False, 0.10, 0.20),
    ("2026-06-10", True, None, False, -0.05, -0.10),
    ("2026-06-11", False, "10:30", False, 0.40, 0.50),
    ("2026-07-23", True, "11:00", False, -0.50, -0.60),  # first flagged day
    ("2026-09-04", False, None, True, NAN, NAN),  # last flagged day; I missing
    ("2026-09-08", False, None, False, 0.20, 0.30),
    ("2026-09-09", True, "10:20", False, -0.20, -0.30),  # not in the live table
]
LIVE_ROWS = [
    (date(2026, 6, 8), "lean_down", -2.0e10, True, "11:00", True, "10:13"),
    (date(2026, 6, 9), "calm", 1.0e10, False, None, False, None),
    (date(2026, 6, 10), "big_move", -0.5e10, False, None, True, "10:40"),
    (date(2026, 6, 11), "calm", 2.0e10, False, None, True, "10:35"),
    (date(2026, 7, 23), "lean_down", -3.0e10, True, "11:00", True, "11:00"),
    (date(2026, 9, 4), "unknown", None, False, None, False, None),
    (date(2026, 9, 8), "calm", 1.5e10, False, None, False, None),
    (date(2026, 9, 10), "calm", 1.0e10, False, None, False, None),  # not on the tape
]


def tape_frame(r_missing: tuple[str, ...] = ()) -> pd.DataFrame:
    """TAPE_DAYS as day_features stores them: r_fires nullable, missing on `r_missing`."""
    tape = pd.DataFrame(TAPE_DAYS, columns=TAPE_COLUMNS)
    tape["r_fires"] = tape["r_fires"].astype("boolean")
    tape.loc[tape["date"].isin(r_missing), "r_fires"] = pd.NA
    return tape


def write_tape_features(data_dir: Path, r_missing: tuple[str, ...] = ()) -> None:
    tape_frame(r_missing).to_parquet(data_dir / "day_features.parquet", index=False)


def patch_live(monkeypatch, *, hour_utc: int = 17, rows=LIVE_ROWS):
    cursor = FakeCursor(rows, LIVE_NAMES)
    conn = FakeConnection(cursor)
    # 2026-12-14 is a Monday in CST: 17:00 UTC is 11:00 CT.
    monkeypatch.setattr(
        features, "utc_now", lambda: datetime(2026, 12, 14, hour_utc, 0, tzinfo=UTC)
    )
    monkeypatch.setattr(features, "get_connection", lambda: conn)
    return conn, cursor


def test_compare_live_reads_flow_regime_0dte_daily_read_only_and_closes(
    tmp_path, monkeypatch
):
    write_tape_features(tmp_path)
    conn, cursor = patch_live(monkeypatch)

    code = features.main(["compare-live", "--data-dir", str(tmp_path)])

    assert code == 0
    assert conn.session == {"readonly": True}
    assert conn.closed is True
    ((sql, params),) = cursor.executed
    lowered = sql.lower()
    assert "flow_regime_0dte_daily" in lowered
    assert lowered.lstrip().startswith("select")
    assert not re.search(
        r"\b(insert|update|delete|drop|alter|create|truncate)\b", lowered
    )
    assert params == ("2026-06-08", "2026-09-09")
    # The SELECT list is the LIVE_COLUMNS tuple, in order, with NUMERIC gex_open
    # cast to a float.
    select_list = lowered.split(" from ")[0].removeprefix("select ")
    assert [item.strip() for item in select_list.split(",")] == [
        "gex_open::float8 as gex_open" if name == "gex_open" else name
        for name in features.LIVE_COLUMNS
    ]


def test_compare_live_closes_the_connection_when_the_query_fails(tmp_path, monkeypatch):
    write_tape_features(tmp_path)
    conn, cursor = patch_live(monkeypatch)

    def boom(sql, params=None):
        raise RuntimeError("neon is down")

    cursor.execute = boom

    with pytest.raises(RuntimeError, match="neon is down"):
        features.main(["compare-live", "--data-dir", str(tmp_path)])

    assert conn.closed is True
    assert not (tmp_path / "live_compare.csv").exists()


def test_compare_live_columns_exist_in_migration_189():
    text = (REPO_ROOT / "api" / "_lib" / "db-migrations.ts").read_text(encoding="utf-8")
    block = re.search(
        r"CREATE TABLE IF NOT EXISTS flow_regime_0dte_daily \((.*?)\n\s*\)\s*`",
        text,
        re.S,
    )
    assert block, "migration 189 not found"
    columns = {
        m.group(1) for m in re.finditer(r"^\s*(\w+)\s+[A-Z]", block.group(1), re.M)
    }

    assert set(features.LIVE_COLUMNS) <= columns
    assert tuple(LIVE_NAMES) == features.LIVE_COLUMNS
    assert features.LIVE_TABLE == "flow_regime_0dte_daily"


@pytest.mark.parametrize(
    ("utc", "asleep"),
    [
        (datetime(2026, 12, 14, 10, 59, tzinfo=UTC), True),  # 04:59 CST
        (datetime(2026, 12, 14, 11, 0, tzinfo=UTC), False),  # 05:00 CST
        (datetime(2026, 12, 14, 23, 59, tzinfo=UTC), False),  # 17:59 CST
        (datetime(2026, 12, 15, 0, 0, tzinfo=UTC), True),  # 18:00 CST
        (datetime(2026, 6, 15, 9, 59, tzinfo=UTC), True),  # 04:59 CDT
        (datetime(2026, 6, 15, 10, 0, tzinfo=UTC), False),  # 05:00 CDT
        (datetime(2026, 6, 15, 22, 59, tzinfo=UTC), False),  # 17:59 CDT
        (datetime(2026, 6, 15, 23, 0, tzinfo=UTC), True),  # 18:00 CDT
    ],
)
def test_neon_asleep_between_1800_and_0500_ct(utc, asleep):
    assert features.neon_asleep(utc) is asleep


def test_compare_live_refuses_overnight_without_connecting(
    tmp_path, monkeypatch, capsys
):
    write_tape_features(tmp_path)
    monkeypatch.setattr(
        features, "utc_now", lambda: datetime(2026, 12, 15, 1, 0, tzinfo=UTC)
    )  # 19:00 CST

    def no_connect():
        raise AssertionError("must not connect while Neon sleeps")

    monkeypatch.setattr(features, "get_connection", no_connect)

    code = features.main(["compare-live", "--data-dir", str(tmp_path)])

    assert code == features.EXIT_NEON_ASLEEP
    assert "18:00" in capsys.readouterr().out
    assert not (tmp_path / "live_compare.csv").exists()


def test_compare_live_writes_the_csv_flags_the_outage_and_prints_the_rates(
    tmp_path, monkeypatch, capsys
):
    write_tape_features(tmp_path)
    patch_live(monkeypatch)

    code = features.main(["compare-live", "--data-dir", str(tmp_path)])

    assert code == 0
    out = pd.read_csv(tmp_path / "live_compare.csv")
    # The inner join: 09-09 is not in the live table, 09-10 is not on the tape.
    assert out["date"].tolist() == [
        "2026-06-08",
        "2026-06-09",
        "2026-06-10",
        "2026-06-11",
        "2026-07-23",
        "2026-09-04",
        "2026-09-08",
    ]
    assert dict(zip(out["date"], out["outage"], strict=True)) == {
        "2026-06-08": False,
        "2026-06-09": False,
        "2026-06-10": False,
        "2026-06-11": False,
        "2026-07-23": True,
        "2026-09-04": True,
        "2026-09-08": False,
    }
    printed = capsys.readouterr().out
    assert "2026-07-23" in printed and "2026-09-04" in printed
    assert "outage" in printed.lower()
    assert "6 of 7" in printed  # R agreement on all joined days


def merged_for_metrics(r_missing: tuple[str, ...] = ()) -> pd.DataFrame:
    live = pd.DataFrame(LIVE_ROWS, columns=LIVE_NAMES)
    live["date"] = live["date"].map(lambda d: d.isoformat())
    return features.join_live(tape_frame(r_missing), live)


def test_live_agreement_rates_on_a_hand_built_set():
    m = features.live_agreement(merged_for_metrics())

    # 7 joined days. R: the tape and mostly_red agree on every day but 06-10.
    assert m["days"] == 7
    assert (m["r_days"], m["r_missing"]) == (7, 0)
    assert (m["r_agree"], m["r_rate"]) == (6, pytest.approx(6 / 7))
    # I, over the 6 days where the tape's I is not missing (09-04 is): they
    # agree on 06-08, 06-09, 06-11, 07-23 and 09-08, and differ on 06-10.
    assert m["i_days"] == 6
    assert (m["i_agree"], m["i_rate"]) == (5, pytest.approx(5 / 6))
    # Both fired on 06-08 (10:07 vs 10:13, six minutes apart), 06-11 (10:30 vs
    # 10:35, five apart) and 07-23 (11:00 both).
    assert m["i_both_fired"] == 3
    assert m["i_minute_exact"] == 1
    assert m["i_minute_within_5"] == 2


def test_live_agreement_crosstab_and_spearman():
    m = features.live_agreement(merged_for_metrics())

    # The G bucket is the sign of G_norm: negative, positive, or missing for NaN.
    cross = m["gate_crosstab"]
    assert cross.loc["negative", "lean_down"] == 2  # 06-08, 07-23
    assert cross.loc["negative", "big_move"] == 1  # 06-10
    assert cross.loc["positive", "calm"] == 3  # 06-09, 06-11, 09-08
    assert cross.loc["missing", "unknown"] == 1  # 09-04
    assert cross.to_numpy().sum() == 7
    # g_raw against gex_open over the six days where both exist: the orders match.
    assert m["spearman_n"] == 6
    assert m["spearman_rho"] == pytest.approx(1.0)


def test_live_agreement_can_leave_the_flagged_days_out():
    m = features.live_agreement(merged_for_metrics(), exclude_outage=True)

    assert m["days"] == 5  # 07-23 and 09-04 dropped
    assert m["r_agree"] == 4
    assert m["spearman_n"] == 5


def test_live_agreement_leaves_out_the_days_where_the_tapes_r_is_missing():
    # 06-10 is the one joined day where the tape and mostly_red disagree.
    m = features.live_agreement(merged_for_metrics(("2026-06-10",)))

    assert m["days"] == 7
    assert (m["r_days"], m["r_missing"]) == (6, 1)
    assert (m["r_agree"], m["r_rate"]) == (6, pytest.approx(1.0))


def test_live_agreement_with_no_r_reading_at_all_has_no_rate():
    every_day = tuple(day for day, *_ in TAPE_DAYS)

    m = features.live_agreement(merged_for_metrics(every_day))

    assert (m["r_days"], m["r_missing"], m["r_agree"]) == (0, 7, 0)
    assert math.isnan(m["r_rate"])


def test_compare_live_counts_r_agreement_only_on_days_the_tape_has_an_r(
    tmp_path, monkeypatch, capsys
):
    write_tape_features(tmp_path, r_missing=("2026-06-10", "2026-09-08"))
    patch_live(monkeypatch)

    code = features.main(["compare-live", "--data-dir", str(tmp_path)])

    assert code == 0
    printed = capsys.readouterr().out
    # All 7 joined days: 5 have an R, and the tape agrees with mostly_red on each.
    assert "R fires vs mostly_red: agree 5 of 5 (100.0%); 2 day(s) with R missing" in (
        printed
    )
    # Flagged days left out: 06-08, 06-09, 06-10, 06-11 and 09-08; two have no R.
    assert "R fires vs mostly_red: agree 3 of 3 (100.0%); 2 day(s) with R missing" in (
        printed
    )
    out = pd.read_csv(tmp_path / "live_compare.csv")
    assert out.loc[out["r_fires"].isna(), "date"].tolist() == [
        "2026-06-10",
        "2026-09-08",
    ]


def test_compare_live_says_so_plainly_when_no_day_has_a_tape_r(
    tmp_path, monkeypatch, capsys
):
    every_day = tuple(day for day, *_ in TAPE_DAYS)
    write_tape_features(tmp_path, r_missing=every_day)
    patch_live(monkeypatch)

    code = features.main(["compare-live", "--data-dir", str(tmp_path)])

    assert code == 0
    printed = capsys.readouterr().out
    # One plain line in each of the two sections, not "agree 0 of 0 (nan%)".
    assert printed.count("R: no day with a tape R reading") == 2
    assert "R fires vs mostly_red" not in printed
    assert "agree 0 of 0" not in printed
    assert "nan%" not in printed


def test_live_agreement_skips_the_minute_gap_when_the_live_row_has_no_time():
    tape = pd.DataFrame(
        [("2026-06-08", True, "10:07", False, 0.10, 0.20)], columns=TAPE_COLUMNS
    )
    live = pd.DataFrame(
        [("2026-06-08", "calm", 1.0e10, True, "11:00", True, None)], columns=LIVE_NAMES
    )

    m = features.live_agreement(features.join_live(tape, live))

    assert m["i_both_fired"] == 1
    assert (m["i_minute_exact"], m["i_minute_within_5"]) == (0, 0)


def test_compare_live_leaves_no_temp_file_when_the_rename_fails(tmp_path, monkeypatch):
    write_tape_features(tmp_path)
    patch_live(monkeypatch)

    def boom(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(features.os, "replace", boom)

    with pytest.raises(OSError, match="disk full"):
        features.main(["compare-live", "--data-dir", str(tmp_path)])

    assert not (tmp_path / "live_compare.csv").exists()
    assert not list(tmp_path.glob("*.tmp"))


def test_compare_live_with_no_overlap_fails(tmp_path, monkeypatch, capsys):
    write_tape_features(tmp_path)
    patch_live(monkeypatch, rows=[])

    assert features.main(["compare-live", "--data-dir", str(tmp_path)]) == 1
    assert "no day" in capsys.readouterr().out
    assert not (tmp_path / "live_compare.csv").exists()


def test_compare_live_without_a_build_says_to_build_first(
    tmp_path, monkeypatch, capsys
):
    conn, _ = patch_live(monkeypatch)

    assert features.main(["compare-live", "--data-dir", str(tmp_path)]) == 1
    assert "build" in capsys.readouterr().out
    assert conn.session == {}  # it never connected


# ── Command line and constants ──────────────────────────────────────────────


def test_an_unknown_subcommand_is_a_usage_error():
    with pytest.raises(SystemExit) as stop:
        features.main(["frobnicate"])
    assert stop.value.code == 2


def test_the_reading_constants_match_the_live_panel():
    # REGIME_0DTE in api/_lib/regime-0dte.ts
    text = (REPO_ROOT / "api" / "_lib" / "regime-0dte.ts").read_text(encoding="utf-8")

    def const(name: str) -> float:
        match = re.search(rf"\b{name}:\s*([0-9.]+)", text)
        assert match, name
        return float(match.group(1))

    assert features.G_BAND_PCT == const("GATE_BAND_PCT")
    assert features.G_MIN_STRIKES == const("MIN_STRIKES")
    assert features.I_REL == const("IVBREAK_REL")
    assert features.I_REF == (const("IVBREAK_REF_START"), const("IVBREAK_REF_END"))
    # The live window ends IVBREAK_WIN_END_BEFORE_CLOSE minutes before the day's
    # real close. `features.I_WINDOW` is the full-day window (close 15:00 CT =
    # CLOSE_MIN); `put_iv_break` shortens it from the day's own close, so an
    # early-close day (EARLY_CLOSE_CT) has none, as on the live panel.
    assert features.I_WINDOW[0] == const("IVBREAK_WIN_START")
    assert features.I_WINDOW[1] == const("CLOSE_MIN") - const(
        "IVBREAK_WIN_END_BEFORE_CLOSE"
    )
    assert features.I_WIN_END_BEFORE_CLOSE == const("IVBREAK_WIN_END_BEFORE_CLOSE")
    close = extract.FULL_DAY_CLOSE_CT
    assert close.hour * 60 + close.minute == const("CLOSE_MIN")
    assert features.R_MAX_GREEN == const("MOSTLY_RED_MAX_GREEN")
    assert features.R_MIN_RED == const("MOSTLY_RED_MIN_RED")
    assert features.R_END_MIN == const("PERSIST_END_MIN")
    assert features.R_START_MIN == const("OPEN_MIN")
