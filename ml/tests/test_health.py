"""
Unit tests for ml/health.py — Pipeline Health Monitor.

Covers pure date helpers, DB-dependent check functions (mocked),
and the summary printer.

Run:
    cd ml && .venv/Scripts/python -m pytest test_health.py -v
"""

import json
import re
from datetime import datetime
from unittest.mock import MagicMock, patch

import numpy as np
import pandas as pd
import pytest

import health
from health import (
    business_days_between,
    check_column_coverage,
    check_completeness,
    check_freshness,
    check_labels,
    check_stationarity,
    most_recent_business_day,
    print_summary,
)
from utils import POST_CUT_COLUMNS, RETIRED_COLUMNS

# The key features the models read, in their 10:00 CT versions, and the
# end-of-day or retired columns they replace.
MORNING_KEY_COLUMNS = [
    "charm_pattern_10ct",
    "prev_day_realized_vol_5d",
    "dp_total_premium_10ct",
    "dp_support_resistance_ratio_10ct",
]
REPLACED_KEY_COLUMNS = [
    "charm_pattern",
    "realized_vol_5d",
    "dp_total_premium",
    "dp_support_resistance_ratio",
    "iv_open",
]

# ── Helpers ───────────────────────────────────────────────────


def _make_date_df(dates: list[datetime]) -> pd.DataFrame:
    """Build a date-indexed DataFrame matching load_data's return shape.

    load_data('SELECT date FROM ...') returns a DataFrame with the date
    column consumed as the index.  We keep a dummy '_' column so that
    df.empty correctly reflects whether rows exist.
    """
    df = pd.DataFrame({"date": dates, "_": 1})
    df["date"] = pd.to_datetime(df["date"])
    return df.set_index("date").sort_index()


def _make_features_df(
    n: int = 10,
    completeness: float = 0.95,
    start: str = "2026-03-15",
) -> pd.DataFrame:
    """Build a training_features-like DataFrame with configurable completeness."""
    dates = pd.bdate_range(start, periods=n)
    rng = np.random.default_rng(42)
    return pd.DataFrame(
        {
            "feature_completeness": [completeness] * n,
            "vix": rng.uniform(12, 30, n),
            "gex_oi_t1": rng.uniform(-5e10, 5e10, n),
            "flow_agreement_t1": rng.uniform(-1, 1, n),
            "charm_pattern_10ct": rng.choice(
                ["all_negative", "all_positive", "mixed"], n
            ),
            "prev_day_range_pts": rng.uniform(5, 80, n),
            "prev_day_realized_vol_5d": rng.uniform(5, 40, n),
            "dp_total_premium_10ct": rng.uniform(1e6, 5e7, n),
            "dp_support_resistance_ratio_10ct": rng.uniform(0.5, 2.0, n),
            "opt_vol_pcr": rng.uniform(0.5, 1.5, n),
            "max_pain_dist": rng.uniform(-20, 20, n),
            "prev_day_opt_vol_pcr": rng.uniform(0.5, 1.5, n),
        },
        index=dates,
    )


# ── most_recent_business_day ─────────────────────────────────


class TestMostRecentBusinessDay:
    """Tests for the most_recent_business_day helper."""

    def test_returns_weekday_on_monday(self):
        """Monday should return Monday itself (weekday 0)."""
        # 2026-03-30 is a Monday
        with patch("health.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 3, 30, 14, 30)
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            mock_dt.min = datetime.min
            result = most_recent_business_day()
        assert result.weekday() == 0  # Monday
        assert result == datetime(2026, 3, 30)

    def test_returns_weekday_on_friday(self):
        """Friday should return Friday itself (weekday 4)."""
        with patch("health.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 3, 27, 10, 0)
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            mock_dt.min = datetime.min
            result = most_recent_business_day()
        assert result.weekday() == 4  # Friday
        assert result == datetime(2026, 3, 27)

    def test_saturday_returns_friday(self):
        """Saturday should return the preceding Friday."""
        with patch("health.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 3, 28, 9, 0)
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            mock_dt.min = datetime.min
            result = most_recent_business_day()
        assert result.weekday() == 4  # Friday
        assert result == datetime(2026, 3, 27)

    def test_sunday_returns_friday(self):
        """Sunday should return the preceding Friday."""
        with patch("health.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 3, 29, 9, 0)
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            mock_dt.min = datetime.min
            result = most_recent_business_day()
        assert result.weekday() == 4  # Friday
        assert result == datetime(2026, 3, 27)

    def test_result_has_zeroed_time(self):
        """Returned datetime should have hour/minute/second/microsecond = 0."""
        with patch("health.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 3, 30, 15, 45, 12, 999)
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            mock_dt.min = datetime.min
            result = most_recent_business_day()
        assert result.hour == 0
        assert result.minute == 0
        assert result.second == 0
        assert result.microsecond == 0

    def test_wednesday_returns_wednesday(self):
        """Mid-week day should return itself."""
        with patch("health.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 4, 1, 12, 0)
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            mock_dt.min = datetime.min
            result = most_recent_business_day()
        assert result.weekday() == 2  # Wednesday
        assert result == datetime(2026, 4, 1)


# ── business_days_between ─────────────────────────────────────


class TestBusinessDaysBetween:
    """Tests for the business_days_between helper."""

    def test_same_day_returns_zero(self):
        """Two identical dates should have zero business days between them."""
        d = datetime(2026, 3, 30)  # Monday
        assert business_days_between(d, d) == 0

    def test_consecutive_weekdays(self):
        """Monday to Tuesday should be 1 business day."""
        d1 = datetime(2026, 3, 30)  # Monday
        d2 = datetime(2026, 3, 31)  # Tuesday
        assert business_days_between(d1, d2) == 1

    def test_friday_to_monday(self):
        """Friday to Monday spans a weekend: 1 business day."""
        d1 = datetime(2026, 3, 27)  # Friday
        d2 = datetime(2026, 3, 30)  # Monday
        assert business_days_between(d1, d2) == 1

    def test_full_week(self):
        """Monday to Friday of the same week: 4 business days."""
        d1 = datetime(2026, 3, 30)  # Monday
        d2 = datetime(2026, 4, 3)  # Friday
        assert business_days_between(d1, d2) == 4

    def test_two_weeks(self):
        """Monday to Monday (next week): 5 business days."""
        d1 = datetime(2026, 3, 30)  # Monday
        d2 = datetime(2026, 4, 6)  # Monday (next week)
        assert business_days_between(d1, d2) == 5

    def test_swapped_order(self):
        """Reversed dates should give the same result (auto-swap)."""
        d1 = datetime(2026, 3, 30)
        d2 = datetime(2026, 4, 3)
        assert business_days_between(d2, d1) == business_days_between(d1, d2)

    def test_weekend_to_weekend(self):
        """Saturday to Sunday: zero business days."""
        d1 = datetime(2026, 3, 28)  # Saturday
        d2 = datetime(2026, 3, 29)  # Sunday
        assert business_days_between(d1, d2) == 0

    def test_saturday_to_monday(self):
        """Saturday to Monday: 1 business day (Monday)."""
        d1 = datetime(2026, 3, 28)  # Saturday
        d2 = datetime(2026, 3, 30)  # Monday
        assert business_days_between(d1, d2) == 1


# ── check_freshness ───────────────────────────────────────────


class TestCheckFreshness:
    """Tests for check_freshness with mocked get_connection."""

    def _mock_cursor(self, rows):
        """Create a mock connection whose cursor returns rows in sequence."""
        mock_cur = MagicMock()
        mock_cur.fetchone = MagicMock(side_effect=rows)
        mock_conn = MagicMock()
        mock_conn.cursor.return_value = mock_cur
        return mock_conn

    @patch("health.most_recent_business_day")
    @patch("health.get_connection")
    def test_fresh_data_no_warnings(self, mock_get_conn, mock_bday, capsys):
        """When all tables have today's data, no warnings or failures."""
        target = datetime(2026, 3, 30)
        mock_bday.return_value = target
        mock_get_conn.return_value = self._mock_cursor(
            [(target,), (target,), (target,)]
        )

        warnings: list[str] = []
        failures: list[str] = []
        check_freshness(warnings, failures)

        assert len(warnings) == 0
        assert len(failures) == 0

    @patch("health.most_recent_business_day")
    @patch("health.get_connection")
    def test_stale_data_produces_warning(self, mock_get_conn, mock_bday, capsys):
        """When a table is >1 business day old, a warning should be added."""
        target = datetime(2026, 3, 30)  # Monday
        mock_bday.return_value = target
        stale = datetime(2026, 3, 25)
        mock_get_conn.return_value = self._mock_cursor([(stale,), (stale,), (stale,)])

        warnings: list[str] = []
        failures: list[str] = []
        check_freshness(warnings, failures)

        assert len(warnings) == 3
        assert all("stale" in w for w in warnings)

    @patch("health.most_recent_business_day")
    @patch("health.get_connection")
    def test_empty_table_produces_failure(self, mock_get_conn, mock_bday, capsys):
        """An empty table should produce a failure."""
        mock_bday.return_value = datetime(2026, 3, 30)
        mock_get_conn.return_value = self._mock_cursor([None, None, None])

        warnings: list[str] = []
        failures: list[str] = []
        check_freshness(warnings, failures)

        assert len(failures) == 3
        assert all("no rows" in f for f in failures)

    @patch("health.most_recent_business_day")
    @patch("health.get_connection")
    def test_query_failure_produces_failure(self, mock_get_conn, mock_bday, capsys):
        """When the query raises an exception, a failure should be recorded."""
        mock_bday.return_value = datetime(2026, 3, 30)
        mock_conn = MagicMock()
        mock_cur = MagicMock()
        mock_cur.execute.side_effect = Exception("connection refused")
        mock_conn.cursor.return_value = mock_cur
        mock_get_conn.return_value = mock_conn

        warnings: list[str] = []
        failures: list[str] = []
        check_freshness(warnings, failures)

        assert len(failures) == 3
        assert all("failed" in f for f in failures)

    @patch("health.most_recent_business_day")
    @patch("health.get_connection")
    def test_one_day_gap_is_within_threshold(self, mock_get_conn, mock_bday, capsys):
        """A 1 business day gap should be within the max_gap=1 threshold."""
        target = datetime(2026, 3, 31)  # Tuesday
        mock_bday.return_value = target
        yesterday = datetime(2026, 3, 30)
        mock_get_conn.return_value = self._mock_cursor(
            [(yesterday,), (yesterday,), (yesterday,)]
        )

        warnings: list[str] = []
        failures: list[str] = []
        check_freshness(warnings, failures)

        assert len(warnings) == 0
        assert len(failures) == 0

    @patch("health.most_recent_business_day")
    @patch("health.get_connection")
    def test_date_object_index(self, mock_get_conn, mock_bday, capsys):
        """Should handle date objects (not datetime) from the cursor."""
        from datetime import date

        target = datetime(2026, 3, 30)
        mock_bday.return_value = target
        mock_get_conn.return_value = self._mock_cursor(
            [(date(2026, 3, 30),), (date(2026, 3, 30),), (date(2026, 3, 30),)]
        )

        warnings: list[str] = []
        failures: list[str] = []
        check_freshness(warnings, failures)

        assert len(failures) == 0


# ── check_completeness ────────────────────────────────────────


class TestCheckCompleteness:
    """Tests for check_completeness with mocked load_data."""

    @patch("health.load_data")
    def test_high_completeness_no_warnings(self, mock_load, capsys):
        """All days at 95% completeness should produce no warnings."""
        df = _make_features_df(n=10, completeness=0.95)
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_completeness(warnings, failures)

        assert len(warnings) == 0

    @patch("health.load_data")
    def test_low_completeness_produces_warning(self, mock_load, capsys):
        """Days below 90% should trigger a low-completeness warning."""
        df = _make_features_df(n=10, completeness=0.80)
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_completeness(warnings, failures)

        low_warnings = [w for w in warnings if "below 90%" in w]
        assert len(low_warnings) >= 1

    @patch("health.load_data")
    def test_trending_down_produces_warning(self, mock_load, capsys):
        """A declining completeness trend should produce a warning."""
        df = _make_features_df(n=10, completeness=0.95)
        # Make last 5 days worse than first 5
        df.iloc[:5, df.columns.get_loc("feature_completeness")] = 0.98
        df.iloc[5:, df.columns.get_loc("feature_completeness")] = 0.92
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_completeness(warnings, failures)

        trend_warnings = [w for w in warnings if "trending down" in w]
        assert len(trend_warnings) == 1

    @patch("health.load_data")
    def test_trending_up_no_trend_warning(self, mock_load, capsys):
        """An improving completeness trend should not trigger a trend warning."""
        df = _make_features_df(n=10, completeness=0.95)
        df.iloc[:5, df.columns.get_loc("feature_completeness")] = 0.91
        df.iloc[5:, df.columns.get_loc("feature_completeness")] = 0.97
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_completeness(warnings, failures)

        trend_warnings = [w for w in warnings if "trending down" in w]
        assert len(trend_warnings) == 0

    @patch("health.load_data")
    def test_insufficient_rows_produces_warning(self, mock_load, capsys):
        """Fewer than 2 rows should produce an insufficient-data warning."""
        df = _make_features_df(n=1, completeness=0.95)
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_completeness(warnings, failures)

        assert len(warnings) == 1
        assert "Not enough" in warnings[0]

    @patch("health.load_data")
    def test_fewer_than_10_rows_skips_trend(self, mock_load, capsys):
        """With < 10 rows, trend check should be skipped (no trend warning)."""
        df = _make_features_df(n=5, completeness=0.95)
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_completeness(warnings, failures)

        trend_warnings = [w for w in warnings if "trending" in w]
        assert len(trend_warnings) == 0

        captured = capsys.readouterr()
        assert "Only 5 days" in captured.out

    @patch("health.load_data")
    def test_prints_low_flag_for_sub_90(self, mock_load, capsys):
        """Days below 90% should print the '<< LOW' flag."""
        df = _make_features_df(n=3, completeness=0.85)
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_completeness(warnings, failures)

        captured = capsys.readouterr()
        assert "<< LOW" in captured.out


# ── check_completeness: days with no 10:00 view ──────────────

NO_VIEW = "no 10:00 view (no trusted snapshot row)"


def _set_completeness(df: pd.DataFrame, values: dict[int, float]) -> pd.DataFrame:
    """Set feature_completeness at row positions (0 = oldest of the 10)."""
    column = df.columns.get_loc("feature_completeness")
    for position, value in values.items():
        df.iloc[position, column] = value
    return df


class TestCheckCompletenessNoView:
    """A day at completeness 0 has no trusted snapshot row to sample: it is
    'no 10:00 view', not low completeness, and stays out of the checks."""

    def _run(self, mock_load, df):
        mock_load.return_value = df
        warnings: list[str] = []
        failures: list[str] = []
        check_completeness(warnings, failures)
        return warnings, failures

    @patch("health.load_data")
    def test_zero_day_is_labelled_and_not_flagged_low(self, mock_load, capsys):
        df = _set_completeness(_make_features_df(n=10, completeness=0.95), {3: 0.0})

        warnings, failures = self._run(mock_load, df)

        out = capsys.readouterr().out
        zero_line = next(
            line for line in out.splitlines() if f"{df.index[3]:%Y-%m-%d}" in line
        )
        assert f"<< {NO_VIEW}" in zero_line
        assert "<< LOW" not in out
        assert warnings == []
        assert failures == []

    @patch("health.load_data")
    def test_zero_days_listed_on_their_own_info_line(self, mock_load, capsys):
        df = _set_completeness(
            _make_features_df(n=10, completeness=0.95), {3: 0.0, 7: 0.0}
        )

        self._run(mock_load, df)

        info = [
            line
            for line in capsys.readouterr().out.splitlines()
            if line.strip().startswith("INFO:")
        ]
        assert len(info) == 1
        assert f"{NO_VIEW} on 2 of last 10 days" in info[0]
        assert f"{df.index[3]:%Y-%m-%d}" in info[0]
        assert f"{df.index[7]:%Y-%m-%d}" in info[0]

    @patch("health.load_data")
    def test_no_info_line_when_every_day_has_a_view(self, mock_load, capsys):
        self._run(mock_load, _make_features_df(n=10, completeness=0.95))

        assert "INFO:" not in capsys.readouterr().out

    @patch("health.load_data")
    def test_zero_days_are_left_out_of_the_below_90_count(self, mock_load, capsys):
        df = _set_completeness(
            _make_features_df(n=10, completeness=0.95),
            {1: 0.0, 2: 0.0, 5: 0.85},
        )

        warnings, _ = self._run(mock_load, df)

        low = [w for w in warnings if "below 90%" in w]
        assert low == ["Feature completeness below 90% on 1 of last 10 days"]

    @patch("health.load_data")
    def test_zero_day_in_the_last_half_is_no_false_trend_warning(
        self, mock_load, capsys
    ):
        # Counted as 0, the last-5 mean would be 0.76 against 0.95.
        df = _set_completeness(_make_features_df(n=10, completeness=0.95), {7: 0.0})

        warnings, _ = self._run(mock_load, df)

        assert [w for w in warnings if "trending down" in w] == []
        assert "stable or improving" in capsys.readouterr().out

    @patch("health.load_data")
    def test_trend_means_are_taken_over_days_with_a_view(self, mock_load, capsys):
        # Prior 5: four at 0.97 and a zero. Last 5: 0.92. Counting the zero
        # would put the prior mean at 0.776, below the last, and hide the dip.
        df = _make_features_df(n=10, completeness=0.97)
        _set_completeness(df, {2: 0.0, 5: 0.92, 6: 0.92, 7: 0.92, 8: 0.92, 9: 0.92})

        warnings, _ = self._run(mock_load, df)

        trend = [w for w in warnings if "trending down" in w]
        assert len(trend) == 1
        assert "92.00% vs 97.00%" in trend[0]

    @patch("health.load_data")
    def test_trend_skipped_when_a_half_has_no_day_with_a_view(self, mock_load, capsys):
        df = _set_completeness(
            _make_features_df(n=10, completeness=0.95), {0: 0, 1: 0, 2: 0, 3: 0, 4: 0}
        )

        warnings, _ = self._run(mock_load, df)

        assert [w for w in warnings if "trending" in w] == []
        assert "Trend check skipped" in capsys.readouterr().out

    @patch("health.load_data")
    def test_all_zero_window_does_not_crash_or_warn(self, mock_load, capsys):
        df = _set_completeness(
            _make_features_df(n=10, completeness=0.95), {i: 0.0 for i in range(10)}
        )

        warnings, failures = self._run(mock_load, df)

        assert warnings == []
        assert failures == []
        assert f"{NO_VIEW} on 10 of last 10 days" in capsys.readouterr().out


# ── check_labels ──────────────────────────────────────────────


class TestCheckLabels:
    """Tests for check_labels with mocked get_connection."""

    def _make_mock_conn(
        self,
        total_features: int,
        total_labels: int,
        recent_features: int,
        recent_labels: int,
    ) -> MagicMock:
        """Build a mock connection that returns the given counts."""
        mock_conn = MagicMock()
        mock_cursor = MagicMock()
        mock_conn.cursor.return_value = mock_cursor

        # fetchone is called 4 times in sequence
        mock_cursor.fetchone.side_effect = [
            (total_features,),
            (total_labels,),
            (recent_features,),
            (recent_labels,),
        ]
        return mock_conn

    @patch("health.get_connection")
    def test_good_coverage_no_warnings(self, mock_get_conn, capsys):
        """When recent coverage >= overall, no warnings."""
        mock_get_conn.return_value = self._make_mock_conn(
            total_features=100,
            total_labels=90,
            recent_features=5,
            recent_labels=5,
        )

        warnings: list[str] = []
        failures: list[str] = []
        check_labels(warnings, failures)

        assert len(warnings) == 0
        assert len(failures) == 0
        captured = capsys.readouterr()
        assert "on par" in captured.out

    @patch("health.get_connection")
    def test_low_recent_coverage_warns(self, mock_get_conn, capsys):
        """When recent label coverage < overall, a warning should fire."""
        mock_get_conn.return_value = self._make_mock_conn(
            total_features=100,
            total_labels=90,
            recent_features=5,
            recent_labels=2,
        )

        warnings: list[str] = []
        failures: list[str] = []
        check_labels(warnings, failures)

        assert len(warnings) == 1
        assert "lower" in warnings[0]

    @patch("health.get_connection")
    def test_no_features_produces_failure(self, mock_get_conn, capsys):
        """Zero training_features rows should produce a failure."""
        mock_get_conn.return_value = self._make_mock_conn(
            total_features=0,
            total_labels=0,
            recent_features=0,
            recent_labels=0,
        )

        warnings: list[str] = []
        failures: list[str] = []
        check_labels(warnings, failures)

        assert len(failures) == 1
        assert "No training_features" in failures[0]

    @patch("health.get_connection")
    def test_conn_close_always_called(self, mock_get_conn):
        """Connection should be closed even on success."""
        mock_conn = self._make_mock_conn(100, 90, 5, 5)
        mock_get_conn.return_value = mock_conn

        check_labels([], [])

        mock_conn.close.assert_called_once()

    @patch("health.get_connection")
    def test_conn_close_on_failure(self, mock_get_conn):
        """Connection should be closed even when total_features=0 triggers early return."""
        mock_conn = self._make_mock_conn(0, 0, 0, 0)
        mock_get_conn.return_value = mock_conn

        check_labels([], [])

        mock_conn.close.assert_called_once()

    @patch("health.get_connection")
    def test_prints_coverage_stats(self, mock_get_conn, capsys):
        """Should print total features, total labels, and coverage percentages."""
        mock_get_conn.return_value = self._make_mock_conn(
            total_features=200,
            total_labels=180,
            recent_features=5,
            recent_labels=4,
        )

        check_labels([], [])

        captured = capsys.readouterr()
        assert "200" in captured.out
        assert "180" in captured.out
        assert "90%" in captured.out


# ── check_column_coverage ─────────────────────────────────────


class TestCheckColumnCoverage:
    """Tests for check_column_coverage with mocked load_data."""

    @patch("health.load_data")
    def test_no_nulls_no_warnings(self, mock_load, capsys):
        """Fully populated features should produce no warnings."""
        df = _make_features_df(n=10)
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_column_coverage(warnings, failures)

        assert len(warnings) == 0

    @patch("health.load_data")
    def test_high_null_rate_produces_warning(self, mock_load, capsys):
        """A column with >20% nulls should produce a warning."""
        df = _make_features_df(n=10)
        # Set 5 out of 10 rows null for vix (50%)
        df.iloc[:5, df.columns.get_loc("vix")] = np.nan
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_column_coverage(warnings, failures)

        vix_warnings = [w for w in warnings if "'vix'" in w]
        assert len(vix_warnings) == 1
        assert "50%" in vix_warnings[0]

    @patch("health.load_data")
    def test_missing_column_produces_warning(self, mock_load, capsys):
        """A missing key feature column should produce a warning."""
        df = _make_features_df(n=10)
        df = df.drop(columns=["vix"])
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_column_coverage(warnings, failures)

        vix_missing = [w for w in warnings if "'vix'" in w and "missing" in w]
        assert len(vix_missing) == 1

    @patch("health.load_data")
    def test_insufficient_rows_warns(self, mock_load, capsys):
        """Fewer than 2 rows should produce a warning and return early."""
        df = _make_features_df(n=1)
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_column_coverage(warnings, failures)

        assert len(warnings) == 1
        assert "Not enough rows" in warnings[0]

    @patch("health.load_data")
    def test_prints_high_flag(self, mock_load, capsys):
        """Columns with >20% null should show '<< HIGH' in output."""
        df = _make_features_df(n=10)
        df.iloc[:4, df.columns.get_loc("gex_oi_t1")] = np.nan  # 40%
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_column_coverage(warnings, failures)

        captured = capsys.readouterr()
        assert "<< HIGH" in captured.out

    @patch("health.load_data")
    def test_boundary_20_percent_no_warning(self, mock_load, capsys):
        """Exactly 20% null (2/10) should NOT trigger a warning (>20% required)."""
        df = _make_features_df(n=10)
        df.iloc[:2, df.columns.get_loc("vix")] = np.nan  # exactly 20%
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_column_coverage(warnings, failures)

        vix_warnings = [w for w in warnings if "'vix'" in w]
        assert len(vix_warnings) == 0

    @patch("health.load_data")
    def test_both_pcr_columns_are_asked_for_and_reported(self, mock_load, capsys):
        """The same-day PCR (a data-health check) and the previous day's."""
        mock_load.return_value = _make_features_df(n=10)

        check_column_coverage([], [])

        sql = mock_load.call_args.args[0]
        assert re.search(r"\bopt_vol_pcr\b", sql)
        assert re.search(r"\bprev_day_opt_vol_pcr\b", sql)
        out = capsys.readouterr().out
        assert re.search(r"^\s*opt_vol_pcr\s", out, re.MULTILINE)
        assert re.search(r"^\s*prev_day_opt_vol_pcr\s", out, re.MULTILINE)

    @patch("health.load_data")
    def test_high_null_rate_in_prev_day_pcr_produces_warning(self, mock_load, capsys):
        df = _make_features_df(n=10)
        df.iloc[:5, df.columns.get_loc("prev_day_opt_vol_pcr")] = np.nan
        mock_load.return_value = df

        warnings: list[str] = []
        check_column_coverage(warnings, [])

        assert warnings == ["'prev_day_opt_vol_pcr' is 50% null in last 10 days"]

    @patch("health.load_data")
    def test_missing_prev_day_pcr_column_produces_warning(self, mock_load, capsys):
        df = _make_features_df(n=10).drop(columns=["prev_day_opt_vol_pcr"])
        mock_load.return_value = df

        warnings: list[str] = []
        check_column_coverage(warnings, [])

        assert warnings == [
            "Column 'prev_day_opt_vol_pcr' missing from training_features"
        ]

    @patch("health.load_data")
    def test_same_day_pcr_is_still_monitored(self, mock_load, capsys):
        df = _make_features_df(n=10).drop(columns=["opt_vol_pcr"])
        df.iloc[:5, df.columns.get_loc("prev_day_opt_vol_pcr")] = np.nan
        mock_load.return_value = df

        warnings: list[str] = []
        check_column_coverage(warnings, [])

        assert "Column 'opt_vol_pcr' missing from training_features" in warnings
        assert len(warnings) == 2

    def test_key_columns_are_the_10_00_ct_versions(self):
        """Health watches the columns the models read, not their end-of-day twins."""
        for column in MORNING_KEY_COLUMNS:
            assert column in health.KEY_FEATURE_COLUMNS
        for column in REPLACED_KEY_COLUMNS:
            assert column not in health.KEY_FEATURE_COLUMNS

    def test_the_only_end_of_day_key_column_is_the_data_health_pcr(self):
        """opt_vol_pcr is watched on purpose, as a check of the options-volume
        feed. No other post-cut or retired column is in the list."""
        late = [
            c
            for c in health.KEY_FEATURE_COLUMNS
            if c in POST_CUT_COLUMNS | RETIRED_COLUMNS
        ]

        assert late == ["opt_vol_pcr"]

    @patch("health.load_data")
    def test_the_query_asks_for_the_morning_columns_and_not_iv_open(
        self, mock_load, capsys
    ):
        mock_load.return_value = _make_features_df(n=10)

        check_column_coverage([], [])

        sql = mock_load.call_args.args[0]
        for column in MORNING_KEY_COLUMNS:
            assert re.search(rf"\b{column}\b", sql), column
        for column in REPLACED_KEY_COLUMNS:
            assert not re.search(rf"\b{column}\b", sql), column

    @patch("health.load_data")
    def test_the_longest_column_name_fits_its_field_and_every_row_lines_up(
        self, mock_load, capsys
    ):
        """dp_support_resistance_ratio_10ct is 32 characters, more than the old
        25-wide name field, which pushed its counts out of line."""
        mock_load.return_value = _make_features_df(n=10)

        check_column_coverage([], [])

        rows = [
            line
            for line in capsys.readouterr().out.splitlines()
            if re.search(r"\d+/\d+ null", line)
        ]
        assert len(rows) == len(health.KEY_FEATURE_COLUMNS)
        # An indent of 2, the name padded to 34, then 2 spaces.
        assert {re.search(r"\d+/\d+ null", row).start() for row in rows} == {38}

    @pytest.mark.parametrize("column", MORNING_KEY_COLUMNS)
    @patch("health.load_data")
    def test_a_null_heavy_morning_column_warns(self, mock_load, column, capsys):
        df = _make_features_df(n=10)
        df.iloc[:5, df.columns.get_loc(column)] = np.nan
        mock_load.return_value = df

        warnings: list[str] = []
        check_column_coverage(warnings, [])

        assert warnings == [f"'{column}' is 50% null in last 10 days"]
        assert re.search(rf"^\s*{column}\s.*<< HIGH", capsys.readouterr().out, re.M)

    @pytest.mark.parametrize("column", MORNING_KEY_COLUMNS)
    @patch("health.load_data")
    def test_a_missing_morning_column_warns(self, mock_load, column, capsys):
        mock_load.return_value = _make_features_df(n=10).drop(columns=[column])

        warnings: list[str] = []
        check_column_coverage(warnings, [])

        assert warnings == [f"Column '{column}' missing from training_features"]


# ── check_stationarity ────────────────────────────────────────


class TestCheckStationarity:
    """Tests for check_stationarity with mocked load_data."""

    def _make_stationary_df(self, n: int = 30) -> pd.DataFrame:
        """Build a DataFrame with stable means for monitored columns."""
        dates = pd.bdate_range("2026-01-01", periods=n)
        rng = np.random.default_rng(42)
        return pd.DataFrame(
            {
                "vix": rng.normal(20, 2, n),
                "gex_oi_t1": rng.normal(0, 1e10, n),
                "flow_agreement_t1": rng.normal(0, 0.3, n),
            },
            index=dates,
        )

    @patch("health.load_data")
    def test_stable_data_no_warnings(self, mock_load, capsys):
        """Stationary data should produce no regime-shift warnings."""
        df = self._make_stationary_df(30)
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_stationarity(warnings, failures)

        regime_warnings = [w for w in warnings if "regime shift" in w]
        assert len(regime_warnings) == 0

    @patch("health.load_data")
    def test_regime_shift_produces_warning(self, mock_load, capsys):
        """When recent mean is >2 SD from overall, a regime shift warning fires."""
        # Use 100 rows so the last 10 are a small fraction and spiking them
        # pushes the recent mean well above the overall z-score threshold.
        df = self._make_stationary_df(100)
        overall_mean = df["vix"].mean()
        overall_std = df["vix"].std()
        df.iloc[-10:, df.columns.get_loc("vix")] = overall_mean + 10 * overall_std
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_stationarity(warnings, failures)

        vix_warnings = [w for w in warnings if "'vix'" in w]
        assert len(vix_warnings) == 1
        assert "above" in vix_warnings[0]

    @patch("health.load_data")
    def test_downward_regime_shift(self, mock_load, capsys):
        """A sharp drop should flag 'below' in the warning."""
        df = self._make_stationary_df(100)
        overall_mean = df["vix"].mean()
        overall_std = df["vix"].std()
        df.iloc[-10:, df.columns.get_loc("vix")] = overall_mean - 10 * overall_std
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_stationarity(warnings, failures)

        vix_warnings = [w for w in warnings if "'vix'" in w]
        assert len(vix_warnings) == 1
        assert "below" in vix_warnings[0]

    @patch("health.load_data")
    def test_insufficient_data_warns(self, mock_load, capsys):
        """Fewer than 15 rows should trigger an insufficient-data warning."""
        df = self._make_stationary_df(10)
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_stationarity(warnings, failures)

        assert len(warnings) == 1
        assert "15+" in warnings[0]

    @patch("health.load_data")
    def test_zero_variance_handled(self, mock_load, capsys):
        """A column with zero variance should print 'zero variance', not crash."""
        df = self._make_stationary_df(30)
        df["vix"] = 20.0  # constant -> zero std
        mock_load.return_value = df

        warnings: list[str] = []
        failures: list[str] = []
        check_stationarity(warnings, failures)

        captured = capsys.readouterr()
        assert "zero variance" in captured.out

    @patch("health.load_data")
    def test_prints_regime_shift_flag(self, mock_load, capsys):
        """Regime shift output should contain '<< REGIME SHIFT'."""
        df = self._make_stationary_df(100)
        overall_mean = df["vix"].mean()
        overall_std = df["vix"].std()
        df.iloc[-10:, df.columns.get_loc("vix")] = overall_mean + 10 * overall_std
        mock_load.return_value = df

        check_stationarity([], [])

        captured = capsys.readouterr()
        assert "<< REGIME SHIFT" in captured.out

    def _make_pcr_df(self, n: int = 100) -> pd.DataFrame:
        """The stationary frame plus the two PCR columns, both stable."""
        df = self._make_stationary_df(n)
        rng = np.random.default_rng(8)
        df["opt_vol_pcr"] = rng.normal(1.0, 0.1, n)
        df["prev_day_opt_vol_pcr"] = rng.normal(1.0, 0.1, n)
        return df

    @patch("health.load_data")
    def test_both_pcr_columns_are_asked_for(self, mock_load, capsys):
        mock_load.return_value = self._make_pcr_df()

        check_stationarity([], [])

        sql = mock_load.call_args.args[0]
        assert re.search(r"\bopt_vol_pcr\b", sql)
        assert re.search(r"\bprev_day_opt_vol_pcr\b", sql)

    @patch("health.load_data")
    def test_stable_pcr_columns_produce_no_warning(self, mock_load, capsys):
        mock_load.return_value = self._make_pcr_df()

        warnings: list[str] = []
        check_stationarity(warnings, [])

        assert [w for w in warnings if "regime shift" in w] == []

    @pytest.mark.parametrize("column", ["opt_vol_pcr", "prev_day_opt_vol_pcr"])
    @patch("health.load_data")
    def test_a_regime_shift_in_either_pcr_is_flagged_by_name(
        self, mock_load, column, capsys
    ):
        df = self._make_pcr_df()
        df.iloc[-10:, df.columns.get_loc(column)] = (
            df[column].mean() + 10 * df[column].std()
        )
        mock_load.return_value = df

        warnings: list[str] = []
        check_stationarity(warnings, [])

        flagged = [w for w in warnings if "regime shift" in w]
        assert len(flagged) == 1
        assert f"'{column}' regime shift" in flagged[0]
        assert "above" in flagged[0]
        assert f"{column}" in capsys.readouterr().out

    @patch("health.load_data")
    def test_the_query_asks_for_the_10_00_ct_dark_pool_and_not_iv_open(
        self, mock_load, capsys
    ):
        mock_load.return_value = self._make_stationary_df(30)

        check_stationarity([], [])

        sql = mock_load.call_args.args[0]
        assert re.search(r"\bdp_total_premium_10ct\b", sql)
        assert not re.search(r"\bdp_total_premium\b", sql)
        assert not re.search(r"\biv_open\b", sql)

    @patch("health.load_data")
    def test_every_monitored_row_lines_up_in_the_same_wide_name_field(
        self, mock_load, capsys
    ):
        """The coverage check and this one share a 34-wide name field."""
        df = self._make_stationary_df(30)
        df["opt_vol_pcr"] = 1.0 + np.arange(30) % 3 * 0.1
        df["prev_day_opt_vol_pcr"] = 1.0 + np.arange(30) % 5 * 0.1
        df["dp_total_premium_10ct"] = 1e7 + np.arange(30) % 7 * 1e6
        mock_load.return_value = df

        check_stationarity([], [])

        rows = [
            line
            for line in capsys.readouterr().out.splitlines()
            if "overall" in line and "SD" in line
        ]
        assert len(rows) == 6
        # An indent of 2, the name padded to 34, then 2 spaces.
        assert {row.index("overall") for row in rows} == {38}

    @patch("health.load_data")
    def test_a_regime_shift_in_the_10_00_ct_dark_pool_is_flagged_by_name(
        self, mock_load, capsys
    ):
        df = self._make_stationary_df(100)
        df["dp_total_premium_10ct"] = np.random.default_rng(4).normal(1e7, 1e6, 100)
        column = df["dp_total_premium_10ct"]
        df.iloc[-10:, df.columns.get_loc("dp_total_premium_10ct")] = (
            column.mean() + 10 * column.std()
        )
        mock_load.return_value = df

        warnings: list[str] = []
        check_stationarity(warnings, [])

        flagged = [w for w in warnings if "regime shift" in w]
        assert len(flagged) == 1
        assert "'dp_total_premium_10ct' regime shift" in flagged[0]

    @patch("health.load_data")
    def test_sparse_recent_data_skipped(self, mock_load, capsys):
        """If recent column has <3 non-null values, it should print 'insufficient'."""
        df = self._make_stationary_df(30)
        # Make the last 10 rows (recent) mostly null for flow_agreement_t1
        df.iloc[-10:, df.columns.get_loc("flow_agreement_t1")] = np.nan
        mock_load.return_value = df

        check_stationarity([], [])

        captured = capsys.readouterr()
        assert "insufficient data" in captured.out


# ── print_summary ─────────────────────────────────────────────


class TestPrintSummary:
    """Tests for print_summary output formatting."""

    def test_all_pass(self, capsys):
        """No warnings or failures should print PASS status."""
        print_summary([], [])
        captured = capsys.readouterr()
        assert "PASS" in captured.out
        assert "All pipeline health checks passed" in captured.out

    def test_warnings_only(self, capsys):
        """Warnings without failures should print WARN status."""
        print_summary(["some warning"], [])
        captured = capsys.readouterr()
        assert "WARN" in captured.out
        assert "some warning" in captured.out
        assert "warnings to investigate" in captured.out

    def test_failures_only(self, capsys):
        """Failures should print FAIL status."""
        print_summary([], ["critical failure"])
        captured = capsys.readouterr()
        assert "FAIL" in captured.out
        assert "critical failure" in captured.out
        assert "immediate attention" in captured.out

    def test_both_warnings_and_failures(self, capsys):
        """Both warnings and failures should print FAIL status."""
        print_summary(["a warning"], ["a failure"])
        captured = capsys.readouterr()
        assert "FAIL" in captured.out
        assert "a warning" in captured.out
        assert "a failure" in captured.out

    def test_multiple_warnings_all_printed(self, capsys):
        """All warnings should appear in the output."""
        ws = ["warn1", "warn2", "warn3"]
        print_summary(ws, [])
        captured = capsys.readouterr()
        for w in ws:
            assert w in captured.out

    def test_multiple_failures_all_printed(self, capsys):
        """All failures should appear in the output."""
        fs = ["fail1", "fail2"]
        print_summary([], fs)
        captured = capsys.readouterr()
        for f in fs:
            assert f in captured.out

    def test_pass_does_not_contain_failures_section(self, capsys):
        """PASS status should not print 'Failures' or 'Warnings' headers."""
        print_summary([], [])
        captured = capsys.readouterr()
        assert "Failures" not in captured.out
        assert "Warnings" not in captured.out


# ── main() ────────────────────────────────────────────────────


class TestMain:
    """Tests for the main orchestrator."""

    @pytest.fixture(autouse=True)
    def findings_root(self, tmp_path, monkeypatch):
        """Send main()'s findings write to tmp_path instead of ml/findings.json.

        save_section_findings resolves utils.ML_ROOT at call time, so patching
        it there redirects the file. The same redirect keeps its optional
        ml_findings upsert off a real database: utils.load_env reads the
        repo-root .env file from ML_ROOT.parent, so it finds no
        DATABASE_URL under tmp_path. Dropping the env var alone would not
        do it, as the .env file overrides os.environ. ml/conftest.py also
        blocks the connect call itself.
        """
        monkeypatch.setattr("utils.ML_ROOT", tmp_path)
        return tmp_path

    @patch("health.print_summary")
    @patch("health.check_stationarity")
    @patch("health.check_column_coverage")
    @patch("health.check_labels")
    @patch("health.check_completeness")
    @patch("health.check_freshness")
    def test_main_calls_all_checks(
        self,
        mock_fresh,
        mock_comp,
        mock_labels,
        mock_col,
        mock_stat,
        mock_summary,
        capsys,
        findings_root,
    ):
        """main() should call each check function exactly once."""
        health.main()

        mock_fresh.assert_called_once()
        mock_comp.assert_called_once()
        mock_labels.assert_called_once()
        mock_col.assert_called_once()
        mock_stat.assert_called_once()
        mock_summary.assert_called_once()
        # The findings land under tmp_path, not in the tracked ml/findings.json.
        saved = json.loads((findings_root / "findings.json").read_text())
        assert saved["health"]["status"] == "PASS"

    @patch("health.print_summary")
    @patch("health.check_stationarity")
    @patch("health.check_column_coverage")
    @patch("health.check_labels")
    @patch("health.check_completeness")
    @patch("health.check_freshness")
    def test_main_exits_on_warnings(
        self,
        mock_fresh,
        mock_comp,
        mock_labels,
        mock_col,
        mock_stat,
        mock_summary,
        capsys,
        findings_root,
    ):
        """main() should sys.exit(1) when warnings are present."""

        # Simulate a check that adds a warning
        def add_warning(warnings, failures):
            warnings.append("test warning")

        mock_fresh.side_effect = add_warning

        with pytest.raises(SystemExit) as exc_info:
            health.main()
        assert exc_info.value.code == 1
        saved = json.loads((findings_root / "findings.json").read_text())
        assert saved["health"]["status"] == "WARN"
        assert saved["health"]["warnings"] == ["test warning"]

    @patch("health.print_summary")
    @patch("health.check_stationarity")
    @patch("health.check_column_coverage")
    @patch("health.check_labels")
    @patch("health.check_completeness")
    @patch("health.check_freshness")
    def test_main_exits_on_failures(
        self,
        mock_fresh,
        mock_comp,
        mock_labels,
        mock_col,
        mock_stat,
        mock_summary,
        capsys,
        findings_root,
    ):
        """main() should sys.exit(1) when failures are present."""

        def add_failure(warnings, failures):
            failures.append("test failure")

        mock_fresh.side_effect = add_failure

        with pytest.raises(SystemExit) as exc_info:
            health.main()
        assert exc_info.value.code == 1
        saved = json.loads((findings_root / "findings.json").read_text())
        assert saved["health"]["status"] == "FAIL"
        assert saved["health"]["failures"] == ["test failure"]

    @patch("health.print_summary")
    @patch("health.check_stationarity")
    @patch("health.check_column_coverage")
    @patch("health.check_labels")
    @patch("health.check_completeness")
    @patch("health.check_freshness")
    def test_main_no_exit_on_clean(
        self,
        mock_fresh,
        mock_comp,
        mock_labels,
        mock_col,
        mock_stat,
        mock_summary,
        capsys,
        findings_root,
    ):
        """main() should not exit when all checks pass."""
        # No side effects = no warnings/failures added
        health.main()  # Should return normally, no SystemExit
        assert (findings_root / "findings.json").exists()
