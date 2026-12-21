"""Characterisation of pin_analysis.main: what it prints, saves and plots.

fixtures/pin_analysis_golden.json holds main()'s stdout, the findings it hands
to save_section_findings and the data of every scatter, line and bar plot,
captured from pin_analysis.py as of 58dc80249, before the strike read was
streamed. Each scenario runs main() on pin_fixtures' synthetic table with
every read and write patched (pin_fixtures.run_main), so no database is
reached and nothing is written outside tmp_path.

The three scenarios: 1DTE rows on most days, with --plot; no 1DTE rows, with
--plot; 1DTE rows on two days only. Fifteen dates, with days whose snapshots
are late only, morning only (nothing near any lookup time), tied at a lookup
time, or zero gamma, and a date with only 1DTE rows. The fake serves the
streamed read in chunks of at most 37 rows, so days and snapshots straddle
chunk boundaries.

The comparison is exact: same text, same floats.
"""

import json
from pathlib import Path

import pytest
from pin_fixtures import FakeStrikeDb, golden_days, run_main, split_sections

import pin_analysis

GOLDEN = json.loads(
    (Path(__file__).parent / "fixtures" / "pin_analysis_golden.json").read_text(
        encoding="utf-8"
    )
)

#: Scenario name: (which 1DTE rows golden_days keeps, whether --plot is on).
SCENARIOS = {
    "all_1dte_with_plots": ("all", True),
    "no_1dte_with_plots": ("none", True),
    "two_1dte_days": ("two", False),
}


@pytest.fixture(scope="module", params=list(SCENARIOS))
def scenario(request, tmp_path_factory) -> tuple[str, dict]:
    """One run of main() per scenario, shared by the tests below."""
    with_1dte, plot = SCENARIOS[request.param]
    db = FakeStrikeDb(golden_days(with_1dte), chunk_rows=37)
    plot_dir = tmp_path_factory.mktemp(request.param)
    return request.param, run_main(pin_analysis, db, plot=plot, plot_dir=plot_dir)


def test_the_goldens_cover_every_scenario():
    assert set(GOLDEN) == set(SCENARIOS)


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

    assert "13 common dates for comparison" in stdout
    assert "Per-day winner (prox-weighted centroid)" in stdout
    assert "CV accuracy:" in stdout
    assert "Strategy summary" in stdout
    assert "Saved: ml/plots/pin_composite.png" in stdout
    assert len(GOLDEN["all_1dte_with_plots"]["plots"]) == 5
