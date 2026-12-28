"""The studies that may write to the research ledger.

A study wired to `research_run` has one entry in `STUDIES`: its slug, the repo
files a person starts it from, the module names a `python -m` call could use, and
the `ml/Makefile` targets whose recipe runs one of those files. `research_run` and
`scheduled_run` call `require_registered` right after the slug check, so a slug
with no entry raises before a secret is read, a store is opened or a lock canary
is written. The commit that wires a study adds its entry, with the study file and
its tests. `STUDIES` holds one entry per wired study.

The registry's own tests check every entry: the slug matches `STUDY_SLUG_RE` and
its key, each entry file exists and belongs to one study, each module name maps to
one of its study's entry files, and each make target exists and runs an entry
file. A test that needs a study registers a made-up one with
`monkeypatch.setitem(registry.STUDIES, slug, Study(...))`.

Importing this module reads no file and opens nothing. `constants.REPO_ROOT` is
looked up through its module when a path is resolved, so a test can replace it.
"""

from __future__ import annotations

import posixpath
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path, PurePath, PurePosixPath

from . import constants
from .store import LedgerError


@dataclass(frozen=True)
class Study:
    """One study the ledger accepts runs of."""

    slug: str
    entry_files: tuple[str, ...]  # repo-relative posix paths
    modules: tuple[str, ...]  # dotted names a `python -m` call could use
    make_targets: tuple[str, ...]  # ml/Makefile targets whose recipe runs an entry file


# Each wiring task adds its entries here. A plain dict, so a test can add one.
STUDIES: Mapping[str, Study] = {
    "credit-spread-regime": Study(
        slug="credit-spread-regime",
        entry_files=("ml/src/spread_regime/report.py",),
        modules=("src.spread_regime.report",),
        make_targets=(),
    ),
    "pin-analysis": Study(
        slug="pin-analysis",
        entry_files=("ml/src/pin_analysis.py",),
        modules=(),
        make_targets=("pin",),
    ),
    "phase2-early": Study(
        slug="phase2-early",
        entry_files=("ml/src/phase2_early.py",),
        modules=(),
        make_targets=("early", "early-shap"),
    ),
    "eda": Study(
        slug="eda",
        entry_files=("ml/src/eda.py",),
        modules=(),
        make_targets=("eda",),
    ),
    "clustering": Study(
        slug="clustering",
        entry_files=("ml/src/clustering.py",),
        modules=(),
        make_targets=("cluster",),
    ),
    "nope-eda": Study(
        slug="nope-eda",
        entry_files=("ml/src/nope_eda.py",),
        modules=(),
        make_targets=("nope",),
    ),
    "visualize": Study(
        slug="visualize",
        entry_files=("ml/src/visualize.py",),
        modules=(),
        make_targets=("visualize",),
    ),
    "lottery-exit-study": Study(
        slug="lottery-exit-study",
        entry_files=("scripts/lottery_exit_study.py",),
        modules=(),
        make_targets=(),
    ),
    "context-feature-lift": Study(
        slug="context-feature-lift",
        entry_files=("scripts/context_feature_lift_study.py",),
        modules=(),
        make_targets=(),
    ),
    "interval-ba-cuts": Study(
        slug="interval-ba-cuts",
        entry_files=("scripts/analyze_interval_ba_cuts.py",),
        modules=(),
        make_targets=(),
    ),
    "interval-ba-confluence": Study(
        slug="interval-ba-confluence",
        entry_files=("scripts/analyze_confluence_vs_solo.py",),
        modules=(),
        make_targets=(),
    ),
    "calendar-context": Study(
        slug="calendar-context",
        entry_files=("scripts/calendar_context_analysis.py",),
        modules=(),
        make_targets=(),
    ),
    "lottery-exit-policy-search": Study(
        slug="lottery-exit-policy-search",
        entry_files=("scripts/exit_policy_search.py",),
        modules=(),
        make_targets=(),
    ),
    "lottery-feature-audit": Study(
        slug="lottery-feature-audit",
        entry_files=("scripts/feature_audit.py",),
        modules=(),
        make_targets=(),
    ),
    "flow-inversion-timing": Study(
        slug="flow-inversion-timing",
        entry_files=("scripts/flow_inversion_timing.py",),
        modules=(),
        make_targets=(),
    ),
    "lottery-outcome-mining": Study(
        slug="lottery-outcome-mining",
        entry_files=("scripts/mine_outcome_patterns.py",),
        modules=(),
        make_targets=(),
    ),
    "lottery-score-lineage": Study(
        slug="lottery-score-lineage",
        entry_files=("scripts/score_lineage_audit.py",),
        modules=(),
        make_targets=(),
    ),
    "lottery-cumvol-gate": Study(
        slug="lottery-cumvol-gate",
        entry_files=("scripts/lottery_cumvol_gate_study.py",),
        modules=(),
        make_targets=(),
    ),
}


def require_registered(slug: str) -> Study:
    """The study registered under `slug`, or `LedgerError`."""
    study = STUDIES.get(slug)
    if study is None:
        raise LedgerError(
            f"study {slug} is not in research_ledger.registry.STUDIES; "
            "register it in the commit that wires it"
        )
    return study


def _repo_relative(path: str | PurePath) -> str | None:
    """`path` as a repo-relative posix path, or None when it lies outside the repo.

    A relative path is taken as already relative to the repo root, with `\\` read
    as `/` and `.` and `..` folded away (one that climbs out of the repo names no
    entry file, so it matches nothing). An absolute path must lie under
    `constants.REPO_ROOT`. A Windows path compares without regard to case, so a
    drive letter in either case matches; the result keeps the path's own case.
    """
    text = str(path)
    if not Path(text).is_absolute():
        return posixpath.normpath(text.replace("\\", "/"))
    here = Path(text).resolve()
    root = Path(constants.REPO_ROOT)
    if not here.is_relative_to(root):
        return None
    return PurePosixPath(*here.parts[len(root.parts) :]).as_posix()


def study_for_entry(path: str | PurePath) -> Study | None:
    """The study whose `entry_files` holds `path`, or None."""
    relative = _repo_relative(path)
    if relative is None:
        return None
    for study in STUDIES.values():
        if relative in study.entry_files:
            return study
    return None
