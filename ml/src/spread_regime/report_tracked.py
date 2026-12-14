"""The tracked spread-regime report: plain language, the worked example, the
setup and the hypotheses, then the descriptive sections and the notes.

Aggregates only: the repo is public. Tracked files carry no dated per-day
value: the report has no date but the sample bounds and the run date, and no
per-day P&L or reading; the distribution plot and the cumulative plot both
show undated per-day P&L. No value rests on a group of fewer than
`MIN_TRACKED_DAYS` days: not a descriptive cell, a hypothesis's table cell,
group mean, sensitivity, bootstrap, ranks or typical-day line (the mean without
the largest days included), nor a plot. The descriptive tables, the headline,
the win rates and the plots read the tracked population (the days
`report_analysis.held_out_days` leaves), so no total less the groups shown
gives a held-out day's P&L; the tests keep their own days.
"""

from __future__ import annotations

import pandas as pd

from src.spread_regime import manage
from src.spread_regime.pricing import EXIT_CLOCK, POINT_DOLLARS, WIDTH
from src.spread_regime.report_analysis import (
    Analysis,
    Cell,
    cell,
    tracked,
)
from src.spread_regime.report_format import (
    HIDDEN,
    HIDDEN_TEXT,
    dollars,
    format_interval,
    hidden,
    md_table,
    money,
    percent,
    pvalue,
    result_days,
    select_rows,
    share,
)
from src.spread_regime.report_rules import (
    ALPHA,
    BH_Q,
    BLOCK_DAYS,
    G_BUCKETS,
    INTERVAL_PCT,
    IS_SAMPLE,
    MIN_TRACKED_DAYS,
    MISSING,
    OOS_SAMPLE,
    PLOT_FILES,
    POWER,
    RESAMPLES,
    SAMPLES,
    SEED,
    STRUCTURE_LABELS,
    TOP_DAYS,
    V_TERCILES,
    ZERO_TOLERANCE,
    Sample,
)
from src.spread_regime.report_sections import descriptive_sections
from src.spread_regime.report_stats import (
    HYPOTHESES,
    Hypothesis,
    Result,
    interval_without_ranks,
    ranks_disagree,
    typical_sign,
)
from src.spread_regime.simulate import (
    FEE_PER_CONTRACT,
    HOLD_1430,
    STRUCTURES,
)

# ── The tracked report ──────────────────────────────────────────────────────


def tracked_report(analysis: Analysis, run_date: str) -> str:
    """The public report: aggregates only, no date but the bounds and run date."""
    lines = [
        f"# Credit-spread backtest by morning regime: report, run {run_date}",
        "",
        "Built by `ml/src/spread_regime/report.py` from the Phase 3 trades and the "
        "Phase 2 day readings, under the credit-spread regime backtest spec in "
        "`docs/superpowers/specs/`. Aggregates only: the repo is public, so every "
        "per-day table is in a local companion file that is never committed.",
        "",
    ]
    view = tracked(analysis)
    lines += _plain_language(analysis, view)
    lines += _worked_example(view)
    lines += _setup(analysis)
    lines += _hypotheses(analysis)
    lines += descriptive_sections(view)
    lines += _notes()
    return "\n".join(lines).rstrip() + "\n"


def _headline(view: Analysis, sample: Sample, structure: str) -> Cell:
    rows = select_rows(
        view.trades, sample=sample.name, structure=structure, exit_policy=HOLD_1430
    )
    return cell(rows)


def _plain_language(analysis: Analysis, view: Analysis) -> list[str]:
    """`view` is the tracked population the headline reads; `analysis` has every
    day, for the hypotheses."""
    oos = OOS_SAMPLE
    n_oos = int((view.days["sample"] == oos.name).sum())
    n_held = int((analysis.days["sample"] == oos.name).sum()) - n_oos
    lines = [
        "## In plain words",
        "",
        "Each trading day, three 0DTE SPXW trades were sold at 9:00, 10:00 and "
        "11:00 CT: a put credit spread with its short leg nearest 10 delta, the "
        "same on the call side, and the two together as an iron condor, each 10 "
        f"points wide. Each was bought back at {EXIT_CLOCK} CT at mid, paying "
        f"${FEE_PER_CONTRACT:.2f} a contract each way. A day's result is the sum of "
        "its three entries. The question: does the morning gamma reading (G, known "
        "at 08:50) separate the days that paid from the days that gave it back?",
        "",
        f"Out of sample ({oos.start} to {oos.end}, {n_oos} days; {n_held} held "
        f"out, see Setup), held to {EXIT_CLOCK} at mid (net is after fees, gross "
        "before them):",
        "",
    ]
    for structure in STRUCTURES:
        c = _headline(view, oos, structure)
        lines.append(
            f"- the {STRUCTURE_LABELS[structure]} averaged {dollars(c.mean)} a day "
            f"net, {dollars(c.gross_mean)} gross (net median {dollars(c.median)}); "
            f"its mean trade netted {percent(c.risk_pct)} of its max risk, and "
            f"{share(c.wins, c.trades)} of its {c.trades} trades were wins "
            "(net ≥ 0)."
        )
    lines += ["", "The four regime hypotheses, one-sided, judged out of sample:", ""]
    for key, hypothesis in HYPOTHESES.items():
        oos_result = analysis.results[(oos.name, key)]
        is_result = analysis.results[(IS_SAMPLE.name, key)]
        line = (
            f"- **{key}**: {hypothesis.claim}. Out of sample the {hypothesis.effect} "
            f"was {_dollars(oos_result, oos_result.diff)} net (one-sided p "
            f"{pvalue(oos_result.p)}, BH q {pvalue(analysis.q[key])}); in sample it "
            f"was {_dollars(is_result, is_result.diff)} (p {pvalue(is_result.p)}). "
            f"Verdict: **{analysis.verdicts[key]}**."
        )
        for sample in SAMPLES:
            r = analysis.results[(sample.name, key)]
            if ranks_disagree(r, hypothesis.claimed_sign):
                line += (
                    f" In {sample.name} its mean and its rank test point opposite "
                    f"ways (p {pvalue(r.p)}); {_typical_clause(r, hypothesis)}."
                )
            if interval_without_ranks(r, hypothesis.claimed_sign):
                line += (
                    f" In {sample.name} its {INTERVAL_PCT:g}% interval clears 0 on "
                    "the claimed side, but its rank test does not reject (p "
                    f"{pvalue(r.p)}); {_typical_clause(r, hypothesis)}."
                )
        lines.append(line)
    lines += [
        "",
        "The verdict reads the sign of each mean difference, as the rule fixes it, "
        "while the tests rank the days. A verdict of not supported on a small "
        "bucket means too little data, not proof of no effect: the sensitivity "
        "lines under the hypotheses table say what each sample size could have "
        "detected. Where a mean and its rank test part ways, the descriptive "
        "figures beside it say how the typical day went; they are not a test.",
        "",
    ]
    return lines


def _typical_figures(result: Result, hypothesis: Hypothesis) -> str:
    """The typical day's descriptive figures, as one clause (no test, no p)."""
    typical = result.typical
    if result.paired:
        # Under 3 days left, that mean would be one or two days' own, or none.
        left = result.n - TOP_DAYS
        without = (
            HIDDEN_TEXT if left < MIN_TRACKED_DAYS else money(typical.mean_without_top)
        )
        return (
            f"median per-day difference {money(typical.median)}, "
            f"{hypothesis.a_label} worse on {typical.worse} of {result.n} days, "
            f"better on {typical.better} and tied on {typical.tied}, and the mean "
            f"without its {TOP_DAYS} largest days by size is {without}"
        )
    return (
        f"median day {hypothesis.a_label} {money(typical.median_a)}, "
        f"{hypothesis.b_label} {money(typical.median_b)}"
    )


def _typical_reading(result: Result, hypothesis: Hypothesis) -> str:
    """Which way the typical day went against the claim, from its computed sign."""
    sign = typical_sign(result.typical)
    if sign == 0:
        return "the typical day doesn't differ"
    if sign != hypothesis.claimed_sign:
        return "the typical day goes the other way"
    if result.p < ALPHA:
        # Only where the mean runs against the claim and the ranks reject.
        return "the typical day agrees, and the rank test rejects"
    return "the typical day agrees, but the rank test can't show it"


def _typical_clause(result: Result, hypothesis: Hypothesis) -> str:
    """For a plain-language line: "descriptive: <figures>, so <reading>"."""
    if hidden(*result_days(result)):
        return f"its descriptive figures are {HIDDEN_TEXT}"
    figures = _typical_figures(result, hypothesis)
    return f"descriptive: {figures}, so {_typical_reading(result, hypothesis)}"


def _typical_sentence(result: Result, hypothesis: Hypothesis) -> str:
    """For a listed case: "Descriptive: <figures>; <reading>."."""
    if hidden(*result_days(result)):
        return f"Its descriptive figures are {HIDDEN_TEXT}."
    figures = _typical_figures(result, hypothesis)
    return f"Descriptive: {figures}; {_typical_reading(result, hypothesis)}."


def _worked_example(view: Analysis) -> list[str]:
    held = select_rows(
        view.trades,
        sample=OOS_SAMPLE.name,
        structure="put_spread",
        exit_policy=HOLD_1430,
        skipped=False,
    )
    lines = [
        "## Worked example",
        "",
        "Built from out-of-sample aggregates, not from any one day's trade (the "
        "companion file walks through a real one).",
        "",
    ]
    if held.empty:
        return [*lines, "No out-of-sample put spread traded.", ""]
    wins = held.loc[held["pnl_net_mid"] >= 0]
    losses = held.loc[held["pnl_net_mid"] < 0]
    credit = float(held["credit_mid"].median())
    fees = 2 * 2 * FEE_PER_CONTRACT
    text = (
        f"The median out-of-sample put spread sold for {credit:.2f} points at mid, "
        f"{dollars(credit * POINT_DOLLARS)} on a 1-lot. Its two legs, opened and "
        f"closed at ${FEE_PER_CONTRACT:.2f} a contract, cost {dollars(fees)}. Its "
        f"risk is the {WIDTH:g}-point width less the credit, "
        f"{dollars((WIDTH - credit) * POINT_DOLLARS)}. Of the {len(held)} put "
        f"spreads held to {EXIT_CLOCK}, {share(len(wins), len(held))} were wins."
    )
    if len(wins):
        text += (
            f" The median winner was bought back for "
            f"{float(wins['debit_mid'].median()):.2f} points and netted "
            f"{dollars(float(wins['pnl_net_mid'].median()))}."
        )
    if len(losses):
        text += (
            " The median loser netted "
            f"{dollars(float(losses['pnl_net_mid'].median()))}"
            f" (its 10th percentile {dollars(float(losses['pnl_net_mid'].quantile(0.1)))})."
        )
    text += (
        f" Over all of them the mean trade netted "
        f"{dollars(float(held['pnl_net_mid'].mean()))}."
    )
    return [*lines, text, ""]


def _setup(analysis: Analysis) -> list[str]:
    days = analysis.days
    low, high = analysis.v_cuts
    is_g = int(((days["sample"] == IS_SAMPLE.name) & days["g_norm"].notna()).sum())
    lines = [
        "## Setup",
        "",
        *md_table(
            ["Item", "Value"],
            [
                [
                    "Win",
                    "definition 3: a trade's net P&L ≥ 0 at the 14:30 mid exit",
                ],
                [
                    "Exit",
                    f"buy back at {EXIT_CLOCK} CT at mid (the comparison exits, "
                    "settlement, the 2x stop and H3, are labeled where they appear)",
                ],
                [
                    "Fills",
                    "mid is the headline; natural (sell at the bid, buy at the ask) "
                    "is the cost check",
                ],
                [
                    "Fee",
                    f"${FEE_PER_CONTRACT:.2f} per contract per open or close: "
                    f"${4 * FEE_PER_CONTRACT:.2f} a spread and "
                    f"${8 * FEE_PER_CONTRACT:.2f} a condor held to {EXIT_CLOCK}; "
                    "no exit fee at settlement",
                ],
                [
                    "Gross and net",
                    "gross = (credit − debit) × 100; net = gross − fees. The tests "
                    "and the verdicts read net; the tables show gross beside it",
                ],
                [
                    "% of max risk",
                    "a trade's net P&L over its max risk, 1,000 − credit × 100 at "
                    "mid, averaged over the traded entries",
                ],
                ["Day unit", "the sum of the 3 entries; a skipped entry is $0"],
                *[
                    [
                        f"{sample.name} ({sample.label})",
                        f"{sample.start} to {sample.end}: "
                        f"{int((days['sample'] == sample.name).sum())} simulated days",
                    ]
                    for sample in SAMPLES
                ],
                ["Excluded", excluded_text(analysis.excluded)],
                ["Held out of the descriptive P&L", held_out_text(analysis)],
                [
                    "Deep-negative cut",
                    f"G_norm ≤ {analysis.deep_cut:.4f}, the 12th percentile "
                    f"(numpy linear) of the {is_g} IS days with a G reading, frozen",
                ],
                [
                    "VIX1D terciles",
                    f"open ≤ {low:.2f} / ≤ {high:.2f} / above, from the IS days "
                    "(numpy linear), frozen",
                ],
                [
                    "Pricing alignment",
                    "every leg's bid and ask is moved to the spot at the pricing "
                    "minute by its quote trade's delta x (spot now − spot at that "
                    "trade), floored at 0 (the owner's ruling); strikes, stale and "
                    "unusable checks use raw quotes. The unaligned 14:30 P&L is "
                    "kept as a sensitivity (section 9)",
                ],
            ],
        ),
        "G buckets: positive is G_norm > 0, deep negative is at or below the cut, "
        "mild negative is in between. A day with no G reading is `missing`: it is "
        "counted and kept out of H1a, H1b and H2 and of the by-bucket tables. H3 "
        "reads only whether R or I fired, so it keeps a missing-G day it fired on.",
        "",
    ]
    rows = []
    for sample in SAMPLES:
        here = days.loc[days["sample"] == sample.name]
        counts = here["bucket"].value_counts()
        terciles = here["v_tercile"].value_counts()
        rows.append(
            [
                sample.name,
                *[str(int(counts.get(b, 0))) for b in (*G_BUCKETS, MISSING)],
                *[str(int(terciles.get(t, 0))) for t in (*V_TERCILES, MISSING)],
                str(len(here)),
            ]
        )
    lines += md_table(
        [
            "Sample",
            "G positive",
            "G mild negative",
            "G deep negative",
            "G missing",
            "V low",
            "V middle",
            "V high",
            "V missing",
            "Days",
        ],
        rows,
    )
    return lines


def held_out_text(analysis: Analysis) -> str:
    """How many days per sample the descriptive P&L holds out, and why.

    The reason covers both ways a day is held out: its group was small from the
    start, or it fell small once other days were held out. It also says that no
    held-out day sits in a hypothesis group, which the run checks before it
    writes anything.
    """
    held = analysis.days.loc[analysis.held_out, "sample"].value_counts()
    counts = ", ".join(
        f"{sample.name} {n} day{'' if n == 1 else 's'}"
        for sample in SAMPLES
        for n in [int(held.get(sample.name, 0))]
    )
    return (
        f"{counts}: each sat in a group of fewer than {MIN_TRACKED_DAYS} days (a G "
        "bucket, VIX1D tercile or trailing bucket) within its sample, or in one "
        f"that fell under {MIN_TRACKED_DAYS} once other days were held out, so a "
        "total over the rest would give its P&L away. None sits in a hypothesis "
        "group: the run refuses if one does. The descriptive tables, the "
        "headline, the win rates and the plots leave them out; the tests keep "
        "their own days, and the local companion keeps every day"
    )


def excluded_text(excluded: pd.DataFrame) -> str:
    if excluded.empty:
        return "none"
    counts = excluded.groupby(["sample", "reason"], sort=True).size()
    return "; ".join(
        f"{sample}: {reason}, {int(n)} day{'s' if n != 1 else ''}"
        for (sample, reason), n in counts.items()
    )


def _hypotheses(analysis: Analysis) -> list[str]:
    oos, is_ = OOS_SAMPLE.name, IS_SAMPLE.name
    rows = []
    for key, hypothesis in HYPOTHESES.items():
        out = analysis.results[(oos, key)]
        ins = analysis.results[(is_, key)]
        rows.append(
            [
                key,
                hypothesis.claim,
                f"{hypothesis.test}, {hypothesis.alternative}",
                _sizes(out),
                _money(out, out.diff),
                _money(out, out.gross_diff),
                format_interval(out.interval),
                pvalue(out.p),
                pvalue(analysis.q[key]),
                "pass" if analysis.passes[key] else "fail",
                _sizes(ins),
                _money(ins, ins.diff),
                _money(ins, ins.gross_diff),
                format_interval(ins.interval),
                pvalue(ins.p),
                analysis.verdicts[key],
            ]
        )
    lines = [
        "## Hypotheses",
        "",
        "Hold to 14:30 at mid, net; H3 pairs the managed put spread with the held "
        f"one. OOS is the headline; IS ({IS_SAMPLE.label}) is beside it. Mean "
        "difference = mean(A) − mean(B) in $/day (paired: the mean per-day "
        f"difference); the interval is a {INTERVAL_PCT:g}% circular-block bootstrap "
        f"({RESAMPLES:,} resamples, {BLOCK_DAYS}-day blocks, seed {SEED}). "
        f"BH runs over the four OOS p-values at q = {BH_Q:.2f}; IS shows raw p only. "
        "The gross columns are the same difference before fees, untested: the "
        "tests, the intervals and the verdicts read net. A value over a group of "
        f"fewer than {MIN_TRACKED_DAYS} days shows as {HIDDEN}.",
        "",
        *md_table(
            [
                "#",
                "Claim",
                "Test (one-sided)",
                "OOS days",
                "OOS net mean diff $/day",
                "OOS gross mean diff $/day (untested)",
                "OOS 90% interval",
                "OOS p",
                "OOS q (BH)",
                f"BH q ≤ {BH_Q:.2f}",
                "IS days",
                "IS net mean diff $/day",
                "IS gross mean diff $/day (untested)",
                "IS 90% interval",
                "IS p",
                "Verdict",
            ],
            rows,
        ),
        "Group means ($/day, net), A against B:",
        "",
    ]
    for key, hypothesis in HYPOTHESES.items():
        parts = []
        for sample in SAMPLES:
            r = analysis.results[(sample.name, key)]
            n_b = r.n if r.paired else r.n_b
            mean_a = HIDDEN_TEXT if hidden(r.n) else money(r.mean_a)
            mean_b = HIDDEN_TEXT if hidden(n_b) else money(r.mean_b)
            parts.append(
                f"{sample.name} {hypothesis.a_label} {mean_a}, "
                f"{hypothesis.b_label} {mean_b}"
            )
        lines.append(f"- {key}: " + "; ".join(parts) + ".")
    lines += ["", "Sensitivity (approximate), out of sample:", ""]
    for key in HYPOTHESES:
        r = analysis.results[(oos, key)]
        if r.paired:
            basis = "a one-sample t on the per-day differences, whose SD is"
            size = f"{r.n} paired days"
        else:
            basis = "a two-sample t with the pooled SD of the two groups,"
            size = f"{r.n} against {r.n_b} days"
        if hidden(*result_days(r)):
            lines.append(f"- {key}: with {size}, {HIDDEN_TEXT}.")
            continue
        lines.append(
            f"- {key}: with {size}, the smallest difference in mean day P&L "
            f"detectable at one-sided α = {ALPHA:.2f} and {POWER:.0%} power is about "
            f"{dollars(r.sensitivity)} a day ({basis} {dollars(r.sd)})."
        )
    lines += _bootstrap_check(analysis)
    lines += _means_and_ranks(analysis)
    lines += [
        'Wilcoxon drops zero differences (scipy\'s zero_method="wilcox"; a '
        f"difference within {ZERO_TOLERANCE:g} dollars of 0 counts as zero): "
        + "; ".join(
            f"{key} {sample.name} {analysis.results[(sample.name, key)].n_zero} of "
            f"{analysis.results[(sample.name, key)].n}"
            for key, hypothesis in HYPOTHESES.items()
            if hypothesis.paired
            for sample in SAMPLES
        )
        + ". Under H3 a day whose put entries all skipped before the fire differs "
        "by zero.",
        "",
        *_h3_fires(analysis),
        "Verdict rule, fixed before the run: **Supported** passes BH on OOS and "
        "its OOS and IS mean differences have the same sign; **Suggestive** has the "
        "same sign on both but does not pass; **Not supported** is anything else. "
        '"The same sign" is read as the sign the claim predicts: an effect that '
        "runs against the claim in both samples is not suggestive of it.",
        "",
        "The I series that drives H3 is built from trade IVs near spot, not the "
        "live panel's Schwab mid IVs, and the optional live comparison was not run, "
        "so H3 tests the tape-built rule, not the panel's.",
        "",
    ]
    return lines


def _bootstrap_check(analysis: Analysis) -> list[str]:
    """Each interval's resampled centre beside its mean difference."""
    lines = [
        "",
        "Bootstrap check. Each group (or paired series) is resampled on its own, "
        f"in date order, in {BLOCK_DAYS}-day blocks that may start on any of its "
        "days; a block that runs past the last day wraps to its first. Every day "
        f"then sits in {BLOCK_DAYS} possible blocks and carries the same weight in "
        "the resamples as in the mean, so the resampled centre (the mean of the "
        "resampled differences) matches the mean difference up to resampling "
        "noise:",
        "",
    ]
    for key in HYPOTHESES:
        parts = []
        for sample in SAMPLES:
            r = analysis.results[(sample.name, key)]
            centre = "no interval" if r.interval is None else money(r.centre)
            parts.append(
                f"{sample.name} mean difference {_text(r, r.diff)}, centre {centre}"
            )
        lines.append(f"- {key}: " + "; ".join(parts) + ".")
    return [*lines, ""]


def _means_and_ranks(analysis: Analysis) -> list[str]:
    """Where a mean difference and its rank test part ways: they point opposite
    ways, or the interval clears 0 on the claimed side while the ranks do not
    reject."""
    split, carried = [], []
    for key, hypothesis in HYPOTHESES.items():
        for sample in SAMPLES:
            r = analysis.results[(sample.name, key)]
            typical = _typical_sentence(r, hypothesis)
            if ranks_disagree(r, hypothesis.claimed_sign):
                split.append(
                    f"- {key} {sample.name}: mean difference {_text(r, r.diff)}, "
                    f"one-sided p {pvalue(r.p)}. {typical}"
                )
            if interval_without_ranks(r, hypothesis.claimed_sign):
                carried.append(
                    f"- {key} {sample.name}: {INTERVAL_PCT:g}% interval "
                    f"{format_interval(r.interval)}, one-sided p {pvalue(r.p)}. "
                    f"{typical}"
                )
    if split:
        lines = [
            "Means and ranks point opposite ways on these: the mean has the "
            "claimed sign while the one-sided rank test leans the other way (p > "
            "0.5), or the reverse. A mean weighs each day by its size; the rank "
            "test weighs every day alike.",
            "",
            *split,
            "",
        ]
    else:
        lines = ["Every mean difference points the same way as its rank test.", ""]
    if carried:
        lines += [
            f"The {INTERVAL_PCT:g}% interval clears 0 on the claimed side while the "
            f"one-sided rank test does not reject (p {ALPHA:.2f} or more) on these. "
            "The interval resamples the mean, which the largest days move; the "
            "rank test weighs every day alike.",
            "",
            *carried,
            "",
        ]
    if split or carried:
        lines += [
            "The descriptive figures beside each say how the typical day went. "
            "They are not a test and carry no p-value of their own: BH and the "
            "verdict, which reads the means' signs as the rule fixes it, do not "
            "read them.",
            "",
        ]
    return lines


def _sizes(result: Result) -> str:
    if result.paired:
        return f"{result.n} pairs ({result.n_zero} zero)"
    return f"{result.n} vs {result.n_b}"


def _money(result: Result, value: float) -> str:
    """A table cell for one of `result`'s values, hidden over too few days."""
    return HIDDEN if hidden(*result_days(result)) else money(value)


def _text(result: Result, value: float) -> str:
    """The same in a line of text, as a number."""
    return HIDDEN_TEXT if hidden(*result_days(result)) else money(value)


def _dollars(result: Result, value: float) -> str:
    """The same in a line of text, in dollars."""
    return HIDDEN_TEXT if hidden(*result_days(result)) else dollars(value)


def _h3_fires(analysis: Analysis) -> list[str]:
    rows = []
    for sample in SAMPLES:
        days = analysis.days.loc[analysis.days["sample"] == sample.name]
        reasons = days["h3_fire_reason"].value_counts()
        h3 = select_rows(
            analysis.trades, sample=sample.name, exit_policy=manage.H3_MANAGED
        )
        closed = int((~h3["skipped"] & h3["h3_fire_time"].notna()).sum())
        rows.append(
            [
                sample.name,
                str(len(days)),
                str(int(days["h3_fired"].sum())),
                *[str(int(reasons.get(r, 0))) for r in ("R", "I", "R+I")],
                str(int((h3["skip_reason"] == manage.H3_SKIP).sum())),
                str(closed),
            ]
        )
    return [
        "H3 fires (descriptive): the firing time is 11:00 for R and the minute "
        "after an I break.",
        "",
        *md_table(
            [
                "Sample",
                "Days",
                "H3 fired",
                "R",
                "I",
                "R and I at once",
                "Put entries skipped (h3_skip)",
                "Put spreads closed early",
            ],
            rows,
        ),
    ]


def _notes() -> list[str]:
    return [
        "## Notes",
        "",
        "- Plots, in `ml/plots/spread-regime/`: "
        + ", ".join(f"`{name}`" for name in PLOT_FILES)
        + ". Like the tables they read the tracked days (Setup) and carry no "
        "dated per-day value. The distribution plot and the cumulative plot "
        "both show undated per-day P&L: the distribution plot as its points, "
        "and the cumulative plot as each G bucket's steps over its own days. "
        f"They leave out any group of fewer than {MIN_TRACKED_DAYS} days, and a group "
        "with no days draws no bar. The dated curve over every day sits beside "
        "the local companion, never in git.",
        "- The plots mirror the dark rcParams and `save()` of `ml/src/visualize.py` "
        "rather than import it: from `ml/` its bare `from utils import ...` fails, "
        "and it pulls in that module's database loaders.",
        "- Quotes come from trades, not a quote feed, so a leg's NBBO is only as "
        "fresh as its last trade; strikes trust the tape's deltas (section 8).",
        "- One year, mostly one volatility regime; the OOS window is about six "
        "months. Nothing here covers a 2022-style bear market.",
        "",
    ]
