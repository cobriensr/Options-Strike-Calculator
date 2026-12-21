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
4. A paired row is planned when its recomputed flags differ in substance from the
   stored ones (a different name list or order, or a `shap_value` off by more than
   VALUE_TOLERANCE). Smaller differences are package or platform drift and are
   left alone, counted as unchanged with the largest drift seen.

Apply and undo write PLAN rows in batches of UPDATE_BATCH, one transaction each,
`UPDATE ... FROM unnest(...)` guarded by `takeit_top_features = <expected>::jsonb`,
so a row someone changed since the dry run (or since the apply, for an undo) is
left alone and counted. A database error stops the run after the last committed
batch and says what was written. The plan file is the backup: an undo reads the
same file and writes `old` back where the flags are still `new`.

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
import os
import sys
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import TextIO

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


# ── comparing flags ────────────────────────────────────────────────────


def cut_version(stored: str) -> str:
    """The bundle version in a stored `takeit_model_version`: up to the first `+`."""
    return stored.split("+", 1)[0]


def _contributions(flags: object, side: str) -> list[tuple[str, float]] | None:
    """(name, shap_value) of each entry of `flags[side]`, or None when `flags` is
    not the stored shape: an object whose `side` is a list of entries that each
    have a string name and a numeric shap_value."""
    entries = flags.get(side) if isinstance(flags, dict) else None
    if not isinstance(entries, list):
        return None
    found = []
    for entry in entries:
        if not isinstance(entry, dict):
            return None
        name, value = entry.get("name"), entry.get("shap_value")
        if not isinstance(name, str) or isinstance(value, bool):
            return None
        if not isinstance(value, int | float):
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
    for side in ("positive", "negative"):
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


def _evaluate(
    bundle: dict, rows: list[StoredRow]
) -> tuple[int, list[tuple[StoredRow, dict, str, float]]]:
    """(rows left unpaired, [(row, recomputed flags, comparison, difference)])."""
    usable = [
        r
        for r in rows
        if r.prob is not None
        and takeit_server._row_problem(
            {"alert_id": r.id, "features": r.features, "version": r.version}
        )
        is None
    ]
    unpaired = len(rows) - len(usable)
    paired = []
    if usable:
        for row, prob in zip(usable, _calibrated_probs(bundle, usable), strict=True):
            # `<=` so that a NaN prob is unpaired, not paired.
            if abs(prob - row.prob) <= PROB_TOLERANCE:  # type: ignore[operator]
                paired.append(row)
            else:
                unpaired += 1
    if not paired:
        return unpaired, []
    explained = takeit_server._explain_group(
        bundle, [{"alert_id": r.id, "features": r.features} for r in paired]
    )
    outcomes = []
    for row, result in zip(paired, explained, strict=True):
        new = {"positive": result["top_positive"], "negative": result["top_negative"]}
        kind, difference = compare_flags(row.flags, new)
        outcomes.append((row, new, kind, difference))
    return unpaired, outcomes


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
                unpaired, outcomes = _evaluate(bundle, rows)
            except Exception as exc:
                # The model loaded but cannot score or explain these rows. Say so
                # once, then skip the version's rows like any other that fails.
                logger.exception("%s@%s fails to load: %s", alert_type, version, exc)
                self.bundles[alert_type, version] = LOAD_FAILED
                stats.skipped[LOAD_FAILED] += len(rows)
                continue
            stats.unpaired += unpaired
            for row, new, kind, difference in outcomes:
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
                f" | names/order changed {s.names_changed}"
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
    if not isinstance(raw["version"], str):
        raise PlanError(f"{where}: version is not text")
    for key in ("old", "new"):
        if not _is_flags(raw[key]):
            raise PlanError(
                f"{where}: {key} is not flags (positive and negative lists)"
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


def _write_batch(conn, table: str, batch: list[PlanRow], *, undo: bool) -> int:
    """One guarded UPDATE in one transaction: the rows it changed."""
    expected = [json.dumps(r.new if undo else r.old, allow_nan=False) for r in batch]
    replacement = [json.dumps(r.old if undo else r.new, allow_nan=False) for r in batch]
    with conn.cursor() as cur:
        cur.execute(f"SET LOCAL statement_timeout = '{STATEMENT_TIMEOUT}'")
        cur.execute(
            _WRITE_SQL.format(table=table),
            ([r.id for r in batch], expected, replacement),
        )
        written = len(cur.fetchall())
    conn.commit()
    return written


def write_plan(conn, path: Path, planned: Counter[str], *, undo: bool) -> WriteOutcome:
    """Write the plan in guarded batches; stop at the first batch that fails."""
    outcome = WriteOutcome(planned)
    for number, (table, batch) in enumerate(_batches(path), 1):
        try:
            written = _write_batch(conn, table, batch, undo=undo)
        except Exception as exc:
            with contextlib.suppress(Exception):  # a dead connection cannot roll back
                conn.rollback()
            outcome.failure = (
                f"stopped at batch {number} of {table} (plan ids {batch[0].id} to "
                f"{batch[-1].id}): {type(exc).__name__}: {exc}"
            )
            return outcome
        outcome.written[table] += written
        outcome.skipped[table] += len(batch) - written
    return outcome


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
        print(
            f"error: {outcome.failure}\n"
            f"{written} rows {done}, {left} rows not written. The failed batch was "
            "rolled back; every batch before it is committed.",
            file=sys.stderr,
        )


# ── the command line ───────────────────────────────────────────────────


def _connect():
    # The DSN without its query string, as db.py does: Neon's pooler rejects the
    # startup options a query string can carry. The settings below are the probe's.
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
    partial = plan_path.with_name("plan.jsonl.partial")
    # Python imports numpy and xgboost lazily, after this line.
    os.environ["OMP_NUM_THREADS"] = str(MODEL_THREADS)
    conn = _connect()
    try:
        conn.readonly = True  # the dry run cannot write, whatever the code does
        with partial.open("w", encoding="utf-8", newline="\n") as plan:
            run = run_dry(conn, plan)
    finally:
        conn.close()
    # Renamed only once the whole run has read: a plan.jsonl is always a complete one.
    os.replace(partial, plan_path)
    print("\n".join(run.report()))
    print(f"plan: {run.planned} rows -> {plan_path}")
    print(
        "apply with: sidecar/.venv/Scripts/python sidecar/src/repair_top_features.py "
        f"--apply --plan-file {plan_path}"
    )
    return 0


def _write_command(path: Path, *, undo: bool) -> int:
    try:
        planned = check_plan(path)
    except PlanError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    if not planned:
        print("the plan has no rows: nothing to write")
        return 0
    conn = _connect()
    try:
        outcome = write_plan(conn, path, planned, undo=undo)
    finally:
        conn.close()
    _report_write(outcome, undo=undo)
    return 1 if outcome.failure is not None else 0


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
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
