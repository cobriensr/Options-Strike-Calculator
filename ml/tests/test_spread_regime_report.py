"""Tests for src.spread_regime.report: the columns it reads, the command line
and the report modules' one-way import graph."""

from __future__ import annotations

import ast
import subprocess
import sys
from pathlib import Path

import pandas as pd
import pytest
from spread_regime_report_fixtures import (
    IS_DATES,
    NAN,
    trade_row,
    write_study,
)

from src.spread_regime import (
    features,
    report,
    report_plots,
    report_rules,
    simulate,
)

ML_DIR = Path(__file__).resolve().parents[1]

# ── Columns ─────────────────────────────────────────────────────────────────


def test_the_report_reads_only_columns_phases_2_and_3_write():
    assert set(report_rules.TRADE_READ_COLUMNS) <= set(simulate.TRADE_COLUMNS)
    assert set(report_rules.DAY_READ_COLUMNS) <= set(features.DAY_COLUMNS)
    assert set(trade_row()) == set(report_rules.TRADE_READ_COLUMNS)


# ── The import graph ────────────────────────────────────────────────────────

# Each module may import only the ones before it, so no cycle can form and
# nothing imports report.py back.
REPORT_MODULES = (
    "report_rules",
    "report_stats",
    "report_analysis",
    "report_format",
    "report_sections",
    "report_tracked",
    "report_companion",
    "report_plots",
    "report",
)


def report_imports(module: str) -> set[str]:
    """The report modules `module` imports anywhere in its source."""
    path = ML_DIR / "src" / "spread_regime" / f"{module}.py"
    found = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.ImportFrom) and node.module == "src.spread_regime":
            found |= {alias.name for alias in node.names}
        elif isinstance(node, ast.ImportFrom) and node.module:
            found.add(node.module.removeprefix("src.spread_regime."))
        elif isinstance(node, ast.Import):
            found |= {
                alias.name.removeprefix("src.spread_regime.") for alias in node.names
            }
    return found & set(REPORT_MODULES)


@pytest.mark.parametrize("position", range(len(REPORT_MODULES)))
def test_each_report_module_imports_only_the_ones_before_it(position):
    module = REPORT_MODULES[position]
    assert report_imports(module) <= set(REPORT_MODULES[:position]), module


def test_importing_the_report_modules_in_order_never_loads_a_later_one():
    # A fresh interpreter, the way the CLI runs: after each import, the loaded
    # report modules are exactly that one and the ones before it.
    code = (
        "import importlib, sys\n"
        f"for name in {list(REPORT_MODULES)!r}:\n"
        "    importlib.import_module('src.spread_regime.' + name)\n"
        "    print(sorted(m.rsplit('.', 1)[1] for m in sys.modules\n"
        "                 if m.startswith('src.spread_regime.report')))\n"
    )
    done = subprocess.run(
        [sys.executable, "-c", code],
        cwd=ML_DIR,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout.splitlines() == [
        str(sorted(REPORT_MODULES[: position + 1]))
        for position in range(len(REPORT_MODULES))
    ]


# ── The command line ────────────────────────────────────────────────────────


def test_run_writes_both_reports_and_the_three_plots(tmp_path, monkeypatch, capsys):
    data = tmp_path / "data"
    write_study(data)
    plots = tmp_path / "plots"
    monkeypatch.setattr(report_plots, "PLOT_DIR", plots)
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 0
    tracked = sorted(out.glob("credit-spread-regime-backtest-*[0-9].md"))
    companion = sorted(out.glob("credit-spread-regime-backtest-*-days.md"))
    assert len(tracked) == 1
    assert len(companion) == 1
    assert {path.name for path in plots.iterdir()} == set(report_rules.PLOT_FILES)
    assert "deep-negative cut" in capsys.readouterr().out


@pytest.mark.parametrize(
    "name", [simulate.TRADES_FILE, features.FEATURES_FILE, "manifest.csv"]
)
def test_run_with_a_missing_input_file_exits_1_and_names_it(
    tmp_path, monkeypatch, capsys, name
):
    data = tmp_path / "data"
    write_study(data)
    (data / name).unlink()
    monkeypatch.setattr(report_plots, "PLOT_DIR", tmp_path / "plots")
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    assert name in capsys.readouterr().out
    assert not out.exists()
    assert not (tmp_path / "plots").exists()


@pytest.mark.parametrize(
    ("name", "missing"),
    [
        (simulate.TRADES_FILE, ["pnl_net_mid"]),
        (simulate.TRADES_FILE, ["h3_fire_time", "mae_mid"]),
        (features.FEATURES_FILE, ["g_norm"]),
    ],
)
def test_run_with_a_missing_column_exits_1_and_names_it(
    tmp_path, monkeypatch, capsys, name, missing
):
    data = tmp_path / "data"
    write_study(data)
    path = data / name
    pd.read_parquet(path).drop(columns=missing).to_parquet(path, index=False)
    monkeypatch.setattr(report_plots, "PLOT_DIR", tmp_path / "plots")
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    expected = ", ".join(report_order(missing, name))
    assert f"{path} lacks {expected}" in capsys.readouterr().out
    assert not out.exists()


def report_order(missing: list[str], name: str) -> list[str]:
    """The missing names in the order the report lists its columns."""
    columns = (
        report_rules.TRADE_READ_COLUMNS
        if name == simulate.TRADES_FILE
        else report_rules.DAY_READ_COLUMNS
    )
    return [column for column in columns if column in missing]


def test_run_with_inconsistent_trades_exits_1_and_says_why(
    tmp_path, monkeypatch, capsys
):
    monkeypatch.setattr(report_plots, "PLOT_DIR", tmp_path / "plots")
    data = tmp_path / "data"
    write_study(data)
    path = data / simulate.TRADES_FILE
    trades = pd.read_parquet(path)
    first_skip = trades.index[trades["skipped"]][0]
    trades.loc[first_skip, "pnl_net_mid"] = 12.5
    trades.to_parquet(path, index=False)
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    assert "skipped rows with a non-zero P&L: 1" in capsys.readouterr().out

    other = tmp_path / "other"
    write_study(other)
    day_features = pd.read_parquet(other / features.FEATURES_FILE)
    day_features = day_features.loc[day_features["date"] != IS_DATES[3]]
    day_features.to_parquet(other / features.FEATURES_FILE, index=False)
    assert report.main(["run", "--data-dir", str(other), "--out-dir", str(out)]) == 1
    assert "trade days with no day_features.parquet row: 1" in capsys.readouterr().out

    blank = tmp_path / "blank"
    write_study(blank)
    path = blank / simulate.TRADES_FILE
    trades = pd.read_parquet(path)
    first_traded = trades.index[~trades["skipped"]][0]
    trades.loc[first_traded, "pnl_net_nat"] = NAN
    trades.to_parquet(path, index=False)
    assert report.main(["run", "--data-dir", str(blank), "--out-dir", str(out)]) == 1
    assert "traded rows with a missing P&L: 1" in capsys.readouterr().out
    assert not out.exists()

    third = tmp_path / "third"
    write_study(third)
    path = third / simulate.TRADES_FILE
    trades = pd.read_parquet(path)
    trades.loc[trades.index[~trades["skipped"]][0], "pnl_net_nat"] = NAN
    trades.to_parquet(path, index=False)
    assert report.main(["run", "--data-dir", str(third), "--out-dir", str(out)]) == 1
    assert "traded rows with a missing P&L: 1" in capsys.readouterr().out
    assert not out.exists()
