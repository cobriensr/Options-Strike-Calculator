#!/usr/bin/env python
"""Back up, and if need be restore, what the lottery exit fix overwrites.

The nightly pass rewrites `realized_flow_inversion_pct`, `inversion_source` and
`inversion_version` on the fires of lottery_finder_fires dated NEW_RULE_FROM
(2026-12-11, in scripts/enrich_lottery_outcomes.py) or later, and the live ticker
refit rewrites six `inversion_*` columns of lottery_ticker_stats. By the owner's
decision the pass does not touch the roughly 1.2 million older fires; clearing that
limit is what would, and `export-fires` has to run before that. It refuses once any
fire holds version 2 (below), so it has to run before the first version 2 value is
written. The file this script writes first is the only undo:
docs/superpowers/specs/2026-12-09-lottery-exit-fix-design.md ("The day it ships").

    export-fires          every fire with a value, a source or a version, to
                          backups/lottery-flow-inversion/{date}-v1.parquet in R2
    export-ticker-stats   all of lottery_ticker_stats, to
                          backups/lottery-ticker-stats/{date}.parquet
    restore-fires         put the fires file back (a dry run unless --apply)
    restore-ticker-stats  put the ticker file back (a dry run unless --apply)

Both exports:

- refuse a key that already exists, so a backup is never overwritten;
- read the table in one REPEATABLE READ, READ ONLY transaction, through a
  server-side cursor fetched FETCH_ROWS at a time, and write the Parquet a
  chunk at a time, so no run holds every row;
- upload with the sha256 and the row count as metadata, download the object and
  check both, and its schema. A mismatch is reported and exits 1; nothing is
  ever deleted, so the object stays for a look.

`export-fires` also refuses to run while any fire holds `inversion_version` 2 or
above. The file is the version 1 state, and `restore-fires` blanks every
version 2 row after it puts the file back, so a file holding one would be wiped
by its own restore. `restore-fires` refuses such a file for the same reason.

The NUMERIC value travels as text (`::text`), the number's own digits, so the
rows a restore writes get exactly those digits, trailing zero included. A row
that already holds the same number (12.30 where the file says 12.3) is left
alone and keeps the digits it has: the comparison is on the number.

`restore-fires` downloads the object and checks its sha256 against the metadata,
its row count and its schema before it opens a connection. Then:

1. It reads every fire's three columns in one snapshot and compares them with
   the file in Python, as numbers (12.30 is 12.3, NaN is NaN). A second run
   after an interruption therefore sends only what still differs.
2. With `--apply` it puts back the rows that differ in batches of WRITE_BATCH,
   each batch its own transaction.
3. Only when every batch landed does it blank the three columns, in batches,
   of every fire still at inversion_version 2 (the new rule's rows that the
   file does not hold), so the old rule fills them again. An id in the file
   that the table no longer holds is counted and printed, not an error.
4. Last, it reads every fire again and compares it with the file, as in step 1.
   If anything still differs (a fire to put back, or one still at
   inversion_version 2, because another writer was running or a row changed
   after the first read) it says so on stderr and exits 1: run it again.

`restore-ticker-stats` puts back the six `inversion_*` columns and `updated_at`
of each ticker in the file, in one UPDATE. A ticker the table gained since is
left alone.

Usage (needs DATABASE_URL and the R2_* variables, from .env.local or the
environment; the exports read Neon, so finish before it sleeps at 18:00 CT):

    ml/.venv/Scripts/python scripts/lottery_exit_backup.py export-fires --dry-run
    ml/.venv/Scripts/python scripts/lottery_exit_backup.py export-fires
    ml/.venv/Scripts/python scripts/lottery_exit_backup.py export-ticker-stats
    ml/.venv/Scripts/python scripts/lottery_exit_backup.py restore-fires --key K
    ml/.venv/Scripts/python scripts/lottery_exit_backup.py restore-fires --key K --apply
    ml/.venv/Scripts/python scripts/lottery_exit_backup.py restore-ticker-stats --key K --apply

Running a restore with `--apply` against production needs the owner's go-ahead.

An error line is fixed text plus a date, a key, counts or a class name, never a
cell value, a host or a connection string.

Exit codes: 0 done, 1 failed or did not verify, 2 wrong use or a missing
environment variable.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import sys
import tempfile
from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path

import boto3
import psycopg2
import pyarrow as pa
import pyarrow.parquet as pq
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from psycopg2.extensions import cursor as PgCursor

from _cli_paths import load_env_file
from _pipeline_retry import connect_with_retry
from strike_exposures_backup import (
    _REQUIRED_ENV,
    _RUN_FAILURES,
    _TRANSFER,
    BackupError,
    _log_failure,
    _read_snapshot,
    _today_et,
    _write_transaction,
)

FIRES_PREFIX = 'backups/lottery-flow-inversion/'
STATS_PREFIX = 'backups/lottery-ticker-stats/'
# The version the new exit rule writes, and the one this undo blanks. Defined here
# and not imported from enrich_lottery_outcomes on purpose: the undo reverts that
# script, so its INVERSION_VERSION is 1 again afterwards, and a restore that took
# its version from there would refuse a good backup (a file holding version 1
# rows would count as holding "the new version") and blank the wrong rows.
# WRITE_BATCH is the same for the same reason; it matches the batch size the
# enrich script writes with. No test compares either with the enrich script's.
NEW_RULE_VERSION = 2
WRITE_BATCH = 500
# Rows per FETCH from the server-side cursor: a bound on what one read holds
# (four short columns, about 0.5 MB), and on how long one FETCH runs against
# the 60 s statement timeout `_read_snapshot` sets. 1.27M fires take about 127.
FETCH_ROWS = 10_000
# A long restore says where it is every this many batches.
PROGRESS_EVERY = 100
ENV_FILE = Path(__file__).resolve().parent.parent / '.env.local'

_CURSOR = 'lottery_exit_backup'
_FIRES_HELD = (
    'realized_flow_inversion_pct IS NOT NULL OR inversion_source IS NOT NULL '
    'OR inversion_version IS NOT NULL'
)
_FIRE_COLUMNS = (
    'id, realized_flow_inversion_pct::text, inversion_source, inversion_version'
)

# The fires the export holds: every one with a value, a source or a version. A
# fire a writer tried but could not price carries a source and version and no
# value, so the value alone is not the test.
FIRES_EXPORT_SQL = (
    f'SELECT {_FIRE_COLUMNS} FROM lottery_finder_fires WHERE {_FIRES_HELD} ORDER BY id'
)
# How many of them there are, and how many already hold the new rule's version.
FIRES_COUNT_SQL = (
    'SELECT count(*), count(*) FILTER (WHERE inversion_version >= %s) '
    f'FROM lottery_finder_fires WHERE {_FIRES_HELD}'
)
# What the restore compares with the file: every fire, because a fire that is
# empty now and holds a value in the file has to be seen.
FIRES_SCAN_SQL = f'SELECT {_FIRE_COLUMNS} FROM lottery_finder_fires ORDER BY id'
# The fires the new rule wrote and the file does not hold, read after the put-back.
NEW_RULE_IDS_SQL = (
    'SELECT id FROM lottery_finder_fires '
    f'WHERE inversion_version = {NEW_RULE_VERSION} ORDER BY id'
)
PUT_BACK_SQL = (
    'UPDATE lottery_finder_fires AS f SET '
    'realized_flow_inversion_pct = u.pct::numeric, '
    'inversion_source = u.source, inversion_version = u.version '
    'FROM unnest(%s::bigint[], %s::text[], %s::text[], %s::smallint[]) '
    'AS u(id, pct, source, version) WHERE f.id = u.id'
)
# The guard is in the statement as well as in the id list: a fire another writer
# gave a version 1 value between the read and this UPDATE keeps it.
BLANK_SQL = (
    'UPDATE lottery_finder_fires SET realized_flow_inversion_pct = NULL, '
    'inversion_source = NULL, inversion_version = NULL '
    f'WHERE inversion_version = {NEW_RULE_VERSION} AND id = ANY(%s)'
)

FIRES_SCHEMA = pa.schema(
    [
        pa.field('id', pa.int64(), nullable=False),
        pa.field('pct', pa.string()),
        pa.field('source', pa.string()),
        pa.field('version', pa.int16()),
    ]
)

# lottery_ticker_stats as api/_lib/db-migrations.ts leaves it: the table, then the
# six inversion_* columns a later migration added. NUMERIC columns travel as
# text. (name, Arrow type, nullable, NUMERIC).
_STATS_FIELDS = (
    ('ticker', pa.string(), False, False),
    ('n_fires', pa.int32(), False, False),
    ('high_peak_rate', pa.string(), False, True),
    ('ci_lower', pa.string(), False, True),
    ('ci_upper', pa.string(), False, True),
    ('ci_width', pa.string(), False, True),
    ('tier', pa.string(), False, False),
    ('updated_at', pa.timestamp('us', tz='UTC'), False, False),
    ('inversion_lcb_21d', pa.string(), True, True),
    ('inversion_lcb_90d', pa.string(), True, True),
    ('inversion_blend', pa.string(), True, True),
    ('inversion_quintile', pa.int16(), True, False),
    ('inversion_n_21d', pa.int32(), True, False),
    ('inversion_n_90d', pa.int32(), True, False),
)
STATS_SCHEMA = pa.schema([pa.field(n, t, nullable=null) for n, t, null, _ in _STATS_FIELDS])
STATS_COLUMNS: tuple[str, ...] = tuple(STATS_SCHEMA.names)
# What the live refit overwrites, and so what a restore puts back.
STATS_RESTORED = (
    'inversion_lcb_21d',
    'inversion_lcb_90d',
    'inversion_blend',
    'inversion_quintile',
    'inversion_n_21d',
    'inversion_n_90d',
    'updated_at',
)
_STATS_INDEX = tuple(STATS_COLUMNS.index(c) for c in STATS_RESTORED)
_STATS_NUMERIC = ('inversion_lcb_21d', 'inversion_lcb_90d', 'inversion_blend')
STATS_SQL = (
    'SELECT '
    + ', '.join(f'{n}::text' if numeric else n for n, _, _, numeric in _STATS_FIELDS)
    + ' FROM lottery_ticker_stats ORDER BY ticker'
)
STATS_COUNT_SQL = 'SELECT count(*) FROM lottery_ticker_stats'
STATS_UPDATE_SQL = (
    'UPDATE lottery_ticker_stats AS t SET '
    'inversion_lcb_21d = u.inversion_lcb_21d::numeric, '
    'inversion_lcb_90d = u.inversion_lcb_90d::numeric, '
    'inversion_blend = u.inversion_blend::numeric, '
    'inversion_quintile = u.inversion_quintile, '
    'inversion_n_21d = u.inversion_n_21d, inversion_n_90d = u.inversion_n_90d, '
    'updated_at = u.updated_at '
    'FROM unnest(%s::text[], %s::text[], %s::text[], %s::text[], %s::smallint[], '
    '%s::integer[], %s::integer[], %s::timestamptz[]) '
    'AS u(ticker, inversion_lcb_21d, inversion_lcb_90d, inversion_blend, '
    'inversion_quintile, inversion_n_21d, inversion_n_90d, updated_at) '
    'WHERE t.ticker = u.ticker'
)


@dataclass(frozen=True)
class _Backup:
    """One table's export: what to read, how it is typed, how to count it."""

    table: str
    schema: pa.Schema
    select: str
    count: Callable[[PgCursor], int]


def _count_fires(cur: PgCursor) -> int:
    cur.execute(FIRES_COUNT_SQL, (NEW_RULE_VERSION,))
    rows, newer = cur.fetchone()
    if newer:
        raise BackupError(
            f'{newer} fire(s) already hold inversion_version {NEW_RULE_VERSION} or above; '
            'this file would be the version 1 state, and restore-fires blanks every '
            f'version {NEW_RULE_VERSION} row after putting it back, so a file holding one '
            'would be wiped by its own restore. Nothing was uploaded'
        )
    return rows


def _count_stats(cur: PgCursor) -> int:
    cur.execute(STATS_COUNT_SQL)
    return cur.fetchone()[0]


_FIRES_BACKUP = _Backup('lottery_finder_fires', FIRES_SCHEMA, FIRES_EXPORT_SQL, _count_fires)
_STATS_BACKUP = _Backup('lottery_ticker_stats', STATS_SCHEMA, STATS_SQL, _count_stats)


def fires_key(day: date) -> str:
    return f'{FIRES_PREFIX}{day.isoformat()}-v1.parquet'


def stats_key(day: date) -> str:
    return f'{STATS_PREFIX}{day.isoformat()}.parquet'


def _stream(cur: PgCursor, select: str) -> Iterator[list[tuple]]:
    """Yield the rows of a SELECT, at most FETCH_ROWS at a time.

    A server-side cursor declared by hand, so it runs inside `_read_snapshot`,
    which owns the BEGIN (autocommit is on there). It must run inside a
    transaction: the cursor ends with it.
    """
    cur.execute(f'DECLARE {_CURSOR} NO SCROLL CURSOR FOR {select}')
    while True:
        cur.execute(f'FETCH FORWARD {FETCH_ROWS} FROM {_CURSOR}')
        rows = cur.fetchall()
        if not rows:
            return
        yield rows
        if len(rows) < FETCH_ROWS:
            return


# ── Export ───────────────────────────────────────────────────────────────────


def _table(rows: list[tuple], schema: pa.Schema) -> pa.Table:
    try:
        arrays = [pa.array(values, type=field.type) for values, field in zip(zip(*rows), schema)]
        return pa.Table.from_arrays(arrays, schema=schema)
    except (pa.ArrowException, ArithmeticError):
        pass
    # Raised here and not in the handler: Arrow's message can quote the cell, and
    # inside the handler it would ride along as the exception's __context__.
    raise BackupError('a page did not fit the Parquet schema')


def _write_parquet(cur: PgCursor, backup: _Backup, path: Path, expected: int) -> int:
    """Write the table to `path` a fetch at a time; return the rows written."""
    written = 0
    with pq.ParquetWriter(path, backup.schema, compression='zstd') as writer:
        for rows in _stream(cur, backup.select):
            writer.write_table(_table(rows, backup.schema))
            written += len(rows)
    if written != expected:
        raise BackupError(f'row count mismatch (counted {expected}, wrote {written})')
    return written


def _sha256(path: Path) -> str:
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def _key_is_taken(s3, bucket: str, key: str) -> bool:
    try:
        s3.head_object(Bucket=bucket, Key=key)
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') in ('404', 'NoSuchKey', 'NotFound'):
            return False
        raise
    return True


def _download(s3, bucket: str, key: str, path: Path) -> tuple[str, dict[str, str]]:
    """Stream an object to `path`; return its sha256 and its user metadata."""
    try:
        response = s3.get_object(Bucket=bucket, Key=key)
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') not in ('NoSuchKey', '404'):
            raise
        missing = True
    else:
        missing = False
    if missing:
        raise BackupError(f'{key}: no object in R2')
    digest = hashlib.sha256()
    body = response['Body']
    with path.open('wb') as out:
        while chunk := body.read(1 << 20):
            out.write(chunk)
            digest.update(chunk)
    return digest.hexdigest(), dict(response.get('Metadata', {}))


def _check_file(path: Path, metadata: dict[str, str], sha256: str, schema: pa.Schema) -> int:
    """Raise BackupError unless the downloaded file is what its metadata says.

    The bytes must hash to the metadata's sha256, the file must be readable
    Parquet with exactly `schema`, and its footer must hold the metadata's row
    count. Returns that count. The handle is ours and is closed before the
    caller's temporary directory goes: Arrow keeps a file it opened from a path
    open for as long as an error from it lives, and on Windows removing the
    directory then fails.
    """
    if sha256 != metadata.get('sha256'):
        raise BackupError('the object does not match its sha256 metadata')
    with path.open('rb') as handle:
        try:
            parquet = pq.ParquetFile(handle)
        except (pa.ArrowException, OSError, ValueError) as exc:
            if isinstance(exc, OSError) and exc.errno is not None:
                raise
            parquet = None
        if parquet is None:  # raised here: Arrow's text must not ride along as context
            raise BackupError('the object is not a readable Parquet file')
        try:
            if not parquet.schema_arrow.equals(schema):
                raise BackupError("the object's schema is not the backup's")
            rows = parquet.metadata.num_rows
            if str(rows) != metadata.get('rows'):
                raise BackupError('the object does not hold the rows its metadata says')
        finally:
            parquet.close()
    return rows


def _verify_upload(
    s3, bucket: str, key: str, schema: pa.Schema, sha256: str, rows: int
) -> None:
    """Read the object back and check it against the file that was uploaded."""
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'readback.parquet'
        remote_sha, metadata = _download(s3, bucket, key, path)
        remote_rows = _check_file(path, metadata, remote_sha, schema)
    if remote_sha != sha256 or remote_rows != rows:
        raise BackupError('the object is not the file that was uploaded')


def export_backup(conn, s3, bucket: str, backup: _Backup, key: str, dry_run: bool) -> None:
    """Write one table to `key` in R2 and check what R2 holds.

    Raises BackupError for a key that exists (checked at the start and again
    just before the upload, because the read between them takes minutes), for a
    table with no rows to back up, for a refusal the table's count makes, and for
    an object that does not verify (which stays in R2). A dry run reads the count
    only, prints it with the key, and says whether the key is taken; it fails
    when a real run would refuse.
    """
    taken = _key_is_taken(s3, bucket, key)
    if taken and not dry_run:
        raise BackupError(f'{key} already exists; a backup is never overwritten')
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'backup.parquet'
        with _read_snapshot(conn) as cur:
            expected = backup.count(cur)
            if expected == 0:
                # An empty file verifies (0 rows, the right sha256), and restoring
                # one would put nothing back and blank every version 2 fire.
                raise BackupError(
                    f'{backup.table} has no rows to back up; an empty file is not a '
                    'backup. Nothing was uploaded'
                )
            if dry_run:
                print(
                    f'{expected} row(s) of {backup.table} would be written to {key} '
                    f'({"the key is taken" if taken else "the key is free"}); '
                    'a dry run, nothing uploaded',
                    flush=True,
                )
                if taken:
                    raise BackupError(f'{key} already exists; a real run would refuse')
                return
            written = _write_parquet(cur, backup, path, expected)
        sha256 = _sha256(path)
        size = path.stat().st_size
        # The read above took minutes; another run may have written the key since.
        if _key_is_taken(s3, bucket, key):
            raise BackupError(
                f'{key} appeared while the table was being read; a backup is never '
                'overwritten. Nothing was uploaded'
            )
        s3.upload_file(
            str(path),
            bucket,
            key,
            ExtraArgs={
                # Only what the restore reads back (`_check_file`).
                'Metadata': {'rows': str(written), 'sha256': sha256},
                'ContentType': 'application/vnd.apache.parquet',
            },
            Config=_TRANSFER,
        )
    try:
        _verify_upload(s3, bucket, key, backup.schema, sha256, written)
    except _RUN_FAILURES as exc:
        detail = str(exc) if isinstance(exc, BackupError) else type(exc).__name__
        raise BackupError(
            f'{key} was uploaded but does not verify ({detail}); '
            'it was left in place, nothing is deleted'
        ) from None
    print(f'{key}: {written} rows, {size} bytes, verified', flush=True)


# ── Restore ──────────────────────────────────────────────────────────────────


def read_backup(s3, bucket: str, key: str, schema: pa.Schema) -> pa.Table:
    """Download a backup, check it, and read it into memory.

    Its sha256, schema and row count must match its metadata. The restore needs
    the database only after this has passed.
    """
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'backup.parquet'
        sha256, metadata = _download(s3, bucket, key, path)
        _check_file(path, metadata, sha256, schema)
        with path.open('rb') as handle:
            return pq.read_table(handle)


def _number(text: str) -> Decimal:
    try:
        return Decimal(text)
    except InvalidOperation:
        raise BackupError('a value in the file is not a number') from None


def same_number(a: str | None, b: str | None) -> bool:
    """Whether two NUMERIC values, as text, are the same number.

    12.30 and 12.3 are one NUMERIC; NaN is NaN; NULL is NULL and nothing else.
    """
    if a == b:
        return True
    if a is None or b is None:
        return False
    x, y = _number(a), _number(b)
    return (x.is_nan() and y.is_nan()) or x == y


def fires_in_file(table: pa.Table) -> dict[int, tuple]:
    """The file's fires by id, as (pct, source, version).

    Raises BackupError for a file that cannot be restored as it stands: no row
    (it would put nothing back and blank every version 2 fire), an id twice, a
    value that is not a number, or a row at the new rule's version or above (the
    blanking after the put-back would wipe it).
    """
    ids, pcts, sources, versions = (column.to_pylist() for column in table.columns)
    if not ids:
        raise BackupError(
            'the file holds no fires; restoring it would put nothing back and blank '
            f'every version {NEW_RULE_VERSION} fire'
        )
    if len(set(ids)) != len(ids):
        raise BackupError('the file holds a fire id twice')
    for pct in pcts:
        if pct is not None:
            _number(pct)
    newer = sum(1 for version in versions if version is not None and version >= NEW_RULE_VERSION)
    if newer:
        raise BackupError(
            f'{newer} row(s) in the file are at version {NEW_RULE_VERSION} or above; it is not '
            f'a version 1 backup, and restore-fires blanks every version {NEW_RULE_VERSION} row'
        )
    return dict(zip(ids, zip(pcts, sources, versions)))


def stats_in_file(table: pa.Table) -> dict[str, tuple]:
    """The file's tickers by ticker, each a row in STATS_COLUMNS order."""
    rows = list(zip(*(column.to_pylist() for column in table.columns)))
    if not rows:
        raise BackupError('the file holds no tickers; there is nothing to put back')
    if len({row[0] for row in rows}) != len(rows):
        raise BackupError('the file holds a ticker twice')
    for row in rows:
        for column in _STATS_NUMERIC:
            value = row[STATS_COLUMNS.index(column)]
            if value is not None:
                _number(value)
    return {row[0]: row for row in rows}


@dataclass
class _Writes:
    """How many write batches a restore has sent.

    `main` reads it after a failure: a restore that failed before its first
    write has changed nothing, and one that failed after has, or may have (a
    drop at COMMIT does not say whether the batch landed).
    """

    batches: int = 0


@dataclass(frozen=True)
class FiresRestore:
    """What `restore_fires` found, and with `apply` what it wrote.

    `to_put_back` is the file's rows that differ from the table. `outside` is
    the fires at the new rule's version that the file does not hold, which the
    blanking takes. `put_back` and `blanked` are the rows the statements hit
    (0 for a dry run). With `apply` the table is read once more after the
    blanking: `missing` is then counted from that read, and `left_to_put_back`
    and `left_outside` are what is still different (another writer, or a fire
    that changed after the first read). A restore with either above 0 did not
    finish.
    """

    file_rows: int
    scanned: int
    equal: int
    to_put_back: int
    missing: int
    outside: int
    put_back: int = 0
    blanked: int = 0
    left_to_put_back: int = 0
    left_outside: int = 0


def _compare_fires(conn, wanted: dict[int, tuple]) -> tuple[list[tuple], int, int, int]:
    """Read every fire in one snapshot and compare it with the file.

    Returns the file's rows that differ now (id, pct, source, version), how many
    fires were scanned, how many of the file's ids were seen, and how many fires
    at the new version the file does not hold.
    """
    differ: list[tuple] = []
    scanned = seen = outside = 0
    with _read_snapshot(conn) as cur:
        for page in _stream(cur, FIRES_SCAN_SQL):
            for fire_id, pct, source, version in page:
                scanned += 1
                want = wanted.get(fire_id)
                if want is None:
                    if version == NEW_RULE_VERSION:
                        outside += 1
                    continue
                seen += 1
                if not (want[1] == source and want[2] == version and same_number(want[0], pct)):
                    differ.append((fire_id, *want))
    return differ, scanned, seen, outside


def _put_back(conn, differ: list[tuple], writes: _Writes) -> int:
    """Put the three columns back, a batch per transaction; return the rows hit."""
    hit = 0
    for number, start in enumerate(range(0, len(differ), WRITE_BATCH), start=1):
        columns = tuple(list(c) for c in zip(*differ[start : start + WRITE_BATCH]))
        with _write_transaction(conn) as cur:
            writes.batches += 1
            cur.execute(PUT_BACK_SQL, columns)
            hit += cur.rowcount
        if number % PROGRESS_EVERY == 0:
            done = min(number * WRITE_BATCH, len(differ))
            print(f'put back {done} of {len(differ)} fire(s)', flush=True)
    return hit


def _blank_new_rule(conn, writes: _Writes) -> int:
    """Blank every fire still at the new version, a batch per transaction."""
    with _read_snapshot(conn) as cur:
        ids = [row[0] for page in _stream(cur, NEW_RULE_IDS_SQL) for row in page]
    blanked = 0
    for start in range(0, len(ids), WRITE_BATCH):
        with _write_transaction(conn) as cur:
            writes.batches += 1
            cur.execute(BLANK_SQL, (ids[start : start + WRITE_BATCH],))
            blanked += cur.rowcount
    return blanked


def restore_fires(conn, wanted: dict[int, tuple], apply: bool, writes: _Writes) -> FiresRestore:
    """Put the file's fires back, then blank what the new rule wrote outside it.

    Without `apply` it only reads and counts. With it: the rows that differ go
    back in batches, each committed on its own, and only after every batch
    landed are the version 2 rows blanked. Then every fire is read once more and
    compared with the file again, so the result says what is still different:
    another writer may have been live, or a row changed between the first read
    and its write. An exception stops the run where it is, so a re-run compares
    again and sends what is left.
    """
    differ, scanned, seen, outside = _compare_fires(conn, wanted)
    result = FiresRestore(
        file_rows=len(wanted),
        scanned=scanned,
        equal=seen - len(differ),
        to_put_back=len(differ),
        missing=len(wanted) - seen,
        outside=outside,
    )
    if not apply:
        return result
    put_back = _put_back(conn, differ, writes)
    blanked = _blank_new_rule(conn, writes)
    left, _, seen_now, left_outside = _compare_fires(conn, wanted)
    return replace(
        result,
        put_back=put_back,
        blanked=blanked,
        missing=len(wanted) - seen_now,
        left_to_put_back=len(left),
        left_outside=left_outside,
    )


@dataclass(frozen=True)
class StatsRestore:
    """What `restore_ticker_stats` found and wrote; `left_to_put_back` is as in FiresRestore."""

    file_tickers: int
    equal: int
    to_put_back: int
    missing: int
    put_back: int = 0
    left_to_put_back: int = 0


def _read_stats(conn) -> dict[str, tuple]:
    """Every ticker's row, by ticker, in one snapshot."""
    with _read_snapshot(conn) as cur:
        return {row[0]: row for page in _stream(cur, STATS_SQL) for row in page}


def _stats_differing(wanted: dict[str, tuple], current: dict[str, tuple]) -> list[tuple]:
    """The file's rows for the tickers that are in the table and differ from it."""
    return [
        wanted[t] for t in wanted if t in current and not _same_stats(wanted[t], current[t])
    ]


def restore_ticker_stats(
    conn, wanted: dict[str, tuple], apply: bool, writes: _Writes
) -> StatsRestore:
    """Put each file ticker's six inversion columns and updated_at back, in one UPDATE.

    With `apply` the table is read again afterwards, as in `restore_fires`: the
    live refit may have written a ticker since the first read.
    """
    current = _read_stats(conn)
    present = sum(1 for t in wanted if t in current)
    differ = _stats_differing(wanted, current)
    result = StatsRestore(
        file_tickers=len(wanted),
        equal=present - len(differ),
        to_put_back=len(differ),
        missing=len(wanted) - present,
    )
    if not apply or not differ:
        return result
    columns = tuple(
        [row[i] for row in differ] for i in (STATS_COLUMNS.index('ticker'), *_STATS_INDEX)
    )
    with _write_transaction(conn) as cur:
        writes.batches += 1
        cur.execute(STATS_UPDATE_SQL, columns)
        hit = cur.rowcount
    after = _read_stats(conn)
    return replace(
        result,
        put_back=hit,
        missing=len(wanted) - sum(1 for t in wanted if t in after),
        left_to_put_back=len(_stats_differing(wanted, after)),
    )


def _same_stats(want: tuple, have: tuple) -> bool:
    """Whether a ticker's restored columns already hold the file's values."""
    for column, index in zip(STATS_RESTORED, _STATS_INDEX):
        if column in _STATS_NUMERIC:
            if not same_number(want[index], have[index]):
                return False
        elif want[index] != have[index]:
            return False
    return True


# ── The command line ─────────────────────────────────────────────────────────


def _print_fires(key: str, result: FiresRestore, apply: bool) -> None:
    if apply:
        print(
            f'{key}: put back {result.put_back} fire(s) ({result.to_put_back} differed, '
            f'{result.equal} already matched)',
            flush=True,
        )
        print(f'{result.missing} id(s) in the file are no longer in the table', flush=True)
        print(
            f'blanked {result.blanked} fire(s) still at inversion_version {NEW_RULE_VERSION}',
            flush=True,
        )
        return
    print(f'{key}: {result.file_rows} fires in the file', flush=True)
    print(f'{result.scanned} fires in the table; {result.equal} already match the file', flush=True)
    print(f'would put back {result.to_put_back} fire(s)', flush=True)
    print(f'{result.missing} id(s) in the file are no longer in the table', flush=True)
    print(
        f'would blank {result.outside} fire(s) at inversion_version {NEW_RULE_VERSION} '
        'that the file does not hold',
        flush=True,
    )
    print('a dry run; add --apply to write', flush=True)


def _print_stats(key: str, result: StatsRestore, apply: bool) -> None:
    print(f'{key}: {result.file_tickers} tickers in the file', flush=True)
    print(f'{result.equal} already match the table', flush=True)
    print(
        f'put back {result.put_back} ticker(s)'
        if apply
        else f'would put back {result.to_put_back} ticker(s)',
        flush=True,
    )
    print(f'{result.missing} ticker(s) in the file are no longer in the table', flush=True)
    if not apply:
        print('a dry run; add --apply to write', flush=True)


def _nonempty(text: str) -> str:
    if not text.strip():
        raise argparse.ArgumentTypeError('must not be empty')
    return text.strip()


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description='Back up and restore what the lottery exit fix overwrites.'
    )
    commands = parser.add_subparsers(dest='command', required=True)
    for name, help_text in (
        ('export-fires', 'back up the flow-inversion values of every fire to R2'),
        ('export-ticker-stats', 'back up lottery_ticker_stats to R2'),
    ):
        export = commands.add_parser(name, help=help_text)
        export.add_argument(
            '--dry-run',
            action='store_true',
            help='print the row count and the key, say whether it is taken, upload nothing',
        )
    for name, help_text in (
        ('restore-fires', 'put the fires file back (a dry run unless --apply)'),
        ('restore-ticker-stats', 'put the ticker file back (a dry run unless --apply)'),
    ):
        restore = commands.add_parser(name, help=help_text)
        restore.add_argument('--key', type=_nonempty, required=True, help='the object to restore')
        restore.add_argument(
            '--apply',
            action='store_true',
            help='write; needs the owner go-ahead on production',
        )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    load_env_file(ENV_FILE)
    absent = [name for name in _REQUIRED_ENV if not os.environ.get(name, '').strip()]
    if absent:
        print(f'missing environment variable(s): {", ".join(absent)}', file=sys.stderr)
        return 2
    bucket = os.environ['R2_BUCKET_FULLTAPE']
    try:
        s3 = boto3.client(
            's3',
            endpoint_url=os.environ['R2_ENDPOINT_URL'],
            aws_access_key_id=os.environ['R2_ACCESS_KEY_ID'],
            aws_secret_access_key=os.environ['R2_SECRET_ACCESS_KEY'],
            region_name='auto',
            verify=True,
            config=Config(
                signature_version='s3v4', retries={'mode': 'standard', 'max_attempts': 5}
            ),
        )
    except (ValueError, BotoCoreError) as exc:
        # botocore's text is "Invalid endpoint: <url>", and the URL holds the
        # Cloudflare account id: log the class only. It is a config error.
        _log_failure('R2 client', exc)
        return 2
    command = args.command
    wanted = None
    if command.startswith('restore'):
        # The database is opened only once the file has checked out.
        try:
            if command == 'restore-fires':
                wanted = fires_in_file(read_backup(s3, bucket, args.key, FIRES_SCHEMA))
            else:
                wanted = stats_in_file(read_backup(s3, bucket, args.key, STATS_SCHEMA))
        except _RUN_FAILURES as exc:
            _log_failure(command, exc)
            return 1
    try:
        conn = connect_with_retry(
            os.environ['DATABASE_URL'],
            error_detail=False,
            connect_timeout=30,
            application_name='lottery-exit-backup',
        )
    except psycopg2.Error as exc:
        _log_failure('database connection', exc)
        return 1
    writes = _Writes()
    code = 0
    try:
        if command == 'export-fires':
            export_backup(conn, s3, bucket, _FIRES_BACKUP, fires_key(_today_et()), args.dry_run)
        elif command == 'export-ticker-stats':
            export_backup(conn, s3, bucket, _STATS_BACKUP, stats_key(_today_et()), args.dry_run)
        elif command == 'restore-fires':
            fires = restore_fires(conn, wanted, args.apply, writes)
            _print_fires(args.key, fires, args.apply)
            if fires.left_to_put_back or fires.left_outside:
                print(
                    f'{args.key}: the table still differs from the file after the restore: '
                    f'{fires.left_to_put_back} fire(s) to put back, {fires.left_outside} '
                    f'fire(s) at inversion_version {NEW_RULE_VERSION} to blank (another '
                    'writer may be running); re-run --apply',
                    file=sys.stderr,
                    flush=True,
                )
                code = 1
        else:
            stats = restore_ticker_stats(conn, wanted, args.apply, writes)
            _print_stats(args.key, stats, args.apply)
            if stats.left_to_put_back:
                print(
                    f'{args.key}: the table still differs from the file after the restore: '
                    f'{stats.left_to_put_back} ticker(s) to put back (the live refit may be '
                    'running); re-run --apply',
                    file=sys.stderr,
                    flush=True,
                )
                code = 1
    except _RUN_FAILURES as exc:
        _log_failure(command, exc)
        if writes.batches:
            # A drop at COMMIT may or may not have committed the batch in flight, and
            # the failure line alone does not say so. A failure before the first
            # write changed nothing, and says nothing about a restart.
            print(
                'the restore stopped part way; re-running --apply is safe: it compares '
                'with the table first and sends only what still differs',
                file=sys.stderr,
                flush=True,
            )
        return 1
    finally:
        conn.close()
    return code


if __name__ == '__main__':
    sys.exit(main())
