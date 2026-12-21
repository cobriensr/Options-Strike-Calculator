"""One-off repair of the SHAP flags stored on past Take-It alert rows.

Spec: docs/superpowers/specs/2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md,
Task 6. Until Tasks 4 and 5 the sidecar explained every row with whichever model
it had loaded first, so a stored `takeit_top_features` may explain a model that
did not score its alert. This script recomputes each stored row's flags with the
model version the row names, and rewrites only the flags that differ in substance.

It writes `takeit_top_features` and nothing else, never `takeit_prob`. It reads the
stored `takeit_features` and never the re-derived ETF columns, and it computes the
flags with `takeit_server._explain_group`, the code a live fill runs.

Run it from the repo root, with `DATABASE_URL` (and, for the dry run,
`BLOB_READ_WRITE_TOKEN`) in the environment of your shell. Both name production:

    sidecar/.venv/Scripts/python sidecar/src/repair_top_features.py
        the dry run: reads, writes nothing to the database, and writes the plan to
        docs/tmp/takeit-top-features-repair-<date>/plan.jsonl
    sidecar/.venv/Scripts/python sidecar/src/repair_top_features.py \\
        --apply --plan-file <plan.jsonl>
        writes exactly the plan's rows
    sidecar/.venv/Scripts/python sidecar/src/repair_top_features.py \\
        --undo-file <plan.jsonl>
        puts the plan's `old` flags back

All three refuse, with exit 2, outside the run window (checked once, at the start,
before the environment is read): a weekday 15:30-18:00 CT or a weekend day
05:00-18:00 CT, the start inclusive and 18:00 not. That is after the close and
before Neon sleeps (18:00-05:00 CT). There is no override.

Dry run, per alert table, in keyset pages of PAGE_SIZE rows by id:

1. The version of a row is its `takeit_model_version` up to the first `+` (a
   backfilled row carries a `+backfill-strict-v1` tag after the bundle version),
   as the cron cuts it. A cut version that fails the version pattern is skipped.
2. The model of each (alert type, version) is loaded once per run and kept in a
   dict of this run's (bounded by the number of versions in the tables), because
   a page can name more versions than the loader's cache of four holds. A version
   with no model file, or one that fails to load, is skipped and counted.
3. Pairing check. `backfill_takeit.py` once rewrote `takeit_prob` and the version
   on some rows from re-derived features and left `takeit_features` alone, so
   the stored features did not produce the stored prob and their flags would
   explain the wrong vector. The calibrated prob is recomputed from the stored
   features the way `explain_row` in ml/src/takeit/shap_explainer.py does, and a
   row that is off from its stored prob by more than PROB_TOLERANCE is `unpaired`:
   counted, never rewritten. A row with no stored prob, or with features the live
   endpoint would refuse, is unpaired too.
4. Vector check, for what the pairing check cannot see. Isotonic calibration has
   flat stretches, so a backfilled row's re-derived vector X and its stored
   features V can calibrate to the same prob and pass the pairing check, while
   its flags (from `backfill_takeit.py`, which stores the plain bundle version
   with no suffix, so the version string cannot tell the row apart) explain X.
   The cron stores, for every flagged entry, `feature_value == float(V[name])`,
   or null when V's value is null or absent. A paired row whose flags carry any
   other feature_value (see `values_agree`) came from another vector: it is
   counted as `other vector` and never rewritten. A paired row whose stored value
   is not flags at all is counted as `stored value not flags` and never rewritten:
   the plan could not hold it. Blind spots, which this check does not close: a
   backfilled row whose X and V differ only in features no flag names, and a row
   with no flagged entries.
5. A paired row that passes both is planned when its recomputed flags differ in
   substance from the stored ones (a different name list or order, or a
   `shap_value` off by more than VALUE_TOLERANCE). Smaller differences are package
   or platform drift and are left alone, counted as unchanged with the largest
   drift seen.

The plan is published as plan.jsonl only when complete: the run writes
`plan.jsonl.<pid>.partial` and links it to its final name, which fails where a
plan.jsonl exists, so a plan that appeared meanwhile is never overwritten (the
run prints its counts, exits 2 and keeps its partial, which holds the plan). A
dry run that fails deletes its partial. The last line of a dry run says to copy
the plan outside the repo: it is the only undo, and `git worktree remove`
deletes the gitignored folder it sits in.

Apply and undo write PLAN rows in batches of UPDATE_BATCH, one transaction each,
`UPDATE ... FROM unnest(...)` guarded by `takeit_top_features = <expected>::jsonb`,
so a row someone changed since the dry run (or since the apply, for an undo) is
left alone and counted. A database error stops the run after the last committed
batch and says what was written. If the error came from COMMIT, that batch may
or may not have landed: the report says its outcome is unknown, and running the
same command again is safe, since rows already written are skipped. Whatever stops
the run, the report of what was committed is printed. The plan file is the
backup: an undo reads the same file and writes `old` back where the flags are
still `new`. A plan whose `new` has an entry that is not a named contribution with
a finite numeric shap_value (and a numeric or null feature_value), or a row id
outside a bigint, is refused before anything is written: the write would refuse
it too, but only after earlier batches had committed.

Model threads are limited to MODEL_THREADS twice: OMP_NUM_THREADS is set before
numpy and xgboost are imported (they are imported lazily, after `main` starts),
and each loaded model's booster gets `nthread` set, because a bundle trained with
`n_jobs=-1` carries `nthread=-1` in its pickled config. SHAP reads the same booster.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import logging
import math
import os
import sys
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import date, datetime, time
from pathlib import Path
from typing import TextIO
from zoneinfo import ZoneInfo

import psycopg2

import takeit_bundles
import takeit_server

logger = logging.getLogger("repair_top_features")

# sidecar/src/repair_top_features.py -> the repo root, which holds docs/tmp/.
REPO_ROOT = Path(__file__).resolve().parents[2]

# alert type (what the loader and the sidecar call it) -> the table that holds it.
TABLES = {"lottery": "lottery_finder_fires", "silentboom": "silent_boom_alerts"}
_ALERT_TYPE = {table: alert_type for alert_type, table in TABLES.items()}

PAGE_SIZE = 5_000
UPDATE_BATCH = 500
# The calibrated prob recomputed from the stored features must match the stored one.
PROB_TOLERANCE = 1e-4
# A shap_value this far off, or more, is a substantive change.
VALUE_TOLERANCE = 1e-3
MODEL_THREADS = 4
# Bounds a hung statement, not a slow one: a page or a batch takes seconds.
STATEMENT_TIMEOUT = "120s"
# A report header shows at most this much of a version string.
_VERSION_LABEL_CHARS = 80

# When the script may run, in Chicago time (spec Task 6, step 8): a weekday from
# 15:30 (after the close), a weekend day from 05:00, and until 18:00 on every day,
# when Neon goes to sleep. The start is inclusive and the end is not.
CHICAGO = ZoneInfo("America/Chicago")
WEEKDAY_START = time(15, 30)
WEEKEND_START = time(5, 0)
WINDOW_END = time(18, 0)

# How a stored value compares with the recomputed one.
UNCHANGED = "unchanged"
NAMES_CHANGED = "names changed"
VALUES_CHANGED = "values changed"

# Why a row is skipped before its flags are looked at.
NO_MODEL = "no model file"
LOAD_FAILED = "fails to load"
INVALID_VERSION = "invalid version"

_PAGE_SQL = """
SELECT id, takeit_prob, takeit_features, takeit_top_features, takeit_model_version
  FROM {table}
 WHERE id > %s
   AND takeit_top_features IS NOT NULL
   AND takeit_features IS NOT NULL
   AND takeit_model_version IS NOT NULL
 ORDER BY id
 LIMIT %s
"""

# One statement writes both ways: an apply expects `old` and writes `new`, an undo
# the reverse. The guard is what makes it safe to run twice or after someone else.
_WRITE_SQL = """
UPDATE {table} AS t
   SET takeit_top_features = u.replacement::jsonb
  FROM unnest(%s::bigint[], %s::text[], %s::text[]) AS u(id, expected, replacement)
 WHERE t.id = u.id
   AND t.takeit_top_features = u.expected::jsonb
RETURNING t.id
"""

_PLAN_KEYS = frozenset({"table", "id", "version", "old", "new"})
_SIDES = ("positive", "negative")


# ── comparing flags ────────────────────────────────────────────────────


def cut_version(stored: str) -> str:
    """The bundle version in a stored `takeit_model_version`: up to the first `+`."""
    return stored.split("+", 1)[0]


def values_agree(stored: object, actual: object) -> bool:
    """Whether a flag's stored `feature_value` is the number `takeit_features` holds.

    The cron stores `float(V[name])` for a flag, or null when V's value is null or
    absent. So None agrees with None, and two numbers agree to a float's precision
    (an int 3 in the features is the float 3.0 in the flag). Anything else is a
    mismatch: one side null, a boolean or text, NaN or infinity, an integer no
    float can hold. (`_is_feature_value` is the endpoint's own test for a number or
    null, so what counts as a value here is what the cron could have sent.)
    """
    if stored is None or actual is None:
        return stored is None and actual is None
    if not (
        takeit_server._is_feature_value(stored)
        and takeit_server._is_feature_value(actual)
    ):
        return False
    return math.isclose(stored, actual, rel_tol=1e-9, abs_tol=0)  # type: ignore[arg-type]


def _contributions(flags: object, side: str) -> list[tuple[str, float]] | None:
    """(name, shap_value) of each entry of `flags[side]`, or None when `flags` is
    not the stored shape: an object whose `side` is a list of entries that each
    have a string name and a numeric shap_value. "Numeric" is the endpoint's own
    test for a number (`_is_feature_value`): finite, not a boolean, and an integer
    only when a float can hold it, since Python's json parses NaN, Infinity and
    integers of any length, none of which can be written back or compared."""
    entries = flags.get(side) if isinstance(flags, dict) else None
    if not isinstance(entries, list):
        return None
    found = []
    for entry in entries:
        if not isinstance(entry, dict):
            return None
        name, value = entry.get("name"), entry.get("shap_value")
        # A shap_value is never null, though a feature_value may be.
        if not isinstance(name, str) or value is None:
            return None
        if not takeit_server._is_feature_value(value):
            return None
        found.append((name, float(value)))
    return found


def compare_flags(stored: object, recomputed: object) -> tuple[str, float]:
    """How `stored` compares with `recomputed`, and the largest shap_value difference.

    NAMES_CHANGED: a different name list or order in `positive` or `negative`, or
    a stored value that is not flags at all (the difference is 0.0 then).
    VALUES_CHANGED: the same names in the same order, a shap_value off by more
    than VALUE_TOLERANCE. UNCHANGED: anything closer, which is drift.
    """
    largest = 0.0
    for side in _SIDES:
        old = _contributions(stored, side)
        new = _contributions(recomputed, side)
        if old is None or new is None or [n for n, _ in old] != [n for n, _ in new]:
            return NAMES_CHANGED, 0.0
        # The names match, so the lists are as long as each other.
        pairs = zip(old, new, strict=True)
        largest = max([largest, *(abs(a - b) for (_, a), (_, b) in pairs)])
    return (VALUES_CHANGED if largest > VALUE_TOLERANCE else UNCHANGED), largest


# ── the dry run ────────────────────────────────────────────────────────


@dataclass(frozen=True)
class StoredRow:
    id: int
    prob: float | None
    features: object
    flags: object
    version: str  # cut at the first `+`


@dataclass
class VersionStats:
    read: int = 0
    unpaired: int = 0
    other_vector: int = 0
    not_flags: int = 0
    names_changed: int = 0
    values_changed: int = 0
    unchanged: int = 0
    largest_drift: float = 0.0
    skipped: Counter[str] = field(default_factory=Counter)


def _stored_row(record: tuple) -> StoredRow:
    id_, prob, features, flags, stored_version = record
    return StoredRow(
        id=id_,
        # NUMERIC arrives as a Decimal.
        prob=None if prob is None else float(prob),
        features=features,
        flags=flags,
        version=cut_version(stored_version),
    )


def _limit_threads(bundle: dict) -> None:
    # The explainer holds this same Booster, so SHAP is limited with predict_proba.
    bundle["model"].get_booster().set_param({"nthread": MODEL_THREADS})


def _load(alert_type: str, version: str) -> dict | str:
    """The usable bundle of `version`, or the reason it is skipped."""
    if takeit_server._VERSION_RE.fullmatch(version) is None:
        return INVALID_VERSION
    try:
        bundle = takeit_bundles.load_bundle(alert_type, version)
        # Task 5's loader does not require one, but the pairing check does.
        if bundle.get("calibrator") is None:
            raise ValueError("the bundle has no calibrator")
        _limit_threads(bundle)
    except takeit_bundles.BundleNotFoundError:
        logger.warning("no model file for %s@%s", alert_type, version)
        return NO_MODEL
    except Exception as exc:  # CachedFailureError included: a version that fails
        logger.exception("%s@%s fails to load: %s", alert_type, version, exc)
        return LOAD_FAILED
    return bundle


def _calibrated_probs(bundle: dict, rows: list[StoredRow]) -> list[float]:
    """The calibrated prob of each row's stored features, as `explain_row` does."""
    import numpy as np
    import pandas as pd

    feature_cols: list[str] = bundle["feature_cols"]
    # The frame `_explain_group` builds: bundle column order, None as NaN, float.
    matrix = [[r.features.get(c, np.nan) for c in feature_cols] for r in rows]  # type: ignore[attr-defined]
    frame = pd.DataFrame(matrix, columns=feature_cols).astype(float)
    raw = np.asarray(bundle["model"].predict_proba(frame)[:, 1], dtype=np.float64)
    return [float(p) for p in bundle["calibrator"].transform(raw)]


def _same_vector(flags: dict, features: object) -> bool:
    """Whether every flagged entry's `feature_value` is what the stored `features`
    hold for its name: the cron stores `float(V[name])` for each one, so a flag with
    another value was explained from a different vector than V. `flags` is known to
    be the stored shape."""
    return all(
        values_agree(entry.get("feature_value"), features.get(entry["name"]))  # type: ignore[attr-defined]
        for side in _SIDES
        for entry in flags[side]
    )


@dataclass
class Evaluation:
    """What `_evaluate` made of one version's rows."""

    unpaired: int = 0  # the stored features do not give the stored prob
    not_flags: int = 0  # paired, but the stored value is not flags
    other_vector: int = 0  # paired, but its flags carry another vector's values
    # (row, recomputed flags, comparison, largest shap_value difference)
    outcomes: list[tuple[StoredRow, dict, str, float]] = field(default_factory=list)


def _evaluate(bundle: dict, rows: list[StoredRow]) -> Evaluation:
    result = Evaluation()
    usable = [
        r
        for r in rows
        if r.prob is not None
        and takeit_server._row_problem(
            {"alert_id": r.id, "features": r.features, "version": r.version}
        )
        is None
    ]
    result.unpaired = len(rows) - len(usable)
    paired = []
    if usable:
        for row, prob in zip(usable, _calibrated_probs(bundle, usable), strict=True):
            # `<=` so that a NaN prob is unpaired, not paired.
            if abs(prob - row.prob) <= PROB_TOLERANCE:  # type: ignore[operator]
                paired.append(row)
            else:
                result.unpaired += 1
    # The prob alone does not tie flags to the stored features: calibration has flat
    # stretches, so another vector can give the same prob. A flag's own feature_value
    # can, for the flags the row has.
    explainable = []
    for row in paired:
        if any(_contributions(row.flags, side) is None for side in _SIDES):
            result.not_flags += 1
        elif not _same_vector(row.flags, row.features):  # type: ignore[arg-type]
            result.other_vector += 1
        else:
            explainable.append(row)
    if not explainable:
        return result
    explained = takeit_server._explain_group(
        bundle, [{"alert_id": r.id, "features": r.features} for r in explainable]
    )
    for row, explanation in zip(explainable, explained, strict=True):
        new = {
            "positive": explanation["top_positive"],
            "negative": explanation["top_negative"],
        }
        kind, difference = compare_flags(row.flags, new)
        result.outcomes.append((row, new, kind, difference))
    return result


class DryRun:
    """What one dry run has loaded and counted so far."""

    def __init__(self) -> None:
        # (alert type, version) -> the bundle, or why it is skipped. Bounded by the
        # versions the tables hold; the loader's cache of four is not relied on.
        self.bundles: dict[tuple[str, str], dict | str] = {}
        self.stats: dict[tuple[str, str], VersionStats] = {}
        self.planned = 0

    def _bundle(self, alert_type: str, version: str) -> dict | str:
        key = (alert_type, version)
        if key not in self.bundles:
            self.bundles[key] = _load(alert_type, version)
        return self.bundles[key]

    def process_page(self, table: str, records: list[tuple], plan: TextIO) -> None:
        alert_type = _ALERT_TYPE[table]
        by_version: dict[str, list[StoredRow]] = {}
        for record in records:
            row = _stored_row(record)
            by_version.setdefault(row.version, []).append(row)
        for version, rows in by_version.items():
            stats = self.stats.setdefault(
                (table, version[:_VERSION_LABEL_CHARS]), VersionStats()
            )
            stats.read += len(rows)
            bundle = self._bundle(alert_type, version)
            if isinstance(bundle, str):
                stats.skipped[bundle] += len(rows)
                continue
            try:
                evaluation = _evaluate(bundle, rows)
            except Exception as exc:
                # The model loaded but cannot score or explain these rows. Say so
                # once, then skip the version's rows like any other that fails.
                logger.exception("%s@%s fails to load: %s", alert_type, version, exc)
                self.bundles[alert_type, version] = LOAD_FAILED
                stats.skipped[LOAD_FAILED] += len(rows)
                continue
            stats.unpaired += evaluation.unpaired
            stats.other_vector += evaluation.other_vector
            stats.not_flags += evaluation.not_flags
            for row, new, kind, difference in evaluation.outcomes:
                if kind == UNCHANGED:
                    stats.unchanged += 1
                    stats.largest_drift = max(stats.largest_drift, difference)
                    continue
                if kind == NAMES_CHANGED:
                    stats.names_changed += 1
                else:
                    stats.values_changed += 1
                entry = {
                    "table": table,
                    "id": row.id,
                    "version": version,
                    "old": row.flags,
                    "new": new,
                }
                plan.write(json.dumps(entry, allow_nan=False) + "\n")
                self.planned += 1

    def report(self) -> list[str]:
        lines = []
        for (table, version), s in sorted(self.stats.items()):
            lines += [
                f"{table} {version!r}",
                f"  read {s.read} | unpaired {s.unpaired}"
                f" | other vector {s.other_vector}"
                f" | stored value not flags {s.not_flags}",
                f"  names/order changed {s.names_changed}"
                f" | values changed {s.values_changed}"
                f" | unchanged {s.unchanged} (largest drift {s.largest_drift:.1e})",
                f"  skipped: {NO_MODEL} {s.skipped[NO_MODEL]}"
                f" | {LOAD_FAILED} {s.skipped[LOAD_FAILED]}"
                f" | {INVALID_VERSION} {s.skipped[INVALID_VERSION]}",
            ]
        return lines or ["no rows with stored flags, features and a version"]


def _fetch_page(conn, table: str, after_id: int) -> list[tuple]:
    with conn.cursor() as cur:
        cur.execute(f"SET LOCAL statement_timeout = '{STATEMENT_TIMEOUT}'")
        cur.execute(_PAGE_SQL.format(table=table), (after_id, PAGE_SIZE))
        page = cur.fetchall()
    # End the read transaction now, not after the page has been scored.
    conn.rollback()
    return page


def _read_pages(conn, table: str) -> Iterator[list[tuple]]:
    """Keyset pages of `table` by id: each starts after the last id of the one before."""
    after_id = 0
    while True:
        page = _fetch_page(conn, table, after_id)
        if page:
            yield page
        if len(page) < PAGE_SIZE:
            return
        after_id = page[-1][0]


def run_dry(conn, plan: TextIO) -> DryRun:
    run = DryRun()
    for table in TABLES.values():
        for page in _read_pages(conn, table):
            run.process_page(table, page, plan)
    return run


# ── the plan file ──────────────────────────────────────────────────────


class PlanError(Exception):
    """The plan file cannot be applied; the message names the file and line."""


@dataclass(frozen=True)
class PlanRow:
    table: str
    id: int
    version: str
    old: dict
    new: dict


def _is_flags(value: object) -> bool:
    return (
        isinstance(value, dict)
        and isinstance(value.get("positive"), list)
        and isinstance(value.get("negative"), list)
    )


def _plan_row(line: str, where: str) -> PlanRow:
    try:
        raw = json.loads(line)
    except (ValueError, RecursionError):
        raise PlanError(f"{where}: not valid JSON") from None
    if not isinstance(raw, dict):
        raise PlanError(f"{where}: not a JSON object")
    missing = sorted(_PLAN_KEYS - raw.keys())
    if missing:
        raise PlanError(f"{where}: missing {', '.join(missing)}")
    if raw["table"] not in TABLES.values():
        raise PlanError(f"{where}: unknown table")
    if isinstance(raw["id"], bool) or not isinstance(raw["id"], int):
        raise PlanError(f"{where}: id is not an integer")
    if not -(2**63) <= raw["id"] < 2**63:
        # A BIGINT column: Postgres would refuse the whole batch at write time.
        raise PlanError(f"{where}: id is outside the range of a bigint")
    if not isinstance(raw["version"], str):
        raise PlanError(f"{where}: version is not text")
    for key in ("old", "new"):
        if not _is_flags(raw[key]):
            raise PlanError(
                f"{where}: {key} is not flags (positive and negative lists)"
            )
    # An apply writes `new` into the column: its entries must be the stored shape,
    # and every number in them one the write can serialise (a refusal at write time
    # would come after earlier batches had committed). `old` is only ever compared
    # with what is there (and written back by an undo), so it may be whatever the
    # column held.
    if any(_contributions(raw["new"], side) is None for side in _SIDES):
        raise PlanError(
            f"{where}: new has an entry without a name and a finite numeric shap_value"
        )
    if not all(
        takeit_server._is_feature_value(entry.get("feature_value"))
        for side in _SIDES
        for entry in raw["new"][side]
    ):
        raise PlanError(
            f"{where}: new has a feature_value that is not a number or null"
        )
    return PlanRow(raw["table"], raw["id"], raw["version"], raw["old"], raw["new"])


def _iter_plan(path: Path) -> Iterator[tuple[int, PlanRow]]:
    """The plan's rows with their line numbers, read one line at a time."""
    try:
        with path.open(encoding="utf-8") as f:
            for number, line in enumerate(f, 1):
                if line.strip():
                    yield number, _plan_row(line, f"{path}:{number}")
    except OSError as exc:
        raise PlanError(f"{path}: cannot read the plan file ({exc.strerror})") from exc


def check_plan(path: Path) -> Counter[str]:
    """Read the whole plan once, refusing it at the first bad line. The rows per
    table. Nothing is written to the database before this has passed."""
    seen: set[tuple[str, int]] = set()
    per_table: Counter[str] = Counter()
    for number, row in _iter_plan(path):
        key = (row.table, row.id)
        if key in seen:
            raise PlanError(
                f"{path}:{number}: row {row.id} of {row.table} is in the plan twice"
            )
        seen.add(key)
        per_table[row.table] += 1
    return per_table


def _batches(path: Path) -> Iterator[tuple[str, list[PlanRow]]]:
    """The plan's rows in batches of at most UPDATE_BATCH, each of one table."""
    pending: dict[str, list[PlanRow]] = {}
    for _, row in _iter_plan(path):
        batch = pending.setdefault(row.table, [])
        batch.append(row)
        if len(batch) == UPDATE_BATCH:
            yield row.table, pending.pop(row.table)
    yield from pending.items()


# ── apply and undo ─────────────────────────────────────────────────────


@dataclass
class WriteOutcome:
    planned: Counter[str]
    written: Counter[str] = field(default_factory=Counter)
    skipped: Counter[str] = field(default_factory=Counter)
    failure: str | None = None
    # Where the batch in hand was when the run stopped: "execute" (its UPDATE, no
    # COMMIT sent yet), "commit" (COMMIT sent: it may or may not have landed), or
    # "" (between batches). `batch` is its number.
    stage: str = ""
    batch: int = 0


def _write_batch(conn, table: str, batch: list[PlanRow], *, undo: bool) -> int:
    """One guarded UPDATE, left uncommitted: the rows it changed."""
    expected = [json.dumps(r.new if undo else r.old, allow_nan=False) for r in batch]
    replacement = [json.dumps(r.old if undo else r.new, allow_nan=False) for r in batch]
    with conn.cursor() as cur:
        cur.execute(f"SET LOCAL statement_timeout = '{STATEMENT_TIMEOUT}'")
        cur.execute(
            _WRITE_SQL.format(table=table),
            ([r.id for r in batch], expected, replacement),
        )
        return len(cur.fetchall())


def write_plan(conn, path: Path, outcome: WriteOutcome, *, undo: bool) -> None:
    """Write the plan in guarded batches into `outcome`, one transaction each.

    A database error stops the run and is recorded in `outcome`; the batches before
    it stay committed. Any other exception (an unreadable plan, an interrupt)
    propagates, with `outcome` holding what had been committed by then.
    """
    for number, (table, batch) in enumerate(_batches(path), 1):
        label = f"batch {number} of {table} (plan ids {batch[0].id} to {batch[-1].id})"
        outcome.batch, outcome.stage = number, "execute"
        try:
            written = _write_batch(conn, table, batch, undo=undo)
        except Exception as exc:
            with contextlib.suppress(Exception):  # a dead connection cannot roll back
                conn.rollback()
            outcome.failure = f"stopped at {label}: {type(exc).__name__}: {exc}"
            return
        outcome.stage = "commit"
        try:
            conn.commit()
        except Exception as exc:
            # No rollback and no "rolled back": the server may have committed before
            # the connection dropped. The caller says the outcome is unknown.
            outcome.failure = (
                f"stopped at {label}: the commit failed: {type(exc).__name__}: {exc}"
            )
            return
        outcome.stage = ""
        outcome.written[table] += written
        outcome.skipped[table] += len(batch) - written


def _report_write(outcome: WriteOutcome, *, undo: bool) -> None:
    done = "restored" if undo else "written"
    since = "the apply" if undo else "the dry run"
    for table in sorted(outcome.planned):
        print(
            f"{table}: planned {outcome.planned[table]}"
            f" | {outcome.written[table]} {done}"
            f" | {outcome.skipped[table]} skipped (changed since {since})"
        )
    if outcome.failure is not None:
        written = sum(outcome.written.values())
        left = sum(outcome.planned.values()) - written - sum(outcome.skipped.values())
        again = (
            f"run the same command again with the same plan file: rows already {done}"
            " are skipped"
        )
        if outcome.stage == "commit":
            ending = (
                f"{written} rows {done}, {left} rows not confirmed. Batch "
                f"{outcome.batch}'s outcome is unknown; {again}."
            )
        elif outcome.stage == "execute":
            ending = (
                f"{written} rows {done}, {left} rows not written. The failed batch "
                f"was rolled back; every batch before it is committed. Once the cause "
                f"is fixed, {again}."
            )
        else:
            ending = (
                f"{written} rows {done}, {left} rows not written. No batch was open: "
                f"every batch before the error is committed. Once the cause is fixed, "
                f"{again}."
            )
        print(f"error: {outcome.failure}\n{ending}", file=sys.stderr)


# ── the command line ───────────────────────────────────────────────────


def _connect():
    # The DSN without its query string, as db.py does: Neon's pooler rejects the
    # startup options a query string can carry. Only `sslmode` and the keepalives
    # settings match the health probe's in db.py. `connect_timeout` is 10 s, not the
    # probe's 3, because Neon may be waking. `tcp_user_timeout` is left out: libpq
    # sets it only where the TCP_USER_TIMEOUT socket option exists (Linux), and
    # ignores it elsewhere, Windows included, which is where this runs.
    dsn = os.environ["DATABASE_URL"].split("?")[0]
    return psycopg2.connect(
        dsn,
        sslmode="require",
        connect_timeout=10,
        keepalives=1,
        keepalives_idle=30,
        keepalives_interval=10,
        keepalives_count=5,
    )


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="repair_top_features.py",
        description=(
            "Recompute the stored Take-It SHAP flags with each row's own model "
            "version. With no flag: a dry run that writes a plan file."
        ),
    )
    parser.add_argument(
        "--apply", action="store_true", help="write the rows of --plan-file"
    )
    parser.add_argument("--plan-file", type=Path, help="the plan.jsonl of a dry run")
    parser.add_argument(
        "--undo-file", type=Path, help="a plan.jsonl whose rows to put back"
    )
    args = parser.parse_args(argv)
    if args.apply and args.undo_file is not None:
        parser.error("--undo-file cannot be combined with --apply")
    if args.apply and args.plan_file is None:
        parser.error("--apply needs --plan-file")
    if args.plan_file is not None and not args.apply:
        parser.error("--plan-file only goes with --apply")
    return args


def _dry_run() -> int:
    plan_path = (
        REPO_ROOT
        / "docs"
        / "tmp"
        / f"takeit-top-features-repair-{date.today().isoformat()}"
        / "plan.jsonl"
    )
    if plan_path.exists():
        # The plan is the backup an undo reads: never write over one.
        print(
            f"error: {plan_path} exists. Move it away first; it may be the backup "
            "of an apply.",
            file=sys.stderr,
        )
        return 2
    plan_path.parent.mkdir(parents=True, exist_ok=True)
    # Each process has its own partial, so two runs never write one file.
    partial = plan_path.with_name(f"plan.jsonl.{os.getpid()}.partial")
    # Python imports numpy and xgboost lazily, after this line.
    os.environ["OMP_NUM_THREADS"] = str(MODEL_THREADS)
    conn = _connect()
    try:
        conn.readonly = True  # the dry run cannot write, whatever the code does
        with partial.open("w", encoding="utf-8", newline="\n") as plan:
            run = run_dry(conn, plan)
    except BaseException:
        # An incomplete plan is of no use to anyone, and a leftover file could be
        # mistaken for a real one.
        with contextlib.suppress(OSError):
            partial.unlink()
        raise
    finally:
        conn.close()
    # The counts come first: they are the run's result whether or not the plan can
    # be published below.
    print("\n".join(run.report()))
    # Published only once the whole run has read: a plan.jsonl is always a complete one.
    try:
        _publish(partial, plan_path)
    except FileExistsError:
        # The check above and this publish are two steps: a plan.jsonl can appear
        # between them, and it may be the only backup of an apply.
        print(
            f"error: {plan_path} appeared while this dry run was reading, so it was "
            f"left alone. This run's plan is kept at {partial}.",
            file=sys.stderr,
        )
        return 2
    print(f"plan: {run.planned} rows -> {plan_path}")
    print(
        "apply with: sidecar/.venv/Scripts/python sidecar/src/repair_top_features.py "
        f"--apply --plan-file {plan_path}"
    )
    print(
        f"copy {plan_path} outside the repo now and keep it until the owner has "
        "signed off on the result: an undo needs it, and the folder is gitignored"
    )
    return 0


def _publish(partial: Path, plan_path: Path) -> None:
    """Move the finished plan to `plan_path` without replacing a file that is there.
    Raises FileExistsError when one is. Any other OSError leaves the plan at
    `partial`, says so, and leaves no `plan_path` behind."""
    try:
        # A hard link fails where the target exists, and the plan is then complete
        # under its own name from the first instant.
        os.link(partial, plan_path)
    except FileExistsError:
        raise
    except (OSError, NotImplementedError, AttributeError):
        # No hard links on this volume. Claim the name with an exclusive create
        # (which also fails where it exists), then move the plan over the claim. A
        # process killed between the two leaves an empty plan.jsonl, which a later
        # dry run refuses to replace and an apply reads as "no rows".
        os.close(os.open(plan_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
        try:
            os.replace(partial, plan_path)
        except OSError as exc:
            # Take the empty claim back for the same reason, and say where the real
            # plan is: it is the only copy of the run's result.
            with contextlib.suppress(OSError):
                plan_path.unlink()
            raise OSError(
                f"could not move {partial} to {plan_path} ({exc.strerror or exc}); "
                f"the complete plan is still at {partial}"
            ) from exc
    else:
        with contextlib.suppress(OSError):  # a leftover partial is harmless
            partial.unlink()


def _write_command(path: Path, *, undo: bool) -> int:
    try:
        planned = check_plan(path)
    except PlanError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    if not planned:
        print("the plan has no rows: nothing to write")
        return 0
    outcome = WriteOutcome(planned)
    conn = _connect()
    try:
        write_plan(conn, path, outcome, undo=undo)
    except BaseException as exc:
        # Not a database error (those are recorded in `outcome`): an unreadable
        # plan, an interrupt. It propagates; the report below still says what was
        # committed before it.
        detail = f": {exc}" if str(exc) else ""
        outcome.failure = outcome.failure or f"stopped by {type(exc).__name__}{detail}"
        raise
    finally:
        try:
            conn.close()
        finally:
            _report_write(outcome, undo=undo)
    return 1 if outcome.failure is not None else 0


def _now_ct() -> datetime:
    return datetime.now(CHICAGO)


def _outside_window(now: datetime) -> str | None:
    """The refusal message when `now` (Chicago time) is outside the run window, or
    None when inside it."""
    start = WEEKEND_START if now.weekday() >= 5 else WEEKDAY_START
    if start <= now.time() < WINDOW_END:
        return None
    return (
        f"error: refusing to run at {now:%A %H:%M} CT. This script reads every "
        "flagged row of production (and writes it, for an apply or an undo), so it "
        f"runs only on a weekday {WEEKDAY_START:%H:%M}-{WINDOW_END:%H:%M} CT or a "
        f"weekend day {WEEKEND_START:%H:%M}-{WINDOW_END:%H:%M} CT: never in market "
        f"hours, never while Neon sleeps ({WINDOW_END:%H:%M}-{WEEKEND_START:%H:%M} "
        "CT). There is no override."
    )


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    # Once, at the start, and before anything reads the environment or connects.
    refusal = _outside_window(_now_ct())
    if refusal is not None:
        print(refusal, file=sys.stderr)
        return 2
    logging.basicConfig(
        level=logging.INFO, format="%(levelname)s %(name)s: %(message)s"
    )
    dry = not args.apply and args.undo_file is None
    # The dry run loads models from Blob; apply and undo only talk to Neon.
    needs = ["DATABASE_URL", *(["BLOB_READ_WRITE_TOKEN"] if dry else [])]
    missing = [name for name in needs if not os.environ.get(name)]
    if missing:
        print(
            f"error: set {', '.join(missing)} in the environment (never in a file "
            "in the repo)",
            file=sys.stderr,
        )
        return 2
    try:
        if dry:
            return _dry_run()
        if args.apply:
            return _write_command(args.plan_file, undo=False)
        return _write_command(args.undo_file, undo=True)
    except Exception as exc:
        logger.exception("repair failed")
        print(f"error: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
