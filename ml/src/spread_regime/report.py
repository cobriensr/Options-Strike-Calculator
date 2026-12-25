"""Phase 4 of the credit-spread backtest: test the regime hypotheses, write the report.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Samples", "Regime readings", "Hypotheses", "Phase 4"), with the Task 4 brief's
rulings folded into the rules in report_rules.py.

Inputs, read-only local files in `<data-dir>`: `trades.parquet` (Phase 3),
`day_features.parquet` (Phase 2) and `manifest.csv` (Phase 1). VIX1D arrives as
day_features' `vix1d_open` (Phase 2 read vix1d.csv), so the CSV is not read here.

Outputs:
  <out-dir>/credit-spread-regime-backtest-<run date>.md       aggregates only; it stays
      local under docs/tmp/ and is not committed
  <out-dir>/credit-spread-regime-backtest-<run date>-days.md  every per-day table;
      docs/tmp/ is gitignored and this file is never added
  <out-dir>/credit-spread-regime-backtest-<run date>-days-cumulative.png  the
      dated day curve over every day; local only, like the companion
  ml/plots/spread-regime/*.png                                 three aggregate plots

Run from `ml/`:

    .venv/Scripts/python -m src.spread_regime.report run \
        --data-dir <dir> --out-dir <repo>/docs/tmp

The run date is today's CT date. It reads local files only, in one process.

Modules, imported one way (each only from those before it):
  report_rules      samples, thresholds, labels, the columns read
  report_stats      bootstrap, sensitivity, the hypotheses' tests, BH, verdict
  report_analysis   day P&L, buckets, terciles, `analyze`, descriptive helpers
  report_format     shared number and table formatting
  report_sections   the tracked report's descriptive sections
  report_tracked    the tracked report
  report_companion  the per-day companion
  report_plots      the three plots and the local day curve
  report            inputs, consistency checks, `run` and the command line

The aggregate files (the report and the three plots) carry no dated per-day value: no
date but the sample bounds and the run date, and no per-day P&L or reading by
date; the distribution plot and the cumulative plot both show undated per-day
P&L. No cell rests on fewer than `MIN_TRACKED_DAYS` days (its values would be
one or two days'), and the descriptive P&L holds out any day in such a group of
a printed partition, so no total less the groups shown gives it away.

Exit codes: 0 ok; 1 a missing or inconsistent input (no file, a column missing,
a trade day with no day_features row, a skipped row with P&L, a traded row
without it, a traded hold_1430 row with no settlement row), a day held out of
the tracked P&L that sits inside a hypothesis group, or a companion or
day-curve path inside a git work tree that git does not ignore (or a git that
cannot say, or cannot be run), found before anything is written; 2 a bad
argument.

Every run is recorded in the research ledger (study `credit-spread-regime`; see
ml/src/research_ledger/README.md): a start record before the first read, and a
finish record with the four hypotheses as variants, the summary figures as
metrics and the two reports, the day curve and the three plots as attachments.
The ledger can only keep files under docs/tmp/, ml/experiments/ and ml/plots/, so
`--out-dir` must lie under docs/tmp/: any other folder raises before anything is
read or written. A run that returns 1 is recorded as an error.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

import pandas as pd
import pyarrow.parquet as pq

from src.spread_regime.extract import (
    CHICAGO,
    DEFAULT_DATA_DIR,
    REPO_ROOT,
    load_manifest,
    utc_now,
)
from src.spread_regime.features import FEATURES_FILE
from src.spread_regime.report_analysis import (
    Analysis,
    analyze,
)
from src.spread_regime.report_companion import companion_report
from src.spread_regime.report_plots import write_day_curve, write_plots
from src.spread_regime.report_rules import (
    BUCKET_LABELS,
    DAY_READ_COLUMNS,
    G_BUCKETS,
    MISSING,
    SAMPLES,
    SEED,
    TRADE_READ_COLUMNS,
)
from src.spread_regime.report_stats import HYPOTHESES, group_dates
from src.spread_regime.report_tracked import (
    excluded_text,
    tracked_report,
)
from src.spread_regime.simulate import HOLD_1430, SETTLEMENT, TRADES_FILE

# `python -m src.spread_regime.report` runs from ml/, which puts `src` on the path
# but not ml/src, where research_ledger lives. Append, never insert: ml/src must
# not shadow a module of ml/ itself.
_ML_SRC = str(Path(__file__).resolve().parents[1])
if _ML_SRC not in sys.path:
    sys.path.append(_ML_SRC)

from research_ledger import research_run
from research_ledger.ledger import Run

MANIFEST_FILE = "manifest.csv"
REPORT_STEM = "credit-spread-regime-backtest"
DEFAULT_OUT_DIR = REPO_ROOT / "docs" / "tmp"
EXIT_ERROR = 1
STUDY = "credit-spread-regime"


def _log(line: str = "") -> None:
    print(line, flush=True)


# ── Inputs ──────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Inputs:
    trades: pd.DataFrame
    features: pd.DataFrame
    manifest: dict[str, dict[str, str]]


def load_inputs(data_dir: Path) -> Inputs | None:
    """The three inputs, or None (after logging why) when one is missing or
    inconsistent. Each parquet's schema is read before any of its rows."""
    for name, columns, hint in (
        (TRADES_FILE, TRADE_READ_COLUMNS, "run simulate_run"),
        (FEATURES_FILE, DAY_READ_COLUMNS, "run features build"),
    ):
        path = data_dir / name
        if not path.exists():
            _log(f"no {name} at {path}: {hint} first")
            return None
        present = set(pq.read_schema(path).names)
        missing = [column for column in columns if column not in present]
        if missing:
            _log(f"{name} at {path} lacks {', '.join(missing)}: {hint}")
            return None
    manifest_path = data_dir / MANIFEST_FILE
    if not manifest_path.exists():
        _log(f"no {MANIFEST_FILE} at {manifest_path}: run extract first")
        return None
    try:
        manifest = load_manifest(manifest_path)
    except ValueError as error:
        _log(str(error))
        return None
    trades = pd.read_parquet(data_dir / TRADES_FILE, columns=TRADE_READ_COLUMNS)
    day_features = pd.read_parquet(data_dir / FEATURES_FILE, columns=DAY_READ_COLUMNS)
    problems = _inconsistencies(trades, day_features)
    for problem in problems:
        _log(problem)
    return None if problems else Inputs(trades, day_features, manifest)


def _inconsistencies(trades: pd.DataFrame, day_features: pd.DataFrame) -> list[str]:
    """What makes the inputs unusable for a plain day sum and a reading join."""
    problems = []
    orphans = sorted(set(trades["date"]) - set(day_features["date"]))
    if orphans:
        problems.append(
            f"{TRADES_FILE}: trade days with no {FEATURES_FILE} row: {len(orphans)} "
            f"(first {orphans[0]}): run features build"
        )
    pnl = trades[["pnl_net_mid", "pnl_net_nat", "pnl_gross_mid", "pnl_gross_nat"]]
    stray = trades["skipped"] & (pnl != 0).any(axis=1)
    if stray.any():
        problems.append(
            f"{TRADES_FILE}: skipped rows with a non-zero P&L: {int(stray.sum())}; "
            "a skipped entry must carry $0 so a day's P&L is a plain sum"
        )
    blank = ~trades["skipped"] & pnl.isna().any(axis=1)
    if blank.any():
        problems.append(
            f"{TRADES_FILE}: traded rows with a missing P&L: {int(blank.sum())}"
        )
    # The companion's worked example reads a traded entry's settlement row.
    entry = ["date", "entry", "structure"]
    held = trades.loc[(trades["exit_policy"] == HOLD_1430) & ~trades["skipped"]]
    settled = trades.loc[trades["exit_policy"] == SETTLEMENT]
    unsettled = ~pd.MultiIndex.from_frame(held[entry]).isin(
        pd.MultiIndex.from_frame(settled[entry])
    )
    if unsettled.any():
        problems.append(
            f"{TRADES_FILE}: traded {HOLD_1430} rows with no {SETTLEMENT} row: "
            f"{int(unsettled.sum())}: run simulate_run"
        )
    return problems


# ── Run ─────────────────────────────────────────────────────────────────────


def summary_lines(analysis: Analysis) -> list[str]:
    """The run's closing lines: aggregates only."""
    days = analysis.days
    low, high = analysis.v_cuts
    lines = [
        "deep-negative cut (12th percentile of IS g_norm, numpy linear): "
        f"{analysis.deep_cut:.4f}",
        f"VIX1D tercile cuts (IS, numpy linear): {low:.2f}, {high:.2f}",
    ]
    for sample in SAMPLES:
        here = days.loc[days["sample"] == sample.name]
        counts = here["bucket"].value_counts()
        lines.append(
            f"{sample.name}: {len(here)} days; "
            + ", ".join(
                f"{BUCKET_LABELS[b]} {int(counts.get(b, 0))}"
                for b in (*G_BUCKETS, MISSING)
            )
        )
    lines.append(f"excluded: {excluded_text(analysis.excluded)}")
    for key in HYPOTHESES:
        lines.append(f"{key}: {analysis.verdicts[key]}")
    return lines


def summary_metrics(analysis: Analysis) -> dict[str, object]:
    """The run's headline figures for the ledger: the cuts and verdicts that
    `summary_lines` prints. Aggregates only, like the report."""
    low, high = analysis.v_cuts
    return {
        "deep_cut": analysis.deep_cut,
        "vix1d_cut_low": low,
        "vix1d_cut_high": high,
        "verdicts": {key: analysis.verdicts[key] for key in HYPOTHESES},
    }


def held_out_in_hypotheses(analysis: Analysis) -> list[str]:
    """Each hypothesis and sample whose groups hold a day the tracked P&L holds
    out, as "H1a OOS 1 day": counts only, never a date. The report prints every
    hypothesis group's day count and, from 3 days, its mean, so a held-out day
    inside one could be differenced back out of the tables."""
    found = []
    for sample in SAMPLES:
        here = analysis.days.loc[analysis.days["sample"] == sample.name]
        for key in HYPOTHESES:
            n = len(analysis.held_out.intersection(group_dates(key, here)))
            if n:
                found.append(f"{key} {sample.name} {n} day{'' if n == 1 else 's'}")
    return found


def run_date() -> str:
    """Today's date in Chicago, "YYYY-MM-DD"."""
    return utc_now().astimezone(CHICAGO).date().isoformat()


def _git(cwd: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", "-C", str(cwd), *args],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def companion_exposure(path: Path) -> str | None:
    """Why git could pick up the companion at `path`, or None when it is safe:
    outside any work tree, or inside one and git-ignored. Git's own ignore
    rules decide, asked from the nearest folder that exists. A git that cannot
    answer, or cannot be run at all (missing, not runnable, or past its
    timeout), leaves the question open, so that is a reason too."""
    base = path.parent
    while not base.exists() and base != base.parent:
        base = base.parent
    try:
        inside = _git(base, "rev-parse", "--is-inside-work-tree")
        if inside.returncode != 0:
            if "not a git repository" in inside.stderr:
                return None
            return f"git could not say where it is: {inside.stderr.strip()}"
        if inside.stdout.strip() != "true":
            return None
        relative = str(path.relative_to(base))
        ignored = _git(base, "check-ignore", "-q", "--", relative)
    except (OSError, subprocess.TimeoutExpired) as error:
        return f"git could not be run: {error}"
    if ignored.returncode == 0:
        return None
    if ignored.returncode == 1:
        return "it is inside a git work tree and not git-ignored"
    return f"git could not check it: {ignored.stderr.strip()}"


def run(data_dir: Path, out_dir: Path, record: Run) -> int:
    """Write the tracked report, its companion, the plots and the day curve, and
    keep them with `record`, the ledger's run. Returns the exit code; an input
    problem, or a companion or day curve git could pick up, stops it before
    anything is written."""
    today = run_date()
    tracked = out_dir / f"{REPORT_STEM}-{today}.md"
    companion = out_dir / f"{REPORT_STEM}-{today}-days.md"
    curve = out_dir / f"{REPORT_STEM}-{today}-days-cumulative.png"
    for private in (companion, curve):
        exposure = companion_exposure(private)
        if exposure is not None:
            _log(
                f"{private}: {exposure}. The per-day companion and its day curve "
                "must never be committed: pick an --out-dir under docs/tmp/"
            )
            return EXIT_ERROR
    inputs = load_inputs(data_dir)
    # Both parquet files are read whole, whatever the dates in them.
    record.observe_all_history()
    if inputs is None:
        return EXIT_ERROR
    try:
        analysis = analyze(inputs.trades, inputs.features, inputs.manifest)
    except ValueError as error:
        _log(str(error))
        return EXIT_ERROR
    # `analyze` has tested every hypothesis, so the run tried them all, whether or
    # not it goes on to write.
    for key, hypothesis in HYPOTHESES.items():
        record.variant(key, params={"claim": hypothesis.claim, "test": hypothesis.test})
    inside = held_out_in_hypotheses(analysis)
    if inside:
        _log(
            f"days held out of the tracked P&L sit inside hypothesis groups: "
            f"{', '.join(inside)}. The tables leave them out, but a group's mean "
            "beside them would still carry their P&L, so nothing is written"
        )
        return EXIT_ERROR
    out_dir.mkdir(parents=True, exist_ok=True)
    tracked.write_text(tracked_report(analysis, today), encoding="utf-8", newline="\n")
    companion.write_text(
        companion_report(analysis, today), encoding="utf-8", newline="\n"
    )
    _log(f"wrote {tracked}")
    _log(f"wrote {companion} (local only: never add it to git)")
    plots = write_plots(analysis)
    write_day_curve(analysis, curve)
    _log(f"wrote {curve} (local only: never add it to git)")
    for written in (tracked, companion, curve, *plots):
        record.attach(written)
    # The summary figures are what the report prints, recorded once every file is kept, so
    # a run that refused above, or failed to keep one, records none.
    record.metrics(summary_metrics(analysis))
    for line in summary_lines(analysis):
        _log(line)
    return 0


# ── Command line ────────────────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Test the regime hypotheses and write the report "
        "(spread-regime Phase 4)."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser(
        "run", help="write the report, its companion and the plots"
    )
    command.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    command.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    args = parser.parse_args(argv)
    params = {
        name: str(value) if isinstance(value, Path) else value
        for name, value in vars(args).items()
    }
    with research_run(
        STUDY, params=params, declared_window=(None, None), seed=SEED
    ) as record:
        record.require_attachable_dir(args.out_dir)
        code = run(args.data_dir, args.out_dir, record)
        if code:
            record.mark_error("ExitCode", str(code))
    return code


if __name__ == "__main__":
    sys.exit(main())
