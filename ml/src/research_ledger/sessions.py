"""The NYSE trading days, from the nightly job's own calendar.

The holiday table comes from the nightly job's calendar, loaded by path so that the
nightly step and the ledger share one rule. The table covers 2025 to 2028: no
holdout outside those years can be locked until it grows.

The package's image files never import this module (`nightly/Dockerfile`): the
image holds the calendar at another path.
"""

from __future__ import annotations

import importlib.util
from datetime import date
from pathlib import Path
from types import ModuleType

from . import constants
from .store import LedgerError


class CalendarOutOfRange(LedgerError):
    """A date in a year the holiday table does not cover."""


# The holiday table, from the repo root. `lock` requires it clean.
TABLE_PATH = "nightly/src/calendar_nyse.py"

# The loaded calendar and the path it came from, so at most one copy is held. It is
# never put in sys.modules: scripts/interval_ba_tape_runs.py registers its own copy
# there under the module's name.
_loaded: tuple[Path, ModuleType] | None = None


def _calendar() -> ModuleType:
    global _loaded
    path = (constants.REPO_ROOT / TABLE_PATH).resolve()
    if _loaded is None or _loaded[0] != path:
        spec = importlib.util.spec_from_file_location("calendar_nyse", path)
        assert spec is not None and spec.loader is not None  # a .py path has both
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _loaded = (path, module)
    return _loaded[1]


def table_last_year() -> int:
    """The last year the holiday table covers."""
    return _calendar().TABLE_LAST_YEAR


def trading_days(start: date, end: date) -> list[date]:
    """Every NYSE trading day from `start` to `end`, both included."""
    calendar = _calendar()
    try:
        return calendar.trading_days(start, end)
    except calendar.CalendarExhausted as error:
        years = range(calendar.TABLE_FIRST_YEAR, calendar.TABLE_LAST_YEAR + 1)
        outside = end if start.year in years else start
        raise CalendarOutOfRange(f"{outside.isoformat()}: {error}") from None
