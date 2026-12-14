"""Tests for src.spread_regime.report_tracked: the tracked report carries no
date-level value, hides cells over too few days and names its setup."""

from __future__ import annotations

import dataclasses
import re

import numpy as np
import pytest
from spread_regime_report_fixtures import (
    EARLY_DAY,
    HOLD,
    MISSING_G_DAY,
    OOS_DATES,
    study,
)

from src.spread_regime import (
    report_analysis,
    report_companion,
    report_format,
    report_rules,
    report_stats,
    report_tracked,
    simulate,
)

# ── The tracked report ──────────────────────────────────────────────────────

ALLOWED_DATES = {
    report_rules.IS_SAMPLE.start,
    report_rules.IS_SAMPLE.end,
    report_rules.OOS_SAMPLE.start,
    report_rules.OOS_SAMPLE.end,
}
FULL_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
MONTH_DAY = re.compile(r"(?<![\d-])(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?!\d)")


def test_the_tracked_report_carries_no_date_level_string():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    run_date = "2026-12-13"
    text = report_tracked.tracked_report(analysis, run_date)
    assert set(FULL_DATE.findall(text)) <= ALLOWED_DATES | {run_date}
    stripped = FULL_DATE.sub("", text)
    assert MONTH_DAY.findall(stripped) == []
    # The fixture's dates are there to leak: the companion carries them.
    companion = report_companion.companion_report(analysis, run_date)
    assert EARLY_DAY in companion
    assert MISSING_G_DAY in companion
    assert all(day in companion for day in OOS_DATES)


def _block(text: str, number: int) -> str:
    """Descriptive section `number`'s text, up to the next section."""
    return text.split(f"\n### {number}. ")[1].split("\n### ")[0]


def _tables(block: str) -> list[list[list[str]]]:
    """The body rows of each markdown table in `block`, cell by cell."""
    tables, current = [], []
    for line in [*block.splitlines(), ""]:
        if line.startswith("|"):
            current.append([cell.strip() for cell in line.strip("|").split("|")])
        elif current:
            tables.append(current[2:])
            current = []
    return tables


def test_no_printed_partition_lets_a_held_out_group_be_derived():
    # study() has one OOS day with no G reading: a G-bucket group of 1 day. A
    # total over all days less the groups shown would give that day's own P&L.
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    labels = [report_rules.STRUCTURE_LABELS[s] for s in simulate.STRUCTURES]
    (by_bucket,) = _tables(_block(text, 3))
    totals = {}
    for sample in report_rules.SAMPLES:
        for label in labels:
            rows = [r for r in by_bucket if r[0] == sample.name and r[2] == label]
            total = next(int(r[3]) for r in rows if r[1] == "all days")
            # All days less the G buckets shown is no day at all.
            assert total == sum(int(r[3]) for r in rows if r[1] != "all days")
            totals[(sample.name, label)] = total
    (by_v,) = _tables(_block(text, 2))
    trailing = _tables(_block(text, 11))[0]
    for (sample, label), total in totals.items():
        v_days = [int(r[3]) for r in by_v if r[0] == sample and r[2] == label]
        assert sum(v_days) == total, (sample, label)
        shown = [int(r[3]) for r in trailing if r[0] == sample and r[2] == label]
        rest = total - sum(shown)  # left-out and missing days, not shown
        groups = [*v_days, *shown, rest]
        assert all(n == 0 or n >= report_rules.MIN_TRACKED_DAYS for n in groups)
    # The headline reads the same days and the same trades.
    oos = report_rules.OOS_SAMPLE.name
    stated = re.search(r"Out of sample \(\S+ to \S+, (\d+) days", text)
    assert int(stated.group(1)) == totals[(oos, "put spread")]
    (oos_rows,) = _tables(
        _block(text, 1).split(f"\n{report_rules.IS_SAMPLE.name} (")[0]
    )
    for label in labels:
        headline = next(
            line for line in text.splitlines() if line.startswith(f"- the {label} ")
        )
        day_rows = [r for r in oos_rows if r[0] == label and r[1] == "all three"]
        assert sum(int(r[3]) for r in day_rows) == totals[(oos, label)]
        trades_n = sum(int(r[-1].rsplit(" of ", 1)[1]) for r in day_rows)
        assert f"of its {trades_n} trades" in headline
    # Within the tracked days, no group of any partition is 1 or 2 days.
    view = report_analysis.tracked(analysis)
    for sample in report_rules.SAMPLES:
        here = view.days.loc[view.days["sample"] == sample.name]
        for column in ("bucket", "v_tercile", "trailing_bucket"):
            sizes = here[column].value_counts()
            assert (sizes >= report_rules.MIN_TRACKED_DAYS).all(), (sample, column)


def test_the_setup_says_how_many_days_were_held_out_and_where_they_are():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    held = analysis.days.loc[analysis.held_out, "sample"].value_counts()
    row = next(line for line in text.splitlines() if line.startswith("| Held out"))
    for sample in report_rules.SAMPLES:
        n = int(held.get(sample.name, 0))
        assert re.search(rf"\b{sample.name} {n} day{'' if n == 1 else 's'}[,:]", row)
    # True for a day held out by the cascade too, and says the A1 check holds.
    assert (
        "each sat in a group of fewer than 3 days (a G bucket, VIX1D tercile or "
        "trailing bucket) within its sample, or in one that fell under 3 once "
        "other days were held out, so a total over the rest would give its P&L "
        "away. None sits in a hypothesis group: the run refuses if one does."
    ) in row
    # The old wording, true only for a day held out on the first pass, is gone.
    assert "within its sample, so a total" not in row
    assert "companion" in row
    oos = report_rules.OOS_SAMPLE.name
    n_oos = int((analysis.days["sample"] == oos).sum())
    kept = n_oos - int(held.get(oos, 0))
    assert f"{kept} days; {n_oos - kept} held out" in text
    descriptive = text[text.index("## Descriptive sections") :]
    assert "the days held out (Setup) are in none of them" in descriptive
    notes = text[text.index("## Notes") :]
    assert "read the tracked days (Setup)" in notes
    # Each cumulative step is one day's P&L too, undated like a box's point.
    assert (
        "The distribution plot and the cumulative plot both show undated per-day "
        "P&L" in notes
    )
    assert "the distribution plot shows undated" not in notes


@pytest.mark.parametrize(
    ("oos", "is_", "said"),
    [
        (1, 0, "OOS 1 day, IS 0 days:"),
        (0, 2, "OOS 0 days, IS 2 days:"),
        (3, 1, "OOS 3 days, IS 1 day:"),
    ],
)
def test_the_held_out_count_is_singular_for_one_day(oos, is_, said):
    analysis = report_analysis.analyze(*study())
    days = analysis.days
    held = [
        *days.index[days["sample"] == report_rules.OOS_SAMPLE.name][:oos],
        *days.index[days["sample"] == report_rules.IS_SAMPLE.name][:is_],
    ]
    analysis = dataclasses.replace(analysis, held_out=days.index[days.index.isin(held)])
    assert report_tracked.held_out_text(analysis).startswith(said)


def test_the_worked_example_reads_the_tracked_days():
    analysis = report_analysis.analyze(*study())
    text = report_tracked.tracked_report(analysis, "2026-12-13")

    def held_puts(trades):
        return trades.loc[
            (trades["sample"] == report_rules.OOS_SAMPLE.name)
            & (trades["structure"] == "put_spread")
            & (trades["exit_policy"] == HOLD)
            & ~trades["skipped"]
        ]

    kept = held_puts(report_analysis.tracked(analysis).trades)
    every = held_puts(analysis.trades)
    # The held-out day traded put spreads, so the two counts differ.
    assert len(kept) < len(every)
    example = text[text.index("## Worked example") : text.index("## Setup")]
    assert f"Of the {len(kept)} put spreads held to" in example
    mean = report_format.dollars(float(kept["pnl_net_mid"].mean()))
    assert f"Over all of them the mean trade netted {mean}." in example


def test_the_leak_check_would_catch_a_day_in_either_form():
    leaked = "deep days: 2026-07-14 (-120.5), and 07-15 -80.0"
    assert FULL_DATE.findall(leaked) == ["2026-07-14"]
    assert MONTH_DAY.findall(FULL_DATE.sub("", leaked)) == [("07", "15")]
    assert MONTH_DAY.findall("08:30–08:49, 5-day blocks, IQR 10.5–20.0") == []


def test_a_two_day_group_is_held_out_and_a_two_day_cell_shows_its_count_only():
    trades, day_features, manifest = study()
    oos = day_features["date"].isin(OOS_DATES) & (day_features["date"] != MISSING_G_DAY)
    deep_days = OOS_DATES[10:12]
    g_norm = np.where(day_features["date"].isin(deep_days), -0.9, 0.3)
    day_features.loc[oos, "g_norm"] = g_norm[oos.to_numpy()]
    day_features.loc[oos, "g_raw"] = day_features.loc[oos, "g_norm"] * 2.0
    analysis = report_analysis.analyze(trades, day_features, manifest)
    oos_days = analysis.days.loc[
        analysis.days["sample"] == report_rules.OOS_SAMPLE.name
    ]
    assert (oos_days["bucket"] == report_rules.DEEP).sum() == 2
    assert set(deep_days) <= set(analysis.held_out)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    # The 2 deep days are out of every descriptive table: their rows count 0.
    (by_bucket,) = _tables(_block(text, 3))
    deep = [r for r in by_bucket if r[0] == "OOS" and r[1] == "deep negative"]
    assert len(deep) == 3 and all(r[3] == "0" for r in deep)
    (oos_rows,) = _tables(_block(text, 1).split("\nIS (")[0])
    deep = [r for r in oos_rows if r[2] == "deep negative"]
    assert len(deep) == 12 and all(r[3] == "0" for r in deep)
    (mae,) = _tables(_block(text, 6))
    deep = [r for r in mae if r[0] == "OOS" and r[2] == "deep negative"]
    assert len(deep) == 3 and all(r[3] == "0" for r in deep)
    two_days = report_analysis.Cell(2, 10.5, 10.5, 12.25, 1.5, 5, 6)
    assert report_format.cell_values(two_days) == ["2", "–", "–", "–", "–"]
    assert report_format.cell_values(two_days, risk=True) == ["2", *["–"] * 5]
    three = report_analysis.Cell(3, 10.5, 10.5, 15.7, 1.25, 6, 9)
    assert report_format.cell_values(three) == [
        "3",
        "10.50",
        "10.50",
        "15.70",
        "66.7% of 9",
    ]
    assert report_format.cell_values(three, risk=True) == [
        "3",
        "10.50",
        "10.50",
        "15.70",
        "1.25%",
        "66.7% of 9",
    ]


def test_hypothesis_values_over_two_days_stay_out_of_the_text():
    # H1a out of sample compares 2 deep days with the rest, and H1b pairs the
    # same 2: no value over them may reach the table, a line or the headline.
    trades, day_features, manifest = study()
    oos = day_features["date"].isin(OOS_DATES) & (day_features["date"] != MISSING_G_DAY)
    deep_days = OOS_DATES[10:12]
    g_norm = np.where(day_features["date"].isin(deep_days), -0.9, 0.3)
    day_features.loc[oos, "g_norm"] = g_norm[oos.to_numpy()]
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    oos_name = report_rules.OOS_SAMPLE.name
    h1a = analysis.results[(oos_name, "H1a")]
    h1b = analysis.results[(oos_name, "H1b")]
    assert (h1a.n, h1b.n) == (2, 2)
    hidden = [h1a.diff, h1a.gross_diff, h1a.mean_a, h1a.sensitivity, h1a.sd]
    hidden += [h1b.diff, h1b.gross_diff, h1b.mean_a, h1b.mean_b, h1b.sd]
    for value in hidden:
        for form in (report_format.money(value), report_format.dollars(value)):
            assert form not in text, form
    for key in ("H1a", "H1b"):
        row = next(line for line in text.splitlines() if line.startswith(f"| {key} |"))
        cells = [cell.strip() for cell in row.strip("|").split("|")]
        assert cells[4:6] == ["–", "–"], cells  # OOS net and gross mean diff
    # The other days' mean is over 37 days: it stays.
    assert report_format.money(h1a.mean_b) in text
    assert report_format.money(analysis.results[("IS", "H1a")].diff) in text


def test_every_pnl_table_shows_gross_beside_net_and_some_percent_of_risk():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    sections = {
        int(part.split(".", 1)[0]): part
        for part in text.split("\n### ")[1:]
        if part[0].isdigit()
    }
    for number in (1, 2, 3, 4, 5, 9, 11):
        header = next(
            line for line in sections[number].splitlines() if line.startswith("|")
        )
        assert "net" in header.lower() and "gross" in header.lower(), number
        assert ("% of risk" in header) is (number in (1, 3, 5)), number
    put = report_analysis.cell(
        report_format.select_rows(
            report_analysis.tracked(analysis).trades,
            sample=report_rules.OOS_SAMPLE.name,
            structure="put_spread",
            exit_policy=HOLD,
        )
    )
    headline = next(
        line for line in text.splitlines() if line.startswith("- the put spread")
    )
    for needed in (
        f"{report_format.dollars(put.mean)} a day net",
        f"{report_format.dollars(put.gross_mean)} gross",
        f"{put.risk_pct:.2f}% of its max risk",
    ):
        assert needed in headline, needed
    for sample in ("OOS", "IS"):
        assert f"{sample} gross mean diff $/day (untested)" in text


def test_the_data_quality_section_counts_stale_unshifted_and_dropped_legs():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    assert "### 14. Data-quality counts (descriptive, no test)" in text
    rows = [
        [cell.strip() for cell in line.strip("|").split("|")]
        for line in text.split("### 14.")[1].splitlines()
        if line.startswith("| OOS |")
    ]
    held = report_format.select_rows(
        report_analysis.tracked(analysis).trades,
        sample="OOS",
        structure="put_spread",
        exit_policy=HOLD,
    )
    traded = held.loc[~held["skipped"]]
    stale = int((traded["exit_stale_legs"] > 0).sum())
    unmarked = int(traded["unmarked_minutes"].sum())
    marked = int(traded["marked_minutes"].sum())
    assert stale > 0 and unmarked > 0
    exits = next(r for r in rows if r[1:3] == ["14:30 exit", "put spread"])
    assert exits[3] == str(len(traded))
    assert exits[4] == f"{stale} ({report_format.share(stale, len(traded))})"
    assert f"{unmarked:,}" in exits and f"{marked:,}" in exits
    assert report_format.share(unmarked, marked + unmarked) in exits
    entries = next(r for r in rows if len(r) == 8 and r[1] == "put spread")
    dropped = int(held["put_old_delta_drops"].sum())
    with_drop = int((held["put_old_delta_drops"] > 0).sum())
    assert entries[2] == str(len(held))
    assert entries[-2:] == [
        f"{with_drop} ({report_format.share(with_drop, len(held))})",
        f"{dropped:,}",
    ]


FIXED_CLAIMS = (
    "a few large days carry the mean",
    "carried by a few large days",
    "a few large days set the mean",
)


@pytest.mark.parametrize(
    ("median", "reading"),
    [
        (-92.53, "the typical day goes the other way"),
        (40.0, "the typical day agrees, but the rank test can't show it"),
        (0.0, "the typical day doesn't differ"),
    ],
)
def test_an_interval_clear_of_zero_whose_ranks_do_not_reject_says_how_the_typical_day_went(
    median, reading
):
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    key = (report_rules.OOS_SAMPLE.name, "H3")
    found = analysis.results[key]
    typical = dataclasses.replace(found.typical, median=median, mean_without_top=47.96)
    carried = dataclasses.replace(
        found, interval=(10.62, 338.55), p=0.412, typical=typical
    )
    text = report_tracked.tracked_report(
        dataclasses.replace(analysis, results={**analysis.results, key: carried}),
        "2026-12-13",
    )
    assert found.n - 3 >= report_rules.MIN_TRACKED_DAYS
    figures = (
        f"median per-day difference {report_format.money(median)}, managed worse "
        f"on {typical.worse} of {found.n} days, better on {typical.better} and tied "
        f"on {typical.tied}, and the mean without its 3 largest days by size is "
        "47.96"
    )
    named = next(line for line in text.splitlines() if line.startswith("- H3 OOS:"))
    assert "90% interval [10.62, 338.55], one-sided p 0.412" in named
    assert f"Descriptive: {figures}; {reading}." in named
    # The plain-language line says it too, where the owner reads first.
    plain = next(line for line in text.splitlines() if line.startswith("- **H3**"))
    assert "clears 0 on the claimed side, but its rank test does not reject" in plain
    assert f"(p 0.412); descriptive: {figures}, so {reading}." in plain
    for claim in FIXED_CLAIMS:
        assert claim not in text, claim
    assert "of the summed difference" not in text
    # Figures beside a test, not a test: no p-value of their own.
    assert "sign test" not in text
    rejected = dataclasses.replace(carried, p=0.01)
    text = report_tracked.tracked_report(
        dataclasses.replace(analysis, results={**analysis.results, key: rejected}),
        "2026-12-13",
    )
    assert "- H3 OOS:" not in text


def test_a_mean_and_rank_test_that_point_apart_show_each_groups_median_day():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    key = (report_rules.IS_SAMPLE.name, "H1a")
    found = analysis.results[key]
    # The mean has the claimed sign (deep days worse) while the ranks lean the
    # other way, and the median deep day did better than the median other day.
    typical = dataclasses.replace(found.typical, median_a=12.5, median_b=-7.25)
    typical = dataclasses.replace(typical, median=12.5 - -7.25)
    split = dataclasses.replace(found, diff=-300.0, p=0.85, typical=typical)
    text = report_tracked.tracked_report(
        dataclasses.replace(analysis, results={**analysis.results, key: split}),
        "2026-12-13",
    )
    named = next(line for line in text.splitlines() if line.startswith("- H1a IS:"))
    assert "mean difference -300.00, one-sided p 0.850" in named
    assert (
        "Descriptive: median day deep negative 12.50, other days -7.25; the typical "
        "day goes the other way."
    ) in named
    plain = next(line for line in text.splitlines() if line.startswith("- **H1a**"))
    assert (
        "In IS its mean and its rank test point opposite ways (p 0.850); "
        "descriptive: median day deep negative 12.50, other days -7.25, so the "
        "typical day goes the other way."
    ) in plain
    for claim in FIXED_CLAIMS:
        assert claim not in text, claim


def test_typical_figures_over_two_days_stay_out_of_the_text():
    # H1a out of sample on 2 deep days, forced to a split: its medians and
    # which way its typical day went would be those 2 days' own.
    trades, day_features, manifest = study()
    oos = day_features["date"].isin(OOS_DATES) & (day_features["date"] != MISSING_G_DAY)
    deep_days = OOS_DATES[10:12]
    g_norm = np.where(day_features["date"].isin(deep_days), -0.9, 0.3)
    day_features.loc[oos, "g_norm"] = g_norm[oos.to_numpy()]
    analysis = report_analysis.analyze(trades, day_features, manifest)
    key = (report_rules.OOS_SAMPLE.name, "H1a")
    found = analysis.results[key]
    assert found.n == 2
    typical = dataclasses.replace(found.typical, median_a=123.45, median=200.0)
    split = dataclasses.replace(found, diff=-100.0, p=0.9, typical=typical)
    text = report_tracked.tracked_report(
        dataclasses.replace(analysis, results={**analysis.results, key: split}),
        "2026-12-13",
    )
    named = next(line for line in text.splitlines() if line.startswith("- H1a OOS:"))
    assert named.endswith("Its descriptive figures are not shown (under 3 days).")
    plain = next(line for line in text.splitlines() if line.startswith("- **H1a**"))
    assert "its descriptive figures are not shown (under 3 days)." in plain
    assert "123.45" not in text
    assert "goes the other way" not in named + plain


@pytest.mark.parametrize("pairs", [3, 4, 5])
def test_a_mean_without_the_largest_days_over_under_three_days_stays_out(pairs):
    # With 3 to 5 pairs, 0 to 2 days are left once the 3 largest go: that mean
    # would be one or two days' own, or nothing.
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    key = (report_rules.IS_SAMPLE.name, "H3")
    found = analysis.results[key]
    typical = dataclasses.replace(found.typical, median=-60.0, mean_without_top=12.34)
    split = dataclasses.replace(found, n=pairs, diff=50.0, p=0.9, typical=typical)
    text = report_tracked.tracked_report(
        dataclasses.replace(analysis, results={**analysis.results, key: split}),
        "2026-12-13",
    )
    named = next(line for line in text.splitlines() if line.startswith("- H3 IS:"))
    assert (
        "and the mean without its 3 largest days by size is not shown (under 3 "
        "days); the typical day goes the other way."
    ) in named
    assert "12.34" not in text


def test_a_typical_day_that_agrees_where_the_ranks_reject_says_so():
    # The mean runs against the claim, the ranks reject the other way: the
    # typical day agrees with the claim, and here the rank test does show it.
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    key = (report_rules.IS_SAMPLE.name, "H3")
    found = analysis.results[key]
    typical = dataclasses.replace(found.typical, median=15.0)
    split = dataclasses.replace(found, diff=-50.0, p=0.01, typical=typical)
    text = report_tracked.tracked_report(
        dataclasses.replace(analysis, results={**analysis.results, key: split}),
        "2026-12-13",
    )
    named = next(line for line in text.splitlines() if line.startswith("- H3 IS:"))
    assert named.endswith("; the typical day agrees, and the rank test rejects.")


def test_the_tracked_report_names_the_setup_and_every_hypothesis():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    for needed in (
        "definition 3",
        "14:30",
        "mid",
        "natural",
        "$1.30",
        report_rules.IS_SAMPLE.start,
        report_rules.OOS_SAMPLE.end,
        f"{analysis.deep_cut:.4f}",
        "descriptive, no test",
        "Worked example",
        "Bootstrap check",
        "centre",
        "90% circular-block bootstrap",
        "wraps to its first",
        "too little data, not proof of no effect",
        "kept out of H1a, H1b and H2",
        "H3 reads only whether R or I fired",
    ):
        assert needed in text, needed
    for key in report_stats.HYPOTHESES:
        assert f"| {key} |" in text, key
    # The circular blocks weight every day alike: no edge effect to explain.
    # An unmeasured claim and H3's old missing-G filter are gone too.
    for gone in (
        "moving-block",
        "n − 4",
        "fewer blocks",
        "as often as no effect",
        "H3 included",
    ):
        assert gone not in text, gone
