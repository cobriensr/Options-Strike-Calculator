"""The research script's call_ratio filter keeps the rows `< 1.5` kept.

refine_spy_qqq_and_oos.py filtered the put and call events on
`call_ratio < 1.5`, on the old stored ratio (gross gamma volume over net). The
stored ratio is now the call share, 1 / old, so the filter is translated. The
script reads .env.local and DATABASE_URL_UNPOOLED when it is imported, so both
are stubbed before the import. python-dotenv is not in ml/requirements.txt, so
the stub stands in for the whole module. Run:

    ml/.venv/Scripts/python -m pytest -q scripts/test_refine_call_ratio.py
"""

from __future__ import annotations

import importlib
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

# Whole numbers, with several pairs exactly on the cutoff (calls 5x puts).
CALLS = [0, 1, 50, 99, 100, 101, 300, 499, 500, 501, 600, 1000]
PUTS = [0, -1, -20, -60, -99, -100, -101, -120, -200, -600, -1000]


@pytest.fixture
def refine(monkeypatch: pytest.MonkeyPatch):
    no_dotenv = SimpleNamespace(load_dotenv=lambda *args, **kwargs: False)
    monkeypatch.setitem(sys.modules, 'dotenv', no_dotenv)
    monkeypatch.setenv('DATABASE_URL_UNPOOLED', 'postgresql://test/none')
    return importlib.import_module('refine_spy_qqq_and_oos')


def test_keeps_exactly_what_the_old_filter_kept_on_the_old_ratio(refine) -> None:
    kept_before: list[bool] = []
    converted: list[float] = []
    written: list[float] = []
    for call in CALLS:
        for put in PUTS:
            total = call + put
            old = 0.0 if total == 0 else (call - put) / total
            kept_before.append(old < 1.5)
            # A stored row after the 1 / old conversion, and a row the
            # corrected formula writes from the same volumes.
            converted.append(1 / old if abs(old) > 1 else old)
            size = call + abs(put)
            written.append(0.0 if size == 0 else (call - abs(put)) / size)

    assert refine.passes_call_ratio_gate(pd.Series(converted)).tolist() == kept_before
    assert refine.passes_call_ratio_gate(pd.Series(written)).tolist() == kept_before


@pytest.mark.parametrize(
    ('ratio', 'kept'),
    [
        (-4.0, False),  # old scale
        (-1.0, True),
        (0.0, True),
        (2 / 3, False),  # exactly the tuned cutoff
        (0.7, True),
        (1.0, True),
        (1.5, False),  # old scale
        (4.0, False),  # old scale
        (np.nan, False),  # no GEX row
    ],
)
def test_filter_at_its_edges(refine, ratio: float, kept: bool) -> None:
    assert refine.passes_call_ratio_gate(pd.Series([ratio])).tolist() == [kept]
