"""Tests for src.spread_regime.report: the columns it reads, the command line
and the report modules' one-way import graph."""

from __future__ import annotations

import ast
import hashlib
import re
import subprocess
import sys
import types
from pathlib import Path

import ledger_fakes
import pandas as pd
import pytest
from spread_regime_report_fixtures import (
    IS_DATES,
    MISSING_G_DAY,
    NAN,
    OOS_DATES,
    trade_row,
    write_study,
)

from research_ledger import constants, ledger
from research_ledger.store import LedgerError
from src.spread_regime import (
    features,
    report,
    report_plots,
    report_rules,
    report_stats,
    simulate,
)

ML_DIR = Path(__file__).resolve().parents[1]
SLUG = "credit-spread-regime"


def recorded_runs(ledger_store):
    """Each run of the study the in-memory ledger holds, as (start, finish)."""
    return ledger_fakes.runs(ledger_store.client, SLUG)


def assert_the_run_ended_in_error(ledger_store, *, runs_made=1):
    """`main` returned 1, so the last of its `runs_made` runs finished `error` with
    the ExitCode the block marks (wiring rule 9)."""
    found = recorded_runs(ledger_store)
    assert len(found) == runs_made
    finish = found[-1][1]
    assert finish is not None
    assert finish["status"] == "error"
    assert finish["error"] == {"type": "ExitCode", "message": "1"}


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


def test_run_writes_both_reports_and_the_three_plots(
    tmp_path, monkeypatch, capsys, ledger_store
):
    data = tmp_path / "data"
    write_study(data)
    plots = tmp_path / "plots"
    monkeypatch.setattr(report_plots, "PLOT_DIR", plots)
    out = tmp_path / "out"
    declared = ledger_fakes.spy_on_observe_all_history(monkeypatch)
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 0
    assert len(declared) == 1
    tracked = sorted(out.glob("credit-spread-regime-backtest-*[0-9].md"))
    companion = sorted(out.glob("credit-spread-regime-backtest-*-days.md"))
    curve = sorted(out.glob("credit-spread-regime-backtest-*-days-cumulative.png"))
    assert len(tracked) == 1
    assert len(companion) == 1
    # The dated day curve sits beside the companion, not with the tracked plots.
    assert len(curve) == 1
    assert curve[0].name == companion[0].name.replace(".md", "-cumulative.png")
    assert {path.name for path in plots.iterdir()} == set(report_rules.PLOT_FILES)
    assert "deep-negative cut" in capsys.readouterr().out

    [(start, finish)] = recorded_runs(ledger_store)
    assert start["mode"] == "exploratory"
    assert start["params"] == {
        "command": "run",
        "data_dir": str(data),
        "out_dir": str(out),
    }
    assert start["declared_window"] == {"start": None, "end": None}
    assert start["seeds"] == [report_rules.SEED]
    assert finish["status"] == "ok"
    assert finish["error"] is None
    # Both parquet files are read whole, so the run observes all history.
    assert finish["observed_window"] is None
    assert [variant["name"] for variant in finish["variants"]] == list(
        report_stats.HYPOTHESES
    )
    assert set(finish["metrics"]) == {
        "deep_cut",
        "vix1d_cut_low",
        "vix1d_cut_high",
        "verdicts",
    }
    assert set(finish["metrics"]["verdicts"]) == set(report_stats.HYPOTHESES)
    # The run keeps the two reports, the day curve and the three plots, as written.
    written = {
        path.name: path for path in (*tracked, *companion, *curve, *plots.iterdir())
    }
    assert {kept["name"] for kept in finish["attachments"]} == set(written)
    for kept in finish["attachments"]:
        body = written[kept["name"]].read_bytes()
        assert kept["size"] == len(body)
        assert kept["sha256"] == hashlib.sha256(body).hexdigest()


def test_run_refuses_an_out_dir_the_ledger_could_not_keep_before_it_writes(
    tmp_path, monkeypatch, ledger_store
):
    # The reports must stay inside the ledger's attachment roots, so a folder
    # elsewhere is refused up front: nothing is read, written or plotted.
    allowed = tmp_path / "allowed"
    monkeypatch.setattr(constants, "ATTACHMENT_ROOTS", (allowed,))
    data = tmp_path / "data"
    write_study(data)
    plots = tmp_path / "plots"
    monkeypatch.setattr(report_plots, "PLOT_DIR", plots)
    out = tmp_path / "elsewhere"
    with pytest.raises(LedgerError, match="outside docs/tmp/"):
        report.main(["run", "--data-dir", str(data), "--out-dir", str(out)])
    assert not out.exists()
    assert not plots.exists()
    [(_, finish)] = recorded_runs(ledger_store)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerError"
    assert finish["variants"] == []
    assert finish["attachments"] == []


def test_a_command_line_error_records_nothing(ledger_store):
    # `--help` and a usage error exit before the run block opens.
    with pytest.raises(SystemExit):
        report.main(["--help"])
    with pytest.raises(SystemExit):
        report.main(["nonsense"])
    assert recorded_runs(ledger_store) == []


def test_a_failure_inside_the_study_is_recorded_and_still_raised(
    tmp_path, monkeypatch, ledger_store
):
    data = tmp_path / "data"
    write_study(data)
    monkeypatch.setattr(report_plots, "PLOT_DIR", tmp_path / "plots")

    def explode(*_):
        raise RuntimeError("the analysis broke")

    monkeypatch.setattr(report, "analyze", explode)
    out = tmp_path / "out"
    with pytest.raises(RuntimeError, match="the analysis broke"):
        report.main(["run", "--data-dir", str(data), "--out-dir", str(out)])
    [(_, finish)] = recorded_runs(ledger_store)
    assert finish["status"] == "error"
    assert finish["error"] == {
        "type": "RuntimeError",
        "message": "the analysis broke",
    }
    assert finish["attachments"] == []


def test_an_attachment_the_ledger_refuses_leaves_the_run_with_no_metrics(
    tmp_path, monkeypatch, ledger_store
):
    data = tmp_path / "data"
    write_study(data)
    monkeypatch.setattr(report_plots, "PLOT_DIR", tmp_path / "plots")
    kept: list[Path] = []

    def keep_two_then_refuse(self, path, *args, **kwargs):
        if len(kept) == 2:
            raise LedgerError("attachment refused")
        kept.append(path)

    monkeypatch.setattr(ledger.Run, "attach", keep_two_then_refuse)
    out = tmp_path / "out"
    with pytest.raises(LedgerError, match="attachment refused"):
        report.main(["run", "--data-dir", str(data), "--out-dir", str(out)])
    # The run got as far as attaching, so the headline figures are not recorded before
    # the files they describe are all kept.
    assert len(kept) == 2
    [(_, finish)] = recorded_runs(ledger_store)
    assert finish["status"] == "error"
    assert finish["error"] == {"type": "LedgerError", "message": "attachment refused"}
    assert finish["metrics"] == {}


@pytest.mark.parametrize(
    "name", [simulate.TRADES_FILE, features.FEATURES_FILE, "manifest.csv"]
)
def test_run_with_a_missing_input_file_exits_1_and_names_it(
    tmp_path, monkeypatch, capsys, ledger_store, name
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
    assert_the_run_ended_in_error(ledger_store)


@pytest.mark.parametrize(
    ("name", "missing"),
    [
        (simulate.TRADES_FILE, ["pnl_net_mid"]),
        (simulate.TRADES_FILE, ["h3_fire_time", "mae_mid"]),
        (simulate.TRADES_FILE, ["exit_stale_legs", "pnl_gross_mid"]),
        (simulate.TRADES_FILE, ["pnl_pct_risk_mid", "call_old_delta_drops"]),
        (features.FEATURES_FILE, ["g_norm"]),
    ],
)
def test_run_with_a_missing_column_exits_1_and_names_it(
    tmp_path, monkeypatch, capsys, ledger_store, name, missing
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
    assert_the_run_ended_in_error(ledger_store)


def report_order(missing: list[str], name: str) -> list[str]:
    """The missing names in the order the report lists its columns."""
    columns = (
        report_rules.TRADE_READ_COLUMNS
        if name == simulate.TRADES_FILE
        else report_rules.DAY_READ_COLUMNS
    )
    return [column for column in columns if column in missing]


def test_run_with_inconsistent_trades_exits_1_and_says_why(
    tmp_path, monkeypatch, capsys, ledger_store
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
    assert_the_run_ended_in_error(ledger_store, runs_made=1)

    other = tmp_path / "other"
    write_study(other)
    day_features = pd.read_parquet(other / features.FEATURES_FILE)
    day_features = day_features.loc[day_features["date"] != IS_DATES[3]]
    day_features.to_parquet(other / features.FEATURES_FILE, index=False)
    assert report.main(["run", "--data-dir", str(other), "--out-dir", str(out)]) == 1
    assert "trade days with no day_features.parquet row: 1" in capsys.readouterr().out
    assert_the_run_ended_in_error(ledger_store, runs_made=2)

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
    assert_the_run_ended_in_error(ledger_store, runs_made=3)

    third = tmp_path / "third"
    write_study(third)
    path = third / simulate.TRADES_FILE
    trades = pd.read_parquet(path)
    trades.loc[trades.index[~trades["skipped"]][0], "pnl_net_nat"] = NAN
    trades.to_parquet(path, index=False)
    assert report.main(["run", "--data-dir", str(third), "--out-dir", str(out)]) == 1
    assert "traded rows with a missing P&L: 1" in capsys.readouterr().out
    assert not out.exists()
    assert_the_run_ended_in_error(ledger_store, runs_made=4)

    # The gross day P&L is a plain sum too, so its columns are held to the same.
    gross = tmp_path / "gross"
    write_study(gross)
    path = gross / simulate.TRADES_FILE
    trades = pd.read_parquet(path)
    trades.loc[trades.index[trades["skipped"]][0], "pnl_gross_nat"] = 3.0
    trades.loc[trades.index[~trades["skipped"]][0], "pnl_gross_mid"] = NAN
    trades.to_parquet(path, index=False)
    assert report.main(["run", "--data-dir", str(gross), "--out-dir", str(out)]) == 1
    printed = capsys.readouterr().out
    assert "skipped rows with a non-zero P&L: 1" in printed
    assert "traded rows with a missing P&L: 1" in printed
    assert not out.exists()
    assert_the_run_ended_in_error(ledger_store, runs_made=5)


@pytest.mark.parametrize("skipped_hold", [False, True])
def test_run_refuses_a_traded_entry_with_no_settlement_row(
    tmp_path, monkeypatch, capsys, ledger_store, skipped_hold
):
    # Every traded 14:30 row needs its settlement row: the companion's worked
    # example reads it. A skipped entry closes nothing, so it needs none.
    monkeypatch.setattr(report_plots, "PLOT_DIR", tmp_path / "plots")
    data = tmp_path / "data"
    write_study(data)
    path = data / simulate.TRADES_FILE
    trades = pd.read_parquet(path)
    hold = trades["exit_policy"] == simulate.HOLD_1430
    first = trades.loc[hold & (trades["skipped"] == skipped_hold)].iloc[0]
    settlement = (
        (trades["date"] == first["date"])
        & (trades["entry"] == first["entry"])
        & (trades["structure"] == first["structure"])
        & (trades["exit_policy"] == simulate.SETTLEMENT)
    )
    assert settlement.sum() == 1
    trades.loc[~settlement].to_parquet(path, index=False)
    out = tmp_path / "out"
    code = report.main(["run", "--data-dir", str(data), "--out-dir", str(out)])
    printed = capsys.readouterr().out
    said = "traded hold_1430 rows with no settlement row: 1"
    if skipped_hold:
        assert code == 0
        assert said not in printed
        [(_, finish)] = recorded_runs(ledger_store)
        assert finish["status"] == "ok"
    else:
        assert code == 1
        assert said in printed
        assert not out.exists()
        assert_the_run_ended_in_error(ledger_store)


def _hold_out_a_v_day(day_features: pd.DataFrame, calm: pd.Series) -> None:
    """Every OOS day with a G reading in the middle VIX1D tercile but one calm
    positive-G day, alone in the high tercile: a 1-day group, held out, that
    sits in H1a's other days and H2's positive days."""
    oos = day_features["date"].isin(OOS_DATES) & (day_features["date"] != MISSING_G_DAY)
    is_days = day_features["date"].isin(IS_DATES)
    day_features.loc[oos, "vix1d_open"] = day_features.loc[
        is_days, "vix1d_open"
    ].median()
    lone = day_features.index[oos & calm & (day_features["g_norm"] > 0)][0]
    day_features.loc[lone, "vix1d_open"] = 100.0


def _hold_out_an_is_h3_day(day_features: pd.DataFrame, calm: pd.Series) -> None:
    """One IS day H3 fired on loses its G reading: a 1-day missing group,
    held out, that only H3 reads."""
    is_days = day_features["date"].isin(IS_DATES)
    fired = day_features.index[is_days & ~calm][0]
    day_features.loc[fired, ["g_norm", "g_raw"]] = NAN


def _hold_out_two_deep_days(day_features: pd.DataFrame, calm: pd.Series) -> None:
    """Out of sample, two calm days deep negative and the rest positive: a
    2-day deep group, held out, inside H1a, H1b and H2."""
    oos = day_features["date"].isin(OOS_DATES) & (day_features["date"] != MISSING_G_DAY)
    day_features.loc[oos, "g_norm"] = 0.3
    deep = day_features.index[oos & calm][:2]
    day_features.loc[deep, "g_norm"] = -0.9


@pytest.mark.parametrize(
    ("hold_out", "said"),
    [
        (_hold_out_a_v_day, "H1a OOS 1 day, H2 OOS 1 day"),
        (_hold_out_an_is_h3_day, "H3 IS 1 day"),
        (_hold_out_two_deep_days, "H1a OOS 2 days, H1b OOS 2 days, H2 OOS 2 days"),
    ],
)
def test_run_refuses_a_held_out_day_inside_a_hypothesis_group(
    tmp_path, monkeypatch, capsys, ledger_store, hold_out, said
):
    # The tracked tables hold the day out, but a hypothesis group's mean beside
    # them would still carry it, so the run stops before writing anything.
    data = tmp_path / "data"
    write_study(data)
    path = data / features.FEATURES_FILE
    day_features = pd.read_parquet(path)
    fired = day_features["r_fires"].astype("boolean").fillna(False).astype(bool)
    calm = ~fired & day_features["i_known_at"].isna()
    hold_out(day_features, calm)
    day_features.to_parquet(path, index=False)
    plots = tmp_path / "plots"
    monkeypatch.setattr(report_plots, "PLOT_DIR", plots)
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    printed = capsys.readouterr().out
    assert f"held out of the tracked P&L sit inside hypothesis groups: {said}." in (
        printed
    )
    # Counts and hypotheses only: no date.
    assert re.findall(r"\d{4}-\d{2}-\d{2}", printed) == []
    assert not out.exists()
    assert not plots.exists()
    assert_the_run_ended_in_error(ledger_store)
    # The hypotheses were all tested before the refusal, so the run names them. It
    # printed no summary figure and kept no file, so it records no metric.
    [(_, finish)] = recorded_runs(ledger_store)
    assert [variant["name"] for variant in finish["variants"]] == list(
        report_stats.HYPOTHESES
    )
    assert finish["metrics"] == {}
    assert finish["attachments"] == []


# ── Where the companion may land ────────────────────────────────────────────


def git_work_tree(root: Path, ignored: str) -> Path:
    """A real git work tree at `root` whose .gitignore ignores `ignored`/."""
    root.mkdir()
    subprocess.run(
        ["git", "init", "-q", str(root)], check=True, capture_output=True, timeout=60
    )
    (root / ".gitignore").write_text(f"{ignored}/\n", encoding="utf-8")
    return root


@pytest.mark.parametrize("place", ["open", "open/deeper"])
def test_run_refuses_an_out_dir_in_a_work_tree_where_git_would_track_the_companion(
    tmp_path, monkeypatch, capsys, ledger_store, place
):
    data = tmp_path / "data"
    write_study(data)
    repo = git_work_tree(tmp_path / "repo", "ignored")
    plots = tmp_path / "plots"
    monkeypatch.setattr(report_plots, "PLOT_DIR", plots)
    out = repo / place
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    printed = capsys.readouterr().out
    assert "-days.md" in printed
    assert "not git-ignored" in printed
    # The advice names the one folder the ledger can keep reports from.
    assert "pick an --out-dir under docs/tmp/" in printed
    assert "outside the repo" not in printed
    assert not out.exists()
    assert not plots.exists()
    assert_the_run_ended_in_error(ledger_store)


def test_run_refuses_an_out_dir_where_git_would_track_the_day_curve(
    tmp_path, monkeypatch, capsys, ledger_store
):
    # Git ignores the companion here but not the dated curve beside it, so
    # nothing is written.
    data = tmp_path / "data"
    write_study(data)
    repo = git_work_tree(tmp_path / "repo", "ignored")
    (repo / ".gitignore").write_text("*-days.md\n", encoding="utf-8")
    plots = tmp_path / "plots"
    monkeypatch.setattr(report_plots, "PLOT_DIR", plots)
    out = repo / "reports"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    printed = capsys.readouterr().out
    assert "-days-cumulative.png: it is inside a git work tree and not git-ignored" in (
        printed
    )
    assert "-days.md:" not in printed
    assert not out.exists()
    assert not plots.exists()
    assert_the_run_ended_in_error(ledger_store)


@pytest.mark.parametrize(
    ("place", "made"), [("ignored", False), ("ignored/deeper", True)]
)
def test_run_writes_the_companion_where_git_ignores_it(
    tmp_path, monkeypatch, place, made
):
    # Git is asked from the nearest folder that exists: the work tree's root,
    # or the ignored folder itself once it is there.
    data = tmp_path / "data"
    write_study(data)
    repo = git_work_tree(tmp_path / "repo", "ignored")
    if made:
        (repo / "ignored").mkdir()
    monkeypatch.setattr(report_plots, "PLOT_DIR", tmp_path / "plots")
    out = repo / place
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 0
    assert len(list(out.glob("credit-spread-regime-backtest-*-days.md"))) == 1


def test_run_writes_the_companion_inside_the_git_folder_which_nothing_tracks(
    tmp_path, monkeypatch
):
    data = tmp_path / "data"
    write_study(data)
    repo = git_work_tree(tmp_path / "repo", "ignored")
    monkeypatch.setattr(report_plots, "PLOT_DIR", tmp_path / "plots")
    out = repo / ".git" / "reports"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 0
    assert len(list(out.glob("credit-spread-regime-backtest-*-days.md"))) == 1


@pytest.mark.parametrize(
    ("answers", "said"),
    [
        # rev-parse fails for a reason other than "not a git repository".
        ([(128, "", "fatal: detected dubious ownership in repository\n")], "dubious"),
        # Inside a work tree, but check-ignore itself fails.
        ([(0, "true\n", ""), (128, "", "fatal: bad pathspec\n")], "bad pathspec"),
        # No git on the PATH, or one that may not be run.
        (
            [FileNotFoundError(2, "No such file or directory", "git")],
            "git could not be run: [Errno 2] No such file or directory: 'git'",
        ),
        (
            [PermissionError(13, "Permission denied", "git")],
            "git could not be run: [Errno 13] Permission denied: 'git'",
        ),
        # A git that hangs, on either question.
        (
            [subprocess.TimeoutExpired(["git", "rev-parse"], 60)],
            "git could not be run: Command '['git', 'rev-parse']' timed out after "
            "60 seconds",
        ),
        (
            [(0, "true\n", ""), subprocess.TimeoutExpired(["git", "check-ignore"], 60)],
            "git could not be run: Command '['git', 'check-ignore']' timed out after "
            "60 seconds",
        ),
    ],
)
def test_run_refuses_when_git_cannot_say_whether_the_companion_is_ignored(
    tmp_path, monkeypatch, capsys, ledger_store, answers, said
):
    # A git that cannot answer leaves the question open, so nothing is written.
    data = tmp_path / "data"
    write_study(data)
    plots = tmp_path / "plots"
    monkeypatch.setattr(report_plots, "PLOT_DIR", plots)
    replies = iter(answers)

    def git(args, **_):
        answer = next(replies)
        if isinstance(answer, Exception):
            raise answer
        code, out, err = answer
        return subprocess.CompletedProcess(args, code, out, err)

    # Only the report's own `subprocess` is replaced. Patching `subprocess.run`
    # itself would also answer the ledger's git calls for the run record, and
    # use up the replies meant for the report.
    monkeypatch.setattr(
        report,
        "subprocess",
        types.SimpleNamespace(run=git, TimeoutExpired=subprocess.TimeoutExpired),
    )
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    assert said in capsys.readouterr().out
    assert not out.exists()
    assert not plots.exists()
    assert_the_run_ended_in_error(ledger_store)
