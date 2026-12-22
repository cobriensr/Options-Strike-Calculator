"""Characterisation of pin_analysis.main: what it prints, saves and plots.

fixtures/pin_analysis_golden.json holds main()'s stdout, the findings it hands
to save_section_findings and the data of every scatter, line and bar plot,
captured from pin_analysis.py as of b473df689, which made the key findings'
ALL-GAMMA CENTROID block print the centroid's own distances, not the peak
gamma strike's. Before that commit the goldens came from 9741b0c4c, which took
the OI pin, OI centroid and max pain predictors out of the printed output, and
before that from 58dc80249, before the strike read was streamed. Each
scenario runs main() on pin_fixtures' synthetic table with every read and
write patched (pin_fixtures.run_golden_scenario), so no database is reached
and nothing is written outside tmp_path.

The goldens come from capture_pin_goldens.py, which runs the same scenarios on
the module as of a named commit, never the working tree. From ml/:

    .venv/Scripts/python tests/capture_pin_goldens.py b473df689

Re-capture from the module at b473df689 whenever golden_days changes, then run
this file on the changed one.

The three scenarios: 1DTE rows on most days, with --plot; no 1DTE rows, with
--plot; 1DTE rows on two days only. Sixteen dates, with days whose snapshots
are late only, morning only (nothing near any lookup time), after the close
(reached only by the last 0 vs 1 DTE fallback, 20:15), tied at a lookup time,
or zero gamma, and a date with only 1DTE rows. The fake serves the streamed
read in chunks of at most 37 rows, so days and snapshots straddle chunk
boundaries.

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

#: The golden day whose snapshots only the 20:15 fallback reaches.
AFTER_CLOSE_DATE = "2026-03-23"


@pytest.fixture(scope="module", params=list(GOLDEN_SCENARIOS))
def scenario(request, tmp_path_factory) -> tuple[str, dict]:
    """One run of main() per scenario, shared by the tests below."""
    plot_dir = tmp_path_factory.mktemp(request.param)
    return request.param, run_golden_scenario(pin_analysis, request.param, plot_dir)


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

    assert "14 common dates for comparison" in stdout
    assert "Per-day winner (prox-weighted centroid)" in stdout
    assert "CV accuracy:" in stdout
    assert "Strategy summary" in stdout
    assert "Saved: ml/plots/pin_composite.png" in stdout
    assert len(GOLDEN["all_1dte_with_plots"]["plots"]) == 5


def test_the_time_decay_chart_is_titled_by_its_y_axis(tmp_path):
    """The goldens record plot data, not titles, so the retitle is checked here.

    The chart that saves pin_time_decay.png plotted "Settlement Prediction
    Improves Near Close", a title that said more than the line shows. It is now
    titled by what its y axis measures. set_title is wrapped, so each title the
    run draws is recorded and still reaches matplotlib.
    """
    titles: list[str] = []
    original = Axes.set_title

    def record(self, label, *args, **kwargs):
        titles.append(label)
        return original(self, label, *args, **kwargs)

    with patch.object(Axes, "set_title", autospec=True, side_effect=record):
        run_golden_scenario(pin_analysis, "all_1dte_with_plots", tmp_path)

    assert "Avg Distance to Settlement by Checkpoint" in titles
    assert "Settlement Prediction Improves Near Close" not in titles
    assert (tmp_path / "pin_time_decay.png").exists()


def test_the_after_close_day_reaches_sections_7_and_8():
    """Its snapshots are found only at 20:15, the last step of SNAP_CASCADE."""
    sections = split_sections(GOLDEN["all_1dte_with_plots"]["stdout"])

    for title in (
        "7. REGIME ANALYSIS: WHEN DOES 1 DTE WIN?",
        "8. COMPOSITE STRATEGY BACKTEST",
    ):
        assert AFTER_CLOSE_DATE in sections[title], title
