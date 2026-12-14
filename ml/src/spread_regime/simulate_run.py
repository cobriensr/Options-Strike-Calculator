"""Phase 3's run: price every day with `simulate`, write `trades.parquet` and
print the run summary.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Phase 3: spread simulation"). `simulate.py` holds the trade rules; this module
picks the days, reads their inputs, and owns the summary and the command line.
Imports run one way: simulate_run imports simulate, never the reverse.

Run from `ml/`:

    .venv/Scripts/python -m src.spread_regime.simulate_run run
    .venv/Scripts/python -m src.spread_regime.simulate_run run --data-dir <dir>

It reads local files only, one day at a time, in one process.

Days: only manifest `ok` days, minus early-close days (11-27 closes before the
14:30 exit). Each skipped day is logged with its reason and gets no rows. The
IS/OOS split belongs to Phase 4.

Exit codes: 0 ok; 1 a missing or inconsistent input (no manifest or
day_features, a day_features column missing, an ok day with no extract or no
readings row, an `i_known_at` that is not an HH:MM minute by 14:30, or no day
to simulate), checked before any day is simulated; 2 a bad argument.
"""

from __future__ import annotations

import argparse
import sys
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from time import monotonic

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

from src.spread_regime import manage
from src.spread_regime.extract import (
    DEFAULT_DATA_DIR,
    STATUS_OK,
    extract_path,
    load_manifest,
    write_atomic,
)
from src.spread_regime.features import FEATURES_FILE
from src.spread_regime.pricing import LARGE_SHIFT_POINTS, NAN
from src.spread_regime.simulate import (
    ENTRIES,
    H3_STRUCTURE,
    HOLD_1430,
    NO_SETTLEMENT,
    SETTLEMENT,
    SIDES,
    STRUCTURES,
    TRADES_FILE,
    read_day,
    simulate_day,
    trades_frame,
)

EXIT_ERROR = 1

# The day_features columns the run reads.
DAY_READ_COLUMNS = [
    "date",
    "early_close",
    "close_ct",
    "settle_s",
    "r_fires",
    "i_known_at",
]


def _log(line: str = "") -> None:
    print(line, flush=True)


# ── The run ─────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class SkippedDay:
    date: str
    key: str  # counted in the summary
    detail: str  # logged with the day


def _counts(counter: Counter) -> str:
    return ", ".join(f"{key} {counter[key]}" for key in sorted(counter))


def _day_line(day: str, rows: list[dict]) -> str:
    hold = [row for row in rows if row["exit_policy"] == HOLD_1430]
    traded = ", ".join(
        f"{structure} {sum(not r['skipped'] for r in hold if r['structure'] == structure)}"
        f"/{len(ENTRIES)}"
        for structure in STRUCTURES
    )
    return f"{day} entries traded: {traded}"


def _pairs(table: pd.DataFrame, first: str, second: str, number: str = "d") -> str:
    """'structure a / b' for every structure, from two columns of a per-structure sum."""
    return ", ".join(
        f"{s} {table.loc[s, first]:{number}} / {table.loc[s, second]:{number}}"
        for s in STRUCTURES
    )


def summary_lines(trades: pd.DataFrame, skipped_days: list[SkippedDay]) -> list[str]:
    """The run's closing summary: aggregates only, no per-day value."""
    by_reason = Counter(day.key for day in skipped_days)
    head = f"days: {trades['date'].nunique()} simulated, {len(skipped_days)} skipped"
    lines = [head + (f" ({_counts(by_reason)})" if by_reason else "")]

    hold = trades.loc[trades["exit_policy"] == HOLD_1430]
    lines.append("entries, held to 14:30 (traded, then skipped by reason):")
    for structure in STRUCTURES:
        for entry in ENTRIES:
            cell = hold.loc[(hold["structure"] == structure) & (hold["entry"] == entry)]
            reasons = Counter(cell.loc[cell["skipped"], "skip_reason"])
            line = (
                f"  {structure} {entry}: traded {int((~cell['skipped']).sum())}, "
                f"skipped {sum(reasons.values())}"
            )
            lines.append(line + (f" ({_counts(reasons)})" if reasons else ""))

    settle = trades.loc[trades["exit_policy"] == SETTLEMENT]
    lines.append(
        "settlement rows skipped for no settlement spot: "
        f"{int((settle['skip_reason'] == NO_SETTLEMENT).sum())}"
    )
    sums = hold.groupby("structure", sort=False)[
        [
            "clipped_mid",
            "clipped_nat",
            "exit_stale_legs",
            "entry_unshifted_legs",
            "exit_unshifted_legs",
            "entry_large_shift_legs",
            "exit_large_shift_legs",
            "pnl_net_mid",
            "pnl_net_mid_unaligned",
            "clips_below_0_mid",
            "clips_above_10_mid",
            "clips_below_0_nat",
            "clips_above_10_nat",
            "marked_minutes",
            "unmarked_minutes",
            "mark_unshifted_legs",
        ]
    ].sum()
    lines.append(
        "clipped closes at 14:30, mid / natural: "
        + _pairs(sums, "clipped_mid", "clipped_nat")
    )
    for pricing, name in (("mid", "mid"), ("nat", "natural")):
        lines.append(
            "clips at 14:30 under hold_1430, below 0 / above 10 (a condor counts "
            f"each side and its total), {name}: "
            + _pairs(sums, f"clips_below_0_{pricing}", f"clips_above_10_{pricing}")
        )
    lines.append(
        "exit_stale_legs at 14:30: "
        + ", ".join(f"{s} {int(sums.loc[s, 'exit_stale_legs'])}" for s in STRUCTURES)
    )
    lines.append(
        "legs not shifted to the spot, entry / exit: "
        + _pairs(sums, "entry_unshifted_legs", "exit_unshifted_legs")
    )
    lines.append(
        f"legs shifted more than {LARGE_SHIFT_POINTS:g} pt, entry / exit: "
        + _pairs(sums, "entry_large_shift_legs", "exit_large_shift_legs")
    )
    lines.append(
        "hold_1430 mid net total, aligned / unaligned: "
        + _pairs(sums, "pnl_net_mid", "pnl_net_mid_unaligned", ".2f")
    )
    # The strike search is per entry, so one structure's rows count it once.
    searches = hold.loc[hold["structure"] == "put_spread"]
    lines.append(
        "candidates dropped for a delta over 5 minutes old: "
        f"put {int(searches['put_old_delta_drops'].sum())}, "
        f"call {int(searches['call_old_delta_drops'].sum())}"
    )
    lines.append("chosen short strike's distance from spot, points:")
    for kind in SIDES:
        rows = hold.loc[hold["structure"] == f"{kind}_spread"]
        for entry in ENTRIES:
            cell = rows.loc[rows["entry"] == entry]
            distance = (cell[f"{kind}_short"] - cell["spot_entry"]).abs().dropna()
            if distance.empty:
                lines.append(f"  {kind} {entry}: none chosen")
                continue
            q1, median, q3 = distance.quantile([0.25, 0.5, 0.75])
            lines.append(
                f"  {kind} {entry}: median {median:.1f}, IQR {q1:.1f}-{q3:.1f} "
                f"(n={len(distance)})"
            )
    return lines + _managed_lines(trades, hold, sums)


def _minute_of(clock: str) -> int:
    hours, minutes = clock.split(":")
    return int(hours) * 60 + int(minutes)


def _clock_of(minute: float) -> str:
    """A minute of the day as "HH:MM"; a median between two minutes ends in ":30"."""
    whole = int(minute)
    return f"{whole // 60:02d}:{whole % 60:02d}" + (":30" if minute != whole else "")


def _managed_lines(
    trades: pd.DataFrame, hold: pd.DataFrame, sums: pd.DataFrame
) -> list:
    """The summary's stop_2x, H3 and mark lines (`hold` and `sums` are the
    hold_1430 rows and their per-structure sums)."""
    stop = trades.loc[(trades["exit_policy"] == manage.STOP_2X) & ~trades["skipped"]]
    lines = [
        "stop_2x, traded entries stopped (a condor when either side stops), and the "
        "median stop minute of the spreads stopped:"
    ]
    for structure, kinds in STRUCTURES.items():
        for entry in ENTRIES:
            cell = stop.loc[(stop["structure"] == structure) & (stop["entry"] == entry)]
            flags = {kind: cell[f"{kind}_stopped"] for kind in kinds}
            stopped = pd.concat(list(flags.values()), axis=1).any(axis=1)
            minutes = [
                _minute_of(clock)
                for kind in kinds
                for clock in cell.loc[flags[kind], f"{kind}_exit_time"]
            ]
            line = f"  {structure} {entry}: stopped {int(stopped.sum())} of {len(cell)}"
            if len(kinds) > 1:
                line += (
                    " (" + ", ".join(f"{k} {int(flags[k].sum())}" for k in kinds) + ")"
                )
            if minutes:
                line += f", median {_clock_of(float(np.median(minutes)))}"
            lines.append(line)

    h3 = trades.loc[trades["exit_policy"] == manage.H3_MANAGED]
    reasons = Counter(h3.drop_duplicates("date")["h3_fire_reason"].dropna())
    lines.append(
        f"H3: days fired {sum(reasons.values())} of {h3['date'].nunique()} "
        f"(R {reasons['R']}, I {reasons['I']}, R+I {reasons['R+I']}); "
        "put entries skipped by h3_skip "
        f"{int((h3['skip_reason'] == manage.H3_SKIP).sum())}; put spreads closed "
        f"early {int((~h3['skipped'] & h3['h3_fire_time'].notna()).sum())}"
    )

    lines.append(
        "marked / unmarked minutes under hold_1430: "
        + _pairs(sums, "marked_minutes", "unmarked_minutes")
    )
    lines.append(
        "leg marks not shifted to the spot under hold_1430: "
        + ", ".join(
            f"{s} {int(sums.loc[s, 'mark_unshifted_legs'])}" for s in STRUCTURES
        )
    )
    mae = hold.loc[~hold["skipped"]].groupby("structure")["mae_mid"].median()
    lines.append(
        "median mae_mid under hold_1430: "
        + ", ".join(f"{s} {mae.get(s, NAN):.2f}" for s in STRUCTURES)
    )

    net = trades.groupby(["structure", "exit_policy"])["pnl_net_mid"].sum()
    policies = (HOLD_1430, manage.STOP_2X, manage.H3_MANAGED)
    lines.append(
        "mid net total, "
        + " / ".join(policies)
        + ": "
        + ", ".join(
            f"{s} "
            + " / ".join(
                f"{net.get((s, policy), 0.0):.2f}"
                for policy in policies
                if policy != manage.H3_MANAGED or s == H3_STRUCTURE
            )
            for s in STRUCTURES
        )
    )
    return lines


def _plan(
    data_dir: Path,
) -> (
    tuple[list[str], list[SkippedDay], dict[str, dict], dict[str, manage.Fire | None]]
    | None
):
    """The days to simulate, the days skipped, the day readings and each
    simulated day's H3 firing time; None (after logging why) when an input is
    missing or inconsistent, which includes a day_features file without one of
    `DAY_READ_COLUMNS` and an `i_known_at` that `manage.h3_fire` rejects."""
    manifest_path = data_dir / "manifest.csv"
    if not manifest_path.exists():
        _log(f"no manifest at {manifest_path}: run extract first")
        return None
    features_path = data_dir / FEATURES_FILE
    if not features_path.exists():
        _log(f"no {FEATURES_FILE} at {features_path}: run features build first")
        return None
    present = set(pq.read_schema(features_path).names)
    missing = [name for name in DAY_READ_COLUMNS if name not in present]
    if missing:
        _log(
            f"{FEATURES_FILE} at {features_path} lacks {', '.join(missing)}: "
            "run features build"
        )
        return None
    manifest = load_manifest(manifest_path)
    readings = pd.read_parquet(features_path, columns=DAY_READ_COLUMNS)
    by_day = {row["date"]: row for row in readings.to_dict("records")}

    days: list[str] = []
    skipped: list[SkippedDay] = []
    fires: dict[str, manage.Fire | None] = {}
    problems: list[str] = []
    for day in sorted(manifest):
        entry = manifest[day]
        if entry["status"] != STATUS_OK:
            detail = f"manifest {entry['status']}" + (
                f" ({entry['reason']})" if entry["reason"] else ""
            )
            skipped.append(SkippedDay(day, f"manifest_{entry['status']}", detail))
            continue
        if day not in by_day:
            problems.append(f"{day}: no row in {FEATURES_FILE}: run features build")
            continue
        if not extract_path(data_dir, day).exists():
            problems.append(
                f"{day}: the manifest says ok but {extract_path(data_dir, day)} is missing"
            )
            continue
        reading = by_day[day]
        if reading["early_close"]:
            detail = f"early close at {reading['close_ct']} CT"
            skipped.append(SkippedDay(day, "early_close", detail))
            continue
        try:
            fires[day] = manage.h3_fire(day, reading["r_fires"], reading["i_known_at"])
        except ValueError as error:
            problems.append(str(error))
            continue
        days.append(day)
    for problem in problems:
        _log(problem)
    if problems:
        return None
    if not days:
        _log("no day to simulate")
        return None
    return days, skipped, by_day, fires


def run(data_dir: Path) -> int:
    """Write `trades.parquet` for every simulated day. Returns the exit code."""
    plan = _plan(data_dir)
    if plan is None:
        return EXIT_ERROR
    days, skipped, readings, fires = plan
    started = monotonic()
    rows: list[dict] = []
    for day in days:
        reading = readings[day]
        day_rows = simulate_day(
            day,
            read_day(extract_path(data_dir, day)),
            settle_s=float(reading["settle_s"]),
            close_ct=str(reading["close_ct"]),
            fire=fires[day],
        )
        rows.extend(day_rows)
        _log(_day_line(day, day_rows))
    for day in skipped:
        _log(f"{day.date} skipped: {day.detail}")
    trades = trades_frame(rows)
    target = data_dir / TRADES_FILE
    write_atomic(trades, target)
    _log(f"wrote {target} ({len(trades)} rows, {monotonic() - started:.0f}s)")
    _log("")
    for line in summary_lines(trades, skipped):
        _log(line)
    return 0


# ── Command line ────────────────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Price the morning credit spreads (spread-regime Phase 3)."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser(
        "run", help="write trades.parquet from the extracts and day_features"
    )
    command.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    args = parser.parse_args(argv)
    return run(args.data_dir)


if __name__ == "__main__":
    sys.exit(main())
