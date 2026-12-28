"""Characterisation of pin_analysis.main: what it prints, saves and plots.

fixtures/pin_analysis_golden.json holds main()'s stdout, the findings it hands
to save_section_findings and the data of every scatter, line and bar plot,
captured from pin_analysis.py as of 9743b6e88, which runs section 8 and Plot
3's composite at one fixed concentration threshold (COMPOSITE_CONC_THRESHOLD,
40%) in place of the sweep's best row and Plot 3's 0.65, prints how many days
the composite switched to 1 DTE and three centroid-gap lines, and words the
sweep's header and best-threshold line as in-sample. Against the goldens
before it only section 8 of all_1dte_with_plots moved: the centroid-gap lines,
the sweep header, the best-threshold line, the detail header, the detail rows'
regime, anchor, dist and better columns, the composite row, the switch,
improvement and beat lines and the tier lines. Every golden day has a
concentration under 40%, so the fixed rule sends all 11 to 1 DTE where the
sweep's best sent none. The conf column, the sweep rows, the takeaway, the
findings, every plot and the other two scenarios are the same: Plot 3's
composite bar sent all 11 days to 1 DTE at 0.65 too, and the goldens record no
annotation, so the bar's third label line is checked in test_pin.py. Before
9743b6e88 the goldens came from 493ada394, which tests section 4's Best
against the snapshot price over the days they share (a paired comparison with
a verdict), stores the snapshot-price baseline and the prox centroid's
comparison with the price in the findings, and has section 4's takeaway, the
key findings' RECOMMENDATION block and the "Stick with 0 DTE prox-centroid"
lines of sections 7 and 8 follow that verdict. Against the goldens before it
only section 4's lines after "Best over" (the comparison block and the
takeaway), the RECOMMENDATION block, section 8's takeaway (the section 7
takeaways these scenarios reach have no such line) and the two new findings
keys, snapshot_price_baseline and prox_centroid_vs_snapshot_price, moved:
every other line, the stored accuracy figures and every plot are the same.
The three fixes after it, through 5de8d864c, leave the goldens unchanged.
Before 493ada394 the goldens came from d34855b72, which stops reading the
3:00 PM CT close: CHECKPOINTS loses its Final snapshot, and section 5 reads
each day at 2:30 PM CT, else 2:00 PM CT, over the last 10 dates with a
reading, and says so in its header. Against the goldens before it only section
1's Final table, section 2's Final row, section 5's header and rows and Plot
2's data (the Final point) moved: the findings, the other sections and the
other plots are the same, and the goldens record no annotation, so where Plot 2
puts its labels is checked in test_pin.py. Before that commit the goldens came
from 3bf37ecc1, which names section 6's read times (2:30 PM CT, else 2:00 PM
CT) in its subtitle and prints a regime-table median below 0.0001 to 4 places.
Against the goldens before 3bf37ecc1 only section 6's subtitle and section 7's
Gamma asymmetry cell (1.388e-17, now 0.0000) moved. Before that commit the
goldens came from 1a192cc53, which scores
sections 6 to 8 and Plot 3 on one set of days, those with a 0 DTE and a 1 DTE
snapshot at 2:30 or 2:00 PM CT, and names the days it leaves out; prints each
checkpoint's day count in section 1; compares T-4hr with T-30min over the days
with both in section 2's takeaway; and labels Plots 2 and 3 with their day
counts. Against the goldens before it, only those lines, sections 6 to 8 and
Plot 3's bars moved: sections 3 to 5, the key findings, the findings and the
data of Plots 1 and 2 are the same. Before that from 52eefedae, which
reads every checkpoint on the Central clock and labels them in Central time,
and against the goldens before it moved only the four checkpoint labels and the
KEY FINDINGS clock line; before that from 78558a63c, which ranks section 4's
"Best" and takeaway over the days every row shares and prints the Best line
after the shared-days table; before that from e36cab697, which
widened the name column of section 4's tables to the longest label and renamed
the line over them "Pin predictors at T-30min"; before that from
62409a91d, which added the three SPXW 0DTE open-interest predictors, a second
table over the days every row shares, the cache line and the printed-only
snapshot-price baseline to section 4; before that from b473df689, which made
the key findings' ALL-GAMMA CENTROID block print the centroid's own distances,
not the peak gamma strike's; before that from 9741b0c4c, which took the OI
pin, OI centroid and max pain predictors out of the printed output, and
before that from 58dc80249, before the strike read was streamed. Each
scenario runs main()
on pin_fixtures' synthetic table with every read and write patched
(pin_fixtures.run_golden_scenario), the cache of SPXW 0DTE open interest
included (pin_fixtures.synthetic_oi_day), so no database is reached, no file
of ml/data/pin_0dte is read and nothing is written outside tmp_path.

The goldens come from capture_pin_goldens.py, which runs the same scenarios on
pin_analysis.py as of a named commit, taken with git show, never the working
tree's copy. Everything else it imports comes from the working tree:
pin_fixtures (the scenarios, the synthetic days and the patched reads) and the
utils package. From ml/:

    .venv/Scripts/python tests/capture_pin_goldens.py 9743b6e88

Re-capture from the module at 9743b6e88 whenever golden_days or
synthetic_oi_day changes, then run this file on the changed one.

The three scenarios: 1DTE rows on most days, with --plot; no 1DTE rows, with
--plot; 1DTE rows on two days only. Sixteen dates, with days whose snapshots
are late only, morning only (nothing near any lookup time), after the close
(left out of sections 6 to 8 and Plot 3, as the late-only day is), tied at a
lookup time, or zero gamma, and a date with only 1DTE rows. The fake serves the
streamed read in chunks of at most 37 rows, so days and snapshots straddle
chunk boundaries.

The comparison is exact: same text, same floats.
"""

import json
from pathlib import Path
from unittest.mock import patch

import pytest
from matplotlib.axes import Axes
from pin_fixtures import GOLDEN_SCENARIOS, run_golden_scenario, split_sections

import pin_analysis

GOLDEN = json.loads(
    (Path(__file__).parent / "fixtures" / "pin_analysis_golden.json").read_text(
        encoding="utf-8"
    )
)

#: The golden day with snapshots at 11:00 AM and 3:20 PM CT only, after the close.
AFTER_CLOSE_DATE = "2026-03-23"


@pytest.fixture(scope="module", params=list(GOLDEN_SCENARIOS))
def scenario(request, tmp_path_factory) -> tuple[str, dict]:
    """One run of main() per scenario, shared by the tests below.

    `set_title` is wrapped, so each title the run draws is recorded, and still reaches
    matplotlib. The result carries them as `titles`, and the folder the plots went to
    as `plot_dir`, for the test of Plot 2's title; the goldens compare neither.
    """
    plot_dir = tmp_path_factory.mktemp(request.param)
    titles: list[str] = []
    original = Axes.set_title

    def record(self, label, *args, **kwargs):
        titles.append(label)
        return original(self, label, *args, **kwargs)

    with patch.object(Axes, "set_title", autospec=True, side_effect=record):
        result = run_golden_scenario(pin_analysis, request.param, plot_dir)
    return request.param, {**result, "titles": titles, "plot_dir": plot_dir}


def test_the_goldens_cover_every_scenario():
    assert set(GOLDEN) == set(GOLDEN_SCENARIOS)


def test_stdout_matches_the_golden_section_by_section(scenario):
    name, result = scenario
    got = split_sections(result["stdout"])
    want = split_sections(GOLDEN[name]["stdout"])

    assert list(got) == list(want)
    for title, text in want.items():
        assert got[title] == text, f"{name}: section {title!r} differs"


def test_findings_match_the_golden(scenario):
    name, result = scenario

    assert result["findings"] == GOLDEN[name]["findings"]


def test_plot_data_matches_the_golden(scenario):
    name, result = scenario

    assert result["plots"] == GOLDEN[name]["plots"]


def test_the_full_scenario_reaches_the_dte_sections():
    """The goldens are only a check if sections 6 to 8 and the plots ran."""
    stdout = GOLDEN["all_1dte_with_plots"]["stdout"]

    assert "11 common dates for comparison" in stdout
    assert "Per-day winner (prox-weighted centroid)" in stdout
    assert "CV accuracy:" in stdout
    assert "Strategy summary" in stdout
    assert "Saved: ml/plots/pin_composite.png" in stdout
    assert len(GOLDEN["all_1dte_with_plots"]["plots"]) == 5


def test_the_full_scenario_reaches_the_spxw_predictors():
    """The goldens are only a check of the SPXW 0DTE rows if some days have a
    value for each, some have none, and a predictor wins a day."""
    stdout = GOLDEN["all_1dte_with_plots"]["stdout"]
    stored = GOLDEN["all_1dte_with_plots"]["findings"][0][1]["pin_accuracy_by_method"]
    n_gamma = stored["prox_centroid"]["n_days"]

    assert "  Pin predictors at T-30min\n" in stdout
    assert "SPXW 0DTE cache: 3 of 15 analysis days have no cache file" in stdout
    assert "--- Days shared by every row (n=5) ---" in stdout
    assert "  Snapshot price (baseline) " in stdout
    won = [line for line in stdout.splitlines() if "  won " in line]
    assert any("SPXW 0DTE" in line for line in won)
    assert not any("Snapshot price" in line for line in won)
    spxw = {k: v["n_days"] for k, v in stored.items() if k.startswith("spxw_")}
    # Max pain has a value on days the two ranged predictors have none
    assert spxw["spxw_oi_pin"] == spxw["spxw_oi_centroid"] < spxw["spxw_max_pain"]
    assert spxw["spxw_max_pain"] < n_gamma
    assert "snapshot_price" not in stored


@pytest.mark.parametrize("scenario", ["all_1dte_with_plots"], indirect=True)
def test_the_time_decay_chart_is_titled_by_its_y_axis(scenario):
    """The goldens record plot data, not titles, so the retitle is checked here.

    The chart that saves pin_time_decay.png plotted "Settlement Prediction
    Improves Near Close", a title that said more than the line shows. It is now
    titled by what its y axis measures. The titles are the ones the scenario's run
    drew (see the fixture).
    """
    _, result = scenario

    assert "Avg Distance to Settlement by Checkpoint" in result["titles"]
    assert "Settlement Prediction Improves Near Close" not in result["titles"]
    assert (result["plot_dir"] / "pin_time_decay.png").exists()


def test_the_after_close_day_is_only_on_the_left_out_line_of_sections_7_and_8():
    """It has no snapshot at 2:30 or 2:00 PM CT, so neither section scores it:
    each names it on its left-out line and on no other."""
    sections = split_sections(GOLDEN["all_1dte_with_plots"]["stdout"])

    for title in (
        "7. REGIME ANALYSIS: WHEN DOES 1 DTE WIN?",
        "8. COMPOSITE STRATEGY BACKTEST",
    ):
        naming = [ln for ln in sections[title].splitlines() if AFTER_CLOSE_DATE in ln]
        assert len(naming) == 1, title
        assert naming[0].startswith("  3 days left out: no 2:30 or 2:00 PM CT"), title
