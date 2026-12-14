"""The tracked spread-regime report's descriptive sections 1-14 (no tests).

Aggregates only, like the rest of the tracked report.
"""

from __future__ import annotations

import pandas as pd

from src.spread_regime import manage
from src.spread_regime.pricing import (
    EXIT_CLOCK,
    LARGE_SHIFT_POINTS,
    POINT_DOLLARS,
    STALE_MINUTES,
    WIDTH,
)
from src.spread_regime.report_analysis import (
    Analysis,
    alignment_summary,
    cell,
    day_masks,
    entry_quality,
    exit_quality,
    port_summary,
    settlement_gap,
)
from src.spread_regime.report_format import (
    HIDDEN,
    RISK_HEADER,
    WIN_NOTE,
    cell_values,
    count,
    day_headers,
    dollars,
    hidden,
    md_table,
    money,
    select_rows,
    share,
    v_label,
    win_text,
)
from src.spread_regime.report_rules import (
    ALIGN_MOVE_POINTS,
    BUCKET_LABELS,
    G_BUCKETS,
    LEFT_OUT,
    MIN_TRACKED_DAYS,
    MISSING,
    PATH_POLICIES,
    POLICY_LABELS,
    PORT_DEEP_NEG,
    SAMPLES,
    SETTLE_GAP_POINTS,
    STRUCTURE_LABELS,
    TRAILING_DAYS,
    V_TERCILES,
)
from src.spread_regime.report_stats import mean_or_nan
from src.spread_regime.simulate import (
    ENTRIES,
    HOLD_1430,
    SETTLEMENT,
    STRUCTURES,
)

# ── Descriptive sections (tracked) ──────────────────────────────────────────


def descriptive_sections(analysis: Analysis) -> list[str]:
    """The tracked report's "Descriptive sections" heading and sections 1-14.
    `analysis` is the tracked view (`report_analysis.tracked`): the held-out
    days are already gone."""
    lines = [
        "## Descriptive sections",
        "",
        "Every section below is descriptive, no test. " + WIN_NOTE + " A cell over "
        f"fewer than {MIN_TRACKED_DAYS} days shows its day count only ({HIDDEN}), "
        "since its values would be one or two days' own. Every row, totals "
        "included, reads the tracked days: the days held out (Setup) are in "
        "none of them.",
        "",
    ]
    for section in (
        _by_entry_and_bucket,
        _by_v_tercile,
        _hold_vs_settlement,
        _stop_vs_hold,
        _cost,
        _mae,
        _skips,
        _strike_distance,
        _alignment,
        _clips,
        _trailing,
        _port,
        _settlement_gap,
        _data_quality,
    ):
        lines += section(analysis)
    return lines


def _section(number: int, title: str, note: str = "") -> list[str]:
    lines = [f"### {number}. {title} (descriptive, no test)", ""]
    return [*lines, note, ""] if note else lines


def _by_entry_and_bucket(analysis: Analysis) -> list[str]:
    lines = _section(
        1,
        "Each structure × entry time × G bucket",
        f'Held to {EXIT_CLOCK} at mid. "All three" is the day P&L.',
    )
    for sample in SAMPLES:
        rows = []
        here = select_rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for structure in STRUCTURES:
            for entry in (*ENTRIES, None):
                for bucket in G_BUCKETS:
                    match = {"structure": structure, "bucket": bucket}
                    if entry is not None:
                        match["entry"] = entry
                    c = cell(select_rows(here, **match))
                    rows.append(
                        [
                            STRUCTURE_LABELS[structure],
                            entry or "all three",
                            BUCKET_LABELS[bucket],
                            *cell_values(c, risk=True),
                        ]
                    )
        lines += [f"{sample.name} ({sample.start} to {sample.end}):", ""]
        headers = ["Structure", "Entry", "G bucket", *day_headers(risk=True)]
        lines += md_table(headers, rows)
    return lines


def _by_v_tercile(analysis: Analysis) -> list[str]:
    low, high = analysis.v_cuts
    lines = _section(
        2,
        "VIX1D open terciles",
        f"Cuts from the IS days, frozen: {low:.2f} and {high:.2f}. Day P&L held "
        f"to {EXIT_CLOCK} at mid.",
    )
    rows = []
    for sample in SAMPLES:
        here = select_rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for tercile in (*V_TERCILES, MISSING):
            if tercile == MISSING and not (here["v_tercile"] == MISSING).any():
                continue
            for structure in STRUCTURES:
                c = cell(select_rows(here, structure=structure, v_tercile=tercile))
                rows.append(
                    [
                        sample.name,
                        v_label(tercile, analysis.v_cuts),
                        STRUCTURE_LABELS[structure],
                        *cell_values(c),
                    ]
                )
    return lines + md_table(["Sample", "VIX1D open", "Structure", *day_headers()], rows)


def _hold_vs_settlement(analysis: Analysis) -> list[str]:
    lines = _section(
        3,
        f"{EXIT_CLOCK} exit against settlement, by G bucket",
        "Settlement values each spread at its intrinsic value at the tape's last "
        "SPX print before 15:00, with no exit fee; it is a comparison exit. Its win "
        "column is net ≥ 0 at settlement, not definition 3.",
    )
    rows = []
    for sample in SAMPLES:
        here = select_rows(analysis.trades, sample=sample.name)
        for bucket in (*G_BUCKETS, None):
            for structure in STRUCTURES:
                match = {"structure": structure}
                if bucket is not None:
                    match["bucket"] = bucket
                hold = cell(select_rows(here, exit_policy=HOLD_1430, **match))
                settle = cell(select_rows(here, exit_policy=SETTLEMENT, **match))
                values = cell_values(hold, risk=True)
                values += cell_values(settle, risk=True)[1:]
                shown = hold.days >= MIN_TRACKED_DAYS
                rows.append(
                    [
                        sample.name,
                        BUCKET_LABELS[bucket] if bucket else "all days",
                        STRUCTURE_LABELS[structure],
                        *values,
                        money(settle.mean - hold.mean) if shown else HIDDEN,
                    ]
                )
    headers = [
        "Sample",
        "G bucket",
        "Structure",
        "Days",
        f"{EXIT_CLOCK} net mean",
        f"{EXIT_CLOCK} net median",
        f"{EXIT_CLOCK} gross mean",
        f"{EXIT_CLOCK} net {RISK_HEADER}",
        f"{EXIT_CLOCK} win (def. 3)",
        "Settlement net mean",
        "Settlement net median",
        "Settlement gross mean",
        f"Settlement net {RISK_HEADER}",
        "Settlement net ≥ 0",
        f"Settlement − {EXIT_CLOCK} net mean",
    ]
    return lines + md_table(headers, rows)


def _stop_vs_hold(analysis: Analysis) -> list[str]:
    lines = _section(
        4,
        f"The {manage.STOP_MULTIPLE:g}x stop against holding to {EXIT_CLOCK}",
        "The stop closes each spread (each side of a condor too) at mid at the "
        f"first marked minute whose mid debit is ≥ {manage.STOP_MULTIPLE:g}x its "
        f"mid entry credit, else at {EXIT_CLOCK}. Its win column is net ≥ 0 under "
        "the stop, not definition 3. Stopped counts spreads (condor sides).",
    )
    rows = []
    for sample in SAMPLES:
        here = select_rows(analysis.trades, sample=sample.name)
        for structure, sides in STRUCTURES.items():
            hold = cell(select_rows(here, structure=structure, exit_policy=HOLD_1430))
            stop_rows = select_rows(
                here, structure=structure, exit_policy=manage.STOP_2X
            )
            stop = cell(stop_rows)
            traded = stop_rows.loc[~stop_rows["skipped"]]
            stopped = sum(int(traded[f"{side}_stopped"].sum()) for side in sides)
            spreads = len(traded) * len(sides)
            rows.append(
                [
                    sample.name,
                    STRUCTURE_LABELS[structure],
                    *cell_values(hold),
                    *cell_values(stop)[1:],
                    f"{stopped} of {spreads} ({share(stopped, spreads)})",
                ]
            )
    headers = [
        "Sample",
        "Structure",
        "Days",
        f"{EXIT_CLOCK} net mean",
        f"{EXIT_CLOCK} net median",
        f"{EXIT_CLOCK} gross mean",
        f"{EXIT_CLOCK} win (def. 3)",
        "Stop net mean",
        "Stop net median",
        "Stop gross mean",
        "Stop net ≥ 0",
        "Stopped",
    ]
    return lines + md_table(headers, rows)


def _cost(analysis: Analysis) -> list[str]:
    lines = _section(
        5,
        "Mid against natural fills, and the headline at natural",
        "Natural sells at the bid and buys at the ask on both ends. Mid − natural "
        "is the bid/ask cost a day would give back with fills at the far side; "
        "both fills pay the same fees, so it is the same gross or net. The "
        "natural win column is net ≥ 0 at natural, not definition 3.",
    )
    rows = []
    for sample in SAMPLES:
        here = select_rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for structure in STRUCTURES:
            rows_s = select_rows(here, structure=structure)
            mid = cell(rows_s)
            nat = cell(rows_s, "nat")
            traded = rows_s.loc[~rows_s["skipped"]]
            per_trade = mean_or_nan(traded["pnl_net_mid"] - traded["pnl_net_nat"])
            shown = mid.days >= MIN_TRACKED_DAYS
            rows.append(
                [
                    sample.name,
                    STRUCTURE_LABELS[structure],
                    *cell_values(mid, risk=True),
                    *cell_values(nat)[1:],
                    money(mid.mean - nat.mean) if shown else HIDDEN,
                    money(per_trade) if shown else HIDDEN,
                ]
            )
    headers = [
        "Sample",
        "Structure",
        "Days",
        "Mid net mean",
        "Mid net median",
        "Mid gross mean",
        f"Mid net {RISK_HEADER}",
        "Mid win (def. 3)",
        "Natural net mean",
        "Natural net median",
        "Natural gross mean",
        "Natural net ≥ 0",
        "Cost $/day",
        "Cost $/trade",
    ]
    return lines + md_table(headers, rows)


def _mae(analysis: Analysis) -> list[str]:
    lines = _section(
        6,
        "MAE by structure and G bucket",
        "MAE is the worst marked mid P&L (gross) between entry and the "
        f"{EXIT_CLOCK} exit, over the traded entries; a condor sums its sides.",
    )
    rows = []
    for sample in SAMPLES:
        here = select_rows(
            analysis.trades, sample=sample.name, exit_policy=HOLD_1430, skipped=False
        )
        for structure in STRUCTURES:
            for bucket in G_BUCKETS:
                cell_rows = select_rows(here, structure=structure, bucket=bucket)
                mae = cell_rows["mae_mid"].dropna()
                c = cell(cell_rows)
                days_n = cell_rows["date"].nunique()
                if hidden(days_n) or mae.empty:
                    values = [HIDDEN] * 4
                else:
                    values = [
                        money(float(mae.mean())),
                        money(float(mae.median())),
                        money(float(mae.quantile(0.10))),
                        win_text(c),
                    ]
                rows.append(
                    [
                        sample.name,
                        STRUCTURE_LABELS[structure],
                        BUCKET_LABELS[bucket],
                        str(days_n),
                        str(len(cell_rows)),
                        *values,
                    ]
                )
    headers = [
        "Sample",
        "Structure",
        "G bucket",
        "Days",
        "Trades",
        "Mean MAE $",
        "Median MAE $",
        "p10 MAE $",
        "Win (def. 3)",
    ]
    return lines + md_table(headers, rows)


def _skips(analysis: Analysis) -> list[str]:
    lines = _section(
        7,
        "Skip counts by reason",
        f"The {EXIT_CLOCK} rows carry every entry skip; the other policies repeat "
        "them, so they list only the skips of their own (an entry that traded under "
        f"{EXIT_CLOCK}). A condor's reason names the side that skipped it.",
    )
    trades = analysis.trades
    names = [sample.name for sample in SAMPLES]
    skipped = trades.loc[trades["skipped"] & trades["sample"].isin(names)]
    hold_keys = pd.MultiIndex.from_frame(
        skipped.loc[skipped["exit_policy"] == HOLD_1430, ["date", "entry", "structure"]]
    )
    own = pd.MultiIndex.from_frame(skipped[["date", "entry", "structure"]])
    keep = (skipped["exit_policy"] == HOLD_1430).to_numpy() | ~own.isin(hold_keys)
    skipped = skipped.loc[keep]
    rows = []
    groups = skipped.groupby(
        ["sample", "exit_policy", "structure", "skip_reason"], sort=False
    )
    order = {name: i for i, name in enumerate(s.name for s in SAMPLES)}
    policy_order = {name: i for i, name in enumerate(POLICY_LABELS)}
    structure_order = {name: i for i, name in enumerate(STRUCTURES)}
    keys = sorted(
        groups.groups,
        key=lambda k: (order[k[0]], policy_order[k[1]], structure_order[k[2]], k[3]),
    )
    for sample, policy, structure, reason in keys:
        group = groups.get_group((sample, policy, structure, reason))
        counts = group["entry"].value_counts()
        rows.append(
            [
                sample,
                POLICY_LABELS[policy],
                STRUCTURE_LABELS[structure],
                reason,
                *[str(int(counts.get(entry, 0))) for entry in ENTRIES],
                str(len(group)),
            ]
        )
    if not rows:
        return [*lines, "No entry skipped.", ""]
    headers = ["Sample", "Policy", "Structure", "Reason", *ENTRIES, "Total"]
    return lines + md_table(headers, rows)


def _strike_distance(analysis: Analysis) -> list[str]:
    lines = _section(
        8,
        "Chosen short strikes' distance from spot",
        "Points between the short strike chosen at the entry and the entry spot, "
        "a check on UW's deltas; every entry that found a short, traded or not.",
    )
    rows = []
    for sample in SAMPLES:
        here = select_rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for side in ("put", "call"):
            spreads = select_rows(here, structure=f"{side}_spread")
            for entry in ENTRIES:
                at = select_rows(spreads, entry=entry)
                distance = (at[f"{side}_short"] - at["spot_entry"]).abs().dropna()
                if distance.empty:
                    rows.append([sample.name, side, entry, "0", "n/a", "n/a"])
                    continue
                q1, median, q3 = distance.quantile([0.25, 0.5, 0.75])
                rows.append(
                    [
                        sample.name,
                        side,
                        entry,
                        str(len(distance)),
                        f"{median:.1f}",
                        f"{q1:.1f}–{q3:.1f}",
                    ]
                )
    headers = ["Sample", "Side", "Entry", "Strikes", "Median pts", "IQR pts"]
    return lines + md_table(headers, rows)


def _alignment(analysis: Analysis) -> list[str]:
    lines = _section(
        9,
        "Alignment sensitivity",
        f"Traded {EXIT_CLOCK} rows priced with the spot alignment (the headline) "
        "against the same mid prices without it. A row moves when its net P&L "
        f"changes by more than {ALIGN_MOVE_POINTS:g} point "
        f"({dollars(ALIGN_MOVE_POINTS * POINT_DOLLARS)}).",
    )
    rows = []
    for sample in SAMPLES:
        summary = alignment_summary(select_rows(analysis.trades, sample=sample.name))
        for structure in STRUCTURES:
            if structure not in summary.index:
                continue
            s = summary.loc[structure]
            rows.append(
                [
                    sample.name,
                    STRUCTURE_LABELS[structure],
                    str(int(s["trades"])),
                    money(s["total_aligned"]),
                    money(s["total_aligned_gross"]),
                    money(s["total_unaligned"]),
                    money(s["total_unaligned_gross"]),
                    money(s["mean_aligned"]),
                    money(s["mean_unaligned"]),
                    money(s["mean_move"]),
                    str(int(s["moved"])),
                ]
            )
    headers = [
        "Sample",
        "Structure",
        "Trades",
        "Total aligned net $",
        "Total aligned gross $",
        "Total unaligned net $",
        "Total unaligned gross $",
        "Mean aligned net $/trade",
        "Mean unaligned net $/trade",
        "Mean aligned − unaligned",
        f"Moving > {ALIGN_MOVE_POINTS:g} pt",
    ]
    return lines + md_table(headers, rows)


def _clips(analysis: Analysis) -> list[str]:
    lines = _section(
        10,
        "Clipped closes",
        f"A debit to close is clipped to [0, {WIDTH:g}] points. Rows counts the "
        "rows with a clip (the per-row flags); the below-0 and above-10 columns "
        "count clip events, where a condor counts each clipped side and then its "
        "total.",
    )
    rows = []
    for sample in SAMPLES:
        here = select_rows(analysis.trades, sample=sample.name)
        for policy in PATH_POLICIES:
            for structure in STRUCTURES:
                r = select_rows(here, exit_policy=policy, structure=structure)
                if r.empty:
                    continue
                rows.append(
                    [
                        sample.name,
                        POLICY_LABELS[policy],
                        STRUCTURE_LABELS[structure],
                        str(len(r)),
                        str(int(r["clipped_mid"].sum())),
                        str(int(r["clipped_nat"].sum())),
                        *[
                            str(int(r[f"clips_{edge}_{pricing}"].sum()))
                            for pricing in ("mid", "nat")
                            for edge in ("below_0", "above_10")
                        ],
                    ]
                )
    headers = [
        "Sample",
        "Policy",
        "Structure",
        "Rows",
        "Rows clipped, mid",
        "Rows clipped, natural",
        "Events below 0, mid",
        "Events above 10, mid",
        "Events below 0, natural",
        "Events above 10, natural",
    ]
    return lines + md_table(headers, rows)


def _trailing(analysis: Analysis) -> list[str]:
    days = analysis.days
    left_out = days["trailing_bucket"] == LEFT_OUT
    by_sample = days.loc[left_out, "sample"].value_counts()
    covered = days.loc[~left_out, "trailing_cut"].dropna()
    lines = _section(
        11,
        f"G buckets under a trailing {TRAILING_DAYS}-day cut on G_raw",
        f"Point in time: each day's cut is the 12th percentile of G_raw over the "
        f"{TRAILING_DAYS} simulated days before it, and the buckets follow the G "
        f"rules on G_raw. Days left out (fewer than {TRAILING_DAYS} prior days): "
        f"{int(left_out.sum())} ("
        + ", ".join(f"{s.name} {int(by_sample.get(s.name, 0))}" for s in SAMPLES)
        + "). Median cut over the days it covers: "
        + (f"{float(covered.median()):.4f}" if len(covered) else "n/a")
        + f". Day P&L held to {EXIT_CLOCK} at mid.",
    )
    rows = []
    for sample in SAMPLES:
        here = select_rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for bucket in G_BUCKETS:
            for structure in STRUCTURES:
                c = cell(select_rows(here, structure=structure, trailing_bucket=bucket))
                if c.days == 0:
                    continue
                rows.append(
                    [
                        sample.name,
                        BUCKET_LABELS[bucket],
                        STRUCTURE_LABELS[structure],
                        *cell_values(c),
                    ]
                )
    headers = ["Sample", "Trailing bucket", "Structure", *day_headers()]
    lines += md_table(headers, rows)
    rows = []
    for sample in SAMPLES:
        here = days.loc[(days["sample"] == sample.name) & ~left_out]
        table = pd.crosstab(here["bucket"], here["trailing_bucket"])
        masks = day_masks(here)
        compared = int(masks.compared.sum())
        changed = int(masks.changed.sum())
        for bucket in (*G_BUCKETS, MISSING):
            if bucket not in table.index:
                continue
            rows.append(
                [
                    sample.name,
                    BUCKET_LABELS[bucket],
                    *[
                        str(int(table.loc[bucket].get(t, 0)))
                        for t in (*G_BUCKETS, MISSING)
                    ],
                ]
            )
        rows.append([sample.name, f"changed: {changed} of {compared}", "", "", "", ""])
    lines += [
        "G_norm bucket (rows) against the trailing bucket (columns), over the days "
        "the trailing cut covers:",
        "",
    ]
    headers = [
        "Sample",
        "G_norm bucket",
        "Trailing positive",
        "Trailing mild negative",
        "Trailing deep negative",
        "Trailing missing",
    ]
    return lines + md_table(headers, rows)


def _port(analysis: Analysis) -> list[str]:
    lines = _section(
        12,
        "The old-study port",
        "The old study's whole-day G (its `gex_pm1pct_b`, rebuilt from the tape) "
        f"called a day deep negative at ≤ {PORT_DEEP_NEG:g}. It used the whole "
        "session, so it was not knowable at the open; it never splits a result. "
        "The day lists are in the companion.",
    )
    rows = []
    for sample in SAMPLES:
        s = port_summary(analysis.days.loc[analysis.days["sample"] == sample.name])
        rows.append(
            [
                sample.name,
                str(s["days"]),
                str(s["port_days"]),
                str(s["port_deep"]),
                str(s["g_norm_deep"]),
                str(s["both_deep"]),
                f"{s['sign_agree']} of {s['sign_days']} "
                f"({share(s['sign_agree'], s['sign_days'])})",
            ]
        )
    headers = [
        "Sample",
        "Days",
        "With whole-day G",
        f"Whole-day deep (≤ {PORT_DEEP_NEG:g})",
        "G_norm deep",
        "Both",
        "Sign agreement, G_raw vs whole-day G",
    ]
    return lines + md_table(headers, rows)


def _settlement_gap(analysis: Analysis) -> list[str]:
    lines = _section(
        13,
        "Settlement-gap exposure",
        "Settlement uses the tape's last SPX print before 15:00, not the official "
        "PM settlement (spec open question 7). The gap matters only for a spread "
        f"that finishes within {SETTLE_GAP_POINTS:g} point of a short strike; "
        "these are counted here, and listed in the companion.",
    )
    gap = settlement_gap(analysis.trades)
    rows = []
    for sample in SAMPLES:
        here = select_rows(
            analysis.trades, sample=sample.name, exit_policy=SETTLEMENT, skipped=False
        )
        flagged = gap.loc[gap["date"].isin(set(here["date"]))]
        for structure in STRUCTURES:
            traded = int((here["structure"] == structure).sum())
            near = flagged.loc[flagged["structure"] == structure]
            spreads = len(near.drop_duplicates(["date", "entry"]))
            rows.append(
                [
                    sample.name,
                    STRUCTURE_LABELS[structure],
                    str(traded),
                    str(spreads),
                    share(spreads, traded),
                ]
            )
    headers = [
        "Sample",
        "Structure",
        "Traded, held to settlement",
        f"Within {SETTLE_GAP_POINTS:g} pt of a short strike",
        "Share",
    ]
    return lines + md_table(headers, rows)


def _data_quality(analysis: Analysis) -> list[str]:
    lines = _section(
        14,
        "Data-quality counts",
        "Where the quotes from trades fall short, in counts and rates. A stale "
        f"exit leg's latest usable quote before the exit is over {STALE_MINUTES:g} "
        "minutes old; it closes on it anyway. An unshifted leg is one the spot "
        "alignment could not move (no spot, trade spot or delta); a large shift "
        f"moves a leg's quote more than {LARGE_SHIFT_POINTS:g} point. A minute with "
        "a stale quote on an open side is unmarked, so the MAE and the stop skip "
        "it. Each row count is of rows with at least one such leg.",
    )
    exits = exit_quality(analysis.trades)
    rows = []
    for sample in SAMPLES:
        for policy in PATH_POLICIES:
            for structure in STRUCTURES:
                key = (sample.name, policy, structure)
                if key not in exits.index:
                    continue
                q = exits.loc[key]
                minutes = q["marked_minutes"] + q["unmarked_minutes"]
                rows.append(
                    [
                        sample.name,
                        POLICY_LABELS[policy],
                        STRUCTURE_LABELS[structure],
                        count(q["rows"]),
                        *[
                            _rate(q[name], q["rows"])
                            for name in ("stale", "exit_unshifted", "exit_large_shift")
                        ],
                        count(q["marked_minutes"]),
                        count(q["unmarked_minutes"]),
                        share(q["unmarked_minutes"], minutes),
                        count(q["mark_unshifted_legs"]),
                    ]
                )
    lines += [
        "Exits and marks, over the traded rows of the policies that close on quotes:",
        "",
        *md_table(
            [
                "Sample",
                "Policy",
                "Structure",
                "Traded rows",
                "Stale exit leg",
                "Exit leg unshifted",
                f"Exit shift > {LARGE_SHIFT_POINTS:g} pt",
                "Marked minutes",
                "Unmarked minutes",
                "Unmarked share",
                "Unshifted legs in marks",
            ],
            rows,
        ),
    ]
    entries = entry_quality(analysis.trades)
    rows = []
    for sample in SAMPLES:
        for structure in STRUCTURES:
            if (sample.name, structure) not in entries.index:
                continue
            q = entries.loc[(sample.name, structure)]
            rows.append(
                [
                    sample.name,
                    STRUCTURE_LABELS[structure],
                    count(q["entries"]),
                    count(q["traded"]),
                    _rate(q["entry_unshifted"], q["entries"]),
                    _rate(q["entry_large_shift"], q["entries"]),
                    _rate(q["drop_entries"], q["entries"]),
                    count(q["strikes_dropped"]),
                ]
            )
    lines += [
        "Entries, each once, traded or skipped. An old-delta drop is a strike the "
        f"short search passed over only because its delta was over {STALE_MINUTES:g} "
        "minutes old, counted on the structure's own sides (both for a condor):",
        "",
        *md_table(
            [
                "Sample",
                "Structure",
                "Entries",
                "Traded",
                "Entry leg unshifted",
                f"Entry shift > {LARGE_SHIFT_POINTS:g} pt",
                "Entries with an old-delta drop",
                "Strikes dropped",
            ],
            rows,
        ),
    ]
    return lines


def _rate(part: int, whole: int) -> str:
    return f"{count(part)} ({share(part, whole)})"
