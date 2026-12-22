"""The net-flow label grid, held to the fixture shared with the TypeScript side.

``api/__tests__/fixtures/net-flow-label-grid.json`` lists, for each ``flow_data``
source and each of six sample days, the (label, cutoff) pairs of that day's session.
``api/__tests__/net-flow-labels.test.ts`` asserts the TypeScript port
(``api/_lib/net-flow-labels.ts``) against it. This file asserts the Python writer
(``rollups._label_grid``, ``NET_FLOW_SOURCES`` and ``NET_FLOW_SESSION_START``) against
the same file, so a grid rule, a source or a session start changed on one side fails a
test until the other side and the fixture follow. The writer rolls ``spx_flow`` already,
as the sum of two tickers, while the TypeScript repair does not carry it yet: the
fixture's ``repaired`` says so, and this side checks every source, repaired or not.

The fixture holds the labels as UTC ISO strings and the cutoffs in whole seconds.
"""

from __future__ import annotations

import json
from datetime import date, datetime
from pathlib import Path

import pytest

import rollups

_FIXTURE = Path(__file__).resolve().parents[2] / "api/__tests__/fixtures/net-flow-label-grid.json"
_SOURCES: dict[str, dict] = json.loads(_FIXTURE.read_text(encoding="utf-8"))["sources"]

# The six sample days of the spec (specs/2026-12-16-net-flow-repair-design.md): the last
# trading day before the fall DST change, the first one after it, an early close,
# an ordinary day, a holiday (no labels) and the first trading day after the spring change.
_SPEC_DAYS = {
    "2026-10-30",
    "2026-11-02",
    "2026-11-27",
    "2026-12-15",
    "2026-12-25",
    "2027-03-15",
}

_CASES = [(source, day) for source, entry in _SOURCES.items() for day in entry["days"]]


def test_fixture_sources_match_net_flow_sources():
    # flow_data source -> the ws_net_flow_per_ticker tickers it sums, as
    # ``rollups.NET_FLOW_SOURCES`` is keyed. ``ticker`` (the REST ticker) and ``repaired``
    # belong to the TypeScript side; this test reads ``wsTickers`` of every source.
    assert {source: tuple(entry["wsTickers"]) for source, entry in _SOURCES.items()} == (
        rollups.NET_FLOW_SOURCES
    )


def test_fixture_session_start_matches():
    assert {entry["sessionStart"] for entry in _SOURCES.values()} == {
        rollups.NET_FLOW_SESSION_START
    }


def test_fixture_has_the_six_days():
    # An emptied or trimmed fixture must fail here, not run zero parametrized cases.
    assert _SOURCES
    for source, entry in _SOURCES.items():
        assert set(entry["days"]) == _SPEC_DAYS, source


@pytest.mark.parametrize(
    ("source", "day"), _CASES, ids=[f"{source}-{day}" for source, day in _CASES]
)
def test_label_grid_matches_fixture(source: str, day: str):
    expected = [
        (datetime.fromisoformat(iso), seconds) for iso, seconds in _SOURCES[source]["days"][day]
    ]
    actual = [
        (label, int(cutoff.total_seconds()))
        for label, cutoff in rollups._label_grid(date.fromisoformat(day))
    ]
    assert actual == expected
