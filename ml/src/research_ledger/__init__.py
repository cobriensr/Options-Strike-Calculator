"""The research ledger: write-once run records for the research studies.

Import this package as `research_ledger` and nowhere else. `ml/src/` is on
`sys.path` for the studies, the tests and the nightly image, and `ml/` is on it
under pytest, so `src.research_ledger` would also import. That would give two
copies of every module, each with its own state (the active run, the patched
names), and a study would record into one while its test patched the other.
The guard below refuses the second name.

Importing any module of the package reads no environment variable or file and
opens no client. pandas and polars are never imported by the package: it only looks
them up in `sys.modules`, so it knows their values when the caller has imported them.
numpy, scipy and statsmodels are imported only by `verdict`, which no module the
nightly image runs imports. pyarrow is imported inside the functions that build or
read the daily file.
"""

if __name__ != "research_ledger":
    raise ImportError(
        "the research ledger package must be imported as research_ledger, "
        f"not as {__name__}"
    )

from .ledger import current_mode, research_run, scheduled_run

__all__ = ["current_mode", "research_run", "scheduled_run"]
