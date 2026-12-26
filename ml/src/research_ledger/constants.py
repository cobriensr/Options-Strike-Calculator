"""Names, patterns and limits of the research ledger.

Every other module of the package reads these through this module at call time
(`constants.ATTACHMENT_ROOTS`, never `from .constants import ATTACHMENT_ROOTS`),
so a test can patch one with `monkeypatch.setattr`.
"""

import re
from datetime import date, timedelta
from pathlib import Path
from typing import Final

# ml/src/research_ledger/constants.py -> research_ledger, src, ml, the repo root.
REPO_ROOT = Path(__file__).resolve().parents[3]

# The CT day after the push that set it. A push lands after 15:00 CT, so the push
# day's session may already have been studied by a script not yet wired; counting
# from the next day keeps every look from the epoch on recorded.
LEDGER_EPOCH: Final[date] = date(2026, 12, 27)

LEDGER_PREFIX = "research-ledger/"
RUNS_PREFIX = "research-ledger/runs/"
# Fixed bodies, written once by `init`. Each run tries to overwrite all three
# and must get a lock answer for each: it shows the lock rule covers every
# sub-prefix, not only one.
CANARY_KEYS = (
    "research-ledger/_lockcheck/canary.json",
    "research-ledger/plans/_lockcheck.json",
    "research-ledger/runs/_lockcheck.json",
)

STUDY_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
# 20261222T231500123Z-1a2b3c4d: UTC to the millisecond, then four random bytes.
# `[0-9]`, not `\d`, which also matches full-width and other Unicode digits: the
# store refuses those in a key segment, so an id that took them would pass a shape
# check and then fail when the record is read.
RUN_ID_RE = re.compile(r"^[0-9]{8}T[0-9]{9}Z-[0-9a-f]{8}$")
VARIANT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:=+-]{0,127}$")
ATTACHMENT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._=+-]{0,127}$")

DAILY_NAME = "daily.parquet"
DAILY_MAX_BYTES = 20 * 1024 * 1024
ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024
RUN_ATTACHMENTS_MAX_BYTES = 25 * 1024 * 1024
# Where an attachment may come from, in the checkout running the code.
ATTACHMENT_ROOTS: tuple[Path, ...] = (
    REPO_ROOT / "docs" / "tmp",
    REPO_ROOT / "ml" / "experiments",
    REPO_ROOT / "ml" / "plots",
)
TEXT_SUFFIXES = frozenset(
    {".md", ".txt", ".json", ".csv", ".tsv", ".html", ".yaml", ".yml", ".log"}
)

# A run with a start record and no finish record is `running`, then `abandoned`
# once its start is older than this.
ABANDONED_AFTER = timedelta(hours=24)

# The lock check: three tries, with these sleeps after try 1 and try 2.
CANARY_TRIES = 3
CANARY_BACKOFF_SECONDS = (1.0, 2.0)

# Internal to the nightly parent and its child process; see the package README.
PARENT_RUN_ENV = "RESEARCH_LEDGER_PARENT_RUN"
CHILD_SUMMARY_ENV = "RESEARCH_LEDGER_CHILD_SUMMARY"
# The most the parent reads of a child's summary file, which is the child's to
# write. A summary holds a study's variants and metrics, far under this.
SUMMARY_MAX_BYTES = 64 * 1024 * 1024

# Redaction treats a value of at least this many characters as a secret; a
# shorter one would blank ordinary text.
REDACTION_MIN_LENGTH = 8
SCHEMA_VERSION = 1
