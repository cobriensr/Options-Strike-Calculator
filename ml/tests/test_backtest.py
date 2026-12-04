"""
Comprehensive pytest tests for ml/backtest.py.

Tests cover:
- simulate_strategy: P&L correctness, confidence sizing, overrides, empty input
- compute_metrics: win_rate, profit_factor, max_drawdown, edge cases
- find_max_drawdown_period: peak/trough detection on known equity curves
- print_metrics_table: output correctness (smoke test)
- Constants: SPREAD_WIDTH, CREDIT_PER_CONTRACT, MAX_LOSS_PER_CONTRACT, CONFIDENCE_SIZING
"""

from unittest.mock import patch

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd
import pytest

from backtest import (
    CONFIDENCE_SIZING,
    CREDIT_PER_CONTRACT,
    MAX_LOSS_PER_CONTRACT,
    SPREAD_WIDTH,
    compute_metrics,
    find_max_drawdown_period,
    plot_equity_curves,
    print_metrics_table,
    print_report,
    simulate_strategy,
)

# ── Helpers ─────────────────────────────────────────────────


def make_df(
    records: list[dict],
    start: str = "2025-01-06",
) -> pd.DataFrame:
    """Build a small DataFrame with a date index, mimicking labeled day data."""
    dates = pd.date_range(start, periods=len(records), freq="B")
    df = pd.DataFrame(records, index=dates)
    df.index.name = "date"
    return df


# ── Constants ───────────────────────────────────────────────


class TestConstants:
    """Verify trade model constants are consistent."""

    def test_spread_width(self):
        """SPREAD_WIDTH should be 20 points."""
        assert SPREAD_WIDTH == 20

    def test_credit_per_contract(self):
        """Credit received per contract is $200 ($2.00 * 100)."""
        assert CREDIT_PER_CONTRACT == 200

    def test_max_loss_per_contract(self):
        """Max loss = (spread_width * 100) - credit = $1800."""
        assert MAX_LOSS_PER_CONTRACT == (SPREAD_WIDTH * 100) - CREDIT_PER_CONTRACT
        assert MAX_LOSS_PER_CONTRACT == 1800

    def test_confidence_sizing_keys(self):
        """CONFIDENCE_SIZING must have HIGH, MODERATE, and LOW."""
        assert set(CONFIDENCE_SIZING.keys()) == {"HIGH", "MODERATE", "LOW"}

    def test_confidence_sizing_values(self):
        """HIGH=2x, MODERATE=1x, LOW=1x."""
        assert CONFIDENCE_SIZING["HIGH"] == 2
        assert CONFIDENCE_SIZING["MODERATE"] == 1
        assert CONFIDENCE_SIZING["LOW"] == 1


# ── simulate_strategy ──────────────────────────────────────


class TestSimulateStrategy:
    """Tests for simulate_strategy."""

    def test_all_wins_default_sizing(self):
        """All wins with MODERATE confidence should each yield +$200."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test")

        assert len(result) == 3
        assert list(result["pnl"]) == [200, 200, 200]
        assert list(result["cumulative"]) == [200, 400, 600]
        assert all(result["win"])

    def test_all_losses_default_sizing(self):
        """All losses with MODERATE confidence should each yield -$1800."""
        df = make_df(
            [
                {
                    "recommended_structure": "PCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "PCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
            ]
        )
        result = simulate_strategy(df, name="test")

        assert list(result["pnl"]) == [-1800, -1800]
        assert list(result["cumulative"]) == [-1800, -3600]
        assert not any(result["win"])

    def test_mixed_wins_and_losses(self):
        """Mixed scenario: win, loss, win should produce correct cumulative P&L."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test")

        assert list(result["pnl"]) == [200, -1800, 200]
        assert list(result["cumulative"]) == [200, -1600, -1400]

    def test_high_confidence_sizing(self):
        """HIGH confidence should trade 2 contracts: win=+$400, loss=-$3600."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": False,
                },
            ]
        )
        result = simulate_strategy(df, name="test", use_confidence_sizing=True)

        assert list(result["contracts"]) == [2, 2]
        assert result["pnl"].iloc[0] == 400  # 200 * 2
        assert result["pnl"].iloc[1] == -3600  # -1800 * 2

    def test_low_confidence_sizing(self):
        """LOW confidence should trade 1 contract."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "LOW",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test", use_confidence_sizing=True)

        assert result["contracts"].iloc[0] == 1
        assert result["pnl"].iloc[0] == 200

    def test_mixed_confidence_levels(self):
        """Different confidence levels in the same run size correctly."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "LOW",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test", use_confidence_sizing=True)

        assert list(result["contracts"]) == [2, 1, 1]
        assert list(result["pnl"]) == [400, 200, 200]

    def test_confidence_sizing_disabled(self):
        """When use_confidence_sizing=False, always trade 1 contract regardless."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": False,
                },
            ]
        )
        result = simulate_strategy(df, name="test", use_confidence_sizing=False)

        assert list(result["contracts"]) == [1, 1]
        assert result["pnl"].iloc[0] == 200
        assert result["pnl"].iloc[1] == -1800

    def test_override_structure(self):
        """override_structure replaces recommended_structure in the output."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "PCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test", override_structure="IC")

        assert list(result["structure"]) == ["IC", "IC"]

    def test_override_structure_is_label_only_not_counterfactual(self):
        """AUD-H10: override_structure must NOT recompute the win flag — it stays
        the realized structure_correct (no per-structure counterfactual outcomes
        exist). So override baselines isolate sizing, not structure selection."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "PCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
            ]
        )
        overridden = simulate_strategy(df, name="ov", override_structure="IC")
        realized = simulate_strategy(df, name="re")
        # Same win stream regardless of the structure relabel.
        assert list(overridden["win"]) == list(realized["win"]) == [True, False]
        assert list(overridden["structure"]) == ["IC", "IC"]

    def test_override_contracts(self):
        """override_contracts forces a specific contract count regardless of confidence."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "LOW",
                    "structure_correct": False,
                },
            ]
        )
        result = simulate_strategy(df, name="test", override_contracts=3)

        assert list(result["contracts"]) == [3, 3]
        assert result["pnl"].iloc[0] == 200 * 3  # win
        assert result["pnl"].iloc[1] == -1800 * 3  # loss

    def test_override_contracts_with_confidence_sizing_true(self):
        """override_contracts takes precedence over use_confidence_sizing."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(
            df,
            name="test",
            use_confidence_sizing=True,
            override_contracts=5,
        )

        assert result["contracts"].iloc[0] == 5
        assert result["pnl"].iloc[0] == 200 * 5

    def test_max_equity_and_drawdown(self):
        """max_equity tracks high-water mark; drawdown is cumulative - max_equity."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test")

        # cumulative: 200, 400, -1400, -1200
        assert list(result["max_equity"]) == [200, 400, 400, 400]
        assert list(result["drawdown"]) == [0, 0, -1800, -1600]

    def test_name_attribute(self):
        """The result DataFrame should store the strategy name in attrs."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="My Strategy")

        assert result.attrs["name"] == "My Strategy"

    def test_empty_dataframe(self):
        """An empty DataFrame should return an empty DataFrame."""
        df = make_df([])
        result = simulate_strategy(df, name="empty")

        assert len(result) == 0

    def test_unknown_confidence_defaults_to_one(self):
        """An unknown confidence level should default to 1 contract via .get fallback."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "UNKNOWN_LEVEL",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test", use_confidence_sizing=True)

        assert result["contracts"].iloc[0] == 1

    def test_structure_preserved_from_recommended(self):
        """Without override, the structure column reflects recommended_structure."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "PCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "IC",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test")

        assert list(result["structure"]) == ["CCS", "PCS", "IC"]

    def test_result_columns(self):
        """Verify the result DataFrame has all expected columns."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test")

        expected_cols = {
            "pnl",
            "cumulative",
            "max_equity",
            "drawdown",
            "win",
            "structure",
            "contracts",
        }
        assert set(result.columns) == expected_cols

    def test_index_is_date_sorted(self):
        """Result should be indexed by date and sorted ascending."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        result = simulate_strategy(df, name="test")

        assert result.index.name == "date"
        assert result.index.is_monotonic_increasing


# ── compute_metrics ─────────────────────────────────────────


class TestComputeMetrics:
    """Tests for compute_metrics."""

    def test_all_wins(self):
        """100% win rate with known P&L values."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        assert m["total_pnl"] == 1000
        assert m["win_rate"] == pytest.approx(1.0)
        assert m["num_trades"] == 5
        assert m["avg_win"] == 200
        assert m["avg_loss"] == 0
        assert m["profit_factor"] == float("inf")
        assert m["max_drawdown"] == 0
        assert m["peak_equity"] == 1000

    def test_all_losses(self):
        """0% win rate with known P&L values."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        assert m["total_pnl"] == -5400
        assert m["win_rate"] == pytest.approx(0.0)
        assert m["num_trades"] == 3
        assert m["avg_loss"] == -1800
        assert m["avg_win"] == 0
        # gross_wins = 0, gross_losses > 0 => profit_factor = 0 / gross_losses
        # Actually: gross_wins = 0, so profit_factor = 0 / abs(losses) = 0
        # Wait -- the code does: gross_wins / gross_losses if gross_losses > 0
        # gross_wins = 0, so 0 / gross_losses = 0
        assert m["profit_factor"] == pytest.approx(0.0)

    def test_mixed_win_rate(self):
        """8 wins and 2 losses -> 80% win rate."""
        records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            }
            for _ in range(8)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": False,
            }
            for _ in range(2)
        ]
        df = make_df(records)
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        assert m["num_trades"] == 10
        assert m["win_rate"] == pytest.approx(0.8)
        # total pnl: 8*200 - 2*1800 = 1600 - 3600 = -2000
        assert m["total_pnl"] == -2000

    def test_profit_factor_calculation(self):
        """Verify profit_factor = gross_wins / gross_losses."""
        # 9 wins, 1 loss -> gross_wins = 1800, gross_losses = 1800 -> PF = 1.0
        records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            }
            for _ in range(9)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": False,
            },
        ]
        df = make_df(records)
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        assert m["profit_factor"] == pytest.approx(1.0)
        assert m["total_pnl"] == 0  # breakeven at 9:1

    def test_max_drawdown(self):
        """Verify max_drawdown is the worst peak-to-trough drop."""
        # win, win, loss, win => cumulative: 200, 400, -1400, -1200
        # max_equity: 200, 400, 400, 400
        # drawdown: 0, 0, -1800, -1600
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        assert m["max_drawdown"] == -1800
        assert m["peak_equity"] == 400

    def test_max_drawdown_pct(self):
        """max_drawdown_pct = max_dd / peak_equity * 100."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        # cumulative: 200, 400, -1400
        # peak: 400, max_dd: -1800
        # pct: -1800 / 400 * 100 = -450%
        assert m["max_drawdown_pct"] == pytest.approx(-450.0)

    def test_max_drawdown_pct_no_positive_equity(self):
        """When peak equity never goes positive, max_drawdown_pct should be 0."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        # cumulative: -1800, -3600 => max_equity: -1800, -1800 (cummax)
        # peak_equity = max of max_equity = -1800 => not > 0 => pct = 0
        assert m["max_drawdown_pct"] == 0

    def test_empty_trades(self):
        """compute_metrics on an empty DataFrame returns an empty dict."""
        df = make_df([])
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        assert m == {}

    def test_single_win(self):
        """Single winning trade metrics."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        assert m["total_pnl"] == 200
        assert m["win_rate"] == pytest.approx(1.0)
        assert m["num_trades"] == 1
        assert m["avg_win"] == 200
        assert m["avg_loss"] == 0
        assert m["profit_factor"] == float("inf")
        assert m["max_drawdown"] == 0
        assert m["peak_equity"] == 200

    def test_single_loss(self):
        """Single losing trade metrics."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        assert m["total_pnl"] == -1800
        assert m["win_rate"] == pytest.approx(0.0)
        assert m["num_trades"] == 1
        assert m["avg_loss"] == -1800
        assert m["avg_win"] == 0

    def test_high_confidence_affects_metrics(self):
        """HIGH confidence (2x) should produce doubled P&L in metrics."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": False,
                },
            ]
        )
        trades = simulate_strategy(df, name="test", use_confidence_sizing=True)
        m = compute_metrics(trades)

        # 2 wins at 400 each, 1 loss at -3600
        assert m["total_pnl"] == 800 - 3600
        assert m["avg_win"] == 400
        assert m["avg_loss"] == -3600
        assert m["profit_factor"] == pytest.approx(800 / 3600)


# ── find_max_drawdown_period ────────────────────────────────


class TestFindMaxDrawdownPeriod:
    """Tests for find_max_drawdown_period."""

    def test_simple_drawdown(self):
        """Win, win, loss => peak is day 2, trough is day 3."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        peak, trough = find_max_drawdown_period(trades)

        # Peak is when cumulative was at its max before the trough
        # cumulative: 200, 400, -1400 => peak at index[1], trough at index[2]
        assert peak == trades.index[1]
        assert trough == trades.index[2]

    def test_drawdown_with_recovery(self):
        """Win, win, loss, win, win => drawdown period is day2 to day3."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        peak, trough = find_max_drawdown_period(trades)

        # cumulative: 200, 400, -1400, -1200, -1000
        # Only one loss so the max drawdown is from day2 peak (400) to day3 trough (-1400)
        assert peak == trades.index[1]
        assert trough == trades.index[2]

    def test_two_drawdowns_picks_worst(self):
        """When there are two separate drawdowns, the function returns the worst one."""
        records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": False,
            },
            # Recover with many wins
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            },
            # Second drawdown: 2 losses in a row (worse)
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": False,
            },
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": False,
            },
        ]
        df = make_df(records)
        trades = simulate_strategy(df, name="test")
        _, trough = find_max_drawdown_period(trades)

        # First drawdown: 200 -> -1600, dd=-1800
        # After recovery: cumulative reaches 200 + (-1800) + 10*200 = 400
        # Second drawdown: 400 -> 400-3600 = -3200, dd=-3600 (worse)
        # Trough should be the last row (index 13)
        assert trough == trades.index[-1]

    def test_no_drawdown_all_wins(self):
        """All wins means drawdown is always 0; peak and trough are the same."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        peak, trough = find_max_drawdown_period(trades)

        # drawdown is all zeros, idxmin picks the first occurrence
        # peak and trough should be the same or very close
        assert peak == trough

    def test_empty_trades(self):
        """Empty trades returns (None, None)."""
        df = make_df([])
        trades = simulate_strategy(df, name="test")
        peak, trough = find_max_drawdown_period(trades)

        assert peak is None
        assert trough is None

    def test_single_loss(self):
        """Single loss: peak and trough are the same date."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        peak, trough = find_max_drawdown_period(trades)

        # Only one row; trough is that row, peak candidates at that row
        assert peak == trough
        assert peak == trades.index[0]

    def test_immediate_loss_then_wins(self):
        """Loss on day 1 then wins: peak is day 1, trough is day 1."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
            ]
        )
        trades = simulate_strategy(df, name="test")
        peak, trough = find_max_drawdown_period(trades)

        # cumulative: -1800, -1600, -1400, ..., 0
        # running_max: -1800, -1600, -1400, ..., 0 (monotonically increasing)
        # drawdown: 0 everywhere since cumulative == running_max at each point
        # Actually: cummax starts at -1800, then max(-1800, -1600)=-1600, etc.
        # So drawdown = cum - running_max, e.g. day1: -1800 - (-1800) = 0
        # All zeros => peak == trough
        assert peak == trough


# ── print_metrics_table ─────────────────────────────────────


class TestPrintMetricsTable:
    """Smoke tests for print_metrics_table."""

    def test_prints_without_error(self, capsys):
        """print_metrics_table should print output without raising."""
        metrics = {
            "Claude Analysis": {
                "total_pnl": 1000,
                "win_rate": 0.9,
                "profit_factor": 2.0,
                "max_drawdown": -1800,
                "num_trades": 10,
            },
            "Baseline": {
                "total_pnl": -500,
                "win_rate": 0.8,
                "profit_factor": 0.5,
                "max_drawdown": -3600,
                "num_trades": 10,
            },
        }
        print_metrics_table(metrics)

        captured = capsys.readouterr()
        assert "Claude Analysis" in captured.out
        assert "Baseline" in captured.out

    def test_empty_metrics_skipped(self, capsys):
        """Strategies with empty metric dicts should be skipped."""
        metrics = {
            "Empty": {},
            "Valid": {
                "total_pnl": 200,
                "win_rate": 1.0,
                "profit_factor": float("inf"),
                "max_drawdown": 0,
                "num_trades": 1,
            },
        }
        print_metrics_table(metrics)

        captured = capsys.readouterr()
        assert "Valid" in captured.out
        # "Empty" appears as a key but its row is skipped (no P&L line for it)
        # The name might appear in the header area but not as a data row
        assert "$" in captured.out  # at least the Valid row printed


# ── Integration-style tests ─────────────────────────────────


class TestIntegration:
    """End-to-end tests combining simulate + metrics."""

    def test_breakeven_at_nine_to_one(self):
        """At 9:1 risk/reward, 9 wins and 1 loss should break even."""
        records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            }
            for _ in range(9)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": False,
            },
        ]
        df = make_df(records)
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        assert m["total_pnl"] == 0
        assert m["win_rate"] == pytest.approx(0.9)
        assert m["profit_factor"] == pytest.approx(1.0)

    def test_profitable_above_ninety_pct(self):
        """10 wins and 1 loss at 1x sizing: net positive."""
        records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            }
            for _ in range(10)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": False,
            },
        ]
        df = make_df(records)
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        # 10 * 200 - 1 * 1800 = 200
        assert m["total_pnl"] == 200
        assert m["profit_factor"] > 1.0

    def test_unprofitable_below_ninety_pct(self):
        """8 wins and 2 losses at 1x sizing: net negative."""
        records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            }
            for _ in range(8)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": False,
            }
            for _ in range(2)
        ]
        df = make_df(records)
        trades = simulate_strategy(df, name="test")
        m = compute_metrics(trades)

        # 8 * 200 - 2 * 1800 = 1600 - 3600 = -2000
        assert m["total_pnl"] == -2000
        assert m["profit_factor"] < 1.0

    def test_override_contracts_larger_sizing(self):
        """Override to 5 contracts scales both wins and losses."""
        df = make_df(
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                },
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": False,
                },
            ]
        )
        trades = simulate_strategy(df, name="test", override_contracts=5)
        m = compute_metrics(trades)

        assert m["total_pnl"] == (200 * 5) + (-1800 * 5)
        assert m["avg_win"] == 1000
        assert m["avg_loss"] == -9000


# ── plot_equity_curves ─────────────────────────────────────


class TestPlotEquityCurves:
    """Tests for plot_equity_curves."""

    def test_plot_equity_curves_creates_file(self, tmp_path):
        """Plot should create backtest_equity.png in the configured PLOT_DIR."""
        records_win = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "HIGH",
                "structure_correct": True,
            }
            for _ in range(8)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": "HIGH",
                "structure_correct": False,
            }
            for _ in range(2)
        ]
        records_baseline = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            }
            for _ in range(7)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": False,
            }
            for _ in range(3)
        ]
        df_claude = make_df(records_win)
        df_baseline = make_df(records_baseline)
        df_equal = make_df(records_win)

        strategies = {
            "Claude Analysis": simulate_strategy(
                df_claude,
                name="Claude Analysis",
                use_confidence_sizing=True,
            ),
            "Majority Class (CCS)": simulate_strategy(
                df_baseline,
                name="Majority Class (CCS)",
                override_contracts=2,
            ),
            "Equal Size": simulate_strategy(
                df_equal,
                name="Equal Size",
                use_confidence_sizing=False,
            ),
        }
        metrics = {name: compute_metrics(trades) for name, trades in strategies.items()}

        with patch("backtest.PLOT_DIR", tmp_path):
            plot_equity_curves(strategies, metrics)

        png = tmp_path / "backtest_equity.png"
        assert png.exists(), "Expected backtest_equity.png to be created"
        assert png.stat().st_size > 0, "PNG file should not be empty"
        plt.close("all")

    def test_plot_equity_curves_handles_empty_strategy(self, tmp_path):
        """An empty strategy DataFrame should not crash plot_equity_curves."""
        empty_df = make_df([])
        empty_trades = simulate_strategy(empty_df, name="Empty")

        win_records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "MODERATE",
                "structure_correct": True,
            }
            for _ in range(5)
        ]
        valid_df = make_df(win_records)
        valid_trades = simulate_strategy(valid_df, name="Claude Analysis")

        strategies = {
            "Claude Analysis": valid_trades,
            "Empty Strategy": empty_trades,
        }
        metrics = {
            "Claude Analysis": compute_metrics(valid_trades),
            "Empty Strategy": compute_metrics(empty_trades),
        }

        with patch("backtest.PLOT_DIR", tmp_path):
            # Should not raise
            plot_equity_curves(strategies, metrics)

        assert (tmp_path / "backtest_equity.png").exists()
        plt.close("all")


# ── print_report ───────────────────────────────────────────


class TestPrintReport:
    """Tests for print_report."""

    def _build_scenario(self, win_count, loss_count, confidence="MODERATE"):
        """Helper to build df, strategies, and metrics for a scenario."""
        records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": confidence,
                "structure_correct": True,
                "day_range_pts": 15.0,
            }
            for _ in range(win_count)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": confidence,
                "structure_correct": False,
                "day_range_pts": 25.0,
            }
            for _ in range(loss_count)
        ]
        df = make_df(records)

        strategies = {
            "Claude Analysis": simulate_strategy(
                df,
                name="Claude Analysis",
                use_confidence_sizing=True,
            ),
            "Majority Class (CCS)": simulate_strategy(
                df,
                name="Majority Class (CCS)",
                override_structure="CCS",
                override_contracts=2,
            ),
            "Equal Size": simulate_strategy(
                df,
                name="Equal Size",
                use_confidence_sizing=False,
                override_contracts=1,
            ),
        }
        metrics = {name: compute_metrics(trades) for name, trades in strategies.items()}
        return df, strategies, metrics

    def test_print_report_basic(self, capsys):
        """print_report should print the full backtest summary report."""
        df, strategies, metrics = self._build_scenario(13, 2)

        print_report(df, strategies, metrics)

        captured = capsys.readouterr()
        assert "BACKTEST SUMMARY" in captured.out
        assert "Data Overview" in captured.out
        assert "Claude Analysis" in captured.out
        assert "Majority Class (CCS)" in captured.out
        assert "Equal Size" in captured.out
        assert "TAKEAWAY" in captured.out

    def test_print_report_high_win_rate(self, capsys):
        """A 95%+ win rate should produce 'excellent' in the takeaway."""
        # 19 wins, 1 loss = 95% win rate
        df, strategies, metrics = self._build_scenario(19, 1)

        print_report(df, strategies, metrics)

        captured = capsys.readouterr()
        assert "excellent" in captured.out.lower()

    def test_print_report_low_win_rate(self, capsys):
        """An 80% win rate should produce 'below' or 'threshold' in output."""
        # 12 wins, 3 losses = 80% win rate
        df, strategies, metrics = self._build_scenario(12, 3)

        print_report(df, strategies, metrics)

        captured = capsys.readouterr()
        out_lower = captured.out.lower()
        assert "below" in out_lower or "threshold" in out_lower

    def test_print_report_confidence_breakdown(self, capsys):
        """Confidence breakdown section should appear when label_confidence is present."""
        records = (
            [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "HIGH",
                    "structure_correct": True,
                    "day_range_pts": 10.0,
                }
                for _ in range(5)
            ]
            + [
                {
                    "recommended_structure": "PCS",
                    "label_confidence": "MODERATE",
                    "structure_correct": True,
                    "day_range_pts": 12.0,
                }
                for _ in range(5)
            ]
            + [
                {
                    "recommended_structure": "CCS",
                    "label_confidence": "LOW",
                    "structure_correct": False,
                    "day_range_pts": 30.0,
                }
                for _ in range(2)
            ]
        )
        df = make_df(records)

        strategies = {
            "Claude Analysis": simulate_strategy(
                df,
                name="Claude Analysis",
                use_confidence_sizing=True,
            ),
            "Majority Class (CCS)": simulate_strategy(
                df,
                name="Majority Class (CCS)",
                override_structure="CCS",
                override_contracts=2,
            ),
            "Equal Size": simulate_strategy(
                df,
                name="Equal Size",
                use_confidence_sizing=False,
                override_contracts=1,
            ),
        }
        metrics = {name: compute_metrics(trades) for name, trades in strategies.items()}

        print_report(df, strategies, metrics)

        captured = capsys.readouterr()
        assert "Claude Analysis by Confidence" in captured.out
        assert "HIGH" in captured.out
        assert "MODERATE" in captured.out

    def test_print_report_outperforms(self, capsys):
        """When confidence sizing beats the flat baseline, the sizing-only
        takeaway should say so (AUD-H10: not framed as structure selection)."""
        # Claude uses confidence sizing (1x for MODERATE).
        # Majority baseline uses override_contracts=2.
        # With 80% win rate: Claude P&L = 12*200 - 3*1800 = -3000
        # Majority P&L = 12*400 - 3*3600 = -6000 => Claude (sizing) wins.
        df, strategies, metrics = self._build_scenario(12, 3)

        print_report(df, strategies, metrics)

        captured = capsys.readouterr()
        out_lower = captured.out.lower()
        assert "confidence sizing beats" in out_lower
        assert "sizing-only" in out_lower

    def test_print_report_underperforms(self, capsys):
        """When the flat baseline beats confidence sizing, the sizing-only
        takeaway should say so (AUD-H10: not framed as structure selection)."""
        # Use HIGH confidence so Claude trades 2x.
        # Both Claude and baseline trade 2 contracts, so P&L is the same.
        # We need Claude < baseline. Use override_contracts=1 for baseline.
        records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "HIGH",
                "structure_correct": True,
                "day_range_pts": 10.0,
            }
            for _ in range(8)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": "HIGH",
                "structure_correct": False,
                "day_range_pts": 30.0,
            }
            for _ in range(2)
        ]
        df = make_df(records)

        # Claude uses HIGH confidence => 2 contracts.
        # P&L: 8*400 - 2*3600 = 3200 - 7200 = -4000
        strategies = {
            "Claude Analysis": simulate_strategy(
                df,
                name="Claude Analysis",
                use_confidence_sizing=True,
            ),
            # Majority baseline with 1 contract.
            # P&L: 8*200 - 2*1800 = 1600 - 3600 = -2000 => better than Claude
            "Majority Class (CCS)": simulate_strategy(
                df,
                name="Majority Class (CCS)",
                override_structure="CCS",
                override_contracts=1,
            ),
            "Equal Size": simulate_strategy(
                df,
                name="Equal Size",
                use_confidence_sizing=False,
                override_contracts=1,
            ),
        }
        metrics = {name: compute_metrics(trades) for name, trades in strategies.items()}

        print_report(df, strategies, metrics)

        captured = capsys.readouterr()
        out_lower = captured.out.lower()
        assert "baseline beats confidence sizing" in out_lower
        assert "sizing-only" in out_lower

    def test_print_report_sizing_adds_value(self, capsys):
        """When confidence sizing > equal sizing, 'calibration is working' should appear."""
        # HIGH confidence on all wins, LOW on the loss.
        records = [
            {
                "recommended_structure": "CCS",
                "label_confidence": "HIGH",
                "structure_correct": True,
                "day_range_pts": 10.0,
            }
            for _ in range(15)
        ] + [
            {
                "recommended_structure": "CCS",
                "label_confidence": "LOW",
                "structure_correct": False,
                "day_range_pts": 30.0,
            }
            for _ in range(1)
        ]
        df = make_df(records)

        # Claude (confidence sizing): 15 wins at HIGH(2x)=400 each, 1 loss at LOW(1x)=-1800
        # Total: 6000 - 1800 = 4200
        # Equal (1 contract): 15*200 - 1*1800 = 3000 - 1800 = 1200
        # Claude > Equal => sizing adds value
        strategies = {
            "Claude Analysis": simulate_strategy(
                df,
                name="Claude Analysis",
                use_confidence_sizing=True,
            ),
            "Majority Class (CCS)": simulate_strategy(
                df,
                name="Majority Class (CCS)",
                override_structure="CCS",
                override_contracts=2,
            ),
            "Equal Size": simulate_strategy(
                df,
                name="Equal Size",
                use_confidence_sizing=False,
                override_contracts=1,
            ),
        }
        metrics = {name: compute_metrics(trades) for name, trades in strategies.items()}

        print_report(df, strategies, metrics)

        captured = capsys.readouterr()
        assert "calibration is working" in captured.out.lower()


# ── Data loading keeps only complete days ───────────────────────────


def _completeness_frame(values: list[float]) -> pd.DataFrame:
    """A backtest frame, one labeled day per completeness value."""
    dates = pd.date_range("2026-01-05", periods=len(values), freq="B")
    return pd.DataFrame(
        {
            "feature_completeness": values,
            "structure_correct": True,
            "recommended_structure": "IRON CONDOR",
            "label_confidence": "HIGH",
        },
        index=dates,
    )


class TestLoadDataBacktestKeepsCompleteDays:
    """The backtest reads days at 80% completeness or more, like every reader."""

    def test_drops_rows_below_080_and_keeps_080(self, monkeypatch, capsys):
        import backtest

        frame = _completeness_frame([0.08, 0.23, 0.79, 0.80, 0.95])
        queries: list[str] = []
        monkeypatch.setattr(
            backtest, "load_data", lambda query: queries.append(query) or frame
        )

        loaded = backtest.load_data_backtest()

        # 0.08, 0.23 and 0.79 go; 0.80 stays (the threshold is inclusive).
        assert list(loaded.index) == list(frame.index[3:])
        assert len(queries) == 1
        assert "FROM training_features" in queries[0]
        out = capsys.readouterr().out
        assert "Dropped 3 day(s) below 80% completeness" in out
        for day in frame.index[:3]:
            assert f"{day:%Y-%m-%d}" in out

    def test_uses_the_shared_filter_not_a_copy_of_it(self):
        import backtest
        import utils

        assert backtest.filter_by_completeness is utils.filter_by_completeness

    def test_main_exits_cleanly_when_no_day_is_complete(self, monkeypatch, capsys):
        import backtest

        frame = _completeness_frame([0.08] * 10)
        monkeypatch.setattr(backtest, "load_data", lambda query: frame)
        monkeypatch.setattr(
            backtest,
            "simulate_strategy",
            lambda *a, **k: pytest.fail("a strategy ran with no complete day"),
        )

        with pytest.raises(SystemExit):
            backtest.main()

        out = capsys.readouterr().out
        assert "Dropped 10 day(s) below 80% completeness" in out
        assert "Only 0 rows loaded" in out
