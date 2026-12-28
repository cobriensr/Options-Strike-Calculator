"""
Unit tests for pin_analysis.py pure functions.

Covers:
  - compute_gamma_profile: gamma metrics from a strike-level snapshot
  - find_nearest_snapshot: timestamp proximity lookup
  - spxw_max_pain, spxw_oi_pin, spxw_oi_centroid, spxw_oi_predictions: the
    three SPXW 0DTE open-interest predictors, on made-up cached days
  - analyze_all_predictors, analyze_per_day_detail, key_findings: the printed
    head-to-head, day detail and findings. Section 4 prints the gamma
    predictors, the three SPXW 0DTE ones and a snapshot-price baseline, and
    no row, column or block of the removed OI pin, OI centroid and max pain
    (the ones that summed every expiry, or took the nearest monthly's)
  - main's findings: the three SPXW predictors are stored, the baseline is not
    among them (it has a key of its own)
  - compare_to_price: the paired test of an anchor against the snapshot price,
    on made-up day sets, one per verdict; how section 4, the key findings and
    sections 7 and 8 print it, and what compute_pin_findings stores

No test here reads ml/data/pin_0dte: an autouse fixture serves a cache with no
file for any day, and a test that wants one serves its own.

Run:
    cd ml && .venv/Scripts/python -m pytest test_pin.py -v
"""

import datetime
import inspect
import json
import re
from decimal import Decimal

import numpy as np
import pandas as pd
import pytest
from pin_fixtures import Day, FakeStrikeDb, run_main

import pin_0dte_cache
import pin_analysis
from pin_analysis import (
    PriceComparison,
    compare_to_price,
    compute_gamma_profile,
    compute_pin_findings,
    find_nearest_snapshot,
)

# ── Helpers ───────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def _no_real_oi_cache(monkeypatch):
    """Serve a cache with no file for any day, in every test.

    analyze_all_predictors and main read each analysis day's SPXW 0DTE open
    interest through pin_analysis.load_day, which on a machine that has run
    the fill reads ml/data/pin_0dte. A test that wants a cache serves its own
    (_serve_cache); one that forgets still never reads the real folder.
    """
    monkeypatch.setattr(pin_analysis, "load_day", lambda day: None)


def _ct(day, clock: str) -> pd.Timestamp:
    """The UTC instant at `clock` ("HH:MM", Central time) on `day`.

    pin_analysis reads every lookup time on the Central clock, so a test day's
    snapshots are written on it too: 2:30 PM CT is 20:30Z in winter and 19:30Z
    after the clock change on 2026-03-08.
    """
    return pd.Timestamp(f"{day} {clock}", tz="America/Chicago").tz_convert("UTC")


def _gamma_snapshot(
    strikes: list[float],
    call_gamma_oi: list[float],
    put_gamma_oi: list[float],
    price: float = 5800.0,
    call_charm_oi: list[float] | None = None,
    put_charm_oi: list[float] | None = None,
) -> pd.DataFrame:
    """Build a minimal DataFrame mimicking one timestamp's strike data."""
    n = len(strikes)
    data = {
        "strike": strikes,
        "price": [price] * n,
        "call_gamma_oi": call_gamma_oi,
        "put_gamma_oi": put_gamma_oi,
        "call_charm_oi": call_charm_oi if call_charm_oi is not None else [0.0] * n,
        "put_charm_oi": put_charm_oi if put_charm_oi is not None else [0.0] * n,
    }
    return pd.DataFrame(data)


# ── Made-up miss sets for the price comparison ───────────────
#
# Each set is (anchor misses, snapshot-price misses): the distance in points
# from settlement of an anchor and of the snapshot price, one pair per day. The
# figures the tests pin for them were worked out apart from the code under test.

_FAR = [12.0 + i % 3 for i in range(48)]  # price misses 12, 13, 14, in turn
_NEAR = [6.0 + i % 3 for i in range(48)]  # price misses 6, 7, 8, in turn
_PRICE_CYCLE = [8.0 + i % 5 for i in range(30)]
_BALANCED = [2.0, -1.0, 1.0, -2.0, 0.5, -0.5]  # six differences that sum to 0
_SWING = [10.0 + i % 5 for i in range(30)]

DAY_SETS: dict[str, tuple[list[float], list[float]]] = {
    # Closer by 1, 2, 3 and 4 pts in turn on all 48 days. The anchor is within
    # 10 pts on 24 of them, the price on none.
    "beats": ([p - (1 + i % 4) for i, p in enumerate(_FAR)], _FAR),
    # Farther by 1 to 4 pts in turn on all 48. The price is within 10 pts on all
    # 48, the anchor on 36.
    "worse": ([p + (1 + i % 4) for i, p in enumerate(_NEAR)], _NEAR),
    # Five turns of six differences that cancel: mean 0, Wilcoxon p 1.
    "no_better": (
        [p + _BALANCED[i % 6] for i, p in enumerate(_PRICE_CYCLE)],
        _PRICE_CYCLE,
    ),
    # D7a's example: 1 pt closer on 90 days, 20 pts farther on 10. Mean +1.1.
    "mixed": ([5.0] * 90 + [25.0] * 10, [6.0] * 90 + [5.0] * 10),
    # Its mirror: 1 pt farther on 90 days, 20 pts closer on 10. Mean -1.1.
    "mixed_mirror": ([6.0] * 90 + [5.0] * 10, [5.0] * 90 + [25.0] * 10),
    # 1 pt farther on 60 days, 1.5 pts closer on 40: mean 0, Hodges-Lehmann -0.25,
    # p 0.013. The anchor is closer on 40 days of 100, so a lean to "closer" is
    # about the typical day, not a count of days.
    "typical_day_closer": ([6.0] * 60 + [3.5] * 40, [5.0] * 100),
    # Wilcoxon p 0.038, but the interval across zero and a lean farther: mixed.
    "p_under_05": (
        [
            p + (1.5 if i % 2 == 0 else -1.5) + 0.1 * (i % 3)
            for i, p in enumerate(_SWING)
        ],
        _SWING,
    ),
    # 60 days with no difference and 8 days 1 pt closer: p 0.0047, mean -0.12,
    # but a Hodges-Lehmann estimate of 0.
    "ties_heavy": ([5.0] * 60 + [4.0] * 8, [5.0] * 68),
    "ties_heavy_mirror": ([5.0] * 60 + [6.0] * 8, [5.0] * 68),
    # Three of eight days with no difference.
    "ties": (
        [8.0, 9.0, 12.0, 30.0, 4.0, 7.0, 15.0, 22.0],
        [8.0, 9.5, 12.0, 33.0, 4.0, 9.0, 11.0, 18.0],
    ),
    "one_day": ([8.0], [9.5]),
    "all_zero": ([8.0, 9.0, 12.0, 30.0], [8.0, 9.0, 12.0, 30.0]),
    # Both within 10 pts on the same 5 days and both outside it on the 6th.
    "no_discordant": (
        [1.0, 2.0, 3.0, 25.0, 4.0, 5.0],
        [2.0, 2.5, 3.5, 30.0, 4.5, 5.5],
    ),
}

#: The made-up set that gives each verdict.
VERDICT_SETS = {
    "beats": "beats",
    "worse": "worse",
    "no_better": "no_better",
    "mixed": "mixed",
    "untested": "all_zero",
}


def _comparison(verdict: str) -> PriceComparison:
    """The comparison of the made-up set that gives `verdict`."""
    comparison = compare_to_price(*DAY_SETS[VERDICT_SETS[verdict]])
    assert comparison.verdict == verdict
    return comparison


# ── compute_gamma_profile ─────────────────────────────────────


class TestComputeGammaProfile:
    """Tests for compute_gamma_profile."""

    def test_empty_dataframe_returns_empty_dict(self):
        """An empty snapshot must return {}."""
        df = pd.DataFrame(
            columns=[
                "strike",
                "price",
                "call_gamma_oi",
                "put_gamma_oi",
                "call_charm_oi",
                "put_charm_oi",
            ]
        )
        assert compute_gamma_profile(df) == {}

    def test_all_zero_gamma_returns_empty_dict(self):
        """When every gamma value is zero, there is no signal to report."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[0, 0, 0, 0, 0],
            put_gamma_oi=[0, 0, 0, 0, 0],
        )
        assert compute_gamma_profile(df) == {}

    def test_peak_gamma_strike_is_highest_absolute(self):
        """peak_gamma_strike must be the strike with the largest |net_gamma|."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[1, 2, 10, 3, 1],
            put_gamma_oi=[0, 0, 0, 0, 0],
        )
        result = compute_gamma_profile(df)
        assert result["peak_gamma_strike"] == 5800
        assert result["peak_gamma_mag"] == 10

    def test_peak_gamma_with_negative_dominance(self):
        """When a large negative gamma dominates, peak should reflect it."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[1, 2, 3, 2, 1],
            put_gamma_oi=[0, 0, -50, 0, 0],
        )
        result = compute_gamma_profile(df)
        # net_gamma at 5800 = 3 + (-50) = -47, abs = 47 -- largest
        assert result["peak_gamma_strike"] == 5800
        assert result["peak_gamma_mag"] == pytest.approx(47.0)

    def test_pos_peak_is_highest_positive_gamma(self):
        """pos_peak_strike must be the strike with the largest positive net_gamma."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[5, 2, 3, 8, 1],
            put_gamma_oi=[0, 0, 0, 0, 0],
        )
        result = compute_gamma_profile(df)
        assert result["pos_peak_strike"] == 5810
        assert result["pos_peak_mag"] == 8

    def test_neg_peak_is_most_negative_gamma(self):
        """neg_peak_strike must be the strike with the most negative net_gamma."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[1, 1, 1, 1, 1],
            put_gamma_oi=[-10, -30, -5, -20, -2],
        )
        result = compute_gamma_profile(df)
        # net_gamma: -9, -29, -4, -19, -1 => most negative is 5790 (-29)
        assert result["neg_peak_strike"] == 5790
        assert result["neg_peak_mag"] == pytest.approx(-29.0)

    def test_pos_peak_fallback_when_no_positive_gamma(self):
        """When all net_gamma <= 0, pos_peak defaults to the abs peak strike."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[0, 0, 0, 0, 0],
            put_gamma_oi=[-10, -30, -5, -20, -2],
        )
        result = compute_gamma_profile(df)
        # All negative; pos_peak should fall back to peak_gamma_strike
        assert result["pos_peak_strike"] == result["peak_gamma_strike"]
        assert result["pos_peak_mag"] == pytest.approx(0.0)

    def test_neg_peak_fallback_when_no_negative_gamma(self):
        """When all net_gamma >= 0, neg_peak defaults to the abs peak strike."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[10, 30, 5, 20, 2],
            put_gamma_oi=[0, 0, 0, 0, 0],
        )
        result = compute_gamma_profile(df)
        assert result["neg_peak_strike"] == result["peak_gamma_strike"]
        assert result["neg_peak_mag"] == pytest.approx(0.0)

    def test_gamma_centroid_is_weighted_average(self):
        """gamma_centroid should be the abs-gamma-weighted average of strikes."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[0, 10, 0],
            put_gamma_oi=[0, 0, 0],
        )
        result = compute_gamma_profile(df)
        # All weight at 5800 => centroid == 5800
        assert result["gamma_centroid"] == pytest.approx(5800.0)

    def test_gamma_centroid_two_equal_weights(self):
        """With equal gamma at two strikes, centroid is the midpoint."""
        df = _gamma_snapshot(
            strikes=[5790, 5810],
            call_gamma_oi=[10, 10],
            put_gamma_oi=[0, 0],
            price=5800.0,
        )
        result = compute_gamma_profile(df)
        assert result["gamma_centroid"] == pytest.approx(5800.0)

    def test_gamma_centroid_skewed(self):
        """Centroid should pull toward the heavier strike."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[30, 10, 0],
            put_gamma_oi=[0, 0, 0],
        )
        result = compute_gamma_profile(df)
        # Weights: 30, 10, 0 => centroid = (5790*30 + 5800*10) / 40 = 5792.5
        assert result["gamma_centroid"] == pytest.approx(5792.5)

    def test_pos_centroid_uses_positive_gamma_only(self):
        """pos_centroid must ignore negative-gamma strikes."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[20, 0, 10],
            put_gamma_oi=[0, -50, 0],
        )
        result = compute_gamma_profile(df)
        # Positive net_gamma: 5790 (20), 5810 (10). 5800 net = -50 excluded.
        expected = (5790 * 20 + 5810 * 10) / 30
        assert result["pos_centroid"] == pytest.approx(expected, abs=0.01)

    def test_pos_gamma_above_below_relative_to_price(self):
        """Positive gamma must split correctly around the price level."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[5, 10, 3, 8, 4],
            put_gamma_oi=[0, 0, 0, 0, 0],
            price=5800.0,
        )
        result = compute_gamma_profile(df)
        # Above price (>5800): 5810 (8) + 5820 (4) = 12
        assert result["pos_gamma_above"] == pytest.approx(12.0)
        # Below or equal to price (<=5800): 5780 (5) + 5790 (10) + 5800 (3) = 18
        assert result["pos_gamma_below"] == pytest.approx(18.0)

    def test_pos_gamma_above_excludes_negative_gamma(self):
        """Only positive net_gamma counts toward above/below sums."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5810, 5820],
            call_gamma_oi=[5, 0, 8, 0],
            put_gamma_oi=[0, -20, 0, -10],
            price=5800.0,
        )
        result = compute_gamma_profile(df)
        # 5810 net=8 (positive, above) ; 5820 net=-10 (negative, excluded)
        assert result["pos_gamma_above"] == pytest.approx(8.0)
        # 5780 net=5 (positive, below) ; 5790 net=-20 (negative, excluded)
        assert result["pos_gamma_below"] == pytest.approx(5.0)

    def test_price_returned_in_result(self):
        """The result dict must include the snapshot's price."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[1, 2, 3],
            put_gamma_oi=[0, 0, 0],
            price=5805.25,
        )
        result = compute_gamma_profile(df)
        assert result["price"] == pytest.approx(5805.25)

    def test_result_keys_complete(self):
        """All expected keys must be present in a valid result."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[5, 10, 3],
            put_gamma_oi=[-1, -2, -1],
            price=5800.0,
        )
        result = compute_gamma_profile(df)
        expected_keys = {
            "peak_gamma_strike",
            "peak_gamma_mag",
            "pos_peak_strike",
            "pos_peak_mag",
            "neg_peak_strike",
            "neg_peak_mag",
            "gamma_centroid",
            "pos_centroid",
            "prox_centroid",
            "charm_centroid",
            "pos_gamma_above",
            "pos_gamma_below",
            "price",
        }
        assert set(result.keys()) == expected_keys

    def test_all_values_are_floats(self):
        """Every value in the result dict must be a Python float."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[5, 10, 3],
            put_gamma_oi=[-1, -2, -1],
        )
        result = compute_gamma_profile(df)
        for key, value in result.items():
            assert isinstance(value, float), f"{key} is {type(value)}, not float"

    def test_nan_gamma_treated_as_zero(self):
        """NaN gamma values should be filled to 0, not break computation."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[np.nan, 10, np.nan],
            put_gamma_oi=[np.nan, 0, np.nan],
        )
        result = compute_gamma_profile(df)
        # Only 5800 has nonzero gamma => it is the peak
        assert result["peak_gamma_strike"] == 5800
        assert result["peak_gamma_mag"] == pytest.approx(10.0)

    def test_string_gamma_coerced_to_numeric(self):
        """The function calls pd.to_numeric with errors='coerce'; strings become NaN then 0."""
        df = pd.DataFrame(
            {
                "strike": [5790, 5800, 5810],
                "price": [5800, 5800, 5800],
                "call_gamma_oi": ["bad", "10", "5"],
                "put_gamma_oi": ["0", "0", "0"],
                "call_charm_oi": [0.0, 0.0, 0.0],
                "put_charm_oi": [0.0, 0.0, 0.0],
            }
        )
        result = compute_gamma_profile(df)
        assert result["peak_gamma_strike"] == 5800

    def test_prox_centroid_favors_nearby_strikes(self):
        """Proximity-weighted centroid should pull toward strikes closer to price."""
        # Two strikes with equal gamma but different distances from price
        df = _gamma_snapshot(
            strikes=[5700, 5800, 5900],
            call_gamma_oi=[10, 10, 10],
            put_gamma_oi=[0, 0, 0],
            price=5800.0,
        )
        result = compute_gamma_profile(df)
        # 5800 is distance 1 (clipped), 5700 and 5900 are distance 100
        # prox_weight at 5800: 10 / 1 = 10
        # prox_weight at 5700: 10 / 10000 = 0.001
        # prox_weight at 5900: 10 / 10000 = 0.001
        # prox_centroid should be very close to 5800
        assert result["prox_centroid"] == pytest.approx(5800.0, abs=1.0)

    def test_charm_centroid_boosts_positive_gamma_positive_charm(self):
        """Charm centroid should weight +gamma +charm strikes 1.5x."""
        # Two strikes equidistant from price with equal gamma.
        # 5790: +gamma +charm → 1.5x boost
        # 5810: +gamma -charm → 0.75x boost
        # Charm centroid should pull toward 5790.
        df = _gamma_snapshot(
            strikes=[5790, 5810],
            call_gamma_oi=[10, 10],
            put_gamma_oi=[0, 0],
            price=5800.0,
            call_charm_oi=[5, -5],
            put_charm_oi=[0, 0],
        )
        result = compute_gamma_profile(df)
        # prox_centroid (no charm) → midpoint 5800
        assert result["prox_centroid"] == pytest.approx(5800.0, abs=0.1)
        # charm_centroid should be < 5800 (pulled toward 5790)
        assert result["charm_centroid"] < 5800.0

    def test_charm_centroid_zero_charm_equals_prox(self):
        """When all charm is zero, charm_centroid should equal prox_centroid."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[10, 20, 10],
            put_gamma_oi=[0, 0, 0],
            price=5800.0,
            call_charm_oi=[0, 0, 0],
            put_charm_oi=[0, 0, 0],
        )
        result = compute_gamma_profile(df)
        assert result["charm_centroid"] == pytest.approx(
            result["prox_centroid"], abs=0.01
        )

    def test_charm_centroid_negative_gamma_positive_charm_penalized(self):
        """Negative gamma + positive charm should get 0.5x (weakest boost)."""
        # 5790: -gamma +charm → 0.5x
        # 5810: -gamma -charm → 1.0x
        df = _gamma_snapshot(
            strikes=[5790, 5810],
            call_gamma_oi=[0, 0],
            put_gamma_oi=[-10, -10],
            price=5800.0,
            call_charm_oi=[5, -5],
            put_charm_oi=[0, 0],
        )
        result = compute_gamma_profile(df)
        # 5810 gets higher charm_boost (1.0 vs 0.5) → centroid pulls toward 5810
        assert result["charm_centroid"] > 5800.0

    def test_single_strike_snapshot(self):
        """A single-strike snapshot should still produce valid results."""
        df = _gamma_snapshot(
            strikes=[5800],
            call_gamma_oi=[25],
            put_gamma_oi=[-5],
            price=5800.0,
        )
        result = compute_gamma_profile(df)
        assert result["peak_gamma_strike"] == pytest.approx(5800.0)
        assert result["gamma_centroid"] == pytest.approx(5800.0)
        assert result["pos_centroid"] == pytest.approx(5800.0)
        assert result["prox_centroid"] == pytest.approx(5800.0)
        assert result["charm_centroid"] == pytest.approx(5800.0)
        # net_gamma = 20 (positive), so all positive gamma is at-or-below price
        assert result["pos_gamma_above"] == pytest.approx(0.0)
        assert result["pos_gamma_below"] == pytest.approx(20.0)


# ── find_nearest_snapshot ─────────────────────────────────────


@pytest.fixture(params=["2026-01-14", "2026-06-10"], ids=["standard", "daylight"])
def day(request) -> str:
    """A Central standard-time day, then a daylight-time day (UTC-6, UTC-5)."""
    return request.param


class TestFindNearestSnapshot:
    """Tests for find_nearest_snapshot: the Central clock, on both kinds of day."""

    def _make_day_data(self, day: str, times: list[str]) -> pd.DataFrame:
        """Build a DataFrame with multiple timestamps for one day.

        `times` are Central clock times, "HH:MM" or "HH:MM:SS", on `day`, which
        is also the date column. Each timestamp gets two strikes so the result is
        a proper snapshot.
        """
        rows = []
        for t in times:
            ts = _ct(day, t)
            for strike in [5800, 5810]:
                rows.append(
                    {
                        "date": pd.Timestamp(day),
                        "timestamp": ts,
                        "strike": strike,
                        "price": 5800,
                        "call_gamma_oi": 10,
                        "put_gamma_oi": -5,
                    }
                )
        return pd.DataFrame(rows)

    def test_exact_match(self, day):
        """When a snapshot has the exact target time, return it."""
        df = self._make_day_data(day, ["11:00", "13:00", "14:30"])
        result = find_nearest_snapshot(df, "13:00")
        assert result is not None
        assert len(result) == 2  # two strikes
        assert result["timestamp"].iloc[0] == _ct(day, "13:00")

    def test_one_central_time_is_a_different_utc_hour_in_winter_and_summer(self):
        """1:00 PM CT is 19:00Z on a standard-time day and 18:00Z on a daylight one."""
        for day, utc_hour in (("2026-01-14", 19), ("2026-06-10", 18)):
            df = self._make_day_data(day, ["11:00", "13:00", "14:30"])
            result = find_nearest_snapshot(df, "13:00")
            assert result is not None
            assert result["timestamp"].iloc[0].hour == utc_hour

    def test_closest_within_tolerance(self, day):
        """When no exact match exists, return the closest within 15 min."""
        df = self._make_day_data(day, ["12:52", "13:07"])
        result = find_nearest_snapshot(df, "13:00")
        assert result is not None
        assert result["timestamp"].iloc[0] == _ct(day, "13:07")

    def test_returns_none_beyond_tolerance(self, day):
        """Snapshots >15 min from target should yield None."""
        df = self._make_day_data(day, ["11:00", "12:00"])
        result = find_nearest_snapshot(df, "13:00")
        assert result is None

    def test_returns_none_for_empty_dataframe(self):
        """An empty DataFrame must return None."""
        df = pd.DataFrame(
            columns=[
                "date",
                "timestamp",
                "strike",
                "price",
                "call_gamma_oi",
                "put_gamma_oi",
            ]
        )
        result = find_nearest_snapshot(df, "13:00")
        assert result is None

    def test_multiple_equidistant_picks_one(self, day):
        """When two timestamps are equidistant, one is returned (deterministic)."""
        df = self._make_day_data(day, ["12:55", "13:05"])
        result = find_nearest_snapshot(df, "13:00")
        assert result is not None
        # Both are 5 min away; the first in row order wins
        assert result["timestamp"].iloc[0] == _ct(day, "12:55")

    def test_the_first_in_row_order_wins_a_tie_inside_one_minute(self, day):
        """Both floor to 14:29, 1 min from the target, though the second is
        nearer by the second."""
        df = self._make_day_data(day, ["14:29:10", "14:29:50"])
        result = find_nearest_snapshot(df, "14:30")
        assert result is not None
        assert result["timestamp"].iloc[0] == _ct(day, "14:29:10")

    def test_the_first_in_row_order_wins_whichever_is_earlier(self, day):
        df = self._make_day_data(day, ["13:05", "12:55"])
        result = find_nearest_snapshot(df, "13:00")
        assert result is not None
        assert result["timestamp"].iloc[0] == _ct(day, "13:05")

    @pytest.mark.parametrize("clock", ["12:45", "13:15"])
    def test_boundary_exactly_15_min(self, day, clock):
        """A snapshot exactly 15 min away should still be returned (<=15 check)."""
        df = self._make_day_data(day, [clock])
        result = find_nearest_snapshot(df, "13:00")
        assert result is not None
        assert result["timestamp"].iloc[0] == _ct(day, clock)

    @pytest.mark.parametrize("clock", ["12:44", "13:16"])
    def test_boundary_16_min_returns_none(self, day, clock):
        """A snapshot 16 min away exceeds tolerance and should return None."""
        df = self._make_day_data(day, [clock])
        result = find_nearest_snapshot(df, "13:00")
        assert result is None

    @pytest.mark.parametrize("clock", ["12:45:00", "13:15:59"])
    def test_the_window_runs_to_the_end_of_the_15th_minute(self, day, clock):
        """Each timestamp is floored to its minute before it is compared."""
        df = self._make_day_data(day, [clock])
        result = find_nearest_snapshot(df, "13:00")
        assert result is not None

    @pytest.mark.parametrize("clock", ["12:44:59", "13:16:00"])
    def test_the_window_ends_at_the_16th_minute(self, day, clock):
        df = self._make_day_data(day, [clock])
        result = find_nearest_snapshot(df, "13:00")
        assert result is None

    def test_returned_dataframe_is_filtered(self, day):
        """The returned DataFrame must contain only rows from the chosen timestamp."""
        df = self._make_day_data(day, ["11:00", "13:00", "14:30"])
        result = find_nearest_snapshot(df, "13:00")
        assert result is not None
        unique_ts = result["timestamp"].unique()
        assert len(unique_ts) == 1

    def test_late_day_target(self, day):
        """The lookup takes any time: one at the close (15:00 CT) picks its exact
        match, though no analysis looks the close up."""
        df = self._make_day_data(day, ["14:55", "15:00"])
        result = find_nearest_snapshot(df, "15:00")
        assert result is not None
        assert result["timestamp"].iloc[0] == _ct(day, "15:00")

    def test_the_day_is_the_date_column_whether_a_timestamp_or_a_date(self, day):
        """The loader's date column is datetime64; some helpers here hold dates."""
        df = self._make_day_data(day, ["11:00", "13:00", "14:30"])
        df["date"] = datetime.date.fromisoformat(day)
        result = find_nearest_snapshot(df, "13:00")
        assert result is not None
        assert result["timestamp"].iloc[0] == _ct(day, "13:00")

    def test_a_snapshot_from_another_day_is_never_near(self, day):
        """The same time of day, 24 hours off: the calendar date counts."""
        df = self._make_day_data(day, ["13:00"])
        df["date"] = df["date"] + pd.Timedelta(days=1)
        assert find_nearest_snapshot(df, "13:00") is None


# ── High-level analysis functions ────────────────────────────


from pin_analysis import (
    analyze_directional_bias,
    analyze_settlement_gravity,
    analyze_time_improvement,
)


def _make_strike_df(n_days=3, n_strikes=5):
    """Build a DataFrame matching load_strike_data output format.

    Each day has a snapshot at every checkpoint's Central time and one at
    3:00 PM CT, which no analysis reads, so the days from 2026-03-08 are an
    hour earlier in UTC than the days before it.
    """
    rng = np.random.default_rng(42)
    rows = []
    for day_offset in range(n_days):
        date = pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)
        settlement = 5800 + int(rng.integers(-20, 20))
        day_open = settlement + int(rng.integers(-10, 10))
        for hour_min in ["11:00", "13:00", "14:00", "14:30", "15:00"]:
            ts = _ct(date.date(), hour_min)
            price = 5800 + int(rng.integers(-15, 15))
            for i in range(n_strikes):
                strike = 5780 + i * 10
                rows.append(
                    {
                        "date": date.date(),
                        "timestamp": ts,
                        "strike": strike,
                        "price": price,
                        "call_gamma_oi": float(rng.integers(1, 50)),
                        "put_gamma_oi": float(rng.integers(-40, 0)),
                        "call_delta_oi": float(rng.integers(1, 100)),
                        "put_delta_oi": float(rng.integers(-100, 0)),
                        "call_charm_oi": float(rng.integers(-20, 20)),
                        "put_charm_oi": float(rng.integers(-20, 20)),
                        "settlement": settlement,
                        "day_open": day_open,
                    }
                )
    return pd.DataFrame(rows)


class TestAnalyzeSettlementGravity:
    """Tests for analyze_settlement_gravity(df)."""

    def test_analyze_settlement_gravity_runs(self, capsys):
        """Runs without error and output contains expected section header."""
        df = _make_strike_df(n_days=3, n_strikes=5)
        analyze_settlement_gravity(df)
        captured = capsys.readouterr()
        assert "SETTLEMENT vs GAMMA" in captured.out

    def test_prints_all_checkpoint_headers(self, capsys):
        """Output should contain each checkpoint's subsection header, and none
        for the 3:00 PM CT close, though every day has a snapshot there."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_settlement_gravity(df)
        captured = capsys.readouterr()
        for cp_name in [
            "T-4hr",
            "T-2hr",
            "T-1hr",
            "T-30min",
        ]:
            assert cp_name in captured.out
        assert "Final snapshot" not in captured.out

    def test_prints_predictor_names(self, capsys):
        """All seven gamma predictors should appear in output."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_settlement_gravity(df)
        captured = capsys.readouterr()
        for pred in [
            "Pos γ peak",
            "Neg γ peak",
            "Abs γ peak",
            "All-γ centroid",
            "Pos-γ centroid",
            "Prox-wt centroid",
            "Charm-wt centroid",
        ]:
            assert pred in captured.out, f"Missing predictor: {pred}"

    def test_prints_best_label(self, capsys):
        """Output should contain a 'Best:' line."""
        df = _make_strike_df(n_days=3, n_strikes=5)
        analyze_settlement_gravity(df)
        captured = capsys.readouterr()
        assert "Best:" in captured.out

    def test_single_day(self, capsys):
        """With 1 day of data, should still run without error."""
        df = _make_strike_df(n_days=1, n_strikes=5)
        analyze_settlement_gravity(df)
        captured = capsys.readouterr()
        assert "SETTLEMENT vs GAMMA" in captured.out

    def test_no_data_at_checkpoint_handled(self, capsys):
        """When data has no timestamps near a checkpoint, print 'No data'."""
        # Build data with only 11:00 AM CT timestamps — other checkpoints miss
        rows = []
        date = pd.Timestamp("2026-03-01").date()
        ts = _ct("2026-03-01", "11:00")
        for strike in [5790, 5800, 5810]:
            rows.append(
                {
                    "date": date,
                    "timestamp": ts,
                    "strike": strike,
                    "price": 5800,
                    "call_gamma_oi": 10.0,
                    "put_gamma_oi": -5.0,
                    "call_charm_oi": 0.0,
                    "put_charm_oi": 0.0,
                    "settlement": 5800,
                    "day_open": 5795,
                }
            )
        df = pd.DataFrame(rows)
        analyze_settlement_gravity(df)
        captured = capsys.readouterr()
        assert "No data available" in captured.out


class TestAnalyzeTimeImprovement:
    """Tests for analyze_time_improvement(df)."""

    def test_analyze_time_improvement_runs(self, capsys):
        """Runs without error and output contains expected section header."""
        df = _make_strike_df(n_days=3, n_strikes=5)
        analyze_time_improvement(df)
        captured = capsys.readouterr()
        assert "TIME HORIZON" in captured.out

    def test_prints_checkpoint_rows(self, capsys):
        """Output should contain avg/median/within stats per checkpoint."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_time_improvement(df)
        captured = capsys.readouterr()
        # Should have the column headers
        assert "Avg Dist" in captured.out
        assert "Med Dist" in captured.out

    def test_prints_takeaway(self, capsys):
        """With enough data, a TAKEAWAY line should be printed."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_time_improvement(df)
        captured = capsys.readouterr()
        assert "TAKEAWAY" in captured.out or "Gamma magnet" in captured.out

    def test_no_data_handled(self, capsys):
        """Empty matching data should print 'No data available'."""
        # Build data with timestamps far from all checkpoints
        rows = []
        date = pd.Timestamp("2026-03-01").date()
        ts = _ct("2026-03-01", "09:00")
        for strike in [5790, 5800, 5810]:
            rows.append(
                {
                    "date": date,
                    "timestamp": ts,
                    "strike": strike,
                    "price": 5800,
                    "call_gamma_oi": 10.0,
                    "put_gamma_oi": -5.0,
                    "call_charm_oi": 0.0,
                    "put_charm_oi": 0.0,
                    "settlement": 5800,
                    "day_open": 5795,
                }
            )
        df = pd.DataFrame(rows)
        analyze_time_improvement(df)
        captured = capsys.readouterr()
        assert "No data available" in captured.out

    def test_single_checkpoint_no_crash(self, capsys):
        """With data only at one checkpoint, should run without crash."""
        rows = []
        date = pd.Timestamp("2026-03-01").date()
        ts = _ct("2026-03-01", "14:30")
        for strike in [5790, 5800, 5810]:
            rows.append(
                {
                    "date": date,
                    "timestamp": ts,
                    "strike": strike,
                    "price": 5800,
                    "call_gamma_oi": 10.0,
                    "put_gamma_oi": -5.0,
                    "call_charm_oi": 0.0,
                    "put_charm_oi": 0.0,
                    "settlement": 5800,
                    "day_open": 5795,
                }
            )
        df = pd.DataFrame(rows)
        analyze_time_improvement(df)
        captured = capsys.readouterr()
        assert "TIME HORIZON" in captured.out


class TestAnalyzeDirectionalBias:
    """Tests for analyze_directional_bias(df)."""

    def test_analyze_directional_bias_runs(self, capsys):
        """Runs without error and output contains expected section header."""
        df = _make_strike_df(n_days=3, n_strikes=5)
        analyze_directional_bias(df)
        captured = capsys.readouterr()
        assert "GAMMA ASYMMETRY" in captured.out

    def test_prints_direction_accuracy(self, capsys):
        """Output should contain the directional prediction accuracy line."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_directional_bias(df)
        captured = capsys.readouterr()
        assert "predicts settlement direction" in captured.out

    def test_prints_gamma_above_below_breakdown(self, capsys):
        """Output should break down by gamma above/below ATM."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_directional_bias(df)
        captured = capsys.readouterr()
        # At least one of these substrings should appear
        assert "gamma ABOVE ATM" in captured.out or "gamma BELOW ATM" in captured.out

    def test_prints_takeaway(self, capsys):
        """A TAKEAWAY should always be printed with valid data."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_directional_bias(df)
        captured = capsys.readouterr()
        assert "TAKEAWAY" in captured.out

    def test_no_data_handled(self, capsys):
        """When no snapshots match 1:00 PM CT, print 'No data available'."""
        rows = []
        date = pd.Timestamp("2026-03-01").date()
        ts = _ct("2026-03-01", "09:00")
        for strike in [5790, 5800, 5810]:
            rows.append(
                {
                    "date": date,
                    "timestamp": ts,
                    "strike": strike,
                    "price": 5800,
                    "call_gamma_oi": 10.0,
                    "put_gamma_oi": -5.0,
                    "settlement": 5800,
                    "day_open": 5795,
                }
            )
        df = pd.DataFrame(rows)
        analyze_directional_bias(df)
        captured = capsys.readouterr()
        assert "No data available" in captured.out

    def test_forced_high_accuracy_prints_predictive_takeaway(self, capsys):
        """When gamma asymmetry consistently predicts direction, takeaway says so."""
        # Build data where more_gamma_above == settled_up always
        rows = []
        for day_offset in range(10):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            # settlement > day_open => settled_up = True
            settlement = 5810.0
            day_open = 5790.0
            ts = _ct(date, "13:00")
            # More positive gamma above price => more_gamma_above = True
            # Price = 5800, strikes above: 5810, 5820 (high call gamma)
            for strike, cg, pg in [
                (5780, 1.0, -1.0),
                (5790, 2.0, -1.0),
                (5800, 3.0, -1.0),
                (5810, 30.0, 0.0),
                (5820, 25.0, 0.0),
            ]:
                rows.append(
                    {
                        "date": date,
                        "timestamp": ts,
                        "strike": strike,
                        "price": 5800,
                        "call_gamma_oi": cg,
                        "put_gamma_oi": pg,
                        "settlement": settlement,
                        "day_open": day_open,
                    }
                )
        df = pd.DataFrame(rows)
        analyze_directional_bias(df)
        captured = capsys.readouterr()
        assert "predictive power" in captured.out

    def test_forced_anti_signal_prints_anti_takeaway(self, capsys):
        """When gamma asymmetry anti-predicts direction, takeaway says so."""
        rows = []
        for day_offset in range(10):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            # settlement < day_open => settled_up = False
            settlement = 5790.0
            day_open = 5810.0
            ts = _ct(date, "13:00")
            # More positive gamma above price => more_gamma_above = True
            # But settled DOWN, so anti-correlation
            for strike, cg, pg in [
                (5780, 1.0, -1.0),
                (5790, 2.0, -1.0),
                (5800, 3.0, -1.0),
                (5810, 30.0, 0.0),
                (5820, 25.0, 0.0),
            ]:
                rows.append(
                    {
                        "date": date,
                        "timestamp": ts,
                        "strike": strike,
                        "price": 5800,
                        "call_gamma_oi": cg,
                        "put_gamma_oi": pg,
                        "settlement": settlement,
                        "day_open": day_open,
                    }
                )
        df = pd.DataFrame(rows)
        analyze_directional_bias(df)
        captured = capsys.readouterr()
        assert "ANTI-SIGNAL" in captured.out


# ── analyze_all_predictors ──────────────────────────────────


from pin_analysis import analyze_all_predictors


class TestAnalyzeAllPredictors:
    """Tests for analyze_all_predictors(df)."""

    def test_runs_without_error(self, capsys):
        """Runs without error on valid data."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_all_predictors(df)
        captured = capsys.readouterr()
        assert "ALL PREDICTORS HEAD-TO-HEAD" in captured.out

    def test_prints_best_line(self, capsys):
        """Output should contain a 'Best over the n shared days:' line."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_all_predictors(df)
        captured = capsys.readouterr()
        assert re.search(
            r"^  Best over the \d+ shared days: \S.* \(\d+\.\d pts avg\)$",
            captured.out,
            flags=re.MULTILINE,
        )

    def test_prints_per_day_winner(self, capsys):
        """Output should contain the per-day winner section."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_all_predictors(df)
        captured = capsys.readouterr()
        assert "predictor won each day" in captured.out

    def test_prints_takeaway(self, capsys):
        """TAKEAWAY should be printed, name the days every row shares, and
        follow with what the comparison with the snapshot price found."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_all_predictors(df)
        captured = capsys.readouterr()
        assert re.search(
            r"^  TAKEAWAY: \S.* is the best predictor by avg distance over the "
            r"\d+ days every row shares \(\d+\.\d pts\)\.\n"
            r"            \S.* verdict \w+\)",
            captured.out,
            flags=re.MULTILINE,
        )

    def test_no_data_at_checkpoint_handled(self, capsys):
        """When no snapshots match T-30min or T-1hr, print no-data message."""
        rows = []
        date = pd.Timestamp("2026-03-01").date()
        ts = _ct("2026-03-01", "09:00")
        for strike in [5790, 5800, 5810]:
            rows.append(
                {
                    "date": date,
                    "timestamp": ts,
                    "strike": strike,
                    "price": 5800,
                    "call_gamma_oi": 10.0,
                    "put_gamma_oi": -5.0,
                    "settlement": 5800,
                    "day_open": 5795,
                }
            )
        df = pd.DataFrame(rows)
        analyze_all_predictors(df)
        captured = capsys.readouterr()
        assert "No days with strike data" in captured.out

    def test_gamma_predictors_present_in_output(self, capsys):
        """All gamma predictor names should appear in output."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_all_predictors(df)
        captured = capsys.readouterr()
        for pred in [
            "Pos γ Peak",
            "Abs γ Peak",
            "All-γ Centroid",
            "Pos-γ Centroid",
            "Prox-wt Centroid",
        ]:
            assert pred in captured.out, f"Missing predictor: {pred}"


# ── analyze_per_day_detail ──────────────────────────────────


from pin_analysis import analyze_per_day_detail

#: A row of section 5's table: date, settlement, +γ peak, its distance, -γ peak
#: and its distance.
_SECTION_5_ROW = re.compile(
    r"^  (\d{4}-\d\d-\d\d) +(\d+\.\d) +(\d+) +(\d+\.\d) +(\d+) +(\d+\.\d)$", re.M
)


def _section_5_rows(out: str) -> list[tuple]:
    """Section 5's rows as printed, in order: (date, settlement, +γ peak, its
    distance, -γ peak, its distance), the date a string and the rest floats."""
    return [(date, *map(float, rest)) for date, *rest in _SECTION_5_ROW.findall(out)]


class TestAnalyzePerDayDetail:
    """Tests for analyze_per_day_detail(df)."""

    def test_runs_without_error(self, capsys):
        """Runs without error with valid data."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_per_day_detail(df)
        captured = capsys.readouterr()
        assert "RECENT DAY DETAIL" in captured.out

    def test_limits_to_10_days(self, capsys):
        """With >10 days, should show the last 10, oldest first."""
        df = _make_strike_df(n_days=15, n_strikes=5)
        analyze_per_day_detail(df)
        captured = capsys.readouterr()

        printed = [row[0] for row in _section_5_rows(captured.out)]
        assert printed == [f"2026-03-{day:02d}" for day in range(6, 16)]

    def test_prints_column_headers(self, capsys):
        """Output should contain column headers."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        analyze_per_day_detail(df)
        captured = capsys.readouterr()
        assert "Settle" in captured.out
        assert "Dist" in captured.out


# ── key_findings ────────────────────────────────────────────


from pin_analysis import key_findings


class TestKeyFindings:
    """Tests for key_findings(df)."""

    def test_runs_without_error(self, capsys):
        """Runs without error with valid data."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        key_findings(df, price_comparison=_comparison("beats"))
        captured = capsys.readouterr()
        assert "KEY FINDINGS" in captured.out

    def test_prints_prox_centroid_section(self, capsys):
        """Output should contain prox-weighted centroid section."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        key_findings(df, price_comparison=_comparison("beats"))
        captured = capsys.readouterr()
        assert "PROX-WEIGHTED CENTROID" in captured.out

    def test_prints_gamma_centroid_section(self, capsys):
        """Output should contain all-gamma centroid section."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        key_findings(df, price_comparison=_comparison("beats"))
        captured = capsys.readouterr()
        assert "ALL-GAMMA CENTROID" in captured.out

    def test_prints_recommendation(self, capsys):
        """Output should contain a recommendation section."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        key_findings(df, price_comparison=_comparison("beats"))
        captured = capsys.readouterr()
        assert "RECOMMENDATION" in captured.out

    def test_prints_within_stats(self, capsys):
        """Output should show within +-10/+-20 stats."""
        df = _make_strike_df(n_days=5, n_strikes=5)
        key_findings(df, price_comparison=_comparison("beats"))
        captured = capsys.readouterr()
        assert "Within" in captured.out

    def test_no_data_at_checkpoint(self, capsys):
        """When no T-30min snapshots, prints appropriate message."""
        rows = []
        date = pd.Timestamp("2026-03-01").date()
        ts = _ct("2026-03-01", "09:00")
        for strike in [5790, 5800, 5810]:
            rows.append(
                {
                    "date": date,
                    "timestamp": ts,
                    "strike": strike,
                    "price": 5800,
                    "call_gamma_oi": 10.0,
                    "put_gamma_oi": -5.0,
                    "settlement": 5800,
                    "day_open": 5795,
                }
            )
        df = pd.DataFrame(rows)
        key_findings(df, price_comparison=_comparison("beats"))
        captured = capsys.readouterr()
        assert "No data at T-30min" in captured.out


# ── key_findings: the all-gamma centroid block ──────────────


def _centroid_vs_peak_df() -> pd.DataFrame:
    """Five days whose peak gamma strike is far from the gamma centroid.

    One 2:30 PM CT snapshot a day, on strikes 5700 to 5900 with net gamma 60, 10,
    10, 10, 10. The peak is at 5700 and the centroid at 5750. Price sits at
    5900, so the proximity and charm centroids land near 5900, far from every
    settlement, and the all-gamma centroid is the best anchor.
    """
    strikes = [5700, 5750, 5800, 5850, 5900]
    net_gamma = [60.0, 10.0, 10.0, 10.0, 10.0]
    # Distances from the centroid (5750): 5, 15, 40, 2 and 50 pts. From the
    # peak (5700) they are 55, 65, 90, 48 and 100 pts.
    settlements = [5755, 5765, 5790, 5748, 5800]
    rows = []
    for day_offset, settlement in enumerate(settlements):
        date = pd.Timestamp("2026-03-02") + pd.Timedelta(days=day_offset)
        ts = _ct(date.date(), "14:30")
        rows.extend(
            {
                "date": date.date(),
                "timestamp": ts,
                "strike": strike,
                "price": 5900,
                "call_gamma_oi": gamma,
                "put_gamma_oi": 0.0,
                "settlement": settlement,
                "day_open": settlement,
            }
            for strike, gamma in zip(strikes, net_gamma)
        )
    return pd.DataFrame(rows)


def _section_4_row(out: str, label: str) -> dict:
    """One row of section 4's table, parsed: avg, ±10 and ±20 rates, n."""
    row = re.search(
        rf"^\s*{re.escape(label)}\s+([\d.]+)\s+[\d.]+\s+(\d+)%\s+(\d+)%\s+\d+%\s+(\d+)$",
        out,
        flags=re.MULTILINE,
    )
    assert row, f"no {label!r} row in section 4"
    return {
        "avg": float(row[1]),
        "within_10": int(row[2]),
        "within_20": int(row[3]),
        "n": int(row[4]),
    }


def _all_gamma_block(out: str) -> dict:
    """The key findings' ALL-GAMMA CENTROID block, parsed."""
    block = re.search(
        r"ALL-GAMMA CENTROID \(at T-30min, n=(\d+)\):\n"
        r"\s+Within ±10 pts: (\d+)%\n"
        r"\s+Within ±20 pts: (\d+)%\n"
        r"\s+Avg distance:\s+([\d.]+) pts",
        out,
    )
    assert block, "no ALL-GAMMA CENTROID block in the key findings"
    return {
        "n": int(block[1]),
        "within_10": int(block[2]),
        "within_20": int(block[3]),
        "avg": float(block[4]),
    }


class TestKeyFindingsAllGammaCentroid:
    """The ALL-GAMMA CENTROID block measures the centroid, not the peak.

    It was filled with the peak gamma strike's distances under the centroid's
    name, so it printed 68.5 pts where section 4's All-γ Centroid row printed
    17.7, and the recommendation weighed the peak's average as the centroid's.
    """

    def test_the_block_matches_section_4s_all_gamma_centroid_row(self, capsys):
        df = _centroid_vs_peak_df()

        analyze_all_predictors(df)
        section_4 = capsys.readouterr().out
        key_findings(df, price_comparison=_comparison("beats"))
        findings = capsys.readouterr().out

        row = _section_4_row(section_4, "All-γ Centroid")
        block = _all_gamma_block(findings)
        # Section 4 prints the centroid's own distances, so the block must too.
        assert block == row
        assert block == {"n": 5, "within_10": 40, "within_20": 60, "avg": 22.4}

    def test_the_peak_gamma_strike_is_a_different_predictor_here(self, capsys):
        """The check above means something only if the peak is not the centroid."""
        df = _centroid_vs_peak_df()

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        peak = _section_4_row(out, "Abs γ Peak")
        centroid = _section_4_row(out, "All-γ Centroid")
        assert peak["avg"] == 71.6
        assert peak["within_10"] == peak["within_20"] == 0
        assert centroid["avg"] == 22.4

    def test_the_recommendation_weighs_the_centroids_average(self, capsys):
        df = _centroid_vs_peak_df()

        key_findings(df, price_comparison=_comparison("beats"))

        out = capsys.readouterr().out
        assert "Best BWB anchor: All-gamma centroid (22.4 pts avg)" in out


# ── the SPXW 0DTE cache, as the tests below serve it ────────


def _oi_frame(
    calls: dict[float, int] | None = None, puts: dict[float, int] | None = None
) -> pd.DataFrame:
    """One cached day as pin_0dte_cache.load_day gives it: strike -> open interest.

    `prev_oi` is 7777 on every row, a figure the predictors must never read.
    """
    rows = [
        (f"SPXW260302{side}{int(strike * 1000):08d}", float(strike), side, oi, 7777)
        for side, chain in (("C", calls or {}), ("P", puts or {}))
        for strike, oi in chain.items()
    ]
    frame = pd.DataFrame(
        rows, columns=["option_symbol", "strike", "side", "open_interest", "prev_oi"]
    )
    return frame.astype(
        {
            "option_symbol": "str",
            "strike": "float64",
            "side": "str",
            "open_interest": "int64",
            "prev_oi": "Int64",
        }
    )


def _split_chain() -> pd.DataFrame:
    """A cached day whose three predictors all differ, worked by hand.

    Calls: 5800 x 10. Puts: 5800 x 40 and 5900 x 50.
    Max pain: pain(5800) = the puts at 5900 pay 50 * 100 = 5000, and
    pain(5900) = the call at 5800 pays 10 * 100 = 1000, so it is 5900.
    OI pin: the totals are 5800: 10 + 40 = 50 and 5900: 50, a tie, so the
    lowest, 5800. Centroid: (5800 * 50 + 5900 * 50) / 100 = 5850.
    """
    return _oi_frame({5800: 10}, {5800: 40, 5900: 50})


def _serve_cache(
    monkeypatch, by_day: dict[int, pd.DataFrame | None]
) -> list[datetime.date]:
    """Serve the cache of day i (see _day) from `by_day`, None for any other.

    Returns the list that records each date the code asked for.
    """
    asked: list[datetime.date] = []

    def load(day):
        asked.append(day)
        for index, frame in by_day.items():
            if _day(index) == day:
                return frame
        return None

    monkeypatch.setattr(pin_analysis, "load_day", load)
    return asked


def _day(i: int) -> datetime.date:
    return datetime.date(2026, 3, 2) + datetime.timedelta(days=i)


_STRIKES = (5700.0, 5750.0, 5800.0, 5850.0, 5900.0)


def _snapshot_df(
    settlements: list[float],
    *,
    price: float = 5800.0,
    call_gamma: tuple[float, ...] | None = None,
    strikes: tuple[float, ...] = _STRIKES,
    times: list[str] | None = None,
) -> pd.DataFrame:
    """One snapshot a day (day i is _day(i)), one day per settlement.

    The snapshot is at 2:30 PM CT unless `times` gives the day's own (Central
    clock times, "HH:MM"), and holds one row per strike with `call_gamma` (10 on
    each by default) and no put gamma. The date column holds datetime.date, as
    the other helpers here do.
    """
    call_gamma = call_gamma or (10.0,) * len(strikes)
    rows = []
    times = times or ["14:30"] * len(settlements)
    for i, settlement in enumerate(settlements):
        ts = _ct(_day(i), times[i])
        rows.extend(
            {
                "date": _day(i),
                "timestamp": ts,
                "strike": strike,
                "price": price,
                "call_gamma_oi": gamma,
                "put_gamma_oi": 0.0,
                "settlement": settlement,
                "day_open": settlement,
            }
            for strike, gamma in zip(strikes, call_gamma)
        )
    return pd.DataFrame(rows)


_ROW = re.compile(
    r"^  (\S.*?)\s+(\d+\.\d)\s+(\d+\.\d)\s+(\d+)%\s+(\d+)%\s+(\d+)%\s+(\d+)$",
    flags=re.MULTILINE,
)


def _rows(text: str) -> dict[str, dict]:
    """Every table row in `text` by label, in print order: avg, median, the
    three rates in percent, and n."""
    return {
        m[1]: {
            "avg": float(m[2]),
            "med": float(m[3]),
            "within_10": int(m[4]),
            "within_20": int(m[5]),
            "within_30": int(m[6]),
            "n": int(m[7]),
        }
        for m in _ROW.finditer(text)
    }


def _between(text: str, start: str, end: str) -> str:
    head = text.index(start)
    return text[head : text.index(end, head)]


def _first_table(out: str) -> dict[str, dict]:
    return _rows(_between(out, "Predictor", "Days shared by every row"))


def _shared_table(out: str) -> dict[str, dict]:
    return _rows(_between(out, "Days shared by every row", "Which predictor won"))


def _winners(out: str) -> dict[str, int]:
    """The per-day winner counts: name -> days won."""
    return {
        name.strip(): int(rest.split("/")[0])
        for name, rest in (
            line.split("  won ")
            for line in out.splitlines()
            if "  won " in line and " days (" in line
        )
    }


# ── the removed predictors are not printed, the new ones are ─

#: Labels of the predictors taken out of the head-to-head. The OI pin and OI
#: centroid summed open interest over every expiry, and max pain was the
#: nearest monthly's, so none of them measured the 0DTE expiry. The labels of
#: their replacements differ in case ("SPXW 0DTE OI centroid"), so these stay
#: absent as written.
_REMOVED_LABELS = ("OI Pin Strike", "OI Centroid", "Max Pain")

#: The gamma rows of section 4's table, in print order.
_GAMMA_ROW_LABELS = [
    "Pos γ Peak (pin)",
    "Neg γ Peak (repel)",
    "Abs γ Peak",
    "All-γ Centroid",
    "Pos-γ Centroid",
    "Prox-wt Centroid",
    "Charm-wt Centroid",
]
#: The rows that follow them, which measure the 0DTE expiry's own open
#: interest, and the price baseline after those.
_SPXW_ROW_LABELS = [
    "SPXW 0DTE max pain",
    "SPXW 0DTE OI pin",
    "SPXW 0DTE OI centroid",
]
_BASELINE_LABEL = "Snapshot price (baseline)"
#: Every name the winner counts and "Best" can show: the baseline is no
#: predictor, so it is not among them.
_ELIGIBLE_LABELS = [*_GAMMA_ROW_LABELS, *_SPXW_ROW_LABELS]


class TestRemovedPredictorsAreNotPrinted:
    """Section 4 prints no row of the removed predictors and every new one."""

    N_DAYS = 5

    def _serve_every_day(self, monkeypatch):
        _serve_cache(monkeypatch, {i: _split_chain() for i in range(self.N_DAYS)})

    def test_section_4_has_no_row_for_a_removed_predictor(self, capsys, monkeypatch):
        df = _make_strike_df(n_days=self.N_DAYS, n_strikes=5)
        self._serve_every_day(monkeypatch)

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        for label in _REMOVED_LABELS:
            assert label not in out, label
        assert list(_first_table(out)) == [
            *_GAMMA_ROW_LABELS,
            *_SPXW_ROW_LABELS,
            _BASELINE_LABEL,
        ]

    def test_section_4_prints_the_four_new_labels_after_the_gamma_rows(
        self, capsys, monkeypatch
    ):
        df = _make_strike_df(n_days=self.N_DAYS, n_strikes=5)
        self._serve_every_day(monkeypatch)

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        for label in (*_SPXW_ROW_LABELS, _BASELINE_LABEL):
            assert f"  {label} " in out, label
        labels = list(_first_table(out))
        assert labels[: len(_GAMMA_ROW_LABELS)] == _GAMMA_ROW_LABELS
        assert labels[-1] == _BASELINE_LABEL

    def test_a_cache_with_no_file_leaves_the_gamma_rows_and_the_baseline(self, capsys):
        """The autouse cache has no file for any day, so no OI row has data."""
        df = _make_strike_df(n_days=self.N_DAYS, n_strikes=5)

        analyze_all_predictors(df)

        labels = list(_first_table(capsys.readouterr().out))
        assert labels == [*_GAMMA_ROW_LABELS, _BASELINE_LABEL]

    def test_the_winner_counts_run_over_the_eligible_methods_only(
        self, capsys, monkeypatch
    ):
        """Every day has a winner, so the counts add up to the days."""
        df = _make_strike_df(n_days=self.N_DAYS, n_strikes=5)
        self._serve_every_day(monkeypatch)

        analyze_all_predictors(df)

        won = _winners(capsys.readouterr().out)
        assert won
        assert set(won) <= set(_ELIGIBLE_LABELS)
        assert sum(won.values()) == self.N_DAYS

    def test_section_5_has_no_max_pain_column_or_its_distance(self, capsys):
        df = _make_strike_df(n_days=self.N_DAYS, n_strikes=5)

        analyze_per_day_detail(df)

        out = capsys.readouterr().out
        assert "MaxPain" not in out
        header = next(line for line in out.splitlines() if "Settle" in line)
        assert header.split() == [
            *("Date", "Settle", "+γ", "Peak", "Dist"),
            *("-γ", "Peak", "Dist"),
        ]

    def test_the_key_findings_have_no_max_pain_block_or_candidate(self, capsys):
        df = _make_strike_df(n_days=self.N_DAYS, n_strikes=5)

        key_findings(df, price_comparison=_comparison("beats"))

        out = capsys.readouterr().out
        assert "MAX PAIN" not in out
        assert "max pain" not in out.lower()
        assert "build-features" not in out
        assert "Best BWB anchor:" in out


# ── the SPXW 0DTE open-interest predictors ──────────────────


class TestSpxwMaxPain:
    """The strike that minimizes what call and put holders are owed."""

    def test_a_chain_worked_by_hand(self):
        """A call at `strike` is owed max(0, K - strike) a contract, a put
        max(0, strike - K), and each is weighted by its open interest.

        Calls 100 x 10, 110 x 20, 120 x 5 and puts 100 x 5, 110 x 15, 120 x 10:
          K=100: calls 0; puts 110 pay 15 * 10 = 150 and 120 pay 10 * 20 = 200
                 -> 350
          K=110: calls 100 pay 10 * 10 = 100; puts 120 pay 10 * 10 = 100 -> 200
          K=120: calls 100 pay 10 * 20 = 200 and 110 pay 20 * 10 = 200;
                 puts 0 -> 400
        """
        oi = _oi_frame({100: 10, 110: 20, 120: 5}, {100: 5, 110: 15, 120: 10})

        assert pin_analysis.spxw_max_pain(oi) == 110.0

    def test_a_tie_takes_the_lowest_strike(self):
        """Calls 100 x 10 and puts 110 x 10: K=100 owes the puts 10 * 10 = 100
        and K=110 owes the calls 10 * 10 = 100."""
        oi = _oi_frame({100: 10}, {110: 10})

        assert pin_analysis.spxw_max_pain(oi) == 100.0

    def test_the_lowest_tie_does_not_depend_on_the_row_order(self):
        oi = _oi_frame({100: 10}, {110: 10}).iloc[::-1].reset_index(drop=True)

        assert pin_analysis.spxw_max_pain(oi) == 100.0

    @pytest.mark.parametrize(
        ("calls", "puts", "expected"),
        [
            # K=100: the puts at 110 pay 20 * 10 = 200; K=110: the calls at 100
            # pay 10 * 10 = 100. The winner has put open interest only.
            ({100: 10}, {110: 20}, 110.0),
            # K=100: the puts at 120 pay 5 * 20 = 100; K=110: calls 100 pay
            # 10 * 10 = 100 and puts 5 * 10 = 50 -> 150; K=120: calls pay
            # 10 * 20 + 10 * 10 = 300. The winner has call open interest only.
            ({100: 10, 110: 10}, {120: 5}, 100.0),
        ],
    )
    def test_every_strike_of_either_side_is_a_candidate(self, calls, puts, expected):
        assert pin_analysis.spxw_max_pain(_oi_frame(calls, puts)) == expected

    def test_it_reads_open_interest_and_never_prev_oi(self):
        """Every row's prev_oi is 7777. Weighted by it, calls 100 x 10 and puts
        110 x 20 would tie and give 100; by open_interest, K=110 wins."""
        oi = _oi_frame({100: 10}, {110: 20})

        assert pin_analysis.spxw_max_pain(oi) == 110.0

    @pytest.mark.parametrize(
        "oi",
        [None, _oi_frame(), _oi_frame({100: 0}, {110: 0})],
        ids=["no file", "cached as empty", "total open interest 0"],
    )
    def test_no_value(self, oi):
        assert np.isnan(pin_analysis.spxw_max_pain(oi))


class TestSpxwOiPin:
    """The strike with the most call + put open interest inside a range."""

    def test_the_strike_with_the_most_call_plus_put_open_interest(self):
        # 100: 5 + 5 = 10, 110: 20, 120: 8 + 7 = 15
        oi = _oi_frame({100: 5, 110: 20, 120: 8}, {100: 5, 120: 7})

        assert pin_analysis.spxw_oi_pin(oi, 100.0, 120.0) == 110.0

    def test_calls_and_puts_add_on_a_strike(self):
        # 100: 10 on one side; 110: 6 + 6 = 12
        oi = _oi_frame({100: 10, 110: 6}, {110: 6})

        assert pin_analysis.spxw_oi_pin(oi, 100.0, 120.0) == 110.0

    def test_a_huge_strike_outside_the_range_is_ignored(self):
        oi = _oi_frame({100: 5, 110: 20, 200: 5000}, {80: 9000, 120: 7})

        assert pin_analysis.spxw_oi_pin(oi, 100.0, 120.0) == 110.0

    def test_a_tie_takes_the_lowest_strike(self):
        oi = _oi_frame({100: 10, 110: 5, 120: 10})

        assert pin_analysis.spxw_oi_pin(oi, 100.0, 120.0) == 100.0

    def test_the_lowest_tie_does_not_depend_on_the_row_order(self):
        oi = _oi_frame({100: 10, 110: 5, 120: 10}).iloc[::-1].reset_index(drop=True)

        assert pin_analysis.spxw_oi_pin(oi, 100.0, 120.0) == 100.0

    def test_both_ends_of_the_range_are_inside_it(self):
        assert pin_analysis.spxw_oi_pin(_oi_frame({100: 50, 110: 1}), 100.0, 120.0) == (
            100.0
        )
        assert pin_analysis.spxw_oi_pin(_oi_frame({110: 1, 120: 50}), 100.0, 120.0) == (
            120.0
        )

    @pytest.mark.parametrize(
        "oi",
        [
            None,
            _oi_frame(),
            _oi_frame({200: 500}, {50: 500}),
            _oi_frame({110: 0}, {200: 500}),
        ],
        ids=[
            "no file",
            "cached as empty",
            "no strike in the range",
            "no open interest in the range",
        ],
    )
    def test_no_value(self, oi):
        assert np.isnan(pin_analysis.spxw_oi_pin(oi, 100.0, 120.0))


class TestSpxwOiCentroid:
    """The open-interest-weighted mean strike inside a range."""

    def test_each_strike_is_weighted_by_its_calls_plus_puts(self):
        # 100: 4 + 6 = 10, 110: 30 -> (100 * 10 + 110 * 30) / 40 = 107.5
        oi = _oi_frame({100: 4, 110: 30}, {100: 6})

        assert pin_analysis.spxw_oi_centroid(oi, 100.0, 120.0) == 107.5

    def test_a_strike_outside_the_range_has_no_weight(self):
        oi = _oi_frame({100: 4, 110: 30, 200: 5000}, {100: 6, 80: 900})

        assert pin_analysis.spxw_oi_centroid(oi, 100.0, 120.0) == 107.5

    def test_both_ends_of_the_range_are_inside_it(self):
        # 100: 10 and 120: 30 -> (1000 + 3600) / 40 = 115
        oi = _oi_frame({100: 10, 120: 30})

        assert pin_analysis.spxw_oi_centroid(oi, 100.0, 120.0) == 115.0

    @pytest.mark.parametrize(
        "oi",
        [
            None,
            _oi_frame(),
            _oi_frame({200: 500}, {50: 500}),
            _oi_frame({110: 0}, {200: 500}),
        ],
        ids=[
            "no file",
            "cached as empty",
            "no strike in the range",
            "no open interest in the range",
        ],
    )
    @pytest.mark.filterwarnings("error")
    def test_no_value(self, oi):
        """NaN by the guard, not by a 0 / 0 division that warns."""
        assert np.isnan(pin_analysis.spxw_oi_centroid(oi, 100.0, 120.0))


class TestSpxwOiPredictions:
    """The three predictors at one snapshot, over that snapshot's strikes."""

    def test_the_range_is_the_snapshots_strikes_and_max_pain_has_none(self):
        # The snapshot spans 5700 to 5800; the chain holds 5800 and 5900 (see
        # _split_chain). Pin and centroid see only 5800; max pain sees both.
        snapshot = _gamma_snapshot([5700.0, 5750.0, 5800.0], [1.0] * 3, [0.0] * 3)

        got = pin_analysis.spxw_oi_predictions(_split_chain(), snapshot)

        assert got == {
            "spxw_max_pain": 5900.0,
            "spxw_oi_pin": 5800.0,
            "spxw_oi_centroid": 5800.0,
        }

    def test_a_day_with_no_file_has_no_value_for_any_predictor(self):
        snapshot = _gamma_snapshot([5700.0, 5800.0], [1.0] * 2, [0.0] * 2)

        got = pin_analysis.spxw_oi_predictions(None, snapshot)

        assert list(got) == ["spxw_max_pain", "spxw_oi_pin", "spxw_oi_centroid"]
        assert all(np.isnan(value) for value in got.values())


class TestSection4SpxwPredictors:
    """Section 4's rows, tables, counts and cache line for the new predictors."""

    SETTLEMENTS = [5800.0, 5810.0, 5790.0, 5760.0, 5850.0]

    def _serve_split_chain_on_three_days(self, monkeypatch):
        """Days 0 to 2 have the split chain, day 3 no file, day 4 an empty file."""
        return _serve_cache(
            monkeypatch,
            {0: _split_chain(), 1: _split_chain(), 2: _split_chain(), 4: _oi_frame()},
        )

    def test_each_row_is_on_its_own_n_with_the_hand_computed_figures(
        self, capsys, monkeypatch
    ):
        """Settlements 5800, 5810 and 5790 meet the split chain (max pain 5900,
        pin 5800, centroid 5850); the baseline reads price 5800 on all five.
        """
        self._serve_split_chain_on_three_days(monkeypatch)

        analyze_all_predictors(_snapshot_df(self.SETTLEMENTS))

        rows = _first_table(capsys.readouterr().out)
        # |S - 5900| = 100, 90, 110
        assert rows["SPXW 0DTE max pain"] == {
            "avg": 100.0,
            "med": 100.0,
            "within_10": 0,
            "within_20": 0,
            "within_30": 0,
            "n": 3,
        }
        # |S - 5800| = 0, 10, 10
        assert rows["SPXW 0DTE OI pin"] == {
            "avg": 6.7,
            "med": 10.0,
            "within_10": 100,
            "within_20": 100,
            "within_30": 100,
            "n": 3,
        }
        # |S - 5850| = 50, 40, 60
        assert rows["SPXW 0DTE OI centroid"] == {
            "avg": 50.0,
            "med": 50.0,
            "within_10": 0,
            "within_20": 0,
            "within_30": 0,
            "n": 3,
        }
        # |S - 5800| over all five days = 0, 10, 10, 40, 50
        assert rows[_BASELINE_LABEL] == {
            "avg": 22.0,
            "med": 10.0,
            "within_10": 60,
            "within_20": 60,
            "within_30": 60,
            "n": 5,
        }
        assert {rows[label]["n"] for label in _GAMMA_ROW_LABELS} == {5}

    def test_the_second_table_is_the_days_every_row_shares(self, capsys, monkeypatch):
        self._serve_split_chain_on_three_days(monkeypatch)

        analyze_all_predictors(_snapshot_df(self.SETTLEMENTS))

        out = capsys.readouterr().out
        assert "--- Days shared by every row (n=3) ---" in out
        shared = _shared_table(out)
        assert list(shared) == [
            *_GAMMA_ROW_LABELS,
            *_SPXW_ROW_LABELS,
            _BASELINE_LABEL,
        ]
        assert {row["n"] for row in shared.values()} == {3}
        # The baseline on days 0 to 2 only: |S - 5800| = 0, 10, 10
        assert shared[_BASELINE_LABEL]["avg"] == 6.7
        assert shared["SPXW 0DTE max pain"]["avg"] == 100.0

    def test_both_tables_leave_out_a_row_with_no_data(self, capsys, monkeypatch):
        """Open interest only at 5000 is outside every gamma strike: max pain
        has a value on every day and the two ranged predictors on none."""
        _serve_cache(
            monkeypatch,
            {i: _oi_frame({5000: 10}, {5000: 10}) for i in range(5)},
        )

        analyze_all_predictors(_snapshot_df(self.SETTLEMENTS))

        out = capsys.readouterr().out
        expected = [*_GAMMA_ROW_LABELS, "SPXW 0DTE max pain", _BASELINE_LABEL]
        assert list(_first_table(out)) == expected
        assert list(_shared_table(out)) == expected
        assert "--- Days shared by every row (n=5) ---" in out

    def test_with_no_cache_the_second_table_is_every_day(self, capsys):
        analyze_all_predictors(_snapshot_df(self.SETTLEMENTS))

        out = capsys.readouterr().out
        assert "--- Days shared by every row (n=5) ---" in out
        assert list(_shared_table(out)) == [*_GAMMA_ROW_LABELS, _BASELINE_LABEL]

    def test_the_cache_line_counts_the_days_with_no_file(self, capsys, monkeypatch):
        """Day 3 has no file; day 4 is cached as empty, which is a file."""
        self._serve_split_chain_on_three_days(monkeypatch)

        analyze_all_predictors(_snapshot_df(self.SETTLEMENTS))

        out = capsys.readouterr().out
        assert "SPXW 0DTE cache: 1 of 5 analysis days have no cache file" in out

    def test_the_cache_line_prints_when_no_day_is_missing(self, capsys, monkeypatch):
        _serve_cache(monkeypatch, {i: _split_chain() for i in range(5)})

        analyze_all_predictors(_snapshot_df(self.SETTLEMENTS))

        out = capsys.readouterr().out
        assert "SPXW 0DTE cache: 0 of 5 analysis days have no cache file" in out

    def test_the_cache_line_counts_every_analysis_day_even_one_the_gamma_skips(
        self, capsys
    ):
        """A day with only a 9:00 AM CT snapshot gives no gamma profile, but it is
        an analysis day, and it has no cache file."""
        df = _snapshot_df(self.SETTLEMENTS, times=["14:30"] * 4 + ["09:00"])

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        assert "SPXW 0DTE cache: 5 of 5 analysis days have no cache file" in out

    def test_the_cache_line_prints_even_when_no_day_has_a_snapshot(self, capsys):
        df = _snapshot_df([5800.0, 5810.0], times=["09:00", "09:00"])

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        assert "SPXW 0DTE cache: 2 of 2 analysis days have no cache file" in out
        assert "No days with strike data" in out

    def test_a_day_the_gamma_methods_skip_is_skipped_for_the_new_predictors(
        self, capsys, monkeypatch
    ):
        """Day 3 has a 9:00 AM CT snapshot only and day 4 an all-zero gamma
        profile. Both have a cache file with open interest, and neither is
        counted."""
        df = _snapshot_df(self.SETTLEMENTS, times=["14:30"] * 3 + ["09:00", "14:30"])
        df.loc[df["date"] == _day(4), "call_gamma_oi"] = 0.0
        _serve_cache(monkeypatch, {i: _split_chain() for i in range(5)})

        analyze_all_predictors(df)

        rows = _first_table(capsys.readouterr().out)
        assert rows["SPXW 0DTE OI pin"]["n"] == 3
        assert rows[_BASELINE_LABEL]["n"] == 3

    def test_the_2_00_pm_snapshot_is_the_fallback_and_sets_the_range(
        self, capsys, monkeypatch
    ):
        """Day 1 has a 2:00 PM CT snapshot only, over strikes 5700 to 5800, so
        its pin and centroid see 5800 alone (5800), not 5850."""
        df = _snapshot_df(
            [5800.0, 5800.0],
            strikes=(5700.0, 5750.0, 5800.0),
            times=["14:30", "14:00"],
        )
        _serve_cache(monkeypatch, {0: _split_chain(), 1: _split_chain()})

        analyze_all_predictors(df)

        rows = _first_table(capsys.readouterr().out)
        # Both days: the centroid is 5800 and the settlement 5800
        assert rows["SPXW 0DTE OI centroid"] == {
            "avg": 0.0,
            "med": 0.0,
            "within_10": 100,
            "within_20": 100,
            "within_30": 100,
            "n": 2,
        }
        # Max pain is not confined to the gamma strikes: 5900 lies outside them
        assert rows["SPXW 0DTE max pain"]["avg"] == 100.0

    def test_the_loader_is_asked_for_each_day_as_a_date_not_a_timestamp(
        self, capsys, monkeypatch
    ):
        """Days read from the database are Timestamps, whose isoformat would
        name a file that does not exist."""
        df = _snapshot_df(self.SETTLEMENTS)
        df["date"] = pd.to_datetime(df["date"])
        asked = _serve_cache(monkeypatch, {i: _split_chain() for i in range(5)})

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        assert sorted(set(asked)) == [_day(i) for i in range(5)]
        assert all(type(day) is datetime.date for day in asked)
        assert "SPXW 0DTE cache: 0 of 5 analysis days" in out

    def test_the_real_loader_finds_a_day_file_from_a_timestamp_date(
        self, capsys, monkeypatch, tmp_path
    ):
        """End to end with pin_0dte_cache.load_day on a made-up folder: the
        file of 2026-03-02 is found for a Timestamp in the date column."""
        monkeypatch.setattr(pin_0dte_cache, "CACHE_DIR", tmp_path)
        monkeypatch.setattr(pin_analysis, "load_day", pin_0dte_cache.load_day)
        contracts = [
            {
                "option_symbol": f"SPXW260302{side}{int(strike * 1000):08d}",
                "strike": strike,
                "side": side,
                "open_interest": oi,
                "prev_oi": 7777,
            }
            for side, strike, oi in (
                ("C", 5800.0, 10),
                ("P", 5800.0, 40),
                ("P", 5900.0, 50),
            )
        ]
        (tmp_path / "2026-03-02.json").write_text(
            json.dumps({"date": "2026-03-02", "contracts": contracts}),
            encoding="utf-8",
        )
        df = _snapshot_df(self.SETTLEMENTS[:2])
        df["date"] = pd.to_datetime(df["date"])

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        assert "SPXW 0DTE cache: 1 of 2 analysis days have no cache file" in out
        assert _first_table(out)["SPXW 0DTE OI pin"]["n"] == 1

    def test_the_header_line_names_the_pin_predictors(self, capsys):
        """The table holds the open-interest predictors and the baseline too,
        so the line over it no longer says "Gamma"."""
        analyze_all_predictors(_snapshot_df(self.SETTLEMENTS))

        out = capsys.readouterr().out
        assert "  Pin predictors at T-30min\n" in out
        assert "Gamma predictors" not in out

    def test_an_unreadable_cache_file_stops_the_run_with_its_error(self, monkeypatch):
        """load_day raises ValueError for a day file it cannot read, as opposed
        to one that is missing. That is a fault to see: the run stops with the
        loader's message, and the day is not counted as one more with no file."""

        def unreadable(day):
            raise ValueError(f"the cache file for {day} is unreadable")

        monkeypatch.setattr(pin_analysis, "load_day", unreadable)

        with pytest.raises(ValueError, match="the cache file for 2026-03-02 is unread"):
            analyze_all_predictors(_snapshot_df(self.SETTLEMENTS))

    def test_a_corrupt_file_in_the_real_cache_stops_the_run_naming_its_date(
        self, monkeypatch, tmp_path
    ):
        """End to end with pin_0dte_cache.load_day on a made-up folder: the
        second day (2026-03-03) is cached as truncated JSON, the others are missing."""
        monkeypatch.setattr(pin_0dte_cache, "CACHE_DIR", tmp_path)
        monkeypatch.setattr(pin_analysis, "load_day", pin_0dte_cache.load_day)
        (tmp_path / "2026-03-03.json").write_text('{"date": "2026-03-03", "contr')

        with pytest.raises(ValueError, match="the cache file for 2026-03-03 is unread"):
            analyze_all_predictors(_snapshot_df(self.SETTLEMENTS))


class TestSection4TheBaselineAndTheBest:
    """The snapshot-price baseline is printed and is no candidate."""

    def _baseline_beats_everyone(self, monkeypatch) -> pd.DataFrame:
        """Price and settlement are both 5801 on four days, so the baseline is
        off by 0. All the gamma is on 5700, so every gamma method is off by
        101. The split chain gives max pain 5900 (off by 99), pin 5800 (off
        by 1) and centroid 5850 (off by 49).
        """
        _serve_cache(monkeypatch, {i: _split_chain() for i in range(4)})
        return _snapshot_df(
            [5801.0] * 4, price=5801.0, call_gamma=(10.0, 0.0, 0.0, 0.0, 0.0)
        )

    def test_the_baseline_is_printed_last_with_the_smallest_average(
        self, capsys, monkeypatch
    ):
        analyze_all_predictors(self._baseline_beats_everyone(monkeypatch))

        rows = _first_table(capsys.readouterr().out)
        assert list(rows)[-1] == _BASELINE_LABEL
        assert rows[_BASELINE_LABEL]["avg"] == 0.0
        assert rows["SPXW 0DTE OI pin"]["avg"] == 1.0
        assert {rows[label]["avg"] for label in _GAMMA_ROW_LABELS} == {101.0}

    def test_the_baseline_is_never_best_or_the_takeaway(self, capsys, monkeypatch):
        analyze_all_predictors(self._baseline_beats_everyone(monkeypatch))

        out = capsys.readouterr().out
        assert "Best over the 4 shared days: SPXW 0DTE OI pin (1.0 pts avg)" in out
        assert (
            "TAKEAWAY: SPXW 0DTE OI pin is the best predictor by avg distance "
            "over the 4 days every row shares (1.0 pts)." in out
        )
        assert "Best over the 4 shared days: Snapshot" not in out
        assert "TAKEAWAY: Snapshot" not in out

    def test_the_baseline_is_not_in_the_winner_counts(self, capsys, monkeypatch):
        analyze_all_predictors(self._baseline_beats_everyone(monkeypatch))

        out = capsys.readouterr().out
        assert _winners(out) == {"SPXW 0DTE OI pin": 4}
        assert not [
            line for line in out.splitlines() if " won " in line and "Snapshot" in line
        ]

    def test_with_no_price_at_the_snapshot_the_baseline_row_is_left_out(self, capsys):
        """Like any row with no data: the gamma methods carry on without it."""
        df = _snapshot_df([5801.0] * 4, price=float("nan"))

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        assert list(_first_table(out)) == _GAMMA_ROW_LABELS
        assert list(_shared_table(out)) == _GAMMA_ROW_LABELS
        assert "Snapshot price" not in out

    def _oi_pin_wins_its_own_days_only(self, monkeypatch) -> pd.DataFrame:
        """The OI pin has the lowest average on its own three days, and the
        all-gamma centroid beats it on those three days.

        Gamma is +10 on 5700 and -10 on 5800, so the centroid (absolute
        weights) is 5750; the other gamma rows read 5700 or 5800. The split
        chain gives max pain 5900, pin 5800 and centroid 5850, on days 0 to 2
        only. Those three days settle at 5745, 5750 and 5755, days 3 and 4
        at 5990.

        On the three shared days: centroid 5, 0, 5 (3.3), pin 55, 50, 45 (50.0).
        On each row's own days: pin 50.0 on three, centroid 5, 0, 5, 240, 240
        (98.0) on five.
        """
        _serve_cache(monkeypatch, {i: _split_chain() for i in range(3)})
        df = _snapshot_df(
            [5745.0, 5750.0, 5755.0, 5990.0, 5990.0],
            call_gamma=(10.0, 0.0, 0.0, 0.0, 0.0),
        )
        df.loc[df["strike"] == 5800.0, "put_gamma_oi"] = -10.0
        return df

    def test_best_is_ranked_on_the_days_every_row_shares(self, capsys, monkeypatch):
        """On its own three days the pin's 50.0 is the lowest average of any
        predictor, but the centroid beats it on the days they share."""
        analyze_all_predictors(self._oi_pin_wins_its_own_days_only(monkeypatch))

        out = capsys.readouterr().out
        own = _first_table(out)
        shared = _shared_table(out)
        assert own["SPXW 0DTE OI pin"]["avg"] == 50.0
        assert own["SPXW 0DTE OI pin"]["n"] == 3
        assert own["All-γ Centroid"]["avg"] == 98.0
        assert own["All-γ Centroid"]["n"] == 5
        assert min(row["avg"] for row in own.values()) == 50.0
        assert shared["All-γ Centroid"]["avg"] == 3.3
        assert shared["SPXW 0DTE OI pin"]["avg"] == 50.0
        best = "\n  Best over the 3 shared days: All-γ Centroid (3.3 pts avg)\n"
        takeaway = (
            "\n  TAKEAWAY: All-γ Centroid is the best predictor by avg distance "
            "over the 3 days every row shares (3.3 pts).\n"
        )
        assert best in out
        assert takeaway in out
        best_line = next(line for line in out.splitlines() if "  Best" in line)
        assert "OI pin" not in best_line
        assert "OI pin" not in out[out.index("TAKEAWAY") :]

    def test_the_price_comparison_is_of_the_best_row_on_the_shared_days(
        self, capsys, monkeypatch
    ):
        """Best is the centroid (5, 0, 5 off settlement), not the first row, and
        the price misses 55, 50, 45 on those three days: the block compares
        them, not the pin's own days or the first row's."""
        analyze_all_predictors(self._oi_pin_wins_its_own_days_only(monkeypatch))

        out = capsys.readouterr().out
        assert "Against the snapshot price over the same 3 days" in out
        assert "    Avg miss: All-γ Centroid 3.3, snapshot price 50.0\n" in out
        assert (
            "            All-γ Centroid did no better than the snapshot price "
            "(3.3 vs 50.0 pts avg over 3 days, Wilcoxon p = 0.25, "
            "verdict no_better).\n"
        ) in out

    def test_the_best_line_follows_the_shared_days_table(self, capsys, monkeypatch):
        analyze_all_predictors(self._oi_pin_wins_its_own_days_only(monkeypatch))

        out = capsys.readouterr().out
        assert "Best:" not in out
        assert (
            out.index("Days shared by every row")
            < out.index("Best over the")
            < out.index("Which predictor won each day?")
        )

    def test_the_winner_counts_stay_per_day(self, capsys, monkeypatch):
        """The counts are over each day's own values, not the shared days: the
        centroid wins days 0 to 2 and the 5800 reading of the -γ peak wins
        days 3 and 4, which have no cache file."""
        analyze_all_predictors(self._oi_pin_wins_its_own_days_only(monkeypatch))

        out = capsys.readouterr().out
        assert _winners(out) == {"All-γ Centroid": 3, "Neg γ Peak (repel)": 2}

    def test_a_tie_on_the_shared_days_keeps_the_earlier_row(self, capsys, monkeypatch):
        """A chain of one strike makes max pain, the OI pin and the OI centroid
        all 5800, off by 1 on four days. They tie, and max pain, the first of
        them in the table, is Best (the baseline, off by 0, is no candidate)."""
        _serve_cache(monkeypatch, {i: _oi_frame({5800: 10}) for i in range(4)})
        df = _snapshot_df(
            [5801.0] * 4, price=5801.0, call_gamma=(10.0, 0.0, 0.0, 0.0, 0.0)
        )

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        shared = _shared_table(out)
        assert [shared[label]["avg"] for label in _SPXW_ROW_LABELS] == [1.0] * 3
        assert shared[_BASELINE_LABEL]["avg"] == 0.0
        assert (
            "\n  Best over the 4 shared days: SPXW 0DTE max pain (1.0 pts avg)\n" in out
        )
        assert (
            "TAKEAWAY: SPXW 0DTE max pain is the best predictor by avg distance "
            "over the 4 days every row shares (1.0 pts)." in out
        )

    def test_with_no_shared_day_nothing_is_ranked(self, capsys, monkeypatch):
        """Days 0 and 1 have a cache file and no price at the snapshot, days 2
        to 4 a price and no file: no day has a value for every row (the
        baseline's days count toward the shared days, so days 0 and 1 are not
        shared though every predictor has a value on them). The OI pin's 5.0 on
        its two days, the lowest, is not named. The shared-days table keeps its
        heading and prints one line in place of its column header and rows."""
        _serve_cache(monkeypatch, {0: _split_chain(), 1: _split_chain()})
        df = _snapshot_df(TestSection4SpxwPredictors.SETTLEMENTS)
        df.loc[df["date"].isin([_day(0), _day(1)]), "price"] = float("nan")

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        assert _first_table(out)["SPXW 0DTE OI pin"]["avg"] == 5.0
        assert "--- Days shared by every row (n=0) ---" in out
        assert "\n  No day has a value for every row.\n" in out
        assert not re.search(r"\bnan\b", out)
        assert _shared_table(out) == {}
        assert _between(out, "--- Days shared", "--- Which predictor").strip() == (
            "--- Days shared by every row (n=0) ---\n\n"
            "  No day has a value for every row.\n\n"
            "  Best: none (no day has a value for every row)"
        )
        assert "\n  Best: none (no day has a value for every row)\n" in out
        assert out.endswith(
            "\n  TAKEAWAY: No predictor can be ranked: no day has a value for "
            "every row.\n"
        )
        assert "Best over" not in out
        assert "best predictor" not in out
        assert "Against the snapshot price" not in out
        assert "OI pin (5.0" not in out


class TestSection4TablesLineUp:
    """Every row of both tables, the baseline's 25-character label included,
    lines up with the headings over it."""

    @pytest.fixture
    def tables(self, capsys, monkeypatch) -> dict[str, list[str]]:
        """Section 4's two tables as lines: the heading, the dashes under it,
        then the rows. Four days share every row, so both tables hold all
        eleven."""
        _serve_cache(monkeypatch, {i: _split_chain() for i in range(4)})
        analyze_all_predictors(_snapshot_df([5801.0] * 4, price=5801.0))
        out = capsys.readouterr().out
        found = {}
        for name, text in (
            ("first", _between(out, "  Predictor", "Days shared by every row")),
            ("shared", _between(out, "Days shared by every row", "Which predictor")),
        ):
            lines = text.splitlines()
            head = next(i for i, line in enumerate(lines) if "Predictor" in line)
            found[name] = [
                *lines[head : head + 2],
                *(line for line in lines[head + 2 :] if _ROW.match(line)),
            ]
            assert len(found[name]) == 2 + len(_GAMMA_ROW_LABELS) + 4, name
        return found

    @pytest.mark.parametrize("table", ["first", "shared"])
    def test_every_rows_first_number_is_under_the_avg_heading(self, tables, table):
        header, _dashes, *rows = tables[table]
        avg = header.index("Avg")

        # The column in which each row's first number ends, by label
        ends = {m[1]: m.end(2) for m in map(_ROW.match, rows)}

        assert len(ends) == len(_GAMMA_ROW_LABELS) + 4
        assert len(set(ends.values())) == 1, ends
        # The number's last digit sits under a letter of "Avg"
        assert avg < ends[_BASELINE_LABEL] <= avg + len("Avg"), (avg, ends)

    @pytest.mark.parametrize("table", ["first", "shared"])
    def test_the_dashes_under_each_heading_end_where_it_ends(self, tables, table):
        header, dashes, *rows = tables[table]

        words = [m.span() for m in re.finditer(r"\S+", header)]
        runs = [m.span() for m in re.finditer(r"─+", dashes)]

        assert len(words) == len(runs) == 7
        assert words[0][0] == runs[0][0]
        assert [end for _, end in words[1:]] == [end for _, end in runs[1:]]

    @pytest.mark.parametrize("table", ["first", "shared"])
    def test_the_name_column_is_as_wide_as_the_longest_label(self, tables, table):
        _header, dashes, *rows = tables[table]
        labels = [m[1] for m in map(_ROW.match, rows)]

        (start, end) = re.search(r"─+", dashes).span()

        assert end - start == max(map(len, labels)) == len(_BASELINE_LABEL)


# ── main's findings ─────────────────────────────────────────

_GAMMA_METHODS = {
    "peak_gamma",
    "pos_peak",
    "pos_centroid",
    "prox_centroid",
    "charm_centroid",
    "gamma_centroid",
}
_SPXW_METHODS = {"spxw_max_pain", "spxw_oi_pin", "spxw_oi_centroid"}


def _day_at(i: int, settlement: str, snapshot: str = "19:30:00") -> Day:
    """A trading day with one 0DTE snapshot, on the fake's strikes 5700-5900.

    `snapshot` is the fixture's daylight-time UTC string: "19:30:00" is 2:30 PM
    CT, which the fake stores at that market-clock time on every day.
    """
    return Day(
        date=_day(i),
        settlement=Decimal(settlement),
        day_open=Decimal("5795"),
        snapshots={0: (snapshot,)},
    )


def _pin_accuracy(result: dict) -> dict[str, dict]:
    ((name, data),) = result["findings"]
    assert name == "pin_analysis"
    return data["pin_accuracy_by_method"]


class TestMainStoresTheSpxwPredictors:
    """pin_accuracy_by_method holds the three predictors, and not the baseline."""

    SETTLEMENTS = ["5800", "5812", "5790.5"]

    def _run(self, tmp_path, days, oi_cache) -> dict:
        db = FakeStrikeDb(days)
        return run_main(
            pin_analysis, db, plot=False, plot_dir=tmp_path, oi_cache=oi_cache
        )

    def test_the_three_predictors_are_stored_with_the_gamma_methods_fields(
        self, tmp_path
    ):
        """Against the split chain (max pain 5900, pin 5800, centroid 5850):
        max pain is off by 100, 88 and 109.5, the pin by 0, 12 and 9.5, and
        the centroid by 50, 38 and 59.5."""
        days = [_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)]

        result = self._run(tmp_path, days, lambda day: _split_chain())

        stored = _pin_accuracy(result)
        assert stored["spxw_max_pain"] == {
            "avg_distance": 99.2,  # 297.5 / 3 = 99.17
            "median_distance": 100.0,
            "within_10": 0.0,
            "within_20": 0.0,
            "n_days": 3,
        }
        assert stored["spxw_oi_pin"] == {
            "avg_distance": 7.2,  # 21.5 / 3 = 7.17
            "median_distance": 9.5,
            "within_10": 0.667,  # 0 and 9.5
            "within_20": 1.0,
            "n_days": 3,
        }
        assert stored["spxw_oi_centroid"] == {
            "avg_distance": 49.2,  # 147.5 / 3 = 49.17
            "median_distance": 50.0,
            "within_10": 0.0,
            "within_20": 0.0,
            "n_days": 3,
        }

    def test_the_baseline_is_not_one_of_the_stored_methods(self, tmp_path):
        days = [_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)]

        result = self._run(tmp_path, days, lambda day: _split_chain())

        assert set(_pin_accuracy(result)) == _GAMMA_METHODS | _SPXW_METHODS

    def test_a_day_with_no_file_lowers_that_predictors_n_days_only(self, tmp_path):
        days = [_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)]
        chains = {_day(0): _split_chain(), _day(1): _split_chain()}

        result = self._run(tmp_path, days, chains.get)

        stored = _pin_accuracy(result)
        assert {stored[m]["n_days"] for m in _SPXW_METHODS} == {2}
        assert {stored[m]["n_days"] for m in _GAMMA_METHODS} == {3}

    def test_a_predictor_with_no_days_is_left_out(self, tmp_path):
        days = [_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)]

        result = self._run(tmp_path, days, lambda day: None)

        assert set(_pin_accuracy(result)) == _GAMMA_METHODS

    def test_a_predictor_with_value_on_some_days_only_is_kept(self, tmp_path):
        """Open interest at 5000 alone gives max pain a value and the ranged
        predictors none."""
        days = [_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)]
        far = _oi_frame({5000: 10}, {5000: 10})

        result = self._run(tmp_path, days, lambda day: far)

        stored = _pin_accuracy(result)
        assert set(stored) == _GAMMA_METHODS | {"spxw_max_pain"}
        # |S - 5000| = 800, 812 and 790.5: 2402.5 / 3 = 800.83
        assert stored["spxw_max_pain"]["avg_distance"] == 800.8

    def test_the_findings_use_the_2_30_pm_snapshot_only_but_section_4_falls_back(
        self, tmp_path
    ):
        """Day 3 has a 2:00 PM CT snapshot only (the fixture's "19:00:00"):
        section 4 reads it, the findings do not."""
        days = [
            *(_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)),
            _day_at(3, "5800", snapshot="19:00:00"),
        ]

        result = self._run(tmp_path, days, lambda day: _split_chain())

        stored = _pin_accuracy(result)
        assert {stored[m]["n_days"] for m in _SPXW_METHODS | _GAMMA_METHODS} == {3}
        section_4 = result["stdout"].split("ALL PREDICTORS HEAD-TO-HEAD")[1]
        assert _first_table(section_4)["SPXW 0DTE OI pin"]["n"] == 4

    def test_the_cache_is_read_by_date_in_a_run_of_main(self, tmp_path):
        asked: list[datetime.date] = []

        def load(day):
            asked.append(day)
            return _split_chain()

        days = [_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)]

        self._run(tmp_path, days, load)

        assert set(asked) == {_day(0), _day(1), _day(2)}
        assert all(type(day) is datetime.date for day in asked)

    def test_an_unreadable_cache_file_stops_the_findings_loop_too(self, tmp_path):
        """The findings loop reads the cache by its own call, before section 1
        prints anything, so its read is the one that raises; the error must
        reach the caller, on the first day."""
        days = [_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)]
        asked: list[datetime.date] = []

        def unreadable(day):
            asked.append(day)
            raise ValueError(f"the cache file for {day} is unreadable")

        with pytest.raises(ValueError, match="the cache file for 2026-03-02 is unread"):
            self._run(tmp_path, days, unreadable)

        assert asked == [_day(0)]


# ── gamma_concentration ─────────────────────────────────────


from pin_analysis import gamma_concentration


class TestGammaConcentration:
    """Tests for gamma_concentration(snapshot)."""

    def test_all_gamma_in_single_strike(self):
        """When all gamma is at one strike, concentration should be 1.0."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[0, 50, 0],
            put_gamma_oi=[0, 0, 0],
        )
        result = gamma_concentration(df)
        assert result == pytest.approx(1.0)

    def test_all_gamma_in_three_strikes(self):
        """When all gamma is in exactly 3 strikes, concentration is 1.0."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[10, 20, 30],
            put_gamma_oi=[0, 0, 0],
        )
        result = gamma_concentration(df)
        assert result == pytest.approx(1.0)

    def test_uniform_distribution_five_strikes(self):
        """With 5 equal-gamma strikes, concentration = 3/5 = 0.6."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[10, 10, 10, 10, 10],
            put_gamma_oi=[0, 0, 0, 0, 0],
        )
        result = gamma_concentration(df)
        assert result == pytest.approx(0.6)

    def test_uniform_distribution_ten_strikes(self):
        """With 10 equal-gamma strikes, concentration = 3/10 = 0.3."""
        strikes = list(range(5780, 5880, 10))
        n = len(strikes)
        df = _gamma_snapshot(
            strikes=strikes,
            call_gamma_oi=[10] * n,
            put_gamma_oi=[0] * n,
        )
        result = gamma_concentration(df)
        assert result == pytest.approx(0.3)

    def test_zero_gamma_returns_zero(self):
        """When all gamma is zero, return 0.0."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[0, 0, 0],
            put_gamma_oi=[0, 0, 0],
        )
        result = gamma_concentration(df)
        assert result == pytest.approx(0.0)

    def test_negative_gamma_uses_absolute_values(self):
        """Negative gamma should be counted by absolute value."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[0, 0, 0],
            put_gamma_oi=[-10, -20, -30],
        )
        result = gamma_concentration(df)
        # abs_g: [10, 20, 30], top3 = all = 60, total = 60
        assert result == pytest.approx(1.0)

    def test_mixed_positive_negative(self):
        """Mixed positive and negative gamma, concentration uses |net_gamma|."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[5, 10, 30, 8, 3],
            put_gamma_oi=[-3, -8, -5, -2, -1],
        )
        # net_gamma: [2, 2, 25, 6, 2], abs_g: [2, 2, 25, 6, 2]
        # total = 37, top3 = 25 + 6 + 2 = 33
        result = gamma_concentration(df)
        assert result == pytest.approx(33 / 37, abs=0.01)

    def test_returns_float(self):
        """Result should always be a float."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[10, 20, 30],
            put_gamma_oi=[0, 0, 0],
        )
        result = gamma_concentration(df)
        assert isinstance(result, float)

    def test_nan_treated_as_zero(self):
        """NaN gamma values should be treated as zero."""
        df = _gamma_snapshot(
            strikes=[5790, 5800, 5810],
            call_gamma_oi=[np.nan, 20, np.nan],
            put_gamma_oi=[np.nan, 0, np.nan],
        )
        result = gamma_concentration(df)
        # Only 5800 has gamma: top3 = 20, total = 20 => 1.0
        assert result == pytest.approx(1.0)

    def test_string_values_coerced(self):
        """String gamma values should be coerced via pd.to_numeric."""
        df = pd.DataFrame(
            {
                "strike": [5790, 5800, 5810],
                "price": [5800, 5800, 5800],
                "call_gamma_oi": ["bad", "20", "10"],
                "put_gamma_oi": ["0", "0", "0"],
            }
        )
        result = gamma_concentration(df)
        # "bad" becomes NaN -> 0; abs_g: [0, 20, 10], top3 = 30, total = 30
        assert result == pytest.approx(1.0)

    def test_single_strike(self):
        """A single-strike snapshot should have concentration 1.0."""
        df = _gamma_snapshot(
            strikes=[5800],
            call_gamma_oi=[50],
            put_gamma_oi=[-10],
        )
        result = gamma_concentration(df)
        assert result == pytest.approx(1.0)

    def test_two_strikes(self):
        """With 2 strikes, top 3 captures both => concentration = 1.0."""
        df = _gamma_snapshot(
            strikes=[5790, 5800],
            call_gamma_oi=[10, 20],
            put_gamma_oi=[0, 0],
        )
        result = gamma_concentration(df)
        assert result == pytest.approx(1.0)

    def test_skewed_distribution(self):
        """A heavily skewed distribution concentrates in top 3."""
        df = _gamma_snapshot(
            strikes=[5780, 5790, 5800, 5810, 5820],
            call_gamma_oi=[1, 1, 100, 1, 1],
            put_gamma_oi=[0, 0, 0, 0, 0],
        )
        # abs_g: [1, 1, 100, 1, 1], top3 = 100+1+1=102, total = 104
        result = gamma_concentration(df)
        assert result == pytest.approx(102 / 104, abs=0.01)


# ── DB loading functions (mocked) ───────────────────────────


from unittest.mock import MagicMock, patch

from pin_analysis import load_strike_data


class TestLoadStrikeData:
    """Tests for load_strike_data (mocked DB)."""

    @patch("pin_analysis.load_env")
    def test_exits_without_database_url(self, mock_env):
        """Should exit when DATABASE_URL is missing."""
        mock_env.return_value = {}
        with pytest.raises(SystemExit):
            load_strike_data()

    @patch("pin_analysis.load_env")
    def test_invalid_dte_filter_raises(self, mock_env):
        """Invalid dte_filter should raise ValueError."""
        mock_env.return_value = {"DATABASE_URL": "postgresql://fake"}
        with pytest.raises(ValueError, match="Invalid dte_filter"):
            load_strike_data("invalid")

    @patch("pin_analysis.make_engine")
    @patch("pin_analysis.load_env")
    def test_returns_dataframe_with_correct_columns(self, mock_env, mock_engine):
        """Should return the streamed rows, dated, with the expected columns."""
        mock_env.return_value = {"DATABASE_URL": "postgresql://fake"}

        # One chunk of a known DataFrame, as the chunked read yields it
        fake_df = pd.DataFrame(
            {
                "date": ["2026-03-01", "2026-03-01"],
                "timestamp": [
                    "2026-03-01 16:00:00+00:00",
                    "2026-03-01 16:00:00+00:00",
                ],
                "strike": [5800.0, 5810.0],
                "price": [5800.0, 5800.0],
                "call_gamma_oi": [10.0, 20.0],
                "put_gamma_oi": [-5.0, -3.0],
                "call_charm_oi": [1.0, -1.0],
                "put_charm_oi": [0.5, -0.5],
                "settlement": [5805.0, 5805.0],
                "day_open": [5795.0, 5795.0],
            }
        )

        engine_instance = MagicMock()
        mock_engine.return_value = engine_instance

        with patch(
            "pin_analysis.pd.read_sql_query", return_value=iter([fake_df])
        ) as read:
            result = load_strike_data("0dte")

        assert read.call_args.kwargs["chunksize"] is not None
        assert "date" in result.rows.columns
        assert "timestamp" in result.rows.columns
        assert "settlement" in result.rows.columns
        assert str(result.rows["timestamp"].dt.tz) == "UTC"
        assert result.n_source_rows == 2
        engine_instance.dispose.assert_called_once()


# ── Additional edge-case tests for uncovered branches ───────


class TestAnalyzeDirectionalBiasNonPredictive:
    """Test the 'not predictive' branch of analyze_directional_bias."""

    def test_neutral_accuracy_prints_not_predictive(self, capsys):
        """When accuracy is 45-55%, print non-predictive takeaway."""
        # Build data where gamma asymmetry is roughly 50/50 predictive
        # Half days: more_gamma_above AND settled_up (correct)
        # Half days: more_gamma_above AND settled_down (wrong)
        rows = []
        for day_offset in range(20):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            # date string not needed — date object used directly below
            # Alternate: correct on even days, wrong on odd days
            if day_offset % 2 == 0:
                settlement = 5810.0  # settled up
                day_open = 5790.0
            else:
                settlement = 5790.0  # settled down
                day_open = 5810.0
            ts = _ct(date, "13:00")
            # Always more gamma above (above 5800)
            for strike, cg, pg in [
                (5780, 1.0, -1.0),
                (5790, 2.0, -1.0),
                (5800, 3.0, -1.0),
                (5810, 30.0, 0.0),
                (5820, 25.0, 0.0),
            ]:
                rows.append(
                    {
                        "date": date,
                        "timestamp": ts,
                        "strike": strike,
                        "price": 5800,
                        "call_gamma_oi": cg,
                        "put_gamma_oi": pg,
                        "settlement": settlement,
                        "day_open": day_open,
                    }
                )
        df = pd.DataFrame(rows)
        analyze_directional_bias(df)
        captured = capsys.readouterr()
        assert "not directionally predictive" in captured.out


class TestAnalyzeSettlementGravityEmptyProfile:
    """Test the empty-profile branch in analyze_settlement_gravity."""

    def test_zero_gamma_snapshot_triggers_continue(self, capsys):
        """When a snapshot exists but has zero gamma, skip that day."""
        rows = []
        for day_offset in range(3):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            for hour_min in ["11:00", "13:00", "14:00", "14:30"]:
                ts = _ct(date, hour_min)
                for strike in [5790, 5800, 5810]:
                    rows.append(
                        {
                            "date": date,
                            "timestamp": ts,
                            "strike": strike,
                            "price": 5800,
                            "call_gamma_oi": 0.0,
                            "put_gamma_oi": 0.0,
                            "settlement": 5800,
                            "day_open": 5795,
                        }
                    )
        df = pd.DataFrame(rows)
        analyze_settlement_gravity(df)
        captured = capsys.readouterr()
        # All profiles will be empty, so every checkpoint should say no data
        assert "No data available" in captured.out


class TestAnalyzeTimeImprovementEmptyProfile:
    """Test the empty-profile branch in analyze_time_improvement."""

    def test_zero_gamma_triggers_no_data(self, capsys):
        """When all snapshots have zero gamma, print no data."""
        rows = []
        for day_offset in range(3):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            for hour_min in ["11:00", "13:00", "14:00", "14:30"]:
                ts = _ct(date, hour_min)
                for strike in [5790, 5800, 5810]:
                    rows.append(
                        {
                            "date": date,
                            "timestamp": ts,
                            "strike": strike,
                            "price": 5800,
                            "call_gamma_oi": 0.0,
                            "put_gamma_oi": 0.0,
                            "settlement": 5800,
                            "day_open": 5795,
                        }
                    )
        df = pd.DataFrame(rows)
        analyze_time_improvement(df)
        captured = capsys.readouterr()
        assert "No data available" in captured.out


class TestAnalyzeDirectionalBiasEmptyProfile:
    """Test the empty-profile branch in analyze_directional_bias."""

    def test_zero_gamma_triggers_no_data(self, capsys):
        """When all snapshots have zero gamma, print no data."""
        rows = []
        for day_offset in range(3):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            ts = _ct(date, "13:00")
            for strike in [5790, 5800, 5810]:
                rows.append(
                    {
                        "date": date,
                        "timestamp": ts,
                        "strike": strike,
                        "price": 5800,
                        "call_gamma_oi": 0.0,
                        "put_gamma_oi": 0.0,
                        "settlement": 5800,
                        "day_open": 5795,
                    }
                )
        df = pd.DataFrame(rows)
        analyze_directional_bias(df)
        captured = capsys.readouterr()
        assert "No data available" in captured.out


class TestAnalyzeAllPredictorsEmptyProfile:
    """Test the empty-profile branch in analyze_all_predictors."""

    def test_zero_gamma_at_t30_triggers_no_days(self, capsys):
        """When all snapshots have zero gamma, print no-days message."""
        rows = []
        for day_offset in range(3):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            for hour_min in ["14:00", "14:30"]:
                ts = _ct(date, hour_min)
                for strike in [5790, 5800, 5810]:
                    rows.append(
                        {
                            "date": date,
                            "timestamp": ts,
                            "strike": strike,
                            "price": 5800,
                            "call_gamma_oi": 0.0,
                            "put_gamma_oi": 0.0,
                            "settlement": 5800,
                            "day_open": 5795,
                        }
                    )
        df = pd.DataFrame(rows)
        analyze_all_predictors(df)
        captured = capsys.readouterr()
        assert "No days with strike data" in captured.out


class TestAnalyzePerDayDetailFallback:
    """Test the snapshot fallback paths in analyze_per_day_detail."""

    def test_fallback_to_2_pm_when_no_2_30_pm(self, capsys):
        """When no 2:30 PM CT snapshot, should fall back to 2:00 PM CT."""
        rows = []
        for day_offset in range(3):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            # Only provide a 2:00 PM CT timestamp, not 2:30 PM
            ts = _ct(date, "14:00")
            for strike in [5790, 5800, 5810]:
                rows.append(
                    {
                        "date": date,
                        "timestamp": ts,
                        "strike": strike,
                        "price": 5800,
                        "call_gamma_oi": 10.0,
                        "put_gamma_oi": -5.0,
                        "settlement": 5800,
                        "day_open": 5795,
                    }
                )
        df = pd.DataFrame(rows)
        analyze_per_day_detail(df)
        captured = capsys.readouterr()
        assert "RECENT DAY DETAIL" in captured.out
        # Should still produce a line for each day
        assert [row[0] for row in _section_5_rows(captured.out)] == [
            "2026-03-01",
            "2026-03-02",
            "2026-03-03",
        ]

    def test_no_snapshot_at_all_skips_day(self, capsys):
        """When no snapshot near 2:30 or 2:00 PM CT, skip the day."""
        rows = []
        for day_offset in range(3):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            ts = _ct(date, "09:00")
            for strike in [5790, 5800, 5810]:
                rows.append(
                    {
                        "date": date,
                        "timestamp": ts,
                        "strike": strike,
                        "price": 5800,
                        "call_gamma_oi": 10.0,
                        "put_gamma_oi": -5.0,
                        "settlement": 5800,
                        "day_open": 5795,
                    }
                )
        df = pd.DataFrame(rows)
        analyze_per_day_detail(df)
        captured = capsys.readouterr()
        assert "RECENT DAY DETAIL" in captured.out
        # No date lines in output since all days skipped
        import re

        date_lines = re.findall(r"2026-03-\d{2}\s+\d{4}", captured.out)
        assert len(date_lines) == 0

    def test_zero_gamma_skips_day(self, capsys):
        """When snapshot has zero gamma, skip the day."""
        rows = []
        for day_offset in range(3):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            ts = _ct(date, "14:30")
            for strike in [5790, 5800, 5810]:
                rows.append(
                    {
                        "date": date,
                        "timestamp": ts,
                        "strike": strike,
                        "price": 5800,
                        "call_gamma_oi": 0.0,
                        "put_gamma_oi": 0.0,
                        "settlement": 5800,
                        "day_open": 5795,
                    }
                )
        df = pd.DataFrame(rows)
        analyze_per_day_detail(df)
        captured = capsys.readouterr()
        assert "RECENT DAY DETAIL" in captured.out
        assert _section_5_rows(captured.out) == []


class TestKeyFindingsEmptyProfile:
    """Test the empty-profile branch in key_findings."""

    def test_zero_gamma_prints_no_data_message(self, capsys):
        """When all snapshots have zero gamma at T-30min."""
        rows = []
        for day_offset in range(3):
            date = (pd.Timestamp("2026-03-01") + pd.Timedelta(days=day_offset)).date()
            ts = _ct(date, "14:30")
            for strike in [5790, 5800, 5810]:
                rows.append(
                    {
                        "date": date,
                        "timestamp": ts,
                        "strike": strike,
                        "price": 5800,
                        "call_gamma_oi": 0.0,
                        "put_gamma_oi": 0.0,
                        "settlement": 5800,
                        "day_open": 5795,
                    }
                )
        df = pd.DataFrame(rows)
        key_findings(df, price_comparison=_comparison("beats"))
        captured = capsys.readouterr()
        assert "No data at T-30min" in captured.out


# ── the training_features read keeps only complete days ─────


def _sqlite_training_features(table: pd.DataFrame):
    """An in-memory SQLite engine holding `table` as training_features.

    The read is a plain SELECT, so the real query text runs on it and the
    filter in its WHERE clause is exercised, not mocked. No database is reached.
    """
    from sqlalchemy import create_engine

    engine = create_engine("sqlite://")
    table.to_sql("training_features", engine, index=False)
    return engine


class TestRegimeContextKeepsCompleteDays:
    """The 0 DTE vs 1 DTE regime analysis reads its VIX and regime context here.

    The market context (VIX, gamma, regime) is given only on days at 80%
    completeness or more that have a VIX: any other day has it NaN, so it
    keeps its place in the winner count with the defaults of a day with no
    row. Being a Friday or an OPEX day is a calendar fact, so those two flags
    come from every day, whatever its completeness.
    """

    #: The columns that depend on the day's features being complete.
    CONTEXT = [
        "vix",
        "vix1d",
        "agg_net_gamma",
        "gamma_asymmetry",
        "dte0_net_charm",
        "regime_zone",
        "gex_oi_t1",
        "gex_oi_t2",
    ]

    @staticmethod
    def _read() -> tuple[pd.DatetimeIndex, pd.DataFrame]:
        """Six days of training_features, read through load_regime_context.

        Days 0 and 1 are below the threshold, 2 is at it, 3 is above it, 4 has
        no VIX and 5 has no completeness. Every day carries a context value,
        except 4's VIX, and its own Friday and OPEX flags.
        """
        from pin_analysis import load_regime_context

        dates = pd.date_range("2026-01-26", periods=6, freq="B")
        engine = _sqlite_training_features(
            pd.DataFrame(
                {
                    "date": dates.strftime("%Y-%m-%d"),
                    "vix": [20.0, 21.0, 22.0, 23.0, None, 25.0],
                    "vix1d": 18.0,
                    "agg_net_gamma": 1.0,
                    "gamma_asymmetry": 0.1,
                    "dte0_net_charm": 1.0,
                    "regime_zone": "GREEN",
                    "is_friday": [1, 1, 1, 0, 1, 0],
                    "is_opex": [1, 0, 1, 0, 1, 1],
                    "gex_oi_t1": 1.0,
                    "gex_oi_t2": 1.0,
                    "feature_completeness": [0.08, 0.79, 0.80, 0.95, 0.95, None],
                }
            )
        )
        with (
            patch("pin_analysis.load_env", return_value={"DATABASE_URL": "x"}),
            patch("pin_analysis.make_engine", return_value=engine),
        ):
            return dates, load_regime_context()

    def test_returns_every_day_with_its_own_calendar_flags(self):
        dates, result = self._read()

        # Days 0, 1 and 5 are below 0.80 or have no completeness; 4 has no VIX.
        # All of them are returned, and none loses a Friday or an OPEX flag.
        assert list(result["date"]) == list(dates)
        assert list(result["is_friday"]) == [1, 1, 1, 0, 1, 0]
        assert list(result["is_opex"]) == [1, 0, 1, 0, 1, 1]

    def test_gives_the_market_context_only_to_complete_days_with_a_vix(self):
        _, result = self._read()

        for column in self.CONTEXT:
            present = result[column].notna().tolist()
            # Day 2 (0.80) and day 3 (0.95) only; the day below 0.80, the day
            # with no VIX and the day with no completeness have none of it.
            assert present == [False, False, True, True, False, False], column
        assert list(result["vix"].iloc[2:4]) == [22.0, 23.0]
        assert list(result["regime_zone"].iloc[2:4]) == ["GREEN", "GREEN"]

    def test_a_day_below_080_keeps_its_friday_and_opex_flags_with_no_context(self):
        _, result = self._read()

        day = result.iloc[0]  # 0.08 completeness, a Friday and an OPEX day
        assert day["is_friday"] == 1
        assert day["is_opex"] == 1
        assert day[self.CONTEXT].isna().all()

    def test_a_day_with_no_vix_keeps_its_flags_but_not_the_rest_of_its_context(self):
        _, result = self._read()

        day = result.iloc[4]  # complete, but no VIX
        assert day["is_friday"] == 1
        assert day["is_opex"] == 1
        assert day[self.CONTEXT].isna().all()

    def test_the_regime_analysis_reads_its_context_through_it(self, monkeypatch):
        """analyze_dte_regime has no other read of training_features."""
        import pin_analysis

        days = pd.DataFrame(
            {"date": pd.to_datetime(["2026-03-02", "2026-03-03", "2026-03-04"])}
        )
        monkeypatch.setattr(
            pin_analysis,
            "load_strike_data",
            lambda dte: pin_analysis.StrikeData(days, len(days)),
        )

        def reads_context() -> pd.DataFrame:
            raise RuntimeError("the context read")

        monkeypatch.setattr(pin_analysis, "load_regime_context", reads_context)

        with pytest.raises(RuntimeError, match="the context read"):
            pin_analysis.analyze_dte_regime(
                pin_analysis.StrikeDataByMode(), price_comparison=_comparison("beats")
            )


# ── Sections 1, 2 and 6 to 8 and the plots: the days each figure covers ──

import matplotlib.pyplot as plt
import seaborn
from matplotlib.axes import Axes
from matplotlib.figure import Figure

from pin_analysis import (
    StrikeData,
    StrikeDataByMode,
    analyze_dte_comparison,
    analyze_dte_regime,
    backtest_composite_strategy,
    generate_plots,
)

#: The strikes of every made-up snapshot below.
_SET_STRIKES = tuple(5770.0 + 10 * i for i in range(7))
_SET_COLUMNS = [
    "date",
    "timestamp",
    "strike",
    "price",
    "call_gamma_oi",
    "put_gamma_oi",
    "call_charm_oi",
    "put_charm_oi",
    "settlement",
    "day_open",
]
#: The left-out line of sections 6, 7 and 8 after its day count.
_LEFT_OUT = "days left out: no 2:30 or 2:00 PM CT snapshot in both 0DTE and 1DTE"
#: A row of section 6's tables: the mode, then the day count last.
_MODE_ROW = re.compile(
    r"^  (0 DTE|1 DTE|Combined) +[\d.]+ +[\d.]+ +\d+% +\d+% +(\d+)$", re.M
)
#: A row of a per-day table: its date first.
_DAY_ROW = re.compile(r"^  (\d{4}-\d\d-\d\d) ", re.M)


def _peak_snapshot(
    day: str, clock: str, peak: float, settlement: float, gamma: float = 50.0
) -> list[dict]:
    """One snapshot at `clock` (Central) on `day`, its gamma all on `peak`.

    Every peak and centroid of its gamma profile is then `peak`, its top-3
    concentration is 100%, and with `gamma` 0 it has no profile at all. A
    `peak` that is not one of _SET_STRIKES is added to them as a strike.
    """
    strikes = _SET_STRIKES if peak in _SET_STRIKES else (*_SET_STRIKES, peak)
    return [
        {
            "date": pd.Timestamp(day),
            "timestamp": _ct(day, clock),
            "strike": strike,
            "price": 5800.0,
            "call_gamma_oi": gamma if strike == peak else 0.0,
            "put_gamma_oi": 0.0,
            "call_charm_oi": 0.0,
            "put_charm_oi": 0.0,
            "settlement": settlement,
            "day_open": settlement,
        }
        for strike in strikes
    ]


def _serve_modes(monkeypatch, days: dict) -> StrikeDataByMode:
    """Serve made-up 0 DTE, 1 DTE and combined rows through load_strike_data.

    `days` maps a date to (settlement, 0 DTE snapshots, 1 DTE snapshots), a
    snapshot being (Central clock, peak strike) or (clock, peak, gamma). The
    combined rows are both modes' rows in the read's order. The regime
    context has no day.
    """
    rows: dict[str, list[dict]] = {"0dte": [], "1dte": []}
    for day, (settlement, *by_mode) in days.items():
        for mode, snapshots in zip(("0dte", "1dte"), by_mode, strict=True):
            for clock, peak, *gamma in snapshots:
                rows[mode] += _peak_snapshot(day, clock, peak, settlement, *gamma)
    return _serve_rows(monkeypatch, rows)


def _serve_rows(monkeypatch, rows: dict[str, list[dict]]) -> StrikeDataByMode:
    """Serve made-up rows, by DTE mode, through load_strike_data (see _serve_modes)."""
    frames = {mode: pd.DataFrame(r, columns=_SET_COLUMNS) for mode, r in rows.items()}
    frames["combined"] = pd.concat([frames["0dte"], frames["1dte"]]).sort_values(
        ["date", "timestamp", "strike"], kind="stable", ignore_index=True
    )
    monkeypatch.setattr(
        pin_analysis,
        "load_strike_data",
        lambda mode: StrikeData(frames[mode], len(frames[mode])),
    )
    monkeypatch.setattr(
        pin_analysis,
        "load_regime_context",
        lambda: pd.DataFrame({"date": pd.to_datetime([])}),
    )
    return StrikeDataByMode()


@pytest.fixture
def drawn(monkeypatch, tmp_path) -> dict[str, list[tuple]]:
    """What the plots draw, saved under tmp_path.

    For each scatter, bar, annotate and text call, its positional arguments
    and its label (None without one), by method. Each call still draws.
    """
    calls: dict[str, list[tuple]] = {}
    for name in ("scatter", "bar", "annotate", "text"):
        calls[name] = []
        original = getattr(Axes, name)

        def record(self, *args, _name=name, _original=original, **kw):
            calls[_name].append((args, kw.get("label")))
            return _original(self, *args, **kw)

        monkeypatch.setattr(Axes, name, record)
    monkeypatch.setattr(pin_analysis, "PLOT_DIR", tmp_path)
    return calls


#: A day with only a 3:10 PM CT snapshot in both modes, as a backfilled day
#: has, and a day read at 2:30 PM CT in 0 DTE whose 1 DTE rows are all after
#: the close. The second's 1 DTE gamma sits on its 0 DTE peak: read, it would
#: make the day's Plot 1 tier HIGH.
_AFTER_CLOSE = "2026-03-04"
_LATE_1DTE = "2026-03-06"
#: The six other days are read at 2:30 PM CT in both modes and settle at 5800.
#: 0 DTE gamma sits 10 pts away on each; 1 DTE gamma on the settlement (1 DTE
#: wins the day) or 30 pts away (0 DTE wins).
_BEFORE_CLOSE_DAYS = {
    "2026-03-02": (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)]),
    "2026-03-03": (5800.0, [("14:30", 5810.0)], [("14:30", 5830.0)]),
    _AFTER_CLOSE: (5800.0, [("15:10", 5770.0)], [("15:10", 5770.0)]),
    "2026-03-05": (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)]),
    _LATE_1DTE: (5790.0, [("14:30", 5810.0)], [("15:10", 5810.0)]),
    "2026-03-09": (5800.0, [("14:30", 5810.0)], [("14:30", 5830.0)]),
    "2026-03-10": (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)]),
    "2026-03-11": (5800.0, [("14:30", 5810.0)], [("14:30", 5830.0)]),
}
_SCORED_DAYS = [
    "2026-03-02",
    "2026-03-03",
    "2026-03-05",
    "2026-03-09",
    "2026-03-10",
    "2026-03-11",
]


class TestTheDaySetIsReadBeforeTheClose:
    """Sections 6, 7 and 8 and Plot 3 score one set of days: those with a 0 DTE
    and a 1 DTE snapshot within reach of 2:30 or 2:00 PM CT. Each section names
    the days the set leaves out on one line, and on no other."""

    LINE = f"  2 {_LEFT_OUT} ({_AFTER_CLOSE}, {_LATE_1DTE})"

    @pytest.fixture
    def strike_data(self, monkeypatch) -> StrikeDataByMode:
        return _serve_modes(monkeypatch, _BEFORE_CLOSE_DAYS)

    def _left_out_on_its_line_only(self, out: str) -> None:
        assert self.LINE in out.splitlines()
        for day in (_AFTER_CLOSE, _LATE_1DTE):
            assert out.count(day) == 1, day

    def test_section_6_ranks_all_three_modes_on_the_set(self, strike_data, capsys):
        analyze_dte_comparison(strike_data)
        out = capsys.readouterr().out

        self._left_out_on_its_line_only(out)
        assert "  6 common dates for comparison" in out.splitlines()
        rows = _MODE_ROW.findall(out)
        assert len(rows) == 9  # three predictors, three modes each
        assert {(mode, int(n)) for mode, n in rows} == {
            ("0 DTE", 6),
            ("1 DTE", 6),
            ("Combined", 6),
        }
        assert re.findall(r"won \d+/(\d+) days", out) == ["6", "6", "6"]

    def test_section_7_scores_the_set(self, strike_data, capsys):
        analyze_dte_regime(strike_data, price_comparison=_comparison("beats"))
        out = capsys.readouterr().out

        self._left_out_on_its_line_only(out)
        assert "  3 days 0 DTE won, 3 days 1 DTE won (out of 6)" in out.splitlines()
        assert _DAY_ROW.findall(out) == _SCORED_DAYS

    def test_section_8_scores_the_set(self, strike_data, capsys):
        backtest_composite_strategy(strike_data, price_comparison=_comparison("beats"))
        out = capsys.readouterr().out

        self._left_out_on_its_line_only(out)
        lines = out.splitlines()
        assert "  Always 0 DTE prox-centroid:  avg 10.0 pts, 100% within ±10" in lines
        assert "  Always 1 DTE prox-centroid:  avg 15.0 pts, 50% within ±10" in lines
        assert "  Beat baseline on 0/6 days (0%)" in lines
        assert _DAY_ROW.findall(out) == _SCORED_DAYS

    def test_plot_3_draws_the_set_and_labels_each_bar_with_its_day_count(
        self, strike_data, drawn
    ):
        generate_plots(strike_data.get("0dte").rows, strike_data)

        [(bars, _)] = drawn["bar"]
        assert list(bars[1]) == pytest.approx([10.0, 15.0, 10.0])
        hit_rates = [a[2] for a, _ in drawn["text"] if a[2].startswith("+/-10")]
        # Every day puts all its gamma on one strike, a concentration of 100%,
        # not below 40%: the composite bar's third line counts none of the six
        assert hit_rates == [
            "+/-10: 100%\nn=6",
            "+/-10: 50%\nn=6",
            "+/-10: 100%\nn=6\n1DTE: 0 of 6",
        ]

    def test_the_plots_return_the_names_of_the_files_they_saved(
        self, strike_data, drawn, tmp_path, capsys
    ):
        """main keeps these with its research ledger run, so each is a file the
        call wrote just now, in the order it printed "Saved". These days leave
        Plot 2 out ("Skipped pin_time_decay.png"), and it is not named."""
        saved = generate_plots(strike_data.get("0dte").rows, strike_data)

        assert saved == ["pin_settlement.png", "pin_composite.png"]
        assert saved == re.findall(
            r"Saved: ml/plots/(\S+\.png)", capsys.readouterr().out
        )
        assert all((tmp_path / name).is_file() for name in saved)

    def test_plot_1_gives_a_day_with_no_1dte_snapshot_before_the_close_medium(
        self, strike_data, drawn
    ):
        generate_plots(strike_data.get("0dte").rows, strike_data)

        errors = {label.split()[0]: list(args[0]) for args, label in drawn["scatter"]}
        # The late day misses settlement by 20 pts, every other day by 10.
        assert errors["HIGH"] == pytest.approx([10.0, 10.0, 10.0])
        assert sorted(errors["MEDIUM"]) == pytest.approx([10.0, 10.0, 10.0, 20.0])
        assert "LOW" not in errors

    def test_plot_1_draws_both_reference_bands_in_gray_not_in_a_tier_color(
        self, strike_data, drawn, monkeypatch
    ):
        """The 0-10 and 10-20 pt bands were green and orange, the HIGH and
        MEDIUM point colors, so a dot inside the band of its own color was hard
        to see. Now both are gray, the nearer one brighter."""
        bands: list[tuple] = []
        points: list[dict] = []
        for name, sink in (("axhspan", bands), ("scatter", points)):
            original = getattr(Axes, name)

            def record(self, *args, _name=name, _sink=sink, _original=original, **kw):
                _sink.append((args, kw) if _name == "axhspan" else kw)
                return _original(self, *args, **kw)

            monkeypatch.setattr(Axes, name, record)

        generate_plots(strike_data.get("0dte").rows, strike_data)

        gray = "#95a5a6"
        assert [(args, kw["color"], kw["alpha"]) for args, kw in bands] == [
            ((0, 10), gray, 0.16),
            ((10, 20), gray, 0.07),
        ]
        # The points keep their tier colors: HIGH green, MEDIUM orange (no LOW day).
        assert {kw["c"] for kw in points} == {"#2ecc71", "#f39c12"}

    def test_plot_2_labels_each_checkpoint_with_its_day_count(self, monkeypatch, drawn):
        """Each checkpoint has its own days, and a day with only a 3:10 PM CT
        snapshot (backfilled, priced at the close) is in none of them."""
        days = {
            "2026-03-02": (5800.0, [("11:00", 5830.0), ("14:30", 5810.0)], []),
            "2026-03-03": (5800.0, [("11:00", 5820.0), ("14:30", 5810.0)], []),
            "2026-03-04": (5800.0, [("15:10", 5770.0)], []),
            "2026-03-05": (5800.0, [("14:30", 5790.0)], []),
        }
        strike_data = _serve_modes(monkeypatch, days)

        generate_plots(strike_data.get("0dte").rows, strike_data)

        labels = [a[0] for a, _ in drawn["annotate"] if a[0] != "lower is better"]
        # 11:00 AM CT: two days, 30 and 20 pts off. 2:30 PM CT: three, 10 each.
        assert labels == ["25.0 (n=2)", "10.0 (n=3)"]


class TestASetTooSmallAfterTheLeftOutDays:
    """Each section's minimum number of days applies to the days it scores."""

    #: Two days read at 2:30 PM CT, three with only a 3:10 PM CT snapshot.
    DAYS = {
        "2026-03-02": (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)]),
        "2026-03-03": (5800.0, [("14:30", 5810.0)], [("14:30", 5830.0)]),
        "2026-03-04": (5800.0, [("15:10", 5810.0)], [("15:10", 5800.0)]),
        "2026-03-05": (5800.0, [("15:10", 5810.0)], [("15:10", 5800.0)]),
        "2026-03-06": (5800.0, [("15:10", 5810.0)], [("15:10", 5800.0)]),
    }
    LINE = f"  3 {_LEFT_OUT} (2026-03-04, 2026-03-05, 2026-03-06)"

    def test_section_6(self, monkeypatch, capsys):
        analyze_dte_comparison(_serve_modes(monkeypatch, self.DAYS))
        lines = capsys.readouterr().out.splitlines()

        assert self.LINE in lines
        assert "  Only 2 common dates across all 3 modes" in lines

    def test_section_7(self, monkeypatch, capsys):
        analyze_dte_regime(
            _serve_modes(monkeypatch, self.DAYS), price_comparison=_comparison("beats")
        )
        lines = capsys.readouterr().out.splitlines()

        assert self.LINE in lines
        assert "  Only 2 common dates — need at least 5." in lines

    def test_section_8(self, monkeypatch, capsys):
        backtest_composite_strategy(
            _serve_modes(monkeypatch, self.DAYS), price_comparison=_comparison("beats")
        )
        lines = capsys.readouterr().out.splitlines()

        assert self.LINE in lines
        assert "  Only 2 common dates — need 5+." in lines

    def test_plot_3(self, monkeypatch, capsys, drawn):
        strike_data = _serve_modes(monkeypatch, self.DAYS)

        generate_plots(strike_data.get("0dte").rows, strike_data)

        assert "Skipped pin_composite.png (< 5 common dates)" in capsys.readouterr().out
        assert drawn["bar"] == []

    def test_when_every_plot_is_skipped_no_name_is_returned(
        self, monkeypatch, capsys, drawn, tmp_path
    ):
        """Two days draw none of the three, and a file an earlier run left in
        the folder is not named."""
        (tmp_path / "pin_settlement.png").write_bytes(b"left by an earlier run")
        strike_data = _serve_modes(monkeypatch, self.DAYS)

        saved = generate_plots(strike_data.get("0dte").rows, strike_data)

        out = capsys.readouterr().out
        assert re.findall(r"Skipped (\S+\.png)", out) == [
            "pin_settlement.png",
            "pin_time_decay.png",
            "pin_composite.png",
        ]
        assert saved == []


class TestADayReadAt2PmIsScored:
    """A day with a 2:00 PM CT snapshot and none at 2:30 PM, in both modes or
    in 1 DTE only, is scored at 2:00 PM in that mode, not at its 3:10 PM CT
    snapshot, and is not left out."""

    TWO_PM = "2026-03-09"
    OTHER_DAYS = {
        "2026-03-02": (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)]),
        "2026-03-03": (5800.0, [("14:30", 5810.0)], [("14:30", 5830.0)]),
        "2026-03-04": (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)]),
        "2026-03-05": (5800.0, [("14:30", 5810.0)], [("14:30", 5830.0)]),
        "2026-03-06": (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)]),
    }
    #: The day's 1 DTE snapshots; 1 DTE gamma sits on 5790 at 2:00 PM CT.
    TWO_PM_1DTE = [("14:00", 5790.0), ("15:10", 5770.0)]

    @pytest.fixture(
        params=[
            pytest.param([("14:00", 5820.0), ("15:10", 5770.0)], id="both-at-2pm"),
            pytest.param([("14:30", 5820.0), ("15:10", 5770.0)], id="0dte-at-2-30pm"),
        ]
    )
    def days(self, request) -> dict:
        """The other days plus TWO_PM, its 0 DTE gamma on 5820 at 2:00 or at
        2:30 PM CT."""
        return self.OTHER_DAYS | {
            self.TWO_PM: (5800.0, request.param, self.TWO_PM_1DTE)
        }

    def _row(self, out: str) -> list[str]:
        [row] = [
            line for line in out.splitlines() if line.startswith(f"  {self.TWO_PM}")
        ]
        return row.split()

    def test_section_6_scores_it_and_leaves_no_day_out(self, days, monkeypatch, capsys):
        analyze_dte_comparison(_serve_modes(monkeypatch, days))
        lines = capsys.readouterr().out.splitlines()

        # With no day left out, the line has no list of dates.
        assert f"  0 {_LEFT_OUT}" in lines
        assert {(m, int(n)) for m, n in _MODE_ROW.findall("\n".join(lines))} == {
            ("0 DTE", 6),
            ("1 DTE", 6),
            ("Combined", 6),
        }
        subtitle = (
            "Comparison: Avg distance to settlement (2:30 PM CT, else 2:00 PM CT)"
        )
        assert f"  --- {subtitle} ---" in lines

    def test_section_7_scores_it_at_2_pm(self, days, monkeypatch, capsys):
        analyze_dte_regime(
            _serve_modes(monkeypatch, days), price_comparison=_comparison("beats")
        )
        out = capsys.readouterr().out

        assert f"  0 {_LEFT_OUT}" in out.splitlines()
        # winner, 0 DTE distance, 1 DTE distance: 5820 and 5790 against 5800
        assert self._row(out)[1:4] == ["1dte", "20.0", "10.0"]

    def test_section_8_scores_it_at_2_pm(self, days, monkeypatch, capsys):
        backtest_composite_strategy(
            _serve_modes(monkeypatch, days), price_comparison=_comparison("beats")
        )
        out = capsys.readouterr().out

        assert f"  0 {_LEFT_OUT}" in out.splitlines()
        # anchor, its distance, the 0 DTE and the 1 DTE distances
        assert self._row(out)[4:8] == ["5820", "20.0", "20.0", "10.0"]


class TestSection6RanksTheModesOnTheSameDays:
    def test_a_day_one_mode_cannot_score_leaves_all_three_modes(
        self, monkeypatch, capsys
    ):
        """A day of the set whose 0 DTE snapshot has no gamma has no 0 DTE
        profile. It has its snapshots, so it is not on the left-out line, but
        no mode of section 6 scores it: all three rank on the same days."""
        days = {
            "2026-03-02": (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)]),
            "2026-03-03": (5800.0, [("14:30", 5810.0)], [("14:30", 5830.0)]),
            "2026-03-04": (5800.0, [("14:30", 5810.0, 0.0)], [("14:30", 5800.0)]),
            "2026-03-05": (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)]),
        }

        analyze_dte_comparison(_serve_modes(monkeypatch, days))
        out = capsys.readouterr().out

        assert f"  0 {_LEFT_OUT}" in out.splitlines()
        assert "  3 common dates for comparison" in out.splitlines()
        assert {(m, int(n)) for m, n in _MODE_ROW.findall(out)} == {
            ("0 DTE", 3),
            ("1 DTE", 3),
            ("Combined", 3),
        }


class TestTheLeftOutLine:
    def test_twelve_left_out_days_print_ten_dates_then_the_rest_as_a_count(
        self, monkeypatch, capsys
    ):
        dates = [f"{d:%Y-%m-%d}" for d in pd.bdate_range("2026-03-02", periods=15)]
        read = (5800.0, [("14:30", 5810.0)], [("14:30", 5800.0)])
        late = (5800.0, [("15:10", 5810.0)], [("15:10", 5800.0)])
        days = {day: read for day in dates[:3]} | {day: late for day in dates[3:]}

        analyze_dte_comparison(_serve_modes(monkeypatch, days))
        out = capsys.readouterr().out

        shown = ", ".join(dates[3:13])
        assert f"  12 {_LEFT_OUT} ({shown}, +2 more)" in out.splitlines()
        for day in dates[13:]:
            assert day not in out

    @pytest.mark.parametrize(
        ("n", "line"),
        [
            (0, f"0 {_LEFT_OUT}"),
            (
                1,
                "1 day left out: no 2:30 or 2:00 PM CT snapshot in both 0DTE and "
                "1DTE (2026-03-02)",
            ),
            (
                10,
                f"10 {_LEFT_OUT} (2026-03-02, 2026-03-03, 2026-03-04, 2026-03-05, "
                "2026-03-06, 2026-03-09, 2026-03-10, 2026-03-11, 2026-03-12, "
                "2026-03-13)",
            ),
            (
                11,
                f"11 {_LEFT_OUT} (2026-03-02, 2026-03-03, 2026-03-04, 2026-03-05, "
                "2026-03-06, 2026-03-09, 2026-03-10, 2026-03-11, 2026-03-12, "
                "2026-03-13, +1 more)",
            ),
        ],
    )
    def test_the_line_lists_at_most_ten_dates_in_order(self, n, line):
        dates = list(pd.bdate_range("2026-03-02", periods=n))

        assert pin_analysis.left_out_line(dates) == line


#: Section 1's and 2's days (settlement 5800), each a list of snapshots
#: (Central clock, peak strike). Two days have a T-4hr and a T-30min reading,
#: one has a T-4hr reading only and one a T-30min reading only; the first also
#: has a 3:00 PM CT snapshot on the settlement, which no checkpoint reads.
_HORIZON_DAYS = {
    "2026-03-02": [("11:00", 5830.0), ("14:30", 5810.0), ("15:00", 5800.0)],
    "2026-03-03": [("11:00", 5780.0), ("14:30", 5790.0)],
    "2026-03-04": [("11:00", 5800.0)],
    "2026-03-05": [("14:30", 5830.0)],
}


def _horizon_frame(days: dict) -> pd.DataFrame:
    """The days' rows; a snapshot is (clock, peak) or (clock, peak, gamma)."""
    rows = [
        row
        for day, snapshots in days.items()
        for clock, peak, *gamma in snapshots
        for row in _peak_snapshot(day, clock, peak, 5800.0, *gamma)
    ]
    return pd.DataFrame(rows, columns=_SET_COLUMNS)


class TestSection1CountsTheDaysOfEachCheckpoint:
    def test_each_checkpoint_prints_its_day_count(self, capsys):
        analyze_settlement_gravity(_horizon_frame(_HORIZON_DAYS))
        out = capsys.readouterr().out

        blocks = re.split(r"^  --- (.+) ---$", out, flags=re.M)
        counts = {
            name: re.findall(r"^  n = (\d+) days$", body, re.M)
            for name, body in zip(blocks[1::2], blocks[2::2], strict=True)
        }
        # No block for the 3:00 PM CT snapshot the first day has
        assert counts == {
            "T-4hr (11:00 AM CT)": ["3"],
            "T-2hr (1:00 PM CT)": [],
            "T-1hr (2:00 PM CT)": [],
            "T-30min (2:30 PM CT)": ["3"],
        }


class TestSection2ComparesT4hrWithT30minOnSharedDays:
    """The takeaway's endpoints are T-4hr and T-30min, the last checkpoint
    before the close, whatever other checkpoints have data, and both averages
    cover the days that have both readings."""

    def test_the_table_has_a_row_per_checkpoint_with_data_and_none_for_the_close(
        self, capsys
    ):
        """The first day also has a 3:00 PM CT snapshot, on the settlement."""
        analyze_time_improvement(_horizon_frame(_HORIZON_DAYS))
        out = capsys.readouterr().out

        rows = re.findall(r"^  (T-\S+ \(.+?\)|Final snapshot) +\d", out, re.M)
        assert rows == ["T-4hr (11:00 AM CT)", "T-30min (2:30 PM CT)"]

    def test_the_improvement_is_over_the_days_with_both(self, capsys):
        analyze_time_improvement(_horizon_frame(_HORIZON_DAYS))
        lines = capsys.readouterr().out.splitlines()

        # Shared days: 30 and 20 pts at T-4hr, 10 and 10 at T-30min.
        assert (
            "  TAKEAWAY: Gamma magnet improves by 15.0 pts from T-4hr (11:00 AM CT) "
            "to T-30min (2:30 PM CT)," in lines
        )
        assert "            over the days with both readings (n=2)." in lines

    def test_no_improvement_is_over_the_days_with_both_too(self, capsys):
        days = {
            # 10 pts at T-4hr, 30 at T-30min
            "2026-03-02": [("11:00", 5810.0), ("14:30", 5830.0)],
            # each alone would make T-30min look better than T-4hr
            "2026-03-03": [("11:00", 5770.0)],
            "2026-03-04": [("14:30", 5800.0)],
        }

        analyze_time_improvement(_horizon_frame(days))
        lines = capsys.readouterr().out.splitlines()

        assert (
            "  TAKEAWAY: Gamma magnet does NOT improve from T-4hr (11:00 AM CT) "
            "to T-30min (2:30 PM CT)," in lines
        )
        assert "            over the days with both readings (n=1)." in lines

    def test_with_no_day_having_both_it_says_so_and_gives_no_figure(self, capsys):
        days = {
            "2026-03-04": [("11:00", 5800.0)],
            "2026-03-05": [("14:30", 5830.0)],
        }

        analyze_time_improvement(_horizon_frame(days))
        out = capsys.readouterr().out

        assert (
            "  TAKEAWAY: No day has both a T-4hr and a T-30min reading"
            in out.splitlines()
        )
        assert "Gamma magnet" not in out


def _section_5_dates(count: int, start: str = "2026-03-02") -> list[str]:
    return [f"{d:%Y-%m-%d}" for d in pd.bdate_range(start, periods=count)]


class TestSection5ReadsBeforeTheClose:
    """Section 5 reads each day at 2:30 PM CT, else 2:00 PM CT (the read of
    sections 6 to 8), never at the 3:00 PM CT close, and its table holds the
    last 10 dates that have such a reading."""

    @pytest.mark.parametrize(
        ("snapshots", "read_peak"),
        [
            pytest.param(
                [("14:30", 5810.0), ("15:00", 5830.0)], 5810.0, id="2:30 and 3:00 PM"
            ),
            pytest.param(
                [("14:00", 5790.0), ("15:00", 5830.0)], 5790.0, id="2:00 and 3:00 PM"
            ),
            pytest.param(
                [("14:00", 5790.0), ("14:30", 5810.0), ("15:00", 5830.0)],
                5810.0,
                id="2:00, 2:30 and 3:00 PM",
            ),
        ],
    )
    def test_the_printed_peak_is_the_one_read_before_the_close(
        self, snapshots, read_peak, capsys
    ):
        """The 3:00 PM CT snapshot's gamma peak is 5830, 30 from the settlement
        (5800), so a row at 5830 would be that snapshot's."""
        analyze_per_day_detail(_horizon_frame({"2026-03-02": snapshots}))

        # A snapshot with no negative gamma has its -γ peak on its +γ peak
        miss = abs(5800.0 - read_peak)
        assert _section_5_rows(capsys.readouterr().out) == [
            ("2026-03-02", 5800.0, read_peak, miss, read_peak, miss)
        ]

    def test_the_header_names_the_read_time_and_says_the_dates_have_a_reading(
        self, capsys
    ):
        analyze_per_day_detail(_horizon_frame(_HORIZON_DAYS))
        lines = capsys.readouterr().out.splitlines()

        assert (
            "  Per-day settlement attractors for the last 10 trading days "
            "with a reading"
        ) in lines
        assert "  (read at 2:30 PM CT, else 2:00 PM CT)" in lines

    @pytest.mark.parametrize(
        "newest",
        [
            pytest.param([("15:10", 5830.0)], id="only a 3:10 PM snapshot"),
            pytest.param([("15:00", 5830.0)], id="only a 3:00 PM snapshot"),
            pytest.param([("14:30", 5830.0, 0.0)], id="zero gamma at 2:30 PM"),
        ],
    )
    def test_a_newest_date_with_no_reading_is_passed_over_and_the_table_keeps_10(
        self, newest, capsys
    ):
        """11 dates, the newest with no usable reading: a table that took the
        last 10 dates and then skipped would hold 9 rows."""
        dates = _section_5_dates(11)
        days = {day: [("14:30", 5810.0)] for day in dates[:10]} | {dates[10]: newest}

        analyze_per_day_detail(_horizon_frame(days))

        printed = [row[0] for row in _section_5_rows(capsys.readouterr().out)]
        assert printed == dates[:10]

    def test_a_date_in_the_middle_with_no_reading_is_passed_over_too(self, capsys):
        """12 dates, one with only a 3:10 PM snapshot: the 10 newest dates that
        have a reading print, oldest first, so the oldest of the 11 drops."""
        dates = _section_5_dates(12)
        days = {day: [("14:30", 5810.0)] for day in dates}
        days[dates[8]] = [("15:10", 5830.0)]

        analyze_per_day_detail(_horizon_frame(days))

        printed = [row[0] for row in _section_5_rows(capsys.readouterr().out)]
        assert printed == [*dates[1:8], *dates[9:]]

    def test_with_fewer_than_10_dates_with_a_reading_it_prints_them_all(self, capsys):
        dates = _section_5_dates(5)
        days = {day: [("14:00", 5790.0)] for day in dates[:3]} | {
            dates[3]: [("15:10", 5830.0)],
            dates[4]: [("15:00", 5830.0)],
        }

        analyze_per_day_detail(_horizon_frame(days))

        printed = [row[0] for row in _section_5_rows(capsys.readouterr().out)]
        assert printed == dates[:3]


def _days_averaging(averages: list[float]) -> dict:
    """120 days (settlement 5800) for _serve_modes whose prox-centroid misses by
    `averages` at the four checkpoints, in order, so Plot 2 draws those
    averages, each labelled "(n=120)"."""
    snapshots = [
        (clock, 5800.0 + miss)
        for clock, miss in zip(pin_analysis.CHECKPOINTS.values(), averages, strict=True)
    ]
    return {
        f"{d:%Y-%m-%d}": (5800.0, snapshots, [])
        for d in pd.bdate_range("2026-01-05", periods=120)
    }


def _profile_each_snapshot_once(monkeypatch) -> None:
    """Let `generate_plots` profile each distinct snapshot once.

    `_days_averaging` gives all 120 days the same snapshots, on different dates,
    and compute_gamma_profile (about 6 ms a call, 720 calls to draw the plots,
    most of what these tests cost) is a pure function of the frame it is given:
    it works on a copy, and reads neither `date` nor `timestamp`. So the real one
    runs for the first of each kind and its answer is handed back for the rest.
    The key is the rest of the frame's text, so two snapshots that differ in any
    other column are profiled apart."""
    profile = pin_analysis.compute_gamma_profile
    answers: dict[str, dict] = {}

    def profile_once(snapshot):
        key = snapshot.drop(columns=["date", "timestamp"]).to_csv(index=False)
        if key not in answers:
            answers[key] = profile(snapshot)
        return dict(answers[key])

    monkeypatch.setattr(pin_analysis, "compute_gamma_profile", profile_once)


def _measure_plot_2(monkeypatch, tmp_path, days: dict) -> dict:
    """Draw the plots for `days` and measure Plot 2 as it is saved.

    Measured in DejaVu Sans, which matplotlib bundles, so the measures mean
    the same on every machine. sns.set_theme puts Arial first, and a box
    without Arial (the Linux CI runner) falls back to DejaVu Sans, which sets
    "10.0 (n=120)" about a quarter wider.

    Returns, in window (pixel) coordinates, the axes' `frame`, the `points` of
    the line and each label's `boxes`; the plotted `averages`; and each label's
    `texts` and `fonts` (the family resolved through font.sans-serif, as drawn).
    """
    _profile_each_snapshot_once(monkeypatch)
    set_theme = seaborn.set_theme

    def set_theme_in_dejavu(*args, **kwargs):
        set_theme(*args, **kwargs)
        plt.rcParams["font.sans-serif"] = ["DejaVu Sans"]

    monkeypatch.setattr(seaborn, "set_theme", set_theme_in_dejavu)
    strike_data = _serve_modes(monkeypatch, days)
    measured: dict = {}
    save = Figure.savefig

    def measure_then_save(fig, path, *args, **kwargs):
        if path.name == "pin_time_decay.png":
            fig.canvas.draw()
            renderer = fig.canvas.get_renderer()
            [ax] = fig.axes
            [line] = ax.lines
            measured.update(
                frame=ax.get_window_extent(renderer),
                points=ax.transData.transform(line.get_xydata()),
                boxes=[text.get_window_extent(renderer) for text in ax.texts],
                averages=list(line.get_ydata()),
                texts=[text.get_text() for text in ax.texts],
                fonts=[text.get_fontname() for text in ax.texts],
            )
        return save(fig, path, *args, **kwargs)

    monkeypatch.setattr(Figure, "savefig", measure_then_save)
    monkeypatch.setattr(pin_analysis, "PLOT_DIR", tmp_path)

    with plt.rc_context():  # the font stays with this call
        generate_plots(strike_data.get("0dte").rows, strike_data)

    return measured


class TestPlot2KeepsItsLabelsInsideTheFrame:
    def test_labels_with_three_digit_day_counts_stay_inside(
        self, monkeypatch, tmp_path
    ):
        """120 days make each checkpoint's label as wide as "10.0 (n=120)";
        the end labels must not run past the frame's left or right edge, nor
        the highest past its top."""
        measured = _measure_plot_2(
            monkeypatch, tmp_path, _days_averaging([10.0, 10.0, 10.0, 10.0])
        )

        # Else the measure is the machine's font, and means something else here
        assert measured["fonts"] == ["DejaVu Sans"] * 4
        assert measured["texts"] == ["10.0 (n=120)"] * 4
        frame = measured["frame"]
        for text, box in zip(measured["texts"], measured["boxes"]):
            left, right, top = frame.x0 - box.x0, box.x1 - frame.x1, box.y1 - frame.y1
            assert max(left, right, top) <= 0, (text, left, right, top)


def _segment_meets_box(p, q, box) -> bool:
    """Whether the segment p-q has a point inside the rectangle `box`, by
    clipping it to the rectangle's two slabs (Liang-Barsky)."""
    entering, leaving = 0.0, 1.0
    for start, delta, low, high in (
        (p[0], q[0] - p[0], box.x0, box.x1),
        (p[1], q[1] - p[1], box.y0, box.y1),
    ):
        if delta == 0:  # parallel to the slab: wholly in it or wholly out
            if not low <= start <= high:
                return False
            continue
        near, far = sorted(((low - start) / delta, (high - start) / delta))
        entering, leaving = max(entering, near), min(leaving, far)
    return entering <= leaving


class TestPlot2LabelsClearTheLine:
    """Each label sits where neither segment of the line meeting at its point
    crosses it, and inside the axes on all four sides. A label above its point
    is crossed where the line rises to the side of the point, so a falling line
    and a V (a line that rises at one checkpoint) each need labels moved."""

    @pytest.mark.parametrize(
        "averages",
        [
            pytest.param([25.8, 15.6, 11.9, 10.1], id="a falling line"),
            pytest.param([20.0, 12.0, 18.0, 10.0], id="a V"),
        ],
    )
    def test_no_segment_meeting_a_label_s_point_crosses_it(
        self, averages, monkeypatch, tmp_path
    ):
        measured = _measure_plot_2(monkeypatch, tmp_path, _days_averaging(averages))

        # Else the geometry below is of some other line
        assert measured["averages"] == pytest.approx(averages, abs=1e-6)
        assert measured["texts"] == [f"{a:.1f} (n=120)" for a in averages]
        assert measured["fonts"] == ["DejaVu Sans"] * 4
        frame, points = measured["frame"], measured["points"]
        for i, (text, box) in enumerate(zip(measured["texts"], measured["boxes"])):
            assert frame.x0 <= box.x0 <= box.x1 <= frame.x1, (text, box, frame)
            assert frame.y0 <= box.y0 <= box.y1 <= frame.y1, (text, box, frame)
            for j in (i - 1, i + 1):
                if 0 <= j < len(points):
                    assert not _segment_meets_box(points[i], points[j], box), (
                        text,
                        f"crossed by the segment to the point at {j}",
                    )

    def test_a_label_with_no_clear_spot_stays_above_its_point(
        self, monkeypatch, tmp_path
    ):
        """A point 0.2 pts off the floor of a deep V: both steep segments cross
        every spot above it and the frame ends too close below it for the
        spots there."""
        averages = [20.0, 0.2, 18.0, 10.0]

        measured = _measure_plot_2(monkeypatch, tmp_path, _days_averaging(averages))

        assert measured["averages"] == pytest.approx(averages, abs=1e-6)
        point, box = measured["points"][1], measured["boxes"][1]
        assert box.y0 > point[1]  # above it
        assert (box.x0 + box.x1) / 2 == pytest.approx(point[0], abs=1)  # centred


class TestTheRegimeTablePrintsFixedPoint:
    """Section 7's regime table prints each median to 4 significant digits,
    and from a million up as an exponent. A median within float noise of zero
    prints as zero to 4 places, not as an exponent such as 1.388e-17."""

    @pytest.mark.parametrize(
        ("median", "text"),
        [
            (1.3877787807814457e-17, "0.0000"),
            (-1.3877787807814457e-17, "0.0000"),
            (0.0, "0.0000"),
            (0.00004, "0.0000"),
            (-0.00006, "-0.0001"),
            (0.00012, "0.00012"),
            (0.31876, "0.3188"),
            (20.5, "20.5"),
            (-0.05, "-0.05"),
            (-1e9, "-1.00e+09"),
            (5e8, "5.00e+08"),
        ],
    )
    def test_a_median_prints_as_the_column_does(self, median, text):
        assert pin_analysis._regime_median_text(median) == text


# ── compare_to_price: the paired test of an anchor against the price ──

#: What compare_to_price gives for each made-up set. The sums, counts, the
#: Hodges-Lehmann estimate and the p values were worked out by hand or with
#: scipy, apart from the code; the interval is the percentile bootstrap at the
#: default seed.
_EXPECTED: dict[str, dict] = {
    "beats": {
        "n_days": 48,
        "mean_anchor": 10.5,
        "mean_price": 13.0,
        "mean_diff": -2.5,
        "ci95": (-2.8125, -2.1875),
        "hl_estimate": -2.5,
        "wilcoxon_p": 1.226593759711155e-09,
        "tied_days": 0,
        "within_10_anchor": 24,
        "within_10_price": 0,
        "mcnemar_p": 1.1920928955078125e-07,  # binomtest(24, 24)
        "verdict": "beats",
    },
    "worse": {
        "n_days": 48,
        "mean_anchor": 9.5,
        "mean_price": 7.0,
        "mean_diff": 2.5,
        "ci95": (2.1875, 2.8125),
        "hl_estimate": 2.5,
        "wilcoxon_p": 1.226593759711155e-09,
        "tied_days": 0,
        "within_10_anchor": 36,
        "within_10_price": 48,
        "mcnemar_p": 0.00048828125,  # binomtest(0, 12)
        "verdict": "worse",
    },
    "no_better": {
        "n_days": 30,
        "mean_anchor": 10.0,
        "mean_price": 10.0,
        "mean_diff": 0.0,
        "ci95": (-0.4666666666666667, 0.48333333333333334),
        "hl_estimate": 0.0,
        "wilcoxon_p": 1.0,
        "tied_days": 0,
        "within_10_anchor": 17,
        "within_10_price": 18,
        "mcnemar_p": 1.0,  # binomtest(3, 7)
        "verdict": "no_better",
    },
    "mixed": {
        "n_days": 100,
        "mean_anchor": 7.0,
        "mean_price": 5.9,
        "mean_diff": 1.1,
        "ci95": (-0.16, 2.36),
        "hl_estimate": -1.0,
        "wilcoxon_p": 2.5155391444025427e-09,
        "tied_days": 0,
        "within_10_anchor": 90,
        "within_10_price": 100,
        "mcnemar_p": 0.001953125,  # binomtest(0, 10)
        "verdict": "mixed",
    },
    "mixed_mirror": {
        "n_days": 100,
        "mean_anchor": 5.9,
        "mean_price": 7.0,
        "mean_diff": -1.1,
        "ci95": (-2.36, 0.16),
        "hl_estimate": 1.0,
        "wilcoxon_p": 2.5155391444025427e-09,
        "tied_days": 0,
        "within_10_anchor": 100,
        "within_10_price": 90,
        "mcnemar_p": 0.001953125,  # binomtest(10, 10)
        "verdict": "mixed",
    },
    "typical_day_closer": {
        "n_days": 100,
        "mean_anchor": 5.0,
        "mean_price": 5.0,
        "mean_diff": 0.0,
        "ci95": (-0.25, 0.225),
        "hl_estimate": -0.25,
        "wilcoxon_p": 0.013266923692496607,
        "tied_days": 0,
        "within_10_anchor": 100,
        "within_10_price": 100,
        "mcnemar_p": None,
        "verdict": "mixed",
    },
    "p_under_05": {
        "n_days": 30,
        "mean_anchor": 12.1,
        "mean_price": 12.0,
        "mean_diff": 0.1,
        "ci95": (-0.41, 0.62),
        "hl_estimate": 0.1,
        "wilcoxon_p": 0.03842527935947644,
        "tied_days": 0,
        "within_10_anchor": 6,
        "within_10_price": 6,
        "mcnemar_p": 1.0,  # binomtest(3, 6)
        "verdict": "mixed",
    },
    "ties_heavy": {
        "n_days": 68,
        "mean_anchor": 4.882352941176471,
        "mean_price": 5.0,
        "mean_diff": -0.11764705882352941,
        "ci95": (-0.20588235294117646, -0.04411764705882353),
        "hl_estimate": 0.0,
        "wilcoxon_p": 0.0046777349810472576,
        "tied_days": 60,
        "within_10_anchor": 68,
        "within_10_price": 68,
        "mcnemar_p": None,
        "verdict": "mixed",
    },
    "ties_heavy_mirror": {
        "n_days": 68,
        "mean_anchor": 5.117647058823529,
        "mean_price": 5.0,
        "mean_diff": 0.11764705882352941,
        "ci95": (0.04411764705882353, 0.20588235294117646),
        "hl_estimate": 0.0,
        "wilcoxon_p": 0.0046777349810472576,
        "tied_days": 60,
        "within_10_anchor": 68,
        "within_10_price": 68,
        "mcnemar_p": None,
        "verdict": "mixed",
    },
    "ties": {
        "n_days": 8,
        "mean_anchor": 13.375,
        "mean_price": 13.0625,
        "mean_diff": 0.3125,
        "ci95": (-1.25, 2.0),
        "hl_estimate": 0.0,
        "wilcoxon_p": 0.75,
        "tied_days": 3,
        "within_10_anchor": 4,
        "within_10_price": 4,
        "mcnemar_p": None,
        "verdict": "no_better",
    },
    "one_day": {
        "n_days": 1,
        "mean_anchor": 8.0,
        "mean_price": 9.5,
        "mean_diff": -1.5,
        "ci95": (-1.5, -1.5),
        "hl_estimate": -1.5,
        "wilcoxon_p": None,
        "tied_days": 0,
        "within_10_anchor": 1,
        "within_10_price": 1,
        "mcnemar_p": None,
        "verdict": "untested",
    },
    "all_zero": {
        "n_days": 4,
        "mean_anchor": 14.75,
        "mean_price": 14.75,
        "mean_diff": 0.0,
        "ci95": (0.0, 0.0),
        "hl_estimate": 0.0,
        "wilcoxon_p": None,
        "tied_days": 4,
        "within_10_anchor": 2,
        "within_10_price": 2,
        "mcnemar_p": None,
        "verdict": "untested",
    },
    "no_discordant": {
        "n_days": 6,
        "mean_anchor": 6.666666666666667,
        "mean_price": 8.0,
        "mean_diff": -1.3333333333333333,
        "ci95": (-2.8333333333333335, -0.5),
        "hl_estimate": -0.75,
        "wilcoxon_p": 0.03125,
        "tied_days": 0,
        "within_10_anchor": 5,
        "within_10_price": 5,
        "mcnemar_p": None,
        "verdict": "beats",
    },
}


class TestComparePricesFigures:
    """compare_to_price on the made-up sets: each field, the verdict, and the
    two tests checked against scipy called on the same days."""

    @pytest.mark.parametrize("name", list(_EXPECTED))
    def test_the_figures_and_the_verdict_of_each_set(self, name):
        got = compare_to_price(*DAY_SETS[name])

        for field, want in _EXPECTED[name].items():
            actual = getattr(got, field)
            if want is None:
                assert actual is None, field
            elif isinstance(want, tuple):
                assert actual == pytest.approx(want, abs=1e-9), field
            elif isinstance(want, float):
                assert actual == pytest.approx(want, rel=1e-9, abs=1e-12), field
            else:
                assert actual == want, field

    @pytest.mark.parametrize(
        "name",
        [n for n, want in _EXPECTED.items() if want["wilcoxon_p"] is not None],
    )
    def test_the_wilcoxon_p_is_scipys_on_the_differences(self, name):
        from scipy.stats import wilcoxon

        anchor, price = (np.array(v) for v in DAY_SETS[name])

        got = compare_to_price(anchor, price)

        assert got.wilcoxon_p == pytest.approx(wilcoxon(anchor - price).pvalue)

    @pytest.mark.parametrize(
        "name",
        [n for n, want in _EXPECTED.items() if want["mcnemar_p"] is not None],
    )
    def test_the_mcnemar_p_is_the_exact_test_on_the_discordant_counts(self, name):
        from scipy.stats import binomtest

        anchor, price = (np.array(v) for v in DAY_SETS[name])
        only_anchor = int(((anchor <= 10) & (price > 10)).sum())
        only_price = int(((anchor > 10) & (price <= 10)).sum())

        got = compare_to_price(anchor, price)

        want = binomtest(only_anchor, only_anchor + only_price, 0.5).pvalue
        assert got.mcnemar_p == pytest.approx(want)

    @pytest.mark.parametrize(
        ("anchor", "price", "estimate"),
        [
            # d = 1, 2, 6. Walsh averages: 1, 1.5, 2, 3.5, 4, 6. Median 2.75.
            ([11.0, 12.0, 16.0], [10.0, 10.0, 10.0], 2.75),
            # d = -3, 0, 5. Walsh: -3, -1.5, 0, 1, 2.5, 5. Median 0.5.
            ([2.0, 5.0, 10.0], [5.0, 5.0, 5.0], 0.5),
            # d = 1, 5. Walsh: 1, 3, 5. An odd count: the middle one, 3.
            ([6.0, 10.0], [5.0, 5.0], 3.0),
        ],
    )
    def test_the_hodges_lehmann_estimate_is_the_median_of_the_walsh_averages(
        self, anchor, price, estimate
    ):
        assert compare_to_price(anchor, price).hl_estimate == estimate

    def test_the_hodges_lehmann_estimate_counts_the_days_with_no_difference(self):
        """d = 0, 0, 4: Walsh averages 0, 0, 0, 2, 2, 4: the median is 1.0, and
        the two days with no difference are in it."""
        got = compare_to_price([5.0, 6.0, 9.0], [5.0, 6.0, 5.0])

        assert got.hl_estimate == 1.0
        assert got.tied_days == 2

    def test_a_day_with_no_difference_is_counted_and_scipy_drops_it_from_the_test(self):
        """3 of 8 days tie. The p is scipy's on all 8 differences at its default
        zero_method, which drops those 3, and n_days stays 8."""
        from scipy.stats import wilcoxon

        anchor, price = (np.array(v) for v in DAY_SETS["ties"])

        got = compare_to_price(anchor, price)

        assert got.tied_days == 3
        assert got.n_days == 8
        assert got.wilcoxon_p == pytest.approx(wilcoxon(anchor - price).pvalue)
        assert got.wilcoxon_p == pytest.approx(0.75)

    def test_no_discordant_day_leaves_mcnemar_out_and_the_verdict_alone(self):
        got = compare_to_price(*DAY_SETS["no_discordant"])

        assert got.mcnemar_p is None
        assert got.within_10_anchor == got.within_10_price == 5
        assert got.wilcoxon_p == pytest.approx(0.03125)
        assert got.verdict == "beats"

    def test_the_interval_is_the_same_at_the_default_seed_and_moves_with_it(self):
        mixed = DAY_SETS["mixed"]

        first = compare_to_price(*mixed)
        again = compare_to_price(*mixed)
        other_seed = compare_to_price(*mixed, seed=1)
        fewer = compare_to_price(*mixed, resamples=200)

        assert first == again
        assert other_seed.ci95 != first.ci95
        assert fewer.ci95 != first.ci95
        for other in (other_seed, fewer):
            assert other.mean_diff == first.mean_diff
            assert other.wilcoxon_p == first.wilcoxon_p
            assert other.ci95[0] < other.mean_diff < other.ci95[1]

    def test_the_interval_is_a_95_percent_percentile_bootstrap_of_the_mean(self):
        """-1 on 90 days and +20 on 10: the mean's standard error is 0.63, so
        the interval is near 1.1 ± 1.96 * 0.63."""
        got = compare_to_price(*DAY_SETS["mixed"])

        low, high = got.ci95
        assert low == pytest.approx(1.1 - 1.96 * 0.63, abs=0.15)
        assert high == pytest.approx(1.1 + 1.96 * 0.63, abs=0.15)

    def test_the_comparison_is_frozen(self):
        got = compare_to_price(*DAY_SETS["beats"])

        with pytest.raises(AttributeError):
            got.verdict = "worse"


class TestComparePricesVerdicts:
    """The verdict is decided on the unrounded figures, by its four tests."""

    def test_mixed_is_a_p_under_05_with_an_interval_that_crosses_zero(self):
        """D7a's example: -1 on 90 days, +20 on 10. p 2.5e-9, mean +1.1."""
        got = compare_to_price(*DAY_SETS["mixed"])

        assert got.wilcoxon_p < 1e-8
        assert got.mean_diff == pytest.approx(1.1)
        assert got.hl_estimate < 0
        assert got.ci95[0] < 0 < got.ci95[1]
        assert got.verdict == "mixed"

    def test_the_mirror_of_mixed_is_mixed_too_not_worse(self):
        """The interval's lower end is not above zero, so it is not `worse`."""
        got = compare_to_price(*DAY_SETS["mixed_mirror"])

        assert got.hl_estimate > 0
        assert got.ci95[0] < 0
        assert got.verdict == "mixed"

    def test_a_lean_to_closer_is_about_the_typical_day_not_a_count_of_days(self):
        """1 pt farther on 60 days, 1.5 pts closer on 40: p 0.013 and an estimate
        of -0.25 with a mean gap of 0, though the anchor is closer on 40 days."""
        anchor, price = DAY_SETS["typical_day_closer"]

        got = compare_to_price(anchor, price)

        assert sum(a < p for a, p in zip(anchor, price)) == 40
        assert got.wilcoxon_p == pytest.approx(0.0133, abs=1e-4)
        assert got.hl_estimate == pytest.approx(-0.25)
        assert got.mean_diff == 0.0
        assert got.ci95[0] < 0 < got.ci95[1]
        assert got.verdict == "mixed"

    def test_a_p_just_under_05_with_a_lean_farther_is_mixed_not_no_better(self):
        got = compare_to_price(*DAY_SETS["p_under_05"])

        assert 0.01 < got.wilcoxon_p < 0.05
        assert got.verdict == "mixed"

    def test_beats_needs_a_hodges_lehmann_estimate_below_zero(self):
        """60 days with no difference and 8 days 1 pt closer: p 0.0047 and an
        interval below zero, but the estimate is 0, so the verdict is not
        `beats`; its mirror is not `worse`."""
        closer = compare_to_price(*DAY_SETS["ties_heavy"])
        farther = compare_to_price(*DAY_SETS["ties_heavy_mirror"])

        assert closer.wilcoxon_p < 0.05
        assert closer.ci95[1] < 0
        assert closer.hl_estimate == 0
        assert closer.verdict == "mixed"
        assert farther.ci95[0] > 0
        assert farther.hl_estimate == 0
        assert farther.verdict == "mixed"

    @pytest.mark.parametrize(
        ("anchor", "p"),
        [
            # d = 1, 2, 6: p 0.25, an estimate of 2.75 and an interval over zero.
            ([11.0, 12.0, 16.0], 0.25),
            # d = 1 to 5: all five signs agree, and the exact p is 2 / 32.
            ([11.0, 12.0, 13.0, 14.0, 15.0], 0.0625),
        ],
    )
    def test_p_at_or_over_05_is_no_better_whatever_the_sign_of_the_gap(self, anchor, p):
        got = compare_to_price(anchor, [10.0] * len(anchor))

        assert got.wilcoxon_p == p
        assert got.hl_estimate > 0
        assert got.ci95[0] > 0
        assert got.verdict == "no_better"


class TestComparePricesWhenItCannotTest:
    """Fewer than 2 days, every difference 0, and no day at all."""

    @pytest.mark.parametrize("name", ["one_day", "all_zero"])
    def test_neither_test_is_called(self, name, monkeypatch):
        def called(*args, **kwargs):
            raise AssertionError("a test was called on a set it cannot test")

        monkeypatch.setattr(pin_analysis, "wilcoxon", called)
        monkeypatch.setattr(pin_analysis, "binomtest", called)

        got = compare_to_price(*DAY_SETS[name])

        assert got.verdict == "untested"
        assert got.wilcoxon_p is None
        assert got.mcnemar_p is None

    def test_the_mean_the_interval_and_the_estimate_are_still_given(self):
        got = compare_to_price(*DAY_SETS["one_day"])

        assert got.mean_diff == -1.5
        assert got.ci95 == (-1.5, -1.5)
        assert got.hl_estimate == -1.5
        assert got.within_10_anchor == got.within_10_price == 1

    def test_one_nonzero_difference_among_zeros_is_tested(self):
        """scipy 1.17.1 answers p = 1.0 for it without raising, so it is tested
        and the verdict is `no_better`, not `untested`."""
        got = compare_to_price([5.0, 5.0, 5.0, 5.0, 6.5], [5.0] * 5)

        assert got.wilcoxon_p == 1.0
        assert got.tied_days == 4
        assert got.verdict == "no_better"

    def test_no_day_at_all_has_no_figure(self):
        got = compare_to_price([], [])

        assert got.n_days == 0
        assert got.verdict == "untested"
        for field in (
            "mean_anchor",
            "mean_price",
            "mean_diff",
            "ci95",
            "hl_estimate",
            "wilcoxon_p",
            "tied_days",
            "within_10_anchor",
            "within_10_price",
            "mcnemar_p",
        ):
            assert getattr(got, field) is None, field


class TestComparePricesRefusesInputItCannotPair:
    """Two lengths, or a NaN: a day the caller meant to drop must not slip into
    the figures (the callers filter, so these are the guard's own tests)."""

    @pytest.mark.parametrize(
        ("anchor", "price", "message"),
        [
            ([5.0, 6.0], [9.0], "2 anchor misses but 1 price misses"),
            ([9.0], [5.0, 6.0], "1 anchor misses but 2 price misses"),
            ([], [5.0], "0 anchor misses but 1 price misses"),
        ],
    )
    def test_two_lengths_raise(self, anchor, price, message):
        with pytest.raises(ValueError, match=message):
            compare_to_price(anchor, price)

    @pytest.mark.parametrize(
        ("anchor", "price"),
        [
            ([5.0, float("nan"), 7.0], [5.0, 6.0, 7.0]),
            ([5.0, 6.0, 7.0], [5.0, float("nan"), 7.0]),
            ([float("nan")], [float("nan")]),
        ],
    )
    def test_a_nan_in_either_raises(self, anchor, price):
        with pytest.raises(ValueError, match="a miss is NaN"):
            compare_to_price(anchor, price)


# ── as_findings: the stored value ───────────────────────────


def _plain_json(value) -> None:
    """Assert `value` holds only the types json writes, with no numpy type."""
    if isinstance(value, dict):
        assert all(type(key) is str for key in value)
        for item in value.values():
            _plain_json(item)
    elif isinstance(value, list):
        for item in value:
            _plain_json(item)
    else:
        assert type(value) in (int, float, str, type(None)), type(value)


#: A set whose only difference is float noise: 0.3 against 0.1 + 0.2, which
#: is 5.5e-17 more, so the anchor's mean gap, estimate and interval are a hair
#: under 0 and round to -0.0 unless they are normalised.
_NOISE = ([0.3, 5.0, 6.0], [0.1 + 0.2, 5.0, 6.0])


def _noisy_mixed() -> PriceComparison:
    """A comparison whose estimate, mean gap and interval are all float noise."""
    return PriceComparison(
        n_days=3,
        mean_anchor=5.0,
        mean_price=5.0,
        mean_diff=-1.85e-17,
        ci95=(-3.7e-17, 1e-17),
        hl_estimate=-1.85e-17,
        wilcoxon_p=0.02,
        tied_days=0,
        within_10_anchor=3,
        within_10_price=3,
        mcnemar_p=None,
        verdict="mixed",
    )


class TestFloatNoiseNeverShowsAsMinusZero:
    def test_the_stored_value_rounds_noise_to_0_0(self):
        got = compare_to_price(*_NOISE)
        assert got.mean_diff < 0
        assert got.hl_estimate < 0
        assert got.ci95[0] < 0

        stored = got.as_findings()

        for value in (stored["mean_diff"], stored["hl_estimate"], *stored["ci95"]):
            assert repr(value) == "0.0"
        assert "-0.0" not in json.dumps(stored)

    def test_a_value_that_rounds_to_zero_is_stored_0_0_and_the_others_keep_their_sign(
        self,
    ):
        shown = PriceComparison(n_days=2, mean_diff=-0.004, ci95=(-0.4, 0.004))

        stored = shown.as_findings()

        assert repr(stored["mean_diff"]) == "0.0"
        assert [repr(x) for x in stored["ci95"]] == ["-0.4", "0.0"]

    def test_the_printed_block_shows_plus_zero(self, capsys):
        got = compare_to_price(*_NOISE)
        assert got.mean_diff < 0

        pin_analysis._print_price_comparison("X", got)

        out = capsys.readouterr().out
        assert (
            "    Mean difference +0.00, 95% bootstrap interval +0.00 to +0.00\n" in out
        )
        assert "    Hodges-Lehmann difference +0.00\n" in out
        assert "-0.00" not in out

    def test_the_mixed_sentence_reads_noise_as_level_and_prints_plus_zero(self):
        sentence = pin_analysis._verdict_sentence(_noisy_mixed(), "X", "the price")

        assert sentence.startswith(
            "X was level with the price on the typical day "
            "(Hodges-Lehmann +0.00 pts), but its average gap, +0.00 pts "
            "(95% interval +0.00 to +0.00), does not back that up"
        )
        assert "-0.00" not in sentence

    @pytest.mark.parametrize(
        ("value", "digits", "shown"),
        [
            (-1e-17, 2, "+0.00"),
            (-1e-17, 1, "+0.0"),
            (-0.04, 1, "+0.0"),
            (-0.06, 1, "-0.1"),
            (2.5, 1, "+2.5"),
            (-2.5, 2, "-2.50"),
            # A numpy float rounds by scale-and-rint, so near a decimal tie it
            # would round 0.35 up to 0.4; Python's round, like the format it
            # replaced, takes the stored value (just under 0.35) to 0.3.
            (np.float64(0.35), 1, "+0.3"),
            (np.float64(-0.35), 1, "-0.3"),
        ],
    )
    def test_signed_rounds_to_the_digits_it_is_given(self, value, digits, shown):
        assert pin_analysis._signed(value, digits) == shown


class TestSection8NeverPrintsMinusZero:
    """Section 8's improvement line and the sweep's "vs Base" column are the
    always-0-DTE mean (pandas) less the strategy's (numpy). Today the two agree
    to the last bit, so the difference is never below 0. A faster mean in
    pandas' place (bottleneck sums in another order) could leave it one ulp
    below, and that must print +0.0, not -0.0. These tests move the baseline's
    mean by one ulp to stand in for it. Every day's gamma sits on one strike, so
    the sweep never switches and each of its rows is that difference."""

    SWEEP_ROW = re.compile(r"^ +\d+% +[\d.]+ +\d+% +\d+% +\d+% +([+-]\d+\.\d)", re.M)

    def _section_8(self, monkeypatch, capsys, toward: float) -> str:
        """Section 8 with the always-0-DTE mean one ulp toward `toward`."""
        real_mean = pd.Series.mean

        def mean(self, *args, **kw):
            value = real_mean(self, *args, **kw)
            if self.name == "dist_0dte" and self.dtype == float:
                return float(np.nextafter(value, toward))
            return value

        monkeypatch.setattr(pd.Series, "mean", mean)
        backtest_composite_strategy(
            _serve_modes(monkeypatch, _BEFORE_CLOSE_DAYS),
            price_comparison=_comparison("beats"),
        )
        return capsys.readouterr().out

    def test_a_loss_of_one_ulp_prints_plus_zero_in_the_improvement_and_the_sweep(
        self, monkeypatch, capsys
    ):
        out = self._section_8(monkeypatch, capsys, -np.inf)

        assert "  Improvement over baseline: +0.0 pts avg" in out.splitlines()
        assert self.SWEEP_ROW.findall(out) == ["+0.0"] * 9
        assert "-0.0" not in out

    def test_a_gain_of_one_ulp_prints_plus_zero_in_the_marginal_takeaway(
        self, monkeypatch, capsys
    ):
        out = self._section_8(monkeypatch, capsys, np.inf)

        assert "  Improvement over baseline: +0.0 pts avg" in out.splitlines()
        assert "Composite strategy is marginally better (+0.0 pts)." in out
        assert "-0.0" not in out


class TestAsFindings:
    def test_the_stored_value_of_the_beats_set(self):
        got = compare_to_price(*DAY_SETS["beats"]).as_findings()

        assert got == {
            "n_days": 48,
            "mean_diff": -2.5,
            "ci95": [-2.81, -2.19],
            "hl_estimate": -2.5,
            "wilcoxon_p": 1.227e-09,
            "tied_days": 0,
            "within_10_days": {"prox_centroid": 24, "snapshot_price": 0},
            "mcnemar_p": 1.192e-07,
            "verdict": "beats",
        }
        assert list(got) == [
            "n_days",
            "mean_diff",
            "ci95",
            "hl_estimate",
            "wilcoxon_p",
            "tied_days",
            "within_10_days",
            "mcnemar_p",
            "verdict",
        ]

    def test_differences_round_to_2_decimals_and_p_values_to_4_figures(self):
        got = compare_to_price(*DAY_SETS["worse"]).as_findings()

        assert got["mean_diff"] == 2.5
        assert got["ci95"] == [2.19, 2.81]
        assert got["wilcoxon_p"] == 1.227e-09
        # 0.00048828125 to 4 significant figures, not to 4 decimals (0.0005)
        assert got["mcnemar_p"] == 0.0004883

    def test_an_untested_set_stores_null_for_each_test_it_did_not_call(self):
        got = compare_to_price(*DAY_SETS["one_day"]).as_findings()

        assert got == {
            "n_days": 1,
            "mean_diff": -1.5,
            "ci95": [-1.5, -1.5],
            "hl_estimate": -1.5,
            "wilcoxon_p": None,
            "tied_days": 0,
            "within_10_days": {"prox_centroid": 1, "snapshot_price": 1},
            "mcnemar_p": None,
            "verdict": "untested",
        }

    def test_no_discordant_day_stores_mcnemar_p_as_null_with_the_verdict_kept(self):
        got = compare_to_price(*DAY_SETS["no_discordant"]).as_findings()

        assert got["mcnemar_p"] is None
        assert got["wilcoxon_p"] == 0.03125
        assert got["verdict"] == "beats"

    def test_an_empty_set_stores_n_days_0_untested_and_a_null_for_every_stat(self):
        got = compare_to_price([], []).as_findings()

        assert got == {
            "n_days": 0,
            "mean_diff": None,
            "ci95": None,
            "hl_estimate": None,
            "wilcoxon_p": None,
            "tied_days": None,
            "within_10_days": None,
            "mcnemar_p": None,
            "verdict": "untested",
        }

    @pytest.mark.parametrize("name", list(_EXPECTED))
    def test_the_stored_value_is_plain_json(self, name):
        got = compare_to_price(*DAY_SETS[name]).as_findings()

        _plain_json(got)
        json.dumps(got, allow_nan=False)


# ── Section 4 compares its Best with the snapshot price ─────


def _pin_vs_price_df(anchor_miss, price_miss) -> pd.DataFrame:
    """One 2:30 PM CT snapshot a day, all its gamma on 5800.

    Every gamma predictor then reads 5800, whatever the price, so day i, which
    settles anchor_miss[i] above 5800, is missed by anchor_miss[i] by each of
    them. Its snapshot price sits price_miss[i] above the settlement, so the
    price misses by price_miss[i]. The first of section 4's predictors, "Pos γ
    Peak (pin)", is "Best" on a tie.
    """
    settlements = [5800.0 + a for a in anchor_miss]
    df = _snapshot_df(settlements, call_gamma=(0.0, 0.0, 10.0, 0.0, 0.0))
    for i, miss in enumerate(price_miss):
        df.loc[df["date"] == _day(i), "price"] = settlements[i] + miss
    return df


_BEST = "Pos γ Peak (pin)"


def _after_best(out: str) -> str:
    """The text from the Best line to the winner counts' heading."""
    return _between(out, "  Best over the", "--- Which predictor").rstrip()


class TestSection4ComparesBestWithThePrice:
    def _section(self, name: str, capsys) -> str:
        analyze_all_predictors(_pin_vs_price_df(*DAY_SETS[name]))
        return capsys.readouterr().out

    def test_the_beats_block_after_the_best_line(self, capsys):
        out = self._section("beats", capsys)

        assert _after_best(out) == (
            f"  Best over the 48 shared days: {_BEST} (10.5 pts avg)\n"
            "\n"
            "  Against the snapshot price over the same 48 days "
            f"(difference = {_BEST} miss minus price miss, in pts):\n"
            f"    Avg miss: {_BEST} 10.5, snapshot price 13.0\n"
            "    Mean difference -2.50, 95% bootstrap interval -2.81 to -2.19\n"
            "    Hodges-Lehmann difference -2.50\n"
            "    Wilcoxon signed-rank p = 1.227e-09; "
            "days with no difference (dropped by the test): 0\n"
            f"    Within ±10 pts: {_BEST} on 24 days, snapshot price on 0 days\n"
            "    McNemar p = 1.192e-07 "
            "(exact, over the days where only one was within ±10 pts)"
        )

    def test_the_beats_takeaway_keeps_its_wording_and_adds_the_selection_caveat(
        self, capsys
    ):
        out = self._section("beats", capsys)

        assert out.endswith(
            f"\n  TAKEAWAY: {_BEST} is the best predictor by avg distance over "
            "the 48 days every row shares (10.5 pts).\n"
            f"            {_BEST} beats the snapshot price (10.5 vs 13.0 pts avg "
            "over 48 days, Wilcoxon p = 1.227e-09, verdict beats).\n"
            "            Use it as the primary BWB sweet-spot anchor.\n"
            f"            {_BEST} was picked as the lowest of 7 averages over "
            "these same days, so its p overstates the evidence.\n"
        )

    def test_the_worse_block_and_takeaway(self, capsys):
        out = self._section("worse", capsys)

        block = _after_best(out)
        assert f"    Avg miss: {_BEST} 9.5, snapshot price 7.0\n" in block
        assert (
            "    Mean difference +2.50, 95% bootstrap interval +2.19 to +2.81\n"
            in block
        )
        within = f"    Within ±10 pts: {_BEST} on 36 days, snapshot price on 48 days\n"
        assert within in block
        assert block.endswith(
            "    McNemar p = 0.0004883 "
            "(exact, over the days where only one was within ±10 pts)"
        )
        assert out.endswith(
            f"\n  TAKEAWAY: {_BEST} is the best predictor by avg distance over "
            "the 48 days every row shares (9.5 pts).\n"
            f"            {_BEST} misses by more than the snapshot price (9.5 vs "
            "7.0 pts avg over 48 days, Wilcoxon p = 1.227e-09, verdict worse).\n"
            "            Centering on the snapshot price alone does better here.\n"
        )

    def test_the_no_better_takeaway(self, capsys):
        out = self._section("no_better", capsys)

        assert out.endswith(
            f"\n  TAKEAWAY: {_BEST} is the best predictor by avg distance over "
            "the 30 days every row shares (10.0 pts).\n"
            f"            {_BEST} did no better than the snapshot price (10.0 vs "
            "10.0 pts avg over 30 days, Wilcoxon p = 1, verdict no_better).\n"
            "            Centering on the snapshot price alone does as well here.\n"
        )

    def test_the_mixed_takeaway_says_typically_closer_and_why_that_is_not_enough(
        self, capsys
    ):
        out = self._section("mixed", capsys)

        assert out.endswith(
            f"\n  TAKEAWAY: {_BEST} is the best predictor by avg distance over "
            "the 100 days every row shares (7.0 pts).\n"
            f"            {_BEST} was typically closer than the snapshot price "
            "(Hodges-Lehmann -1.00 pts), but its average gap, +1.10 pts "
            "(95% interval -0.16 to +2.36), does not back that up "
            "(7.0 vs 5.9 pts avg over 100 days, Wilcoxon p = 2.516e-09, "
            "verdict mixed).\n"
        )
        assert "most days" not in out

    def test_the_mirror_says_typically_farther(self, capsys):
        out = self._section("mixed_mirror", capsys)

        assert (
            f"{_BEST} was typically farther than the snapshot price "
            "(Hodges-Lehmann +1.00 pts), but its average gap, -1.10 pts"
        ) in out
        assert "most days" not in out

    def test_an_estimate_of_zero_is_level_on_the_typical_day(self, capsys):
        out = self._section("ties_heavy", capsys)

        assert (
            f"{_BEST} was level with the snapshot price on the typical day "
            "(Hodges-Lehmann +0.00 pts), but its average gap, -0.12 pts"
        ) in out
        assert "most days" not in out
        assert "days with no difference (dropped by the test): 60" in out

    def test_a_lean_from_the_estimate_does_not_claim_a_count_of_days(self, capsys):
        """The anchor is 1 pt farther on 60 of 100 days and 1.5 pts closer on 40:
        the estimate says closer for the typical day, the mean gap is 0, and the
        takeaway must not say it was closer on most days."""
        out = self._section("typical_day_closer", capsys)

        assert out.endswith(
            f"            {_BEST} was typically closer than the snapshot price "
            "(Hodges-Lehmann -0.25 pts), but its average gap, +0.00 pts "
            "(95% interval -0.25 to +0.23), does not back that up "
            "(5.0 vs 5.0 pts avg over 100 days, Wilcoxon p = 0.01327, "
            "verdict mixed).\n"
        )
        assert "most days" not in out

    def test_a_day_with_no_difference_is_counted_in_the_block(self, capsys):
        out = self._section("ties", capsys)

        assert "(dropped by the test): 3\n" in out

    def test_one_shared_day_is_too_few_and_neither_test_runs(self, capsys):
        out = self._section("one_day", capsys)

        assert _after_best(out) == (
            f"  Best over the 1 shared days: {_BEST} (8.0 pts avg)\n"
            "\n"
            "  Against the snapshot price over the same 1 day "
            f"(difference = {_BEST} miss minus price miss, in pts):\n"
            f"    Avg miss: {_BEST} 8.0, snapshot price 9.5\n"
            "    Mean difference -1.50, 95% bootstrap interval -1.50 to -1.50\n"
            "    Hodges-Lehmann difference -1.50\n"
            "    Wilcoxon signed-rank: not run (fewer than 2 days)\n"
            f"    Within ±10 pts: {_BEST} on 1 day, snapshot price on 1 day\n"
            "    McNemar: not run"
        )
        assert out.endswith(
            f"\n  TAKEAWAY: {_BEST} is the best predictor by avg distance over "
            "the 1 days every row shares (8.0 pts).\n"
            f"            {_BEST} could not be compared with the snapshot price: "
            "1 day is too few (8.0 vs 9.5 pts avg over 1 day, "
            "Wilcoxon p not tested, verdict untested).\n"
        )

    def test_a_set_with_no_difference_on_any_day_does_not_differ(self, capsys):
        out = self._section("all_zero", capsys)

        block = _after_best(out)
        assert "    Wilcoxon signed-rank: not run (no day differs)\n" in block
        assert block.endswith("    McNemar: not run")
        assert out.endswith(
            f"            {_BEST} could not be compared with the snapshot price: "
            "the two miss by the same distance on every one of the 4 days "
            "(14.8 vs 14.8 pts avg over 4 days, Wilcoxon p not tested, "
            "verdict untested).\n"
        )

    def test_no_discordant_day_is_printed_and_the_verdict_stands(self, capsys):
        out = self._section("no_discordant", capsys)

        assert _after_best(out).endswith(
            "    McNemar: no discordant days "
            "(the two were within ±10 pts on exactly the same days)"
        )
        assert "verdict beats)" in out

    def test_with_no_shared_day_there_is_no_comparison(self, capsys, monkeypatch):
        """The days with a cache file have no price, the days with a price no
        file: the Best line and takeaway are as they were, and nothing compares."""
        _serve_cache(monkeypatch, {0: _split_chain(), 1: _split_chain()})
        df = _snapshot_df(TestSection4SpxwPredictors.SETTLEMENTS)
        df.loc[df["date"].isin([_day(0), _day(1)]), "price"] = float("nan")

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        assert "Against the snapshot price" not in out
        assert "verdict" not in out

    def test_with_no_price_at_any_snapshot_the_best_cannot_be_compared(self, capsys):
        """The baseline row is left out like any row with no data, so no day has
        a price to set the Best against."""
        df = _snapshot_df([5801.0] * 4, price=float("nan"))

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        assert "Against the snapshot price" not in out
        assert out.endswith(
            "could not be compared with the snapshot price: "
            "there is no day with both readings (verdict untested).\n"
        )

    def test_the_comparison_runs_over_the_shared_days_only(self, capsys, monkeypatch):
        """Days 3 and 4 have no cache file: the OI rows' shared days are 0 to
        2, so the comparison is on those three, not on the 5 days of the
        baseline's own row."""
        _serve_cache(monkeypatch, {i: _split_chain() for i in range(3)})
        df = _snapshot_df(TestSection4SpxwPredictors.SETTLEMENTS)

        analyze_all_predictors(df)

        out = capsys.readouterr().out
        assert "  Against the snapshot price over the same 3 days" in out
        assert "over the same 5 days" not in out


# ── compute_pin_findings: what main stores, before section 1 ──


class TestComputePinFindings:
    def test_the_baseline_and_the_comparison_of_the_beats_set(self, capsys):
        df = _pin_vs_price_df(*DAY_SETS["beats"])

        accuracy, baseline, comparison = compute_pin_findings(df)

        assert baseline == {
            "avg_distance": 13.0,
            "median_distance": 13.0,
            "within_10": 0.0,
            "within_20": 1.0,
            "n_days": 48,
        }
        assert accuracy["prox_centroid"]["n_days"] == 48
        assert accuracy["prox_centroid"]["avg_distance"] == 10.5
        assert comparison.as_findings() == {
            "n_days": 48,
            "mean_diff": -2.5,
            "ci95": [-2.81, -2.19],
            "hl_estimate": -2.5,
            "wilcoxon_p": 1.227e-09,
            "tied_days": 0,
            "within_10_days": {"prox_centroid": 24, "snapshot_price": 0},
            "mcnemar_p": 1.192e-07,
            "verdict": "beats",
        }
        assert capsys.readouterr().out == ""  # no gap to report

    def test_it_is_the_prox_centroid_that_is_set_against_the_price(self):
        """In this table the price sits at 5900, far from the all-gamma centroid
        and the peak, and the prox centroid lands beside it."""
        df = _centroid_vs_peak_df()
        strikes = np.array([5700.0, 5750.0, 5800.0, 5850.0, 5900.0])
        weights = (
            np.array([60.0, 10.0, 10.0, 10.0, 10.0])
            / np.maximum(np.abs(strikes - 5900.0), 1.0) ** 2
        )
        prox = (strikes * weights).sum() / weights.sum()
        settlements = np.array([5755.0, 5765.0, 5790.0, 5748.0, 5800.0])

        _accuracy, _baseline, comparison = compute_pin_findings(df)

        assert comparison.n_days == 5
        assert comparison.mean_anchor == pytest.approx(
            np.abs(settlements - prox).mean()
        )
        assert comparison.mean_price == pytest.approx(np.abs(settlements - 5900).mean())
        assert comparison.mean_anchor != pytest.approx(22.4, abs=1)  # all-gamma

    def test_a_day_with_no_snapshot_price_is_left_out_of_both_keys(self, capsys):
        df = _pin_vs_price_df(*DAY_SETS["beats"])
        df.loc[df["date"] == _day(2), "price"] = float("nan")

        accuracy, baseline, comparison = compute_pin_findings(df)

        assert accuracy["prox_centroid"]["n_days"] == 48
        assert baseline["n_days"] == 47
        assert comparison.n_days == 47
        kept = [p for i, p in enumerate(DAY_SETS["beats"][1]) if i != 2]
        assert comparison.mean_price == pytest.approx(sum(kept) / 47)

    def test_the_gap_line_names_the_days_left_out(self, capsys):
        df = _pin_vs_price_df(*DAY_SETS["beats"])
        df.loc[df["date"].isin([_day(2), _day(5)]), "price"] = float("nan")

        compute_pin_findings(df)

        assert capsys.readouterr().out == (
            "  2 of 48 days with a 2:30 PM CT gamma profile have no snapshot "
            "price: left out of snapshot_price_baseline and "
            "prox_centroid_vs_snapshot_price\n"
        )

    def test_no_gap_line_when_every_day_has_a_price(self, capsys):
        compute_pin_findings(_pin_vs_price_df(*DAY_SETS["mixed"]))

        assert "no snapshot price" not in capsys.readouterr().out

    def test_a_day_with_no_gamma_profile_is_not_a_no_price_day(self, capsys):
        df = _pin_vs_price_df(*DAY_SETS["beats"])
        df.loc[df["date"] == _day(0), "call_gamma_oi"] = 0.0

        accuracy, baseline, comparison = compute_pin_findings(df)

        assert accuracy["prox_centroid"]["n_days"] == 47
        assert baseline["n_days"] == comparison.n_days == 47
        assert "no snapshot price" not in capsys.readouterr().out

    def test_a_day_with_only_a_2_pm_snapshot_is_in_neither_key(self):
        """The stored set is the 2:30 PM CT snapshot alone, as the stored
        accuracy always was; section 4 falls back to 2:00 PM CT."""
        anchor, price = DAY_SETS["beats"]
        times = ["14:30"] * 47 + ["14:00"]
        settlements = [5800.0 + a for a in anchor]
        df = _snapshot_df(
            settlements, call_gamma=(0.0, 0.0, 10.0, 0.0, 0.0), times=times
        )
        for i, miss in enumerate(price):
            df.loc[df["date"] == _day(i), "price"] = settlements[i] + miss

        accuracy, baseline, comparison = compute_pin_findings(df)

        assert accuracy["prox_centroid"]["n_days"] == 47
        assert baseline["n_days"] == comparison.n_days == 47

    def test_with_no_day_there_is_no_baseline_and_an_untested_comparison(self, capsys):
        df = _snapshot_df([5801.0] * 4, times=["14:00"] * 4)

        accuracy, baseline, comparison = compute_pin_findings(df)

        assert accuracy == {}
        assert baseline is None
        assert comparison.n_days == 0
        assert comparison.verdict == "untested"
        assert capsys.readouterr().out == ""

    def test_with_no_price_on_any_day_the_baseline_is_none_and_the_gap_is_all(
        self, capsys
    ):
        df = _snapshot_df([5801.0] * 4, price=float("nan"))

        accuracy, baseline, comparison = compute_pin_findings(df)

        assert accuracy["prox_centroid"]["n_days"] == 4
        assert baseline is None
        assert comparison.n_days == 0
        assert comparison.verdict == "untested"
        assert "4 of 4 days" in capsys.readouterr().out

    def test_the_stored_accuracy_is_what_main_stored_before(self):
        """pin_accuracy_by_method keeps its keys, rounding and days."""
        df = _pin_vs_price_df(*DAY_SETS["mixed"])

        accuracy, _baseline, _comparison = compute_pin_findings(df)

        assert accuracy["prox_centroid"] == {
            "avg_distance": 7.0,
            "median_distance": 5.0,
            "within_10": 0.9,
            "within_20": 0.9,
            "n_days": 100,
        }


class TestMainStoresAndOrdersTheComparison:
    SETTLEMENTS = ["5800", "5812", "5790.5", "5801", "5795"]

    def _run(self, tmp_path, days) -> dict:
        db = FakeStrikeDb(days)
        return run_main(
            pin_analysis, db, plot=False, plot_dir=tmp_path, oi_cache=lambda day: None
        )

    def test_both_keys_follow_the_accuracy_in_the_saved_findings(self, tmp_path):
        days = [_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)]

        result = self._run(tmp_path, days)

        ((_name, data),) = result["findings"]
        assert list(data) == [
            "pin_accuracy_by_method",
            "snapshot_price_baseline",
            "prox_centroid_vs_snapshot_price",
            "asymmetry_correlation",
            "n_days",
        ]
        stored_days = data["pin_accuracy_by_method"]["prox_centroid"]["n_days"]
        assert data["snapshot_price_baseline"]["n_days"] == stored_days
        assert data["prox_centroid_vs_snapshot_price"]["n_days"] == stored_days
        assert data["n_days"] == len(days)

    def test_with_no_2_30_pm_snapshot_both_keys_are_there_and_empty(self, tmp_path):
        days = [
            _day_at(i, s, snapshot="19:00:00") for i, s in enumerate(self.SETTLEMENTS)
        ]

        result = self._run(tmp_path, days)

        ((_name, data),) = result["findings"]
        assert data["pin_accuracy_by_method"] == {}
        assert data["snapshot_price_baseline"] is None
        assert data["prox_centroid_vs_snapshot_price"] == {
            "n_days": 0,
            "mean_diff": None,
            "ci95": None,
            "hl_estimate": None,
            "wilcoxon_p": None,
            "tied_days": None,
            "within_10_days": None,
            "mcnemar_p": None,
            "verdict": "untested",
        }

    def test_the_findings_are_computed_before_section_1_and_handed_on(
        self, tmp_path, monkeypatch
    ):
        """D7d: the verdict comes first, and key_findings, section 7 and
        section 8 each get the very comparison that is saved."""
        order: list[str] = []
        handed: dict[str, object] = {}

        real_compute = pin_analysis.compute_pin_findings

        def compute(df):
            order.append("compute_pin_findings")
            result = real_compute(df)
            handed["stored"] = result[2]
            return result

        def spy_on(name: str) -> None:
            real = getattr(pin_analysis, name)

            def spy(*args, **kwargs):
                order.append(name)
                handed[name] = kwargs.get("price_comparison")
                return real(*args, **kwargs)

            monkeypatch.setattr(pin_analysis, name, spy)

        monkeypatch.setattr(pin_analysis, "compute_pin_findings", compute)
        for name in (
            "analyze_settlement_gravity",
            "key_findings",
            "analyze_dte_regime",
            "backtest_composite_strategy",
        ):
            spy_on(name)
        days = [_day_at(i, s) for i, s in enumerate(self.SETTLEMENTS)]

        result = self._run(tmp_path, days)

        assert order[:2] == ["compute_pin_findings", "analyze_settlement_gravity"]
        stored = handed["stored"]
        for name in (
            "key_findings",
            "analyze_dte_regime",
            "backtest_composite_strategy",
        ):
            assert handed[name] is stored, name
        ((_name, data),) = result["findings"]
        assert data["prox_centroid_vs_snapshot_price"] == stored.as_findings()


# ── D7d: the other anchor lines follow the verdict ──────────

#: What the key findings and sections 7 and 8 say of the 0 DTE prox-centroid
#: under each verdict but `beats`, for the comparison of that verdict's set.
_PROX_FINDING = {
    "worse": (
        "The 0 DTE prox-centroid misses by more than the 2:30 PM CT price "
        "(9.5 vs 7.0 pts avg over 48 days, Wilcoxon p = 1.227e-09, "
        "verdict worse)"
    ),
    "no_better": (
        "The 0 DTE prox-centroid did no better than the 2:30 PM CT price "
        "(10.0 vs 10.0 pts avg over 30 days, Wilcoxon p = 1, verdict no_better)"
    ),
    "mixed": (
        "The 0 DTE prox-centroid was typically closer than the 2:30 PM CT price "
        "(Hodges-Lehmann -1.00 pts), but its average gap, +1.10 pts "
        "(95% interval -0.16 to +2.36), does not back that up (7.0 vs 5.9 pts "
        "avg over 100 days, Wilcoxon p = 2.516e-09, verdict mixed)"
    ),
    "untested": (
        "The 0 DTE prox-centroid could not be compared with the 2:30 PM CT "
        "price: the two miss by the same distance on every one of the 4 days "
        "(14.8 vs 14.8 pts avg over 4 days, Wilcoxon p not tested, "
        "verdict untested)"
    ),
}
_NOT_BEATS = list(_PROX_FINDING)

#: The days of section 7 on which 0 DTE wins 8 of 10: no rule beats always
#: using it, though one ties it.
_ZERO_DTE_WINS = {
    f"2026-03-{day:02d}": (
        5800.0,
        [("14:30", 5800.0 if day > 3 else 5810.0)],
        [("14:30", 5810.0 if day > 3 else 5800.0)],
    )
    for day in range(2, 12)
}

_CV_RESULTS = pd.DataFrame(
    {
        "winner": ["0dte", "1dte"] * 6,
        "conc_0dte": np.linspace(0.3, 0.9, 12),
        "mag_ratio": np.linspace(1.0, 2.0, 12),
    }
)


class TestKeyFindingsFollowTheVerdict:
    def _key_findings(self, verdict: str, capsys) -> str:
        df = _make_strike_df(n_days=5, n_strikes=5)
        key_findings(df, price_comparison=_comparison(verdict))
        return capsys.readouterr().out

    def test_under_beats_the_instruction_and_its_formula_print(self, capsys):
        out = self._key_findings("beats", capsys)

        assert out.endswith(
            "  Compute the proximity-weighted gamma centroid at 2:30 PM CT:\n"
            "    weight = |gamma| / distance_from_price²\n"
            "    centroid = sum(strike * weight) / sum(weight)\n"
        )
        assert "verdict" not in out

    @pytest.mark.parametrize("verdict", _NOT_BEATS)
    def test_otherwise_a_sentence_replaces_the_instruction(self, verdict, capsys):
        out = self._key_findings(verdict, capsys)

        assert "Compute the proximity-weighted" not in out
        assert "weight = |gamma|" not in out
        assert "centroid = sum(strike" not in out
        assert out.endswith(f"\n  {_PROX_FINDING[verdict]}.\n")

    @pytest.mark.parametrize("verdict", ["beats", *_NOT_BEATS])
    def test_the_best_anchor_line_stays_under_every_verdict(self, verdict, capsys):
        out = self._key_findings(verdict, capsys)

        assert re.search(r"^  Best BWB anchor: \S.* \(\d+\.\d pts avg\)$", out, re.M)
        assert "  RECOMMENDATION:\n  Best BWB anchor:" in out

    def test_with_no_data_there_is_no_recommendation_to_change(self, capsys):
        key_findings(
            _snapshot_df([5801.0] * 2, times=["09:00"] * 2),
            price_comparison=_comparison("no_better"),
        )

        out = capsys.readouterr().out
        assert "Insufficient data" in out
        assert "verdict" not in out


class TestSections7And8FollowTheVerdict:
    """Each "Stick with 0 DTE prox-centroid" line keeps its wording under
    `beats`, and otherwise states the finding after the line's own comparison."""

    #: (what runs it, the line before, the line it ends with under `beats`)
    CASES = {
        "section 7, no rule found": (
            "No decision rule found that beats baseline.",
            "Stick with 0 DTE prox-centroid for now.",
        ),
        "section 7, no rule beats 0 DTE": (
            "No simple rule beats always using 0 DTE.",
            "Stick with 0 DTE prox-centroid as the primary BWB anchor.",
        ),
        "section 7, the CV tree": (
            "CV tree does not beat baseline out-of-sample.",
            "Stick with 0 DTE prox-centroid.",
        ),
        "section 8": (
            "Composite strategy does not beat always-0-DTE.",
            "Stick with 0 DTE prox-centroid as primary anchor.",
        ),
    }

    def _run(self, case: str, comparison, monkeypatch, capsys) -> str:
        if case == "section 7, no rule found":
            analyze_dte_regime(
                _serve_modes(monkeypatch, _BEFORE_CLOSE_DAYS),
                price_comparison=comparison,
            )
        elif case == "section 7, no rule beats 0 DTE":
            analyze_dte_regime(
                _serve_modes(monkeypatch, _ZERO_DTE_WINS), price_comparison=comparison
            )
        elif case == "section 7, the CV tree":
            pin_analysis._sklearn_regime_model(
                _CV_RESULTS, 1.0, price_comparison=comparison
            )
        else:
            backtest_composite_strategy(
                _serve_modes(monkeypatch, _BEFORE_CLOSE_DAYS),
                price_comparison=comparison,
            )
        return capsys.readouterr().out

    @pytest.mark.parametrize("case", list(CASES))
    def test_beats_keeps_the_wording_it_always_had(self, case, monkeypatch, capsys):
        first, stick = self.CASES[case]

        out = self._run(case, _comparison("beats"), monkeypatch, capsys)

        assert f"\n  TAKEAWAY: {first}\n            {stick}\n" in out

    @pytest.mark.parametrize("verdict", _NOT_BEATS)
    @pytest.mark.parametrize("case", list(CASES))
    def test_otherwise_the_finding_follows_the_lines_own_comparison(
        self, case, verdict, monkeypatch, capsys
    ):
        first, stick = self.CASES[case]

        out = self._run(case, _comparison(verdict), monkeypatch, capsys)

        assert f"\n  TAKEAWAY: {first}\n            {_PROX_FINDING[verdict]}.\n" in out
        assert "Stick with" not in out


# ── Section 8 and Plot 3 run one rule: a fixed threshold ─────
#
# Section 8's strategy detail, summary, tiers and takeaway, and Plot 3's
# composite bar, send a day to 1 DTE when its 0 DTE gamma concentration is below
# COMPOSITE_CONC_THRESHOLD. The sweep's best row is picked on the days it is
# scored on, so it names no rule. Each figure below was worked out by hand.

#: The strikes that hold one unit of gamma each in a snapshot whose top-3 share
#: is below 100%: ten above 5800 and ten below, 1000 to 1450 pts from it.
_FAR_STRIKES = tuple(
    5800.0 + sign * (1000 + 50 * i) for sign in (1, -1) for i in range(10)
)


def _rule_snapshot(
    day: str, peak: float, settlement: float, conc: float = 1.0, price: float = 5800.0
) -> list[dict]:
    """One 2:30 PM CT snapshot on `day` whose top-3 gamma share is `conc`.

    At 1.0 all the gamma is on `peak`, so its prox centroid is `peak`. Below it,
    `peak` holds the gamma g that makes the top three strikes (it and two of the
    far strikes) hold g + 2 of the g + 20 in all, (g + 2) / (g + 20) = conc, and
    each of _FAR_STRIKES holds 1. A far strike weighs 1 / d² with d at least
    1000, so the far strikes move the prox centroid under 0.07 pt toward 5800,
    most at low concentration and a 30 pt miss (0.066 pt at 0.30 and 30 pts).
    """
    far = conc < 1.0
    peak_gamma = (20 * conc - 2) / (1 - conc) if far else 50.0
    strikes = (peak, *_FAR_STRIKES) if far else (peak,)
    return [
        {
            "date": pd.Timestamp(day),
            "timestamp": _ct(day, "14:30"),
            "strike": strike,
            "price": price,
            "call_gamma_oi": peak_gamma if strike == peak else 1.0,
            "put_gamma_oi": 0.0,
            "call_charm_oi": 0.0,
            "put_charm_oi": 0.0,
            "settlement": settlement,
            "day_open": settlement,
        }
        for strike in strikes
    ]


def _serve_rule_days(monkeypatch, days: list[tuple]) -> StrikeDataByMode:
    """Serve one day for each tuple of `days`, in both modes at 2:30 PM CT.

    The days run from 2026-03-02 and every one settles at 5800. A tuple is the
    0 DTE concentration, the 0 DTE peak, the 1 DTE peak (all 1 DTE gamma is on
    it) and, if it is not 5800, the 0 DTE snapshot's price.
    """
    dates = [f"{d:%Y-%m-%d}" for d in pd.bdate_range("2026-03-02", periods=len(days))]
    rows: dict[str, list[dict]] = {"0dte": [], "1dte": []}
    for date, (conc, peak_0, peak_1, *price) in zip(dates, days, strict=True):
        rows["0dte"] += _rule_snapshot(date, peak_0, 5800.0, conc, *price)
        rows["1dte"] += _rule_snapshot(date, peak_1, 5800.0)
    return _serve_rows(monkeypatch, rows)


def _by_miss(days: list[tuple[float, float, float]]) -> list[tuple]:
    """Days given as (0 DTE concentration, 0 DTE miss, 1 DTE miss) in pts, as
    _serve_rule_days takes them: each peak sits its miss above the settlement,
    so each prox centroid misses the settlement by that much, to within 0.07 pt
    (the far strikes' pull, see _rule_snapshot)."""
    return [(conc, 5800.0 + miss_0, 5800.0 + miss_1) for conc, miss_0, miss_1 in days]


def _section_8(monkeypatch, capsys, days: list[tuple]) -> str:
    backtest_composite_strategy(
        _serve_rule_days(monkeypatch, days), price_comparison=_comparison("beats")
    )
    return capsys.readouterr().out


#: A row of section 8's sweep: threshold, average, ±10, ±20, switch %, vs base, mark.
_SWEEP = re.compile(
    r"^ +(\d+)% +([\d.]+) +(\d+)% +(\d+)% +(\d+)% +[+-][\d.]+( ◀)?$", re.M
)
#: The composite row of section 8's summary: average, ±10 and ±20.
_COMPOSITE_ROW = re.compile(
    r"^  Composite \(conc-gated\) +([\d.]+) +(\d+)% +(\d+)%$", re.M
)

# (0 DTE concentration, 0 DTE miss, 1 DTE miss), ten days each. A miss is kept off
# the 10 and 20 pt edges of the hit rates, which the far strikes could tip.

#: Always 0 DTE averages 16.0 pts. At 0.40 days 1 and 2 go to 1 DTE (26 and 3
#: instead of 22 and 6): 161 / 10 = 16.1. The sweep's lowest row is 0.65, which
#: also sends the three days at 62% (46 + 58 = 104, 10.4), and nothing above it
#: sends another. Always 1 DTE averages 10.5.
_SWEEP_BEST_IS_65 = _by_miss(
    [
        (0.30, 22, 26),
        (0.30, 6, 3),
        (0.62, 30, 6),
        (0.62, 30, 6),
        (0.62, 14, 5),
        (0.90, 8, 9),
        (0.90, 12, 15),
        (0.90, 4, 2),
        (0.90, 16, 14),
        (0.90, 18, 19),
    ]
)
#: 1 DTE is never closer on a day that goes to it, so no row beats always 0 DTE
#: (12.4 pts). At 0.40 days 1 and 2 go to 1 DTE (12 and 27 instead of 6 and 22):
#: 135 / 10 = 13.5.
_NO_ROW_BEATS_0DTE = _by_miss(
    [
        (0.30, 6, 12),
        (0.35, 22, 27),
        (0.50, 8, 9),
        (0.62, 15, 18),
        (0.70, 4, 7),
        (0.78, 12, 13),
        (0.90, 18, 5),
        (0.90, 9, 3),
        (0.90, 16, 17),
        (0.90, 14, 15),
    ]
)
#: Always 0 DTE averages 17.6. At 0.40 days 1 to 3 go to 1 DTE: 116 / 10 = 11.6,
#: 6.0 better. The lowest sweep row is 0.65: 69 / 10 = 6.9.
_GAIN_OVER_HALF_A_POINT = _by_miss(
    [
        (0.30, 30, 6),
        (0.30, 26, 8),
        (0.30, 22, 4),
        (0.62, 28, 2),
        (0.62, 24, 3),
        (0.90, 8, 9),
        (0.90, 12, 15),
        (0.90, 4, 2),
        (0.90, 16, 14),
        (0.90, 6, 7),
    ]
)
#: Always 0 DTE averages 15.1. At 0.40 days 1 and 2 go to 1 DTE (19 and 11
#: instead of 25 and 8): 148 / 10 = 14.8, 0.3 better. The lowest sweep row is
#: 0.65: 110 / 10 = 11.0.
_SMALL_GAIN = _by_miss(
    [
        (0.30, 25, 19),
        (0.30, 8, 11),
        (0.62, 30, 12),
        (0.62, 28, 8),
        (0.90, 8, 9),
        (0.90, 12, 15),
        (0.90, 4, 2),
        (0.90, 16, 14),
        (0.90, 6, 7),
        (0.90, 14, 17),
    ]
)


class TestSection8RunsTheFixedThreshold:
    def test_the_constant_is_40_percent(self):
        assert pin_analysis.COMPOSITE_CONC_THRESHOLD == 0.40

    def test_the_detail_the_summary_and_the_tiers_run_at_it_not_at_the_sweeps_best(
        self, monkeypatch, capsys
    ):
        out = _section_8(monkeypatch, capsys, _SWEEP_BEST_IS_65)
        lines = out.splitlines()

        # The sweep still finds 0.65 its lowest row, and says it picked it in-sample
        sweep = {int(t): (avg, bool(mark)) for t, avg, *_, mark in _SWEEP.findall(out)}
        assert sweep[40] == ("16.1", False)
        assert sweep[65] == ("10.4", True)
        assert {t for t, (_, mark) in sweep.items() if mark} == {65}
        assert (
            "  Lowest in-sample average: 65% (avg 10.4 pts), picked on these same days"
            in lines
        )
        # The detail, summary and tiers run at 0.40: two days go to 1 DTE
        assert "  --- Strategy detail (fixed threshold = 40%) ---" in lines
        assert "threshold = 65%" not in out
        regimes = [ln.split()[3] for ln in lines if _DAY_ROW.match(ln)]
        assert regimes == ["1DTE", "1DTE"] + ["0DTE"] * 8
        assert _COMPOSITE_ROW.search(out).groups() == ("16.1", "30", "70")
        assert "  Improvement over baseline: -0.1 pts avg" in lines
        assert "  Beat baseline on 1/10 days (10%)" in lines
        # The two days at 62% stay on 0 DTE (30 pts each), as the LOW tier shows
        assert re.search(r"^ +LOW +n=2 +avg 30\.0 pts, 0% within ±10$", out, re.M)

    def test_the_sweep_header_says_its_rows_are_in_sample(self, monkeypatch, capsys):
        out = _section_8(monkeypatch, capsys, _SWEEP_BEST_IS_65)

        assert (
            "  Strategy: if 0 DTE conc < threshold, use 1 DTE; else 0 DTE "
            "(in-sample: scored on the same days)\n"
        ) in out

    def test_with_no_row_beating_always_0_dte_the_composite_still_runs_at_it(
        self, monkeypatch, capsys
    ):
        out = _section_8(monkeypatch, capsys, _NO_ROW_BEATS_0DTE)
        lines = out.splitlines()

        assert "  No threshold beat always 0 DTE on these days." in lines
        assert "Best threshold" not in out
        assert "Lowest in-sample average" not in out
        assert "◀" not in out
        assert "  --- Strategy detail (fixed threshold = 40%) ---" in lines
        # Not always 0 DTE's 12.4 / 40% / 90%: days 1 and 2 go to 1 DTE
        assert _COMPOSITE_ROW.search(out).groups() == ("13.5", "30", "90")
        assert "  Improvement over baseline: -1.1 pts avg" in lines

    def test_a_takeaway_that_names_a_gain_of_over_half_a_point_names_the_constant(
        self, monkeypatch, capsys
    ):
        out = _section_8(monkeypatch, capsys, _GAIN_OVER_HALF_A_POINT)

        assert (
            "  Lowest in-sample average: 65% (avg 6.9 pts), picked on these same days"
            in out.splitlines()
        )
        assert "Composite strategy beats always-0-DTE by 6.0 pts." in out
        assert (
            "Rule: if 0 DTE concentration < 40%, switch to 1 DTE prox-centroid." in out
        )
        assert "< 65%" not in out

    def test_a_takeaway_that_names_a_small_gain_names_the_constant(
        self, monkeypatch, capsys
    ):
        out = _section_8(monkeypatch, capsys, _SMALL_GAIN)

        assert (
            "  Lowest in-sample average: 65% (avg 11.0 pts), picked on these same days"
            in out.splitlines()
        )
        assert "  Improvement over baseline: +0.3 pts avg" in out.splitlines()
        assert "Composite strategy is marginally better (+0.3 pts)." in out
        assert "Tentative rule: switch to 1 DTE when 0 DTE conc < 40%." in out
        assert "< 65%" not in out


class TestSection8CountsTheDaysItSwitched:
    SWITCH_LINE = re.compile(r"^  Composite switched to 1 DTE on .*$", re.M)

    def test_the_line_follows_the_summary_table_and_comes_before_the_improvement(
        self, monkeypatch, capsys
    ):
        lines = _section_8(monkeypatch, capsys, _SWEEP_BEST_IS_65).splitlines()

        at = next(i for i, ln in enumerate(lines) if ln.startswith("  Composite ("))
        assert lines[at + 1 : at + 5] == [
            "",
            "  Composite switched to 1 DTE on 2 of 10 days (20%).",
            "  Improvement over baseline: -0.1 pts avg",
            "  Beat baseline on 1/10 days (10%)",
        ]

    def test_with_no_day_below_the_threshold_it_counts_none(self, monkeypatch, capsys):
        # Every day's gamma sits on one strike: concentration 100%
        backtest_composite_strategy(
            _serve_modes(monkeypatch, _BEFORE_CLOSE_DAYS),
            price_comparison=_comparison("beats"),
        )

        assert (
            "  Composite switched to 1 DTE on 0 of 6 days (0%)."
            in capsys.readouterr().out.splitlines()
        )

    def test_with_every_day_below_the_threshold_it_counts_all(
        self, monkeypatch, capsys
    ):
        days = _by_miss([(0.30, 6, 3)] * 5)

        out = _section_8(monkeypatch, capsys, days)

        assert "  Composite switched to 1 DTE on 5 of 5 days (100%)." in out

    def test_a_day_at_exactly_the_threshold_stays_on_0_dte(self, monkeypatch, capsys):
        days = _by_miss([(0.39, 6, 3), (0.40, 6, 3), (0.41, 6, 3)] + [(0.30, 6, 3)] * 2)
        # The second day's share is 0.40 to the last bit: (10 + 1 + 1) / (10 + 20)
        exactly_at = pd.DataFrame(_rule_snapshot("2026-03-02", 5806.0, 5800.0, 0.40))
        assert pin_analysis.gamma_concentration(exactly_at) == 0.40

        out = _section_8(monkeypatch, capsys, days)

        assert "  Composite switched to 1 DTE on 3 of 5 days (60%)." in out
        assert [ln.split()[3] for ln in out.splitlines() if _DAY_ROW.match(ln)] == [
            "1DTE",
            "0DTE",
            "0DTE",
            "1DTE",
            "1DTE",
        ]


class TestPlot3ShowsTheSameRule:
    @staticmethod
    def _inside_labels(drawn) -> list[str]:
        return [a[2] for a, _ in drawn["text"] if a[2].startswith("+/-10")]

    def test_the_composite_label_has_a_third_line_and_the_others_have_two(
        self, monkeypatch, drawn
    ):
        strike_data = _serve_rule_days(monkeypatch, _SWEEP_BEST_IS_65)

        generate_plots(strike_data.get("0dte").rows, strike_data)

        [(bars, _)] = drawn["bar"]
        assert list(bars[1]) == pytest.approx([16.0, 10.5, 16.1], abs=0.02)
        assert self._inside_labels(drawn) == [
            "+/-10: 30%\nn=10",
            "+/-10: 60%\nn=10",
            "+/-10: 30%\nn=10\n1DTE: 2 of 10",
        ]

    def test_with_no_day_below_the_threshold_the_third_line_counts_none(
        self, monkeypatch, drawn
    ):
        strike_data = _serve_modes(monkeypatch, _BEFORE_CLOSE_DAYS)

        generate_plots(strike_data.get("0dte").rows, strike_data)

        assert self._inside_labels(drawn)[2] == "+/-10: 100%\nn=6\n1DTE: 0 of 6"

    def test_with_every_day_below_the_threshold_the_third_line_counts_all(
        self, monkeypatch, drawn
    ):
        strike_data = _serve_rule_days(monkeypatch, _by_miss([(0.30, 6, 3)] * 5))

        generate_plots(strike_data.get("0dte").rows, strike_data)

        assert self._inside_labels(drawn)[2].endswith("\n1DTE: 5 of 5")

    def test_the_bar_and_section_8_give_one_average_one_rate_and_one_count(
        self, monkeypatch, capsys, drawn
    ):
        strike_data = _serve_rule_days(monkeypatch, _SWEEP_BEST_IS_65)
        backtest_composite_strategy(strike_data, price_comparison=_comparison("beats"))
        out = capsys.readouterr().out

        generate_plots(strike_data.get("0dte").rows, strike_data)

        [(bars, _)] = drawn["bar"]
        avg, w10, _w20 = _COMPOSITE_ROW.search(out).groups()
        k, n = re.search(r"switched to 1 DTE on (\d+) of (\d+) days", out).groups()
        assert f"{bars[1][2]:.1f}" == avg
        assert (
            self._inside_labels(drawn)[2] == f"+/-10: {w10}%\nn={n}\n1DTE: {k} of {n}"
        )
        assert (avg, w10, k, n) == ("16.1", "30", "2", "10")

    def test_a_day_at_exactly_the_threshold_stays_on_0_dte_in_the_bar_too(
        self, monkeypatch, drawn
    ):
        days = _by_miss([(0.39, 6, 3), (0.40, 6, 3), (0.41, 6, 3)] + [(0.30, 6, 3)] * 2)
        strike_data = _serve_rule_days(monkeypatch, days)

        generate_plots(strike_data.get("0dte").rows, strike_data)

        assert self._inside_labels(drawn)[2].endswith("\n1DTE: 3 of 5")


# ── D4: how far the two centroids sit from the price and from each other ──

#: The header of the three gap lines, which end section 8's "Baselines".
_GAPS_HEADER = "  Centroid gaps (pts), median / 90th percentile / max:"

#: (concentration, 0 DTE centroid, 1 DTE centroid, 0 DTE snapshot price). The
#: gap of the 0 DTE centroid to the price, of the 1 DTE centroid to it, and of
#: the two centroids to each other, in turn, are 10, 4, 6 / 5, 5, 10 / 15, 7
#: (to the 0 DTE price 5805, not the 1 DTE price 5800), 8 / 12, 4, 8 / 5, 5, 0 /
#: 30, 10, 20 / 1, 1, 2.
_GAP_DAYS = [
    (1.0, 5810.0, 5804.0, 5800.0),
    (1.0, 5795.0, 5805.0, 5800.0),
    (1.0, 5820.0, 5812.0, 5805.0),
    (1.0, 5790.0, 5798.0, 5802.0),
    (1.0, 5805.0, 5805.0, 5800.0),
    (1.0, 5830.0, 5810.0, 5800.0),
    (1.0, 5801.0, 5799.0, 5800.0),
]


def _gap_block(out: str) -> list[str]:
    lines = out.splitlines()
    at = lines.index(_GAPS_HEADER)
    return lines[at + 1 : at + 4]


class TestSection8PrintsTheCentroidGaps:
    def test_each_line_has_the_median_the_90th_percentile_and_the_max(
        self, monkeypatch, capsys
    ):
        out = _section_8(monkeypatch, capsys, _GAP_DAYS)

        # 0 DTE to price, sorted: 1 5 5 10 12 15 30. Median 10; the 90th percentile
        # is 6 x 0.9 = 5.4 places up: 15 + 0.4 x (30 - 15) = 21. Max 30.
        # 1 DTE to price: 1 4 4 5 5 7 10. Median 5; 7 + 0.4 x 3 = 8.2; max 10.
        # Between them: 0 2 6 8 8 10 20. Median 8; 10 + 0.4 x 10 = 14; max 20.
        assert _gap_block(out) == [
            "    0 DTE centroid to price: 10.0 / 21.0 / 30.0",
            "    1 DTE centroid to price: 5.0 / 8.2 / 10.0",
            "    0 DTE to 1 DTE centroid: 8.0 / 14.0 / 20.0",
        ]

    def test_they_end_the_baselines_before_the_sweep(self, monkeypatch, capsys):
        lines = _section_8(monkeypatch, capsys, _GAP_DAYS).splitlines()

        at = lines.index(_GAPS_HEADER)
        assert lines[at - 2].startswith("  Always 1 DTE prox-centroid:")
        assert lines[at - 1] == ""
        assert lines[at + 4 :][:2] == ["", "  --- Concentration threshold sweep ---"]
        assert lines.index("  --- Baselines ---") < at

    def test_a_day_with_no_price_is_left_out_of_the_two_price_lines_only(
        self, monkeypatch, capsys
    ):
        # Its centroids are 5900 and 5700, 200 apart: only the last line sees it
        days = [*_GAP_DAYS, (1.0, 5900.0, 5700.0, float("nan"))]

        out = _section_8(monkeypatch, capsys, days)

        # The price lines keep the seven days above. Between the centroids, the
        # eight sorted: 0 2 6 8 8 10 20 200. Median (8 + 8) / 2 = 8; the 90th
        # percentile is 7 x 0.9 = 6.3 places up: 20 + 0.3 x (200 - 20) = 74.
        assert _gap_block(out) == [
            "    0 DTE centroid to price: 10.0 / 21.0 / 30.0 (n=7)",
            "    1 DTE centroid to price: 5.0 / 8.2 / 10.0 (n=7)",
            "    0 DTE to 1 DTE centroid: 8.0 / 74.0 / 200.0",
        ]

    def test_with_no_priced_day_the_price_lines_say_so(self, monkeypatch, capsys):
        days = [(1.0, 5810.0 + i, 5804.0, float("nan")) for i in range(5)]

        out = _section_8(monkeypatch, capsys, days)

        assert _gap_block(out) == [
            "    0 DTE centroid to price: n/a (n=0)",
            "    1 DTE centroid to price: n/a (n=0)",
            # 6 7 8 9 10: median 8; 9 + 0.6 x (10 - 9) = 9.6 at 4 x 0.9 = 3.6 places up
            "    0 DTE to 1 DTE centroid: 8.0 / 9.6 / 10.0",
        ]


class TestTheSeedsTheRunRecords:
    """main records `seed=(42, 20261223)` with its research ledger run. Each is
    a seed the run really uses; test_pin_loading.py checks the record holds both."""

    def test_the_bootstrap_of_the_price_comparison_seeds_from_20261223(self):
        assert inspect.signature(compare_to_price).parameters["seed"].default == (
            20261223
        )

    def test_the_regime_tree_is_seeded_with_42(self, monkeypatch):
        seen: dict = {}
        real = pin_analysis.DecisionTreeClassifier

        def spy(**kwargs):
            seen.update(kwargs)
            return real(**kwargs)

        monkeypatch.setattr(pin_analysis, "DecisionTreeClassifier", spy)

        pin_analysis._sklearn_regime_model(
            _CV_RESULTS, 1.0, price_comparison=_comparison("beats")
        )

        assert seen["random_state"] == 42
