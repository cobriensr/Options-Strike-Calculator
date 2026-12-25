#!/usr/bin/env python
"""Outcome-conditioned combinatorial feature mining for lottery fires.

Phase 1 of the lottery outcome-mining + lineage spec
(docs/superpowers/specs/lottery-outcome-mining-and-lineage-2026-05-22.md).

Queries the 90 days up to --as-of (default: today) of aligned single-leg
fires (`lottery_scoring.SINGLE_LEG_FILTER`, the population the refit trains on),
computes a 7-element feature tuple per fire from the ACTIVE weights (read from
the store; a failed read ends the run, with no fallback), then scans all 2- and
3-feature sub-tuples for combinations that lift winners (outcome_pct >= 50) or
losers (outcome_pct <= -50) beyond the marginal threshold.

Writes a daily Markdown report to:
  docs/tmp/lottery-composite-candidates-{as-of date}.md   (or --out-dir)

Every run is recorded in the research ledger (ml/src/research_ledger, study
`lottery-outcome-mining`), a write-once run log in R2 that fails closed: the
arguments, the window it asked for (it also reads the active weights, which carry
no date, so the record shows all history), each combination it scanned as a
variant, the figures of the report and the report it wrote. A run that ends in error is
recorded too; --help and a usage error record nothing. Run by the nightly (its
run id in the environment) the script is a child: it records nothing itself and
leaves a summary file for the parent.

Usage:
    ml/.venv/Scripts/python scripts/mine_outcome_patterns.py [--as-of YYYY-MM-DD] [--out-dir DIR]
"""

from __future__ import annotations

import argparse
import os
import sys
from datetime import date, timedelta
from itertools import combinations
from pathlib import Path

import pandas as pd
import psycopg2

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = ROOT / ".env.local"
REPORT_DIR = ROOT / "docs" / "tmp"

# `_cli_paths.load_env_file` reads ENV_FILE into os.environ (DATABASE_URL); a
# missing file is fine, the nightly service has none. `_report_weights` reads
# the active weights and puts ml/src on sys.path, which the two imports from
# there below rely on.
sys.path.insert(0, str(ROOT / "scripts"))
from _cli_paths import load_env_file  # noqa: E402
from _report_weights import load_active_weights  # noqa: E402
from lottery_scoring import SINGLE_LEG_FILTER  # noqa: E402
from score_components import assign_quintile  # noqa: E402

# `_report_weights` has put ml/src on sys.path, so the run log (ml/src/research_ledger),
# which records every run of this script, imports here.
from research_ledger import research_run  # noqa: E402
from research_ledger.ledger import Run  # noqa: E402

STUDY = "lottery-outcome-mining"  # the slug in research_ledger.registry.STUDIES

# How far back from --as-of the query reads, both ends inclusive. The query, the window the
# run declares to the ledger and every line the script prints or writes take it from here;
# only the docstrings repeat the number by hand.
WINDOW_DAYS = 90

# ---------------------------------------------------------------------------
# SQL fetch: TRAINING_FILTER_SQL's population (ml/src/lottery_scoring.py) except
# for its inversion_version test and its `NEW_RULE_FROM` date floor, left out on
# purpose: this report only reports, nothing acts on it, and it mixes the old and
# the new exit rule: the history is not redone, so a fire before 2026-12-11 keeps
# the old rule's value for good
# (spec docs/superpowers/specs/2026-12-09-lottery-exit-fix-design.md).
# The refits and the weights training count only version 2 values.
# ---------------------------------------------------------------------------

FETCH_QUERY = f"""
SELECT
    id,
    date,
    underlying_symbol,
    option_type,
    tod,
    dte,
    trigger_vol_to_oi_window,
    gamma_at_trigger,
    trigger_ask_pct,
    realized_flow_inversion_pct,
    realized_eod_pct,
    peak_ceiling_pct,
    cum_ncp_at_fire,
    cum_npp_at_fire
FROM lottery_finder_fires
WHERE
    date >= %(as_of)s::date - INTERVAL '{WINDOW_DAYS} days'
    AND date <= %(as_of)s::date
    AND cum_ncp_at_fire IS NOT NULL
    AND cum_npp_at_fire IS NOT NULL
    AND (
        (option_type = 'C' AND cum_ncp_at_fire > cum_npp_at_fire)
        OR (option_type = 'P' AND cum_npp_at_fire > cum_ncp_at_fire)
    )
    AND {SINGLE_LEG_FILTER}
    AND COALESCE(realized_flow_inversion_pct, realized_eod_pct) IS NOT NULL
ORDER BY id
"""


def connect():
    """Open the Neon connection (the unpooled DSN when there is one)."""
    db_url = os.environ.get("DATABASE_URL_UNPOOLED") or os.environ.get("DATABASE_URL")
    if not db_url:
        sys.exit("DATABASE_URL not set")

    print("Connecting to database...")
    return psycopg2.connect(db_url, sslmode="require")


def fetch_fires(conn, as_of: date, run: Run) -> pd.DataFrame:
    """Fetch aligned, filtered fires and return with outcome_pct column.

    The window is the 90 days ending on `as_of`, both ends inclusive, so a run
    for a session never reads a fire dated after it, whenever it runs. The
    dates of every row the query returns go to the run before the bug-row
    filter below drops any: the fires were read, filtered or not.
    """
    print("Fetching fires...")
    df = pd.read_sql_query(FETCH_QUERY, conn, params={"as_of": as_of})
    run.observe_dates(df["date"])
    print(f"Fetched {len(df):,} rows before final filter")

    # Outcome column: prefer flow_inversion, fall back to eod
    df["outcome_pct"] = df["realized_flow_inversion_pct"].combine_first(
        df["realized_eod_pct"]
    )

    # Drop 0.5%-enrichment-bug rows
    pre = len(df)
    mask_bug = (
        df["realized_flow_inversion_pct"].notna()
        & df["peak_ceiling_pct"].notna()
        & (df["realized_flow_inversion_pct"] > df["peak_ceiling_pct"] * 1.05)
    )
    df = df[~mask_bug].copy()
    dropped = pre - len(df)
    if dropped:
        print(f"Dropped {dropped:,} enrichment-bug rows (flow_inv > peak*1.05)")

    print(f"Final sample: {len(df):,} fires")
    return df


# ---------------------------------------------------------------------------
# Feature tuple construction
# ---------------------------------------------------------------------------


def build_feature_tuples(df: pd.DataFrame, weights: dict) -> pd.DataFrame:
    """
    Add one categorical column per feature dimension to df.

    Quintile features map continuous values to int labels 0-4 using
    assign_quintile() from score_components. NULL continuous values are
    encoded as the string "null" (not dropped).

    Returned df has columns: ticker, tod, dte, vol_oi_q, gamma_q,
    ask_pct_q, option_type — all as strings (uniform categorical type).
    """
    f = weights["features"]

    # Categorical features: keep as-is (DTE capped at 3 to match model)
    out = pd.DataFrame(index=df.index)
    out["ticker"] = df["underlying_symbol"].astype(str)
    out["tod"] = df["tod"].astype(str)
    out["dte"] = df["dte"].clip(upper=3).astype(int).astype(str)
    out["option_type"] = df["option_type"].astype(str)

    # Quintile features: int label or "null"
    vol_bounds = f["vol_oi_quintile_boundaries"]
    gamma_bounds = f["gamma_quintile_boundaries"]
    ask_pct_bounds = f["ask_pct_quintile_boundaries"]

    out["vol_oi_q"] = df["trigger_vol_to_oi_window"].apply(
        lambda v: _quintile_str_with(v, vol_bounds)
    )
    out["gamma_q"] = df["gamma_at_trigger"].apply(
        lambda v: _quintile_str_with(v, gamma_bounds)
    )
    out["ask_pct_q"] = df["trigger_ask_pct"].apply(
        lambda v: _quintile_str_with(v, ask_pct_bounds)
    )

    # Outcome
    out["outcome_pct"] = df["outcome_pct"].values
    return out


def _quintile_str_with(val, bounds: list[float]) -> str:
    """Map a single value to a quintile string label, or 'null'."""
    q = assign_quintile(val if pd.notna(val) else None, bounds)
    return "null" if q is None else str(q)


# ---------------------------------------------------------------------------
# Mining algorithm
# ---------------------------------------------------------------------------

FEATURE_KEYS = ["ticker", "tod", "dte", "vol_oi_q", "gamma_q", "ask_pct_q", "option_type"]
WIN_THRESHOLD = 50.0   # outcome_pct >= 50 => winner
LOSS_THRESHOLD = -50.0  # outcome_pct <= -50 => loser
MIN_SUPPORT = 10        # minimum n_winners OR n_losers for a combo to qualify
MARGINAL_DELTA = 1.0    # combo must beat the appropriate singleton by at least this much
# Raised from 0.3 → 1.0 after first run: the 0.3 threshold passed 2,055
# candidates but the top picks were 14/14-winner overfits where the ticker
# singleton was already very high-lift. 1.0 requires a substantial
# interaction-effect lift on top of the best-singleton component.


def _label_flags(df: pd.DataFrame) -> tuple[pd.Series, pd.Series]:
    """Return boolean Series for winners and losers."""
    is_winner = df["outcome_pct"] >= WIN_THRESHOLD
    is_loser = df["outcome_pct"] <= LOSS_THRESHOLD
    return is_winner, is_loser


def _singleton_extremes(
    combo_keys: tuple[str, ...],
    combo_vals: tuple[str, ...],
    singleton_scores: dict[tuple, float],
) -> tuple[float, float]:
    """
    Return (max_singleton_net, min_singleton_net) over the combo's components.

    Used for the directional marginal filter:
      - Winning combos must exceed max_singleton_net + MARGINAL_DELTA
      - Losing combos must fall below min_singleton_net - MARGINAL_DELTA

    Without the directional split, losing combos can never pass because
    `combo_net - max_singleton_net` is always negative when combo_net is
    very negative — the bug that produced "0 losing candidates" in the
    first run.
    """
    nets = [
        singleton_scores.get((k, v), 0.0)
        for k, v in zip(combo_keys, combo_vals)
    ]
    return max(nets), min(nets)


def scan_combos(
    df: pd.DataFrame,
    is_winner: pd.Series,
    is_loser: pd.Series,
    p_win: float,
    p_loss: float,
    singleton_scores: dict[tuple, float],
    combo_size: int,
) -> tuple[list[dict], int, int, list[str]]:
    """
    Scan all sub-tuples of `combo_size` features.

    Returns (results, n_scanned, n_passed_support, labels) — results is the
    list of dicts for combos that pass both support and the directional
    marginal threshold. labels is the label of every combination scanned, in
    scan order, those the gates turn away included, so len(labels) is
    n_scanned.
    """
    results = []
    labels: list[str] = []
    feature_pairs = list(combinations(FEATURE_KEYS, combo_size))
    n_scanned = 0
    n_passed_support = 0

    for feat_tuple in feature_pairs:
        # Group by the combination of feature values
        grouped = df.groupby(list(feat_tuple))
        for val_tuple, grp in grouped:
            if not isinstance(val_tuple, tuple):
                val_tuple = (val_tuple,)
            val_strs = tuple(str(v) for v in val_tuple)

            n_combo = len(grp)
            n_win = int(is_winner[grp.index].sum())
            n_loss = int(is_loser[grp.index].sum())

            n_scanned += 1
            combo_label = " & ".join(
                f"{k}={v}" for k, v in zip(feat_tuple, val_strs)
            )
            labels.append(combo_label)

            # Support gate: at least MIN_SUPPORT winners OR losers
            if n_win < MIN_SUPPORT and n_loss < MIN_SUPPORT:
                continue

            n_passed_support += 1

            lift_win = (n_win / n_combo) / p_win if p_win > 0 else 0.0
            lift_loss = (n_loss / n_combo) / p_loss if p_loss > 0 else 0.0
            net_score = lift_win - lift_loss

            best_single, worst_single = _singleton_extremes(
                feat_tuple, val_strs, singleton_scores
            )
            # Directional marginal filter: winning combos must beat the best
            # singleton; losing combos must fall below the worst singleton.
            if net_score >= 0:
                marginal = net_score - best_single
            else:
                marginal = worst_single - net_score
            if marginal < MARGINAL_DELTA:
                continue

            results.append(
                {
                    "combo": combo_label,
                    "feat_tuple": feat_tuple,
                    "val_tuple": val_strs,
                    "n_total": n_combo,
                    "n_winners": n_win,
                    "n_losers": n_loss,
                    "lift_win": round(lift_win, 3),
                    "lift_loss": round(lift_loss, 3),
                    "net_score": round(net_score, 3),
                    "best_singleton_net": round(best_single, 3),
                    "marginal": round(marginal, 3),
                }
            )

    return results, n_scanned, n_passed_support, labels


# ---------------------------------------------------------------------------
# Report rendering
# ---------------------------------------------------------------------------

TOP_N = 25
WINNING_COLS = [
    "Combo", "n total", "n winners", "n losers",
    "lift_win", "lift_loss", "net_score", "best singleton net", "marginal",
]


def _row_to_md(r: dict) -> str:
    return (
        f"| {r['combo']} "
        f"| {r['n_total']} "
        f"| {r['n_winners']} "
        f"| {r['n_losers']} "
        f"| {r['lift_win']:.3f} "
        f"| {r['lift_loss']:.3f} "
        f"| {r['net_score']:.3f} "
        f"| {r['best_singleton_net']:.3f} "
        f"| {r['marginal']:.3f} |"
    )


def _table_header() -> str:
    cols = "| " + " | ".join(WINNING_COLS) + " |"
    sep = "| " + " | ".join(["---"] * len(WINNING_COLS)) + " |"
    return cols + "\n" + sep


def render_report(
    as_of: date,
    version: str,
    model_version: str,
    n_total: int,
    n_winners: int,
    n_losers: int,
    n_scanned: int,
    n_passed_support: int,
    winning: list[dict],
    losing: list[dict],
) -> str:
    """Render the full Markdown report string."""
    date_str = as_of.strftime("%Y-%m-%d")

    # Determine summary stats
    n_win_candidates = len(winning)
    n_loss_candidates = len(losing)

    if n_win_candidates == 0 and n_loss_candidates == 0:
        summary_action = (
            "No marginal interaction effects detected above the noise floor. "
            "Consider lowering the marginal threshold to 0.15 to detect weaker "
            "interactions, or accept that the additive linear model captures most "
            "of the signal already."
        )
    else:
        top_win = winning[0]["combo"] if winning else "none"
        summary_action = (
            f"Top winning composite is '{top_win}' — "
            f"review for overlap with V2 model features before adding weight. "
            f"Losing composites indicate negative-weight overlays to test."
        )

    lines: list[str] = [
        f"# Lottery composite candidates — {date_str}",
        "",
        "Trigger: nightly mine_outcome_patterns.py",
        f"Active lottery weights: {version} (model_version {model_version})",
        f"Sample: the {WINDOW_DAYS} days up to {date_str}, aligned single-leg (n={n_total:,}) | "
        f"winners (>=50%) = {n_winners:,} | losers (<=-50%) = {n_losers:,}",
        f"Mining threshold: support >= {MIN_SUPPORT}, "
        f"net_score lift over best singleton >= {MARGINAL_DELTA}",
        "",
        "## Top 25 winning composites (high lift_win, low lift_loss)",
        "",
    ]

    if winning:
        lines.append(_table_header())
        for r in winning[:TOP_N]:
            lines.append(_row_to_md(r))
    else:
        lines.append("_No winning composites passed both the support and marginal thresholds._")

    lines += [
        "",
        "## Top 25 losing composites (high lift_loss, low lift_win)",
        "",
    ]

    if losing:
        lines.append(_table_header())
        for r in losing[:TOP_N]:
            lines.append(_row_to_md(r))
    else:
        lines.append("_No losing composites passed both the support and marginal thresholds._")

    lines += [
        "",
        "## Summary",
        "",
        f"- Total combinations scanned: {n_scanned:,} ({n_passed_support:,} passed support threshold)",
        f"- New winning candidates not already in V2 model: {n_win_candidates}",
        f"- New losing candidates suggesting negative-weight overlays: {n_loss_candidates}",
        f"- Suggested next action: {summary_action}",
        "",
    ]

    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--as-of",
        type=date.fromisoformat,
        default=None,
        metavar="YYYY-MM-DD",
        help=f"Session date: the {WINDOW_DAYS}-day window ends here and names the report "
        "(default: today).",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=REPORT_DIR,
        help="Where the report is written (default: docs/tmp under the repo root).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    as_of = args.as_of or date.today()
    # What was typed, as the run resolved it: the session the window ends on is the day the
    # run is for even when --as-of was left out (it then means today), a folder as its text.
    params = {"as_of": as_of, "out_dir": str(args.out_dir)}
    # The run opens after the arguments parse, so --help and a usage error write nothing, and
    # before the env file and the first read, so a failure in either ends the run in error.
    # The window is the one the query bounds, both ends inclusive.
    with research_run(
        STUDY,
        params=params,
        declared_window=(as_of - timedelta(days=WINDOW_DAYS), as_of),
        seed=None,
    ) as run:
        run.require_attachable_dir(args.out_dir)
        mine(args, as_of, run)


def mine(args: argparse.Namespace, as_of: date, run: Run) -> None:
    """What `main` does inside the open run: read the window's fires, scan the 2- and
    3-feature combinations for lift, and write the report."""
    load_env_file(ENV_FILE)

    conn = connect()
    try:
        # The active weights come first: a failed read ends the run
        # (ActiveWeightsError) before any fire is read or any file is written.
        version, weights = load_active_weights(conn, "mining")
        # The weights come from a table whose rows carry no session date: this load is undated,
        # so the run records all history and no window (owner decision D3, 2026-12-25).
        run.observe_all_history()
        model_version = weights["model_version"]
        print(f"Loaded weights: {version} (model_version {model_version})")

        df_raw = fetch_fires(conn, as_of, run)
    finally:
        conn.close()

    # An empty window must end the run (as score_lineage_audit does), not divide
    # by zero below or write an empty report.
    if df_raw.empty:
        sys.exit("No fires found — nothing to analyze")

    df = build_feature_tuples(df_raw, weights)

    n_total = len(df)
    is_winner, is_loser = _label_flags(df)
    n_winners = int(is_winner.sum())
    n_losers = int(is_loser.sum())

    print("\nSample breakdown:")
    print(f"  Total fires:  {n_total:,}")
    print(f"  Winners (>= +50%): {n_winners:,}  ({100*n_winners/n_total:.1f}%)")
    print(f"  Losers  (<= -50%): {n_losers:,}  ({100*n_losers/n_total:.1f}%)")

    p_win = n_winners / n_total
    p_loss = n_losers / n_total

    # Singleton net scores (used for the marginal filter)
    print("\nComputing singleton net scores...")
    singleton_scores = {}
    for feat in FEATURE_KEYS:
        for val, grp in df.groupby(feat):
            n_combo = len(grp)
            n_win = int(is_winner[grp.index].sum())
            n_loss = int(is_loser[grp.index].sum())
            lift_win = (n_win / n_combo) / p_win if p_win > 0 else 0.0
            lift_loss = (n_loss / n_combo) / p_loss if p_loss > 0 else 0.0
            net = lift_win - lift_loss
            singleton_scores[(feat, str(val))] = net

    print(f"  {len(singleton_scores):,} singleton (feature, value) pairs computed")

    # Scan 2- and 3-feature combos
    all_results: list[dict] = []
    all_labels: list[str] = []
    total_scanned = 0
    total_passed_support = 0

    for size in (2, 3):
        print(f"\nScanning {size}-feature combos...")
        results, n_scanned, n_passed, labels = scan_combos(
            df, is_winner, is_loser, p_win, p_loss, singleton_scores, size
        )
        print(f"  Scanned: {n_scanned:,}  |  passed support: {n_passed:,}  |  passed marginal: {len(results):,}")
        all_results.extend(results)
        all_labels.extend(labels)
        total_scanned += n_scanned
        total_passed_support += n_passed

    print(f"\nTotal: {total_scanned:,} combos scanned, {total_passed_support:,} passed support, "
          f"{len(all_results):,} passed both thresholds")

    # Every combination the scan counted is a variant, numbered in scan order, so the run's
    # variants are as many as the report's "Total combinations scanned".
    for ordinal, label in enumerate(all_labels, start=1):
        run.variant(f"combo-{ordinal}", params={"combo": label})

    # Split and sort
    winning_combos = sorted(
        [r for r in all_results if r["lift_win"] > r["lift_loss"]],
        key=lambda r: (-r["net_score"], -r["n_winners"]),
    )
    losing_combos = sorted(
        [r for r in all_results if r["lift_loss"] > r["lift_win"]],
        key=lambda r: (r["net_score"], -r["n_losers"]),
    )

    # Print top 3 winning + losing
    print("\n--- Top 3 WINNING combos ---")
    for r in winning_combos[:3]:
        print(
            f"  {r['combo']}\n"
            f"    n={r['n_total']:,}  win={r['n_winners']}  loss={r['n_losers']}"
            f"  lift_win={r['lift_win']:.3f}  lift_loss={r['lift_loss']:.3f}"
            f"  net={r['net_score']:.3f}  marginal={r['marginal']:.3f}"
        )

    print("\n--- Top 3 LOSING combos ---")
    for r in losing_combos[:3]:
        print(
            f"  {r['combo']}\n"
            f"    n={r['n_total']:,}  win={r['n_winners']}  loss={r['n_losers']}"
            f"  lift_win={r['lift_win']:.3f}  lift_loss={r['lift_loss']:.3f}"
            f"  net={r['net_score']:.3f}  marginal={r['marginal']:.3f}"
        )

    # Marginal filter diagnosis
    n_candidates = len(all_results)
    if n_candidates < 10:
        print(
            f"\n  NOTE: Only {n_candidates} combo(s) passed the marginal threshold of {MARGINAL_DELTA}. "
            "This may indicate the additive linear V2 model already captures most signal, "
            f"or that {WINDOW_DAYS}-day data is insufficient for reliable interaction detection. "
            "Consider lowering MARGINAL_DELTA to 0.15 to surface weaker interactions."
        )

    # Render and write report
    report_md = render_report(
        as_of=as_of,
        version=version,
        model_version=model_version,
        n_total=n_total,
        n_winners=n_winners,
        n_losers=n_losers,
        n_scanned=total_scanned,
        n_passed_support=total_passed_support,
        winning=winning_combos,
        losing=losing_combos,
    )

    args.out_dir.mkdir(parents=True, exist_ok=True)
    report_path = args.out_dir / f"lottery-composite-candidates-{as_of.strftime('%Y-%m-%d')}.md"
    report_path.write_text(report_md, encoding="utf-8")
    run.attach(report_path)
    print(f"\nWrote report: {report_path}")
    # The figures of the report's sample line and summary, recorded once the report is out.
    run.metrics(
        {
            "n_fires": n_total,
            "n_winners": n_winners,
            "n_losers": n_losers,
            "n_scanned": total_scanned,
            "n_passed_support": total_passed_support,
            "n_winning_candidates": len(winning_combos),
            "n_losing_candidates": len(losing_combos),
        }
    )


if __name__ == "__main__":
    main()
