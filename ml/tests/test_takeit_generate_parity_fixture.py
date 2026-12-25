"""Tests for the parity fixture generator's coverage gate (no bundle needed).

`generate_one` needs the gitignored model bundle, so these tests cover only what
runs on its output: `_coverage` (on a stub calibrator), `_coverage_gaps` and the
exit status of `main`.
"""

import json
from types import SimpleNamespace

import numpy as np
import pytest

from takeit import generate_parity_fixture as gen

# `_coverage` reads only the calibrator's knots and segments from the bundle:
# four knots, and one riser (slope 5) between the second and third.
_CALIBRATOR = SimpleNamespace(
    knots=np.array([0.1, 0.3, 0.5, 0.9]),
    seg_left=np.array([0.1, 0.3, 0.5]),
    seg_right=np.array([0.3, 0.5, 0.9]),
    slopes=np.array([0.0, 5.0, 0.0]),
)


def _stats(**changes: int) -> dict[str, int]:
    """Coverage stats of a healthy fixture: every end hit, plenty of knots/risers."""
    stats = {
        "knots": 174,
        "knots_near": 130,
        "first_knot_near": 1,
        "last_knot_near": 1,
        "risers": 86,
        "risers_hit": 19,
        "clip_below": 3,
        "clip_above": 4,
    }
    stats.update(changes)
    return stats


def test_healthy_coverage_has_no_gaps() -> None:
    assert gen._coverage_gaps(_stats()) == []


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"first_knot_near": 0}, "no row within 0.001 of the first knot"),
        ({"last_knot_near": 0}, "no row within 0.001 of the last knot"),
        # 50 knots get a target: fewer than 25 near ones is a gap, 25 is not.
        ({"knots_near": 24}, "only 24 of 174 knots have a row within 0.001"),
        ({"clip_below": 0}, "no row below the first knot"),
        ({"clip_above": 0}, "no row above the last knot"),
        # 16 risers get a target: fewer than 8 hit is a gap, 8 is not.
        ({"risers_hit": 7}, "only 7 of 86 risers have a row"),
    ],
)
def test_each_coverage_miss_is_a_gap(changes: dict[str, int], expected: str) -> None:
    assert gen._coverage_gaps(_stats(**changes)) == [expected]


@pytest.mark.parametrize("changes", [{"knots_near": 25}, {"risers_hit": 8}])
def test_the_half_way_mark_is_not_a_gap(changes: dict[str, int]) -> None:
    assert gen._coverage_gaps(_stats(**changes)) == []


def test_small_bundle_is_held_to_its_own_size() -> None:
    # A calibrator with 6 knots and 2 risers cannot owe 25 near knots or 8 risers.
    stats = _stats(knots=6, knots_near=3, risers=2, risers_hit=1)
    assert gen._coverage_gaps(stats) == []


@pytest.mark.parametrize(
    ("raw", "first", "last"),
    [
        ([0.1], 1, 0),  # a row on the first knot only
        ([0.9], 0, 1),  # a row on the last knot only
        ([0.1, 0.9], 1, 1),
        ([0.3, 0.5], 0, 0),  # inner knots only: neither end
    ],
)
def test_coverage_flags_the_end_knots_separately(
    raw: list[float], first: int, last: int
) -> None:
    stats = gen._coverage(_CALIBRATOR, np.array(raw))
    assert (stats["first_knot_near"], stats["last_knot_near"]) == (first, last)


def test_coverage_counts_knots_risers_and_clip_rows() -> None:
    # 0.05 and 0.95 lie outside the knots, 0.4 inside the riser, 0.1 on a knot.
    stats = gen._coverage(_CALIBRATOR, np.array([0.05, 0.1, 0.4, 0.95]))
    assert stats == {
        "knots": 4,
        "knots_near": 1,
        "first_knot_near": 1,
        "last_knot_near": 0,
        "risers": 1,
        "risers_hit": 1,
        "clip_below": 1,
        "clip_above": 1,
    }


def _block(alert_type: str) -> dict:
    return {
        "alert_type": alert_type,
        "bundle_version": "v-test",
        "n_rows": 0,
        "rows": [],
    }


def test_main_exits_0_and_writes_the_fixture_when_there_are_no_gaps(
    tmp_path, monkeypatch, capsys
) -> None:
    monkeypatch.setattr(gen, "FIXTURE_DIR", tmp_path)
    monkeypatch.setattr(gen, "generate_one", lambda at, i: (_block(at), []))
    assert gen.main() == 0
    written = json.loads((tmp_path / "takeit_parity_fixture.json").read_text())
    assert set(written) == {"lottery", "silentboom"}
    assert "coverage gap" not in capsys.readouterr().err


def test_main_still_writes_the_fixture_but_exits_1_on_a_gap(
    tmp_path, monkeypatch, capsys
) -> None:
    monkeypatch.setattr(gen, "FIXTURE_DIR", tmp_path)

    def one(at: str, i: int) -> tuple[dict, list[str]]:
        gaps = [f"{at}: no row below the first knot"] if at == "silentboom" else []
        return _block(at), gaps

    monkeypatch.setattr(gen, "generate_one", one)
    assert gen.main() == 1
    assert (tmp_path / "takeit_parity_fixture.json").exists()
    err = capsys.readouterr().err
    assert "1 coverage gap(s)" in err
    assert "silentboom: no row below the first knot" in err
    assert "lottery:" not in err
