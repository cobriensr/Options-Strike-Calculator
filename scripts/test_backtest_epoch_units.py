"""The backtest and recovery scripts read fire timestamps in their real unit.

pandas 3 keeps the database's timestamps as datetime64[us, UTC], not ns. Code
that assumed ns read epoch seconds as milliseconds, so a "5-minute" cluster
bucket was about 3.5 days, and added a ns window to us values, so 30 hours was
about 1,250 days. Every case runs at both units, on made-up rows. Importing the
three scripts opens no database and reads no env file.

Run from the repo root with the ml venv:

    ml/.venv/Scripts/python -m pytest scripts/test_backtest_epoch_units.py -q
"""

from __future__ import annotations

import functools
import sys
from pathlib import Path

import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import phase_f_1dte_recovery_analysis as phase_f  # noqa: E402
import walk_forward_backtest_v22 as v22  # noqa: E402
import walk_forward_backtest_v22_corrected as corrected  # noqa: E402

UNITS = ("us", "ns")  # what the database load gives, and what pandas 2 gave


def _times(stamps: list[str], unit: str) -> pd.Series:
    return pd.Series(pd.to_datetime(stamps, utc=True).as_unit(unit))


@pytest.mark.parametrize("unit", UNITS)
@pytest.mark.parametrize(
    ("script", "score_column"),
    [
        pytest.param(v22, "_v22_base_for_cluster", id="v22"),
        pytest.param(corrected, "_cluster_base_score", id="corrected"),
    ],
)
@pytest.mark.parametrize(
    ("clock_times", "bonuses"),
    [
        pytest.param(["14:00:00", "17:00:00", "20:00:00"], [0, 0, 0], id="3h-apart"),
        pytest.param(["14:00:00", "14:01:00"], [1, 1], id="1min-apart"),
        pytest.param(["14:00:01", "14:09:59"], [1, 1], id="next-bucket-10min"),
        pytest.param(["14:04:59", "14:10:01"], [0, 0], id="two-buckets-over"),
        pytest.param(["14:00:00", "14:30:00"], [0, 0], id="30min-apart"),
    ],
)
def test_cluster_reach_is_one_five_minute_bucket(
    script, score_column, clock_times, bonuses, unit
):
    """One tier-1 fire per time, each on its own ticker, all on one date."""
    n = len(clock_times)
    df = pd.DataFrame(
        {
            "date": pd.to_datetime(["2030-01-07"] * n),
            "underlying_symbol": ["AAA", "BBB", "CCC"][:n],
            "trigger_time_ct": _times([f"2030-01-07 {t}" for t in clock_times], unit),
            score_column: [1.0] * n,
        }
    )

    assert script.compute_cluster_bonuses(df, tier1_threshold=1.0).tolist() == bonuses


@pytest.mark.parametrize("unit", UNITS)
@pytest.mark.parametrize(
    "find",
    [
        pytest.param(phase_f.find_recovery_pairs, id="find_recovery_pairs"),
        pytest.param(
            functools.partial(
                phase_f.find_recovery_pairs_band, band=phase_f.STRIKE_BAND_PCT
            ),
            id="find_recovery_pairs_band",
        ),
    ],
)
def test_recovery_window_is_thirty_hours(find, unit):
    """A 0DTE failure at 15:00 on 01-07, then 1DTE fires on the same contract line."""
    later = {
        2: "2030-01-08 11:00",  # 20 h
        3: "2030-01-08 21:00",  # 30 h, the last moment inside
        4: "2030-01-08 21:01",  # 30 h 1 min
        5: "2030-03-08 15:00",  # 60 days
    }
    n = len(later) + 1
    df = pd.DataFrame(
        {
            "id": [1, *later],
            "underlying_symbol": ["AAA"] * n,
            "option_type": ["C"] * n,
            "strike": [100.0] * n,
            "dte": [0] + [1] * len(later),
            "outcome_pct": [-50.0] + [10.0] * len(later),
            "trigger_time_ct": _times(["2030-01-07 15:00", *later.values()], unit),
        }
    )

    failures, recoveries = find(df)

    assert sorted(recoveries["recovery_id"]) == [2, 3]
    assert failures["has_recovery"].tolist() == [True]
