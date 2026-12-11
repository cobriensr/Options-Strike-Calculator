"""Tests for scripts/lottery_exit_backup.py, the backup and the undo of the
flow-inversion exit fix.

Run:

    ml/.venv/Scripts/pytest scripts/test_lottery_exit_backup.py -q

The undo overwrites about a million production values, so it is tested code.
Every test runs `main` end to end on fakes, and no test reaches a database or
R2. `FakeConnection` is a psycopg2 connection over `FakeDb`, which holds the
two tables as dicts. It knows the script's statements by their exact text
(imported from the script) and applies what they mean: the put-back UPDATE
sets the three columns of the ids it is given, the blanking UPDATE touches
only rows still at the new version, a CHECK on source and version is enforced,
a read-only transaction refuses writes, ROLLBACK and a dropped link undo the
open transaction, and COMMIT keeps it. `fail_on` makes one statement raise and
`closes_on` also kills the connection. `FakeS3` is a dict-backed R2 client with
boto3's signatures; `Cli` runs `main` with the environment, `psycopg2.connect`
and `boto3.client` replaced.

The restore tests build their backup file with the real `export-fires`, so the
export and the restore are tested against each other.
"""

from __future__ import annotations

import ast
import hashlib
import io
import re
import sys
import tempfile
from collections.abc import Callable
from datetime import date, datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import psycopg2
import psycopg2.errors
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from boto3.exceptions import S3UploadFailedError
from botocore.exceptions import ClientError
from psycopg2.extensions import (
    TRANSACTION_STATUS_IDLE,
    TRANSACTION_STATUS_INTRANS,
    TRANSACTION_STATUS_UNKNOWN,
)

sys.path.insert(0, str(Path(__file__).resolve().parent))

import lottery_exit_backup as lob  # noqa: E402

UTC = timezone.utc
BUCKET = 'test-bucket'
TODAY = date(2026, 12, 10)
DSN_SECRET = 'DB-PASSWORD-MARKER'
R2_SECRET = 'R2-SECRET-MARKER'
CELL_MARKER = 'CELL-VALUE-MARKER'
ENV = {
    'DATABASE_URL': f'postgresql://user:{DSN_SECRET}@ep-marker.example.invalid/db',
    'R2_ENDPOINT_URL': 'https://acct-marker.r2.example.invalid',
    'R2_ACCESS_KEY_ID': 'ACCESS-KEY-MARKER',
    'R2_SECRET_ACCESS_KEY': R2_SECRET,
    'R2_BUCKET_FULLTAPE': BUCKET,
}
FIRES_KEY = 'backups/lottery-flow-inversion/2026-12-10-v1.parquet'
STATS_KEY = 'backups/lottery-ticker-stats/2026-12-10.parquet'

# A fire is (value text, source, version), the three columns the undo restores.
# The version 1 state, as the backup finds it. Fire 5 holds nothing, so it is
# not in the file.
BEFORE = {
    1: ('10.5', 'fulltape', 1),
    2: ('-100', 'fulltape', 1),
    3: ('7.25', None, None),  # a value from before the columns existed
    4: (None, 'fulltape', 1),  # tried, no value
    5: (None, None, None),
}
# The same table after the nightly pass: 1, 3, 4 and 5 rewritten at version 2,
# fire 2 untouched (no net flow that day), fire 6 new.
AFTER = {
    1: ('33.0', 'fulltape', 2),
    2: ('-100', 'fulltape', 1),
    3: ('9.9', 'fulltape', 2),
    4: ('12', 'fulltape', 2),
    5: ('5', 'fulltape', 2),
    6: ('1.5', 'fulltape', 2),
}


def norm(text: str) -> str:
    return ' '.join(text.split())


# ── The database ─────────────────────────────────────────────────────────────


class FakeDb:
    """The two tables, as the dicts a test reads at the end."""

    def __init__(
        self,
        fires: dict[int, tuple] | None = None,
        stats: dict[str, tuple] | None = None,
    ) -> None:
        self.fires = dict(fires or {})
        self.stats = dict(stats or {})  # ticker -> a row in lob.STATS_COLUMNS order

    def snapshot(self) -> tuple[dict, dict]:
        return dict(self.fires), dict(self.stats)

    def restore(self, snap: tuple[dict, dict]) -> None:
        self.fires, self.stats = dict(snap[0]), dict(snap[1])


class FakeCursor:
    def __init__(self, conn: FakeConnection) -> None:
        self.conn = conn
        self.rowcount = -1
        self._result: list[tuple] = []

    def __enter__(self) -> FakeCursor:
        return self

    def __exit__(self, *exc) -> bool:
        return False

    def execute(self, sql: str, params: tuple | None = None) -> None:
        conn = self.conn
        if conn.closed:
            raise psycopg2.InterfaceError('cursor already closed')
        text = norm(sql)
        assert text.count('%s') == len(params or ()), text
        conn.statements.append((text, params))
        assert conn.in_txn or text.startswith('BEGIN'), f'statement outside a transaction: {text}'
        if text.startswith('BEGIN'):
            assert not conn.in_txn, 'BEGIN inside an open transaction'
            assert conn.autocommit is True, 'BEGIN with autocommit off'
            conn.in_txn = True
            conn.read_only = 'READ ONLY' in text
            conn.backup = conn.db.snapshot()
        elif text == 'COMMIT':
            conn.in_txn = False
            conn.backup = None
            conn.cursors.clear()
            conn.fail('commit')
        elif text == 'ROLLBACK':
            conn.in_txn = False
            if conn.backup is not None:
                conn.db.restore(conn.backup)
                conn.backup = None
            conn.cursors.clear()
            conn.fail('rollback')
        elif text.startswith('SET LOCAL statement_timeout'):
            self._result = []
        elif text == norm(lob.FIRES_COUNT_SQL):
            conn.fail('count')
            held = [v for v in conn.db.fires.values() if any(c is not None for c in v)]
            newer = [v for v in held if v[2] is not None and v[2] >= params[0]]
            self._result = [(len(held), len(newer))]
        elif text == norm(lob.STATS_COUNT_SQL):
            conn.fail('count')
            self._result = [(len(conn.db.stats),)]
        elif text.startswith('DECLARE '):
            conn.fail('declare')
            conn.declares += 1
            conn.fail(f'declare{conn.declares}')
            match = re.fullmatch(r'DECLARE (\w+) NO SCROLL CURSOR FOR (.+)', text)
            assert match, text
            conn.cursors[match.group(1)] = conn.rows_for(match.group(2))
        elif text.startswith('FETCH FORWARD '):
            match = re.fullmatch(r'FETCH FORWARD (\d+) FROM (\w+)', text)
            assert match, text
            size = int(match.group(1))
            conn.fetch_sizes.append(size)
            conn.fail(f'fetch{len(conn.fetch_sizes)}')
            rows = conn.cursors[match.group(2)]
            self._result, conn.cursors[match.group(2)] = rows[:size], rows[size:]
        elif text in (norm(lob.PUT_BACK_SQL), norm(lob.BLANK_SQL), norm(lob.STATS_UPDATE_SQL)):
            self._write(text, params)
        else:
            raise AssertionError(f'unexpected: {text}')

    def _write(self, text: str, params: tuple) -> None:
        conn = self.conn
        if conn.read_only:
            raise psycopg2.errors.ReadOnlySqlTransaction('cannot execute UPDATE in a read-only transaction')
        db = conn.db
        if text == norm(lob.PUT_BACK_SQL):
            conn.puts += 1
            conn.fail(f'update{conn.puts}')
            ids, pcts, sources, versions = params
            assert len(ids) == len(pcts) == len(sources) == len(versions)
            changes = {
                i: (p, s, v)
                for i, p, s, v in zip(ids, pcts, sources, versions)
                if i in db.fires
            }
            for new in changes.values():
                _check_constraint(new)
            db.fires.update(changes)
            self.rowcount = len(changes)
        elif text == norm(lob.BLANK_SQL):
            conn.blanks += 1
            conn.fail(f'blank{conn.blanks}')
            (ids,) = params
            guarded = 'WHERE inversion_version = 2' in text
            hit = [i for i in ids if i in db.fires and (not guarded or db.fires[i][2] == 2)]
            for i in hit:
                db.fires[i] = (None, None, None)
            self.rowcount = len(hit)
        else:
            conn.fail('stats_update')
            assert len(params) == 8 and len({len(p) for p in params}) == 1
            hit = 0
            for values in zip(*params):
                ticker = values[0]
                if ticker in db.stats:
                    row = list(db.stats[ticker])
                    for column, value in zip(lob.STATS_RESTORED, values[1:]):
                        row[lob.STATS_COLUMNS.index(column)] = value
                    db.stats[ticker] = tuple(row)
                    hit += 1
            self.rowcount = hit

    def fetchone(self) -> tuple:
        assert self.conn.in_txn, 'fetch outside a transaction'
        return self._result[0]

    def fetchall(self) -> list[tuple]:
        assert self.conn.in_txn, 'fetch outside a transaction'
        return self._result


def _check_constraint(fire: tuple) -> None:
    """lottery_finder_fires_inversion_source_chk: both NULL, or both set and above 0."""
    _, source, version = fire
    if (source is None) != (version is None) or (version is not None and version <= 0):
        raise psycopg2.errors.CheckViolation(
            'new row for relation "lottery_finder_fires" violates check constraint '
            f'"lottery_finder_fires_inversion_source_chk"\nDETAIL: Failing row contains ({CELL_MARKER})'
        )


class FakeConnection:
    """A psycopg2 connection over a FakeDb.

    `fail_on` maps an event to the exception its statement raises: 'count',
    'declare' (every cursor), 'declare1', 'declare2', ... (the cursors in
    order), 'fetch1', 'fetch2', ..., 'update1', 'update2', ... (the put-back
    statements in order), 'blank1', ..., 'stats_update', 'commit', 'rollback'.
    The event named by `closes_on` also kills the connection, as a
    dropped link does: the open transaction is lost, `closed` becomes 2, and
    every later statement raises InterfaceError. `before` maps an event to a
    function that runs just before it, to change the table the way another
    writer would.
    """

    def __init__(
        self,
        db: FakeDb,
        fail_on: dict[str, Exception] | None = None,
        closes_on: str | None = None,
        before: dict[str, Callable[[FakeDb], None]] | None = None,
    ) -> None:
        self.db = db
        self.fail_on = fail_on or {}
        self.closes_on = closes_on
        self.before = before or {}
        self.closed = 0
        self._autocommit = False
        self.in_txn = False
        self.read_only = False
        self.backup: tuple | None = None
        self.statements: list[tuple[str, tuple | None]] = []
        self.cursors: dict[str, list[tuple]] = {}
        self.fetch_sizes: list[int] = []
        self.declares = 0
        self.puts = 0
        self.blanks = 0

    @property
    def autocommit(self) -> bool:
        return self._autocommit

    @autocommit.setter
    def autocommit(self, value: bool) -> None:
        if self.closed:
            raise psycopg2.InterfaceError('connection already closed')
        self._autocommit = value

    @property
    def info(self) -> SimpleNamespace:
        if self.closed:
            status = TRANSACTION_STATUS_UNKNOWN
        elif self.in_txn:
            status = TRANSACTION_STATUS_INTRANS
        else:
            status = TRANSACTION_STATUS_IDLE
        return SimpleNamespace(transaction_status=status)

    def cursor(self) -> FakeCursor:
        if self.closed:
            raise psycopg2.InterfaceError('connection already closed')
        return FakeCursor(self)

    def close(self) -> None:
        self.closed = self.closed or 1

    def fail(self, event: str) -> None:
        if event in self.before:
            self.before[event](self.db)
        if event in self.fail_on:
            if event == self.closes_on:
                if self.backup is not None:
                    self.db.restore(self.backup)  # the server rolls the open transaction back
                self.closed = 2
                self.in_txn = False
            raise self.fail_on[event]

    def rows_for(self, select: str) -> list[tuple]:
        """The rows a cursor over this SELECT would serve, from the table now."""
        fires = self.db.fires
        if select == norm(lob.FIRES_EXPORT_SQL):
            return [
                (i, *fires[i]) for i in sorted(fires) if any(c is not None for c in fires[i])
            ]
        if select == norm(lob.FIRES_SCAN_SQL):
            return [(i, *fires[i]) for i in sorted(fires)]
        if select == norm(lob.NEW_RULE_IDS_SQL):
            return [(i,) for i in sorted(fires) if fires[i][2] == 2]
        if select == norm(lob.STATS_SQL):
            return [self.db.stats[t] for t in sorted(self.db.stats)]
        raise AssertionError(f'unexpected SELECT: {select}')

    def writes(self, statement: str) -> list[tuple]:
        """The params of every execution of one of the script's UPDATEs."""
        return [p for t, p in self.statements if t == norm(statement)]

    @property
    def updates(self) -> list[str]:
        return [t for t, _ in self.statements if t.startswith('UPDATE')]


@pytest.fixture
def make_conn():
    """Build fake connections; at teardown none may be left in a transaction."""
    made: list[FakeConnection] = []

    def make(db: FakeDb, **kwargs) -> FakeConnection:
        conn = FakeConnection(db, **kwargs)
        made.append(conn)
        return conn

    yield make
    for conn in made:
        assert not conn.in_txn, 'the test left the transaction open'


# ── R2 ───────────────────────────────────────────────────────────────────────


def not_found(operation: str) -> ClientError:
    return ClientError({'Error': {'Code': '404', 'Message': 'Not Found'}}, operation)


class FakeS3:
    """A dict-backed stand-in for the boto3 S3 client calls the script makes.

    `corrupt_on_read` makes get_object return that key's body with its last
    byte changed, `lose` makes an upload that returns fine never show up, and
    `head_error` makes head_object raise. A call the script has no reason to
    make (list, put, copy) is an AttributeError.
    """

    def __init__(self) -> None:
        self.objects: dict[str, dict] = {}
        self.calls: list[tuple[str, str]] = []
        self.corrupt_on_read: set[str] = set()
        self.lose: set[str] = set()
        self.head_error: Exception | None = None
        self.transfer_configs: list[object] = []

    def keys(self, kind: str) -> list[str]:
        return [k for c, k in self.calls if c == kind]

    def head_object(self, Bucket, Key):
        assert Bucket == BUCKET
        self.calls.append(('head', Key))
        if self.head_error is not None:
            raise self.head_error
        if Key not in self.objects:
            raise not_found('HeadObject')
        return {
            'ContentLength': len(self.objects[Key]['Body']),
            'Metadata': dict(self.objects[Key]['Metadata']),
        }

    def upload_file(self, Filename, Bucket, Key, ExtraArgs=None, Callback=None, Config=None):
        assert Bucket == BUCKET
        self.calls.append(('upload', Key))
        self.transfer_configs.append(Config)
        if Key not in self.lose:
            self.objects[Key] = {
                'Body': Path(Filename).read_bytes(),
                'Metadata': dict((ExtraArgs or {}).get('Metadata', {})),
            }

    def get_object(self, Bucket, Key):
        assert Bucket == BUCKET
        self.calls.append(('get', Key))
        if Key not in self.objects:
            raise ClientError({'Error': {'Code': 'NoSuchKey', 'Message': 'missing'}}, 'GetObject')
        body = self.objects[Key]['Body']
        if Key in self.corrupt_on_read:
            body = body[:-1] + bytes([body[-1] ^ 1])
        return {'Body': io.BytesIO(body), 'Metadata': dict(self.objects[Key]['Metadata'])}

    def delete_object(self, Bucket, Key):
        self.calls.append(('delete', Key))
        self.objects.pop(Key, None)


def put_file(s3: FakeS3, key: str, table: pa.Table, **metadata: str) -> bytes:
    """Store a Parquet object with the metadata a good export would carry."""
    sink = io.BytesIO()
    pq.write_table(table, sink)
    body = sink.getvalue()
    s3.objects[key] = {
        'Body': body,
        'Metadata': {
            'rows': str(table.num_rows),
            'sha256': hashlib.sha256(body).hexdigest(),
            **metadata,
        },
    }
    return body


def fires_table(rows: dict[int, tuple]) -> pa.Table:
    ids = sorted(rows)
    columns = [[rows[i][c] for i in ids] for c in range(3)]
    return pa.Table.from_arrays(
        [pa.array(ids, type=pa.int64()), *(pa.array(c, type=f.type) for c, f in zip(columns, list(lob.FIRES_SCHEMA)[1:]))],
        schema=lob.FIRES_SCHEMA,
    )


def read_object(s3: FakeS3, key: str) -> pa.Table:
    return pq.read_table(io.BytesIO(s3.objects[key]['Body']))


class Cli:
    """Runs lob.main with the env, the database and the R2 client faked."""

    def __init__(self, monkeypatch, capsys, work: Path) -> None:
        self.monkeypatch = monkeypatch
        self.capsys = capsys
        self.work = work
        self.connects: list[tuple] = []
        self.clients: list[tuple] = []
        for name, value in ENV.items():
            monkeypatch.setenv(name, value)
        monkeypatch.setattr(lob, 'load_env_file', lambda path: None)
        monkeypatch.setattr(lob, '_today_et', lambda: TODAY)
        monkeypatch.setattr(tempfile, 'tempdir', str(work))

    def run(self, conn, s3, *argv: str) -> tuple[int, str]:
        def connect(*args, **kwargs):
            self.connects.append((args, kwargs))
            if isinstance(conn, Exception):
                raise conn
            return conn

        def client(*args, **kwargs):
            self.clients.append((args, kwargs))
            if isinstance(s3, Exception):
                raise s3
            return s3

        self.monkeypatch.setattr(lob.psycopg2, 'connect', connect)
        self.monkeypatch.setattr(lob.boto3, 'client', client)
        connects_before = len(self.connects)
        code = lob.main(list(argv))
        out = self.capsys.readouterr()
        if not isinstance(conn, Exception) and len(self.connects) > connects_before:
            assert not conn.in_txn, 'main left a transaction open'
            assert conn.closed, 'main left the connection open'
        assert list(self.work.iterdir()) == [], 'main left files behind'
        return code, out.out + out.err


@pytest.fixture
def cli(monkeypatch, capsys, tmp_path):
    work = tmp_path / 'work'
    work.mkdir()
    return Cli(monkeypatch, capsys, work)


def backed_up(cli: Cli, make_conn, rows: dict[int, tuple] = BEFORE) -> FakeS3:
    """An R2 holding the real export-fires of `rows`."""
    s3 = FakeS3()
    code, out = cli.run(make_conn(FakeDb(rows)), s3, 'export-fires')
    assert code == 0, out
    # What the test goes on to check starts from here.
    s3.calls.clear()
    cli.connects.clear()
    cli.clients.clear()
    return s3


def stats_row(ticker: str, **overrides) -> tuple:
    row = {
        'ticker': ticker,
        'n_fires': 120,
        'high_peak_rate': '0.4166666666666667',
        'ci_lower': '0.33',
        'ci_upper': '0.5',
        'ci_width': '0.17',
        'tier': 'A',
        'updated_at': datetime(2026, 6, 17, 22, 55, 1, 123456, tzinfo=UTC),
        'inversion_lcb_21d': '0.12',
        'inversion_lcb_90d': '0.2100',
        'inversion_blend': '0.1740',
        'inversion_quintile': 4,
        'inversion_n_21d': 30,
        'inversion_n_90d': 90,
    }
    unknown = set(overrides) - set(row)
    assert not unknown, unknown
    row.update(overrides)
    return tuple(row[name] for name in lob.STATS_COLUMNS)


# ── The export ───────────────────────────────────────────────────────────────


def test_the_keys_are_dated_and_versioned() -> None:
    assert lob.fires_key(TODAY) == FIRES_KEY
    assert lob.stats_key(TODAY) == STATS_KEY


def test_export_fires_writes_a_verified_file(cli, make_conn) -> None:
    conn, s3 = make_conn(FakeDb(BEFORE)), FakeS3()

    code, out = cli.run(conn, s3, 'export-fires')

    assert code == 0, out
    assert 'verified' in out and FIRES_KEY in out
    assert '4 rows' in out  # fire 5 holds nothing and is not in the file
    # The key was checked at the start and again just before the upload, the file
    # uploaded and read back; nothing was deleted.
    assert [kind for kind, _ in s3.calls] == ['head', 'head', 'upload', 'get']
    table = read_object(s3, FIRES_KEY)
    assert table.schema.equals(lob.FIRES_SCHEMA)
    assert table.to_pydict() == {
        'id': [1, 2, 3, 4],
        'pct': ['10.5', '-100', '7.25', None],
        'source': ['fulltape', 'fulltape', None, 'fulltape'],
        'version': [1, 1, None, 1],
    }
    assert [str(f.type) for f in table.schema] == ['int64', 'string', 'string', 'int16']
    meta = s3.objects[FIRES_KEY]['Metadata']
    assert meta['rows'] == '4'
    assert meta['sha256'] == hashlib.sha256(s3.objects[FIRES_KEY]['Body']).hexdigest()
    assert set(meta) == {'rows', 'sha256'}  # only what the restore reads
    # One read-only snapshot that always ends in ROLLBACK, never a write.
    texts = [t for t, _ in conn.statements]
    assert texts[0] == 'BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY'
    assert texts.count('COMMIT') == 0 and texts[-1] == 'ROLLBACK'
    assert conn.updates == []


def test_export_selects_every_fire_with_a_value_a_source_or_a_version() -> None:
    text = norm(lob.FIRES_EXPORT_SQL)
    for column in ('realized_flow_inversion_pct IS NOT NULL', 'inversion_source IS NOT NULL', 'inversion_version IS NOT NULL'):
        assert column in text
    assert text.count(' OR ') == 2 and ' AND ' not in text  # any one of the three
    assert 'realized_flow_inversion_pct::text' in text  # the NUMERIC's own digits
    assert text.endswith('ORDER BY id')


def test_the_count_asks_for_the_new_version_or_above() -> None:
    # The fake counts from the parameter, so the SQL's own comparison is pinned here.
    text = norm(lob.FIRES_COUNT_SQL)
    assert 'count(*) FILTER (WHERE inversion_version >= %s)' in text
    assert text.count('%s') == 1


def test_numeric_digits_survive(cli, make_conn) -> None:
    digits = '12.3400000000000001'  # 18 significant digits: a float cannot hold them
    s3 = backed_up(cli, make_conn, {1: (digits, 'fulltape', 1), 2: ('0.10', 'fulltape', 1)})
    assert read_object(s3, FIRES_KEY).column('pct').to_pylist() == [digits, '0.10']
    db = FakeDb({1: ('0', 'fulltape', 2), 2: ('0', 'fulltape', 2)})

    code, out = cli.run(make_conn(db), s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert db.fires[1][0] == digits and db.fires[2][0] == '0.10'  # trailing zero kept too


def test_export_reads_in_bounded_fetches_and_writes_in_chunks(cli, make_conn, monkeypatch) -> None:
    monkeypatch.setattr(lob, 'FETCH_ROWS', 2)
    rows = {i: (str(i), 'fulltape', 1) for i in range(1, 6)}
    conn, s3 = make_conn(FakeDb(rows)), FakeS3()

    code, out = cli.run(conn, s3, 'export-fires')

    assert code == 0, out
    assert conn.fetch_sizes == [2, 2, 2]  # 2 + 2 + 1 rows; the short page ends it
    parquet = pq.ParquetFile(io.BytesIO(s3.objects[FIRES_KEY]['Body']))
    assert parquet.metadata.num_row_groups == 3  # written a page at a time
    assert parquet.metadata.num_rows == 5


def test_the_real_fetch_size_is_bounded() -> None:
    assert 1_000 <= lob.FETCH_ROWS <= 50_000


@pytest.mark.parametrize('command', ['export-fires', 'export-ticker-stats'])
def test_export_refuses_an_existing_key(cli, make_conn, command: str) -> None:
    key = FIRES_KEY if command == 'export-fires' else STATS_KEY
    conn, s3 = make_conn(FakeDb(BEFORE, {'AAPL': stats_row('AAPL')})), FakeS3()
    s3.objects[key] = {'Body': b'the first backup', 'Metadata': {}}

    code, out = cli.run(conn, s3, command)

    assert code == 1
    assert key in out and 'already exists' in out
    assert [kind for kind, _ in s3.calls] == ['head']  # no upload, no download, no delete
    assert s3.objects[key]['Body'] == b'the first backup'
    assert conn.statements == []  # not even a read of the table


@pytest.mark.parametrize('command', ['export-fires', 'export-ticker-stats'])
def test_a_dry_run_uploads_nothing(cli, make_conn, command: str) -> None:
    key = FIRES_KEY if command == 'export-fires' else STATS_KEY
    conn, s3 = make_conn(FakeDb(BEFORE, {'AAPL': stats_row('AAPL')})), FakeS3()

    code, out = cli.run(conn, s3, command, '--dry-run')

    assert code == 0, out
    rows = 4 if command == 'export-fires' else 1
    assert f'{rows} row(s)' in out and key in out and 'free' in out and 'dry run' in out
    assert [kind for kind, _ in s3.calls] == ['head']
    assert s3.objects == {}
    assert conn.fetch_sizes == []  # the count was enough; no row was read


def test_a_dry_run_says_when_the_key_is_taken(cli, make_conn) -> None:
    conn, s3 = make_conn(FakeDb(BEFORE)), FakeS3()
    s3.objects[FIRES_KEY] = {'Body': b'old', 'Metadata': {}}

    code, out = cli.run(conn, s3, 'export-fires', '--dry-run')

    assert code == 1  # a real run would refuse, so the dry run says so
    assert '4 row(s)' in out and 'already exists' in out
    assert s3.calls == [('head', FIRES_KEY)]


@pytest.mark.parametrize('version', [2, 3])
@pytest.mark.parametrize('dry_run', [False, True])
def test_export_refuses_when_a_fire_already_holds_the_new_version(
    cli, make_conn, version: int, dry_run: bool
) -> None:
    # The file is the version 1 state, and restore-fires blanks every version 2
    # row after putting it back, so a file holding one would be wiped by its own
    # restore. Nothing may be uploaded.
    rows = {**BEFORE, 6: ('1.5', 'fulltape', version)}
    conn, s3 = make_conn(FakeDb(rows)), FakeS3()

    code, out = cli.run(conn, s3, 'export-fires', *(['--dry-run'] if dry_run else []))

    assert code == 1
    assert f'inversion_version {lob.NEW_RULE_VERSION} or above' in out and '1 fire(s)' in out
    assert [kind for kind, _ in s3.calls] == ['head']  # no upload
    assert s3.objects == {}
    assert conn.fetch_sizes == []  # refused before a row was read


def test_export_accepts_a_fire_one_version_below_the_new_rule(cli, make_conn) -> None:
    # The refusal is at the new version, not at any version: 1 is what is backed up.
    s3 = backed_up(cli, make_conn, {1: ('1', 'fulltape', lob.NEW_RULE_VERSION - 1)})
    assert FIRES_KEY in s3.objects


@pytest.mark.parametrize('fault', ['bytes', 'metadata_sha', 'lost'])
def test_export_fails_when_the_object_reads_back_different(cli, make_conn, fault: str) -> None:
    conn, s3 = make_conn(FakeDb(BEFORE)), FakeS3()
    if fault == 'bytes':
        s3.corrupt_on_read.add(FIRES_KEY)
    elif fault == 'lost':
        s3.lose.add(FIRES_KEY)
    else:
        real_upload = s3.upload_file

        def upload(Filename, Bucket, Key, ExtraArgs=None, Callback=None, Config=None):
            metadata = {**ExtraArgs['Metadata'], 'sha256': '0' * 64}
            real_upload(Filename, Bucket, Key, {**ExtraArgs, 'Metadata': metadata}, Callback, Config)

        s3.upload_file = upload

    code, out = cli.run(conn, s3, 'export-fires')

    assert code == 1
    assert 'does not verify' in out and 'nothing is deleted' in out and FIRES_KEY in out
    assert FIRES_KEY + ': 4 rows' not in out  # never reported as verified
    assert ('delete', FIRES_KEY) not in s3.calls  # a backup that fails its check is never deleted
    assert (FIRES_KEY in s3.objects) == (fault != 'lost')


def test_export_fails_when_the_object_is_a_consistent_file_that_is_not_the_one_uploaded(
    cli, make_conn
) -> None:
    # R2 holds a 3-row file whose metadata agrees with its own bytes, while 4 rows
    # were written: only the comparison with the local file catches it.
    conn, s3 = make_conn(FakeDb(BEFORE)), FakeS3()

    def upload(Filename, Bucket, Key, ExtraArgs=None, Callback=None, Config=None):
        put_file(s3, Key, pq.read_table(Filename).slice(0, 3))
        s3.calls.append(('upload', Key))

    s3.upload_file = upload

    code, out = cli.run(conn, s3, 'export-fires')

    assert code == 1
    assert 'does not verify' in out and 'not the file that was uploaded' in out
    assert ('delete', FIRES_KEY) not in s3.calls


def test_a_failed_upload_exits_1(cli, make_conn) -> None:
    conn, s3 = make_conn(FakeDb(BEFORE)), FakeS3()

    def upload(Filename, Bucket, Key, ExtraArgs=None, Callback=None, Config=None):
        raise S3UploadFailedError(f'Failed to upload {Filename} to {Bucket}/{Key}: {ENV["R2_ENDPOINT_URL"]}')

    s3.upload_file = upload

    code, out = cli.run(conn, s3, 'export-fires')

    assert code == 1
    assert 'FAILED export-fires: S3UploadFailedError' in out
    assert 'acct-marker' not in out
    assert s3.objects == {}


def test_a_cell_outside_the_schema_fails_without_its_value(cli, make_conn) -> None:
    too_big = 2**70  # an id no int64 holds
    conn, s3 = make_conn(FakeDb({too_big: ('1', 'fulltape', 1)})), FakeS3()

    code, out = cli.run(conn, s3, 'export-fires')

    assert code == 1
    assert 'did not fit the Parquet schema' in out
    assert str(too_big) not in out
    assert [kind for kind, _ in s3.calls] == ['head']  # nothing uploaded


def test_export_fails_when_the_rows_read_are_not_the_rows_counted(cli, make_conn) -> None:
    # The count said 4 and the cursor served 3: a file that is short of the table
    # is never uploaded as a backup of it.
    db = FakeDb(BEFORE)
    conn, s3 = make_conn(db, before={'declare': lambda d: d.fires.pop(2)}), FakeS3()

    code, out = cli.run(conn, s3, 'export-fires')

    assert code == 1
    assert 'row count mismatch (counted 4, wrote 3)' in out
    assert [kind for kind, _ in s3.calls] == ['head']


@pytest.mark.parametrize('dry_run', [False, True])
@pytest.mark.parametrize('command', ['export-fires', 'export-ticker-stats'])
def test_export_refuses_a_table_with_no_rows_to_back_up(cli, make_conn, command: str, dry_run: bool) -> None:
    # An empty file verifies (0 rows, the right sha256), and restoring it would
    # blank every version 2 fire. It is refused, and a dry run says so.
    conn, s3 = make_conn(FakeDb({5: (None, None, None)}, {})), FakeS3()

    code, out = cli.run(conn, s3, command, *(['--dry-run'] if dry_run else []))

    assert code == 1
    assert 'has no rows to back up' in out
    assert [kind for kind, _ in s3.calls] == ['head']  # no upload
    assert s3.objects == {}
    assert conn.fetch_sizes == []


def test_export_refuses_when_the_key_appears_while_the_table_is_read(cli, make_conn) -> None:
    # The first check runs before a read that takes minutes. Another run may
    # have written the key since; its backup is never overwritten.
    s3 = FakeS3()
    other = {'Body': b'the other run', 'Metadata': {}}
    conn = make_conn(FakeDb(BEFORE), before={'declare': lambda db: s3.objects.__setitem__(FIRES_KEY, other)})

    code, out = cli.run(conn, s3, 'export-fires')

    assert code == 1
    assert FIRES_KEY in out and 'appeared' in out and 'Nothing was uploaded' in out
    assert [kind for kind, _ in s3.calls] == ['head', 'head']  # checked again, no upload
    assert s3.objects[FIRES_KEY] is other


def test_an_export_whose_fetch_drops_uploads_nothing(cli, make_conn, monkeypatch) -> None:
    monkeypatch.setattr(lob, 'FETCH_ROWS', 2)
    rows = {i: (str(i), 'fulltape', 1) for i in range(1, 6)}
    drop = psycopg2.OperationalError(f'server closed the connection ({ENV["DATABASE_URL"]})')
    conn, s3 = make_conn(FakeDb(rows), fail_on={'fetch2': drop}, closes_on='fetch2'), FakeS3()

    code, out = cli.run(conn, s3, 'export-fires')

    assert code == 1
    assert 'FAILED export-fires: OperationalError' in out
    assert DSN_SECRET not in out and 'ep-marker' not in out
    assert conn.fetch_sizes == [2, 2]  # the first page was read, the second was lost
    assert [kind for kind, _ in s3.calls] == ['head']  # the partial file never goes up
    assert s3.objects == {}


def test_export_ticker_stats(cli, make_conn) -> None:
    db = FakeDb(stats={'AAPL': stats_row('AAPL'), 'TSLA': stats_row('TSLA', inversion_quintile=None, inversion_blend=None)})
    s3 = FakeS3()

    code, out = cli.run(make_conn(db), s3, 'export-ticker-stats')

    assert code == 0, out
    assert 'verified' in out and STATS_KEY in out
    table = read_object(s3, STATS_KEY)
    assert table.schema.equals(lob.STATS_SCHEMA)
    assert table.num_rows == 2
    got = {row[0]: row for row in zip(*(c.to_pylist() for c in table.columns))}
    assert got['AAPL'] == db.stats['AAPL']  # numerics as text, the timestamp to the microsecond
    assert got['TSLA'][lob.STATS_COLUMNS.index('inversion_quintile')] is None
    assert s3.objects[STATS_KEY]['Metadata']['rows'] == '2'
    assert set(s3.objects[STATS_KEY]['Metadata']) == {'rows', 'sha256'}


def test_export_ticker_stats_selects_every_column_with_numerics_as_text() -> None:
    text = norm(lob.STATS_SQL)
    for column in ('high_peak_rate', 'ci_lower', 'ci_upper', 'ci_width', 'inversion_lcb_21d', 'inversion_lcb_90d', 'inversion_blend'):
        assert f'{column}::text' in text
    assert 'updated_at' in text and text.endswith('ORDER BY ticker')
    assert len(lob.STATS_COLUMNS) == 14


# ── The restore of the fires ─────────────────────────────────────────────────


def put_backs(conn: FakeConnection) -> list[tuple]:
    return conn.writes(lob.PUT_BACK_SQL)


def test_restore_is_a_dry_run_by_default(cli, make_conn) -> None:
    s3 = backed_up(cli, make_conn)
    db = FakeDb(AFTER)
    conn = make_conn(db)

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY)

    assert code == 0, out
    assert db.fires == AFTER  # nothing written
    assert conn.updates == []
    assert [t for t, _ in conn.statements if t == 'COMMIT'] == []
    assert '4 fires in the file' in out  # 1..4
    assert '6 fires in the table; 1 already match' in out  # fire 2 is untouched
    assert 'would put back 3' in out
    assert 'would blank 2' in out  # 5 and 6 are at version 2 and not in the file
    assert '0 id(s) in the file are no longer in the table' in out
    assert 'dry run' in out and '--apply' in out
    assert ('delete', FIRES_KEY) not in s3.calls


def test_the_default_is_a_dry_run() -> None:
    args = lob._parser().parse_args(['restore-fires', '--key', 'k'])
    assert args.apply is False
    args = lob._parser().parse_args(['restore-ticker-stats', '--key', 'k'])
    assert args.apply is False
    assert lob._parser().parse_args(['export-fires']).dry_run is False


def test_restore_puts_back_the_three_columns_then_blanks_the_rest(cli, make_conn) -> None:
    s3 = backed_up(cli, make_conn)
    db = FakeDb(AFTER)
    conn = make_conn(db)

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert db.fires == {**BEFORE, 6: (None, None, None)}  # 5 and 6 blanked, 1-4 as backed up
    # The order of the statements: every put-back, then the blanking, last.
    assert conn.updates == [norm(lob.PUT_BACK_SQL), norm(lob.BLANK_SQL)]
    assert put_backs(conn) == [([1, 3, 4], ['10.5', '7.25', None], ['fulltape', None, 'fulltape'], [1, None, 1])]
    assert conn.writes(lob.BLANK_SQL) == [([5, 6],)]
    last = conn.updates[-1]
    assert last.startswith('UPDATE lottery_finder_fires SET realized_flow_inversion_pct = NULL, inversion_source = NULL, inversion_version = NULL')
    assert 'WHERE inversion_version = 2' in last
    assert 'put back 3' in out and 'blanked 2' in out


def test_the_blanking_names_the_version_the_script_undoes() -> None:
    # The statement and the refusals are about the rule that ships with this
    # change: version 2. They are literals here on purpose. The script's own
    # constant is not compared with the enrich script's, because the undo reverts
    # the enrich script, and a test that tied the two would turn CI red on the
    # undo's own push.
    assert lob.NEW_RULE_VERSION == 2
    assert lob.WRITE_BATCH == 500
    assert 'WHERE inversion_version = 2' in norm(lob.BLANK_SQL)
    assert norm(lob.NEW_RULE_IDS_SQL).endswith('WHERE inversion_version = 2 ORDER BY id')


def test_the_script_does_not_import_the_enrich_script() -> None:
    # After the revert, the enrich script's INVERSION_VERSION is 1 again. A
    # script that took its version from there would call a good backup bad.
    tree = ast.parse(Path(lob.__file__).read_text(encoding='utf-8'))
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            imported.add(node.module or '')
    assert 'enrich_lottery_outcomes' not in imported


def test_the_blanking_leaves_a_fire_that_is_no_longer_at_the_new_version(cli, make_conn) -> None:
    # Between reading the ids and blanking them, another writer gave fire 5 a
    # version 1 value. The guard in the statement keeps it.
    s3 = backed_up(cli, make_conn)
    db = FakeDb(AFTER)
    conn = make_conn(db, before={'blank1': lambda d: d.fires.__setitem__(5, ('8', 'fulltape', 1))})

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert db.fires[5] == ('8', 'fulltape', 1)
    assert db.fires[6] == (None, None, None)
    assert 'blanked 1' in out


def test_each_batch_commits_on_its_own(cli, make_conn, monkeypatch) -> None:
    monkeypatch.setattr(lob, 'WRITE_BATCH', 2)
    s3 = backed_up(cli, make_conn)
    conn = make_conn(FakeDb(AFTER))

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert [p[0] for p in put_backs(conn)] == [[1, 3], [4]]
    shape = [t.split(' ')[0] for t, _ in conn.statements if t.startswith(('BEGIN', 'UPDATE', 'COMMIT', 'ROLLBACK'))]
    # read snapshot (BEGIN, ROLLBACK), two put-back transactions, the id read, the
    # blanking, and the read that checks the table against the file again
    assert shape == [
        'BEGIN', 'ROLLBACK',
        'BEGIN', 'UPDATE', 'COMMIT',
        'BEGIN', 'UPDATE', 'COMMIT',
        'BEGIN', 'ROLLBACK',
        'BEGIN', 'UPDATE', 'COMMIT',
        'BEGIN', 'ROLLBACK',
    ]


def test_the_blanking_is_batched_too(cli, make_conn, monkeypatch) -> None:
    monkeypatch.setattr(lob, 'WRITE_BATCH', 1)
    s3 = backed_up(cli, make_conn, {1: ('1', 'fulltape', 1)})
    db = FakeDb({1: ('2', 'fulltape', 2), 7: ('1', 'fulltape', 2), 8: ('1', 'fulltape', 2)})
    conn = make_conn(db)

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert conn.writes(lob.BLANK_SQL) == [([7],), ([8],)]
    assert db.fires == {1: ('1', 'fulltape', 1), 7: (None, None, None), 8: (None, None, None)}


def test_an_interrupted_restore_can_be_run_again(cli, make_conn, monkeypatch) -> None:
    monkeypatch.setattr(lob, 'WRITE_BATCH', 2)
    s3 = backed_up(cli, make_conn)
    db = FakeDb(AFTER)
    drop = psycopg2.OperationalError(f'server closed the connection ({ENV["DATABASE_URL"]})')
    first = make_conn(db, fail_on={'update2': drop}, closes_on='update2')

    code, out = cli.run(first, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    # The first batch committed; the second did not; the blanking never ran.
    assert code == 1
    assert 'OperationalError' in out and 're-running --apply is safe' in out
    assert DSN_SECRET not in out
    assert first.blanks == 0 and first.writes(lob.BLANK_SQL) == []
    assert db.fires[1] == BEFORE[1] and db.fires[3] == BEFORE[3]
    assert db.fires[4] == AFTER[4]
    assert db.fires[5] == AFTER[5] and db.fires[6] == AFTER[6]  # still at version 2

    second = make_conn(db)
    code, out = cli.run(second, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    # Only what still differs is sent: fire 4. Then the blanking, last.
    assert [p[0] for p in put_backs(second)] == [[4]]
    assert second.updates == [norm(lob.PUT_BACK_SQL), norm(lob.BLANK_SQL)]
    assert second.writes(lob.BLANK_SQL) == [([5, 6],)]
    assert db.fires == {**BEFORE, 6: (None, None, None)}

    third = make_conn(db)
    code, out = cli.run(third, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert third.updates == []  # nothing differs and nothing is at version 2: no statement at all
    assert 'put back 0' in out and 'blanked 0' in out


def test_a_rejected_batch_stops_the_restore_before_the_blanking(cli, make_conn) -> None:
    s3 = backed_up(cli, make_conn)
    db = FakeDb(AFTER)
    reject = psycopg2.errors.CheckViolation(f'violates check constraint\nDETAIL: Failing row contains ({CELL_MARKER})')
    conn = make_conn(db, fail_on={'update1': reject})

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1
    assert 'CheckViolation' in out and CELL_MARKER not in out
    assert conn.blanks == 0
    assert db.fires == AFTER  # the failed batch rolled back


def test_an_interrupted_blanking_can_be_run_again(cli, make_conn, monkeypatch) -> None:
    monkeypatch.setattr(lob, 'WRITE_BATCH', 1)
    s3 = backed_up(cli, make_conn, {1: ('1', 'fulltape', 1)})
    new_rule = ('3', 'fulltape', 2)
    db = FakeDb({1: ('2', 'fulltape', 2), 7: new_rule, 8: new_rule, 9: new_rule})
    drop = psycopg2.OperationalError(f'server closed the connection ({ENV["DATABASE_URL"]})')
    first = make_conn(db, fail_on={'blank2': drop}, closes_on='blank2')

    code, out = cli.run(first, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1
    assert 'OperationalError' in out and 're-running --apply is safe' in out
    assert DSN_SECRET not in out
    assert db.fires[1] == ('1', 'fulltape', 1)  # the put-back landed before the blanking began
    # Batch 1 (fire 7) committed, batch 2 (fire 8) was lost, batch 3 never ran.
    assert first.writes(lob.BLANK_SQL) == [([7],), ([8],)]
    assert db.fires[7] == (None, None, None)
    assert db.fires[8] == new_rule and db.fires[9] == new_rule

    second = make_conn(db)
    code, out = cli.run(second, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert put_backs(second) == []  # fire 1 is already back
    assert second.writes(lob.BLANK_SQL) == [([8],), ([9],)]  # only what is still at version 2
    assert db.fires == {1: ('1', 'fulltape', 1), 7: (None,) * 3, 8: (None,) * 3, 9: (None,) * 3}

    third = make_conn(db)
    code, out = cli.run(third, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert third.updates == []  # nothing differs and nothing is at version 2: no statement
    assert 'blanked 0' in out


@pytest.mark.parametrize(
    ('another_writer', 'counts'),
    [
        # The live pass puts a version 1 value on fire 1 again after the put-back.
        (lambda db: db.fires.__setitem__(1, ('99', 'fulltape', 1)), '1 fire(s) to put back, 0 fire(s)'),
        # The nightly pass is still running and writes a version 2 fire.
        (lambda db: db.fires.__setitem__(10, ('3', 'fulltape', 2)), '0 fire(s) to put back, 1 fire(s)'),
    ],
)
def test_a_restore_that_leaves_a_difference_exits_1_with_the_counts(
    cli, make_conn, another_writer, counts: str
) -> None:
    # Exit 0 means the table matches the file. The third cursor is the check
    # that reads every fire again after the blanking.
    s3 = backed_up(cli, make_conn)
    conn = make_conn(FakeDb(AFTER), before={'declare3': another_writer})

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1
    assert 'still differs from the file' in out and counts in out
    assert 're-run --apply' in out
    assert 'put back 3' in out  # what the run itself did is still reported


def test_a_restore_that_matches_the_file_reads_the_table_again_and_exits_0(cli, make_conn) -> None:
    s3 = backed_up(cli, make_conn)
    conn = make_conn(FakeDb(AFTER))

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert conn.declares == 3  # the first comparison, the ids to blank, the check
    assert 'still differs' not in out


def test_a_dry_run_reads_once(cli, make_conn) -> None:
    s3 = backed_up(cli, make_conn)
    conn = make_conn(FakeDb(AFTER))

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY)

    assert code == 0, out
    assert conn.declares == 1  # nothing was written, so nothing needs checking again


def test_a_fire_deleted_before_the_put_back_is_not_a_failure(cli, make_conn) -> None:
    # Fire 3 was in the file and differed at the first read; it is gone by the
    # time the UPDATE runs. The table has nothing there to put back, so it
    # matches the file as far as it can, and the id is counted as gone.
    s3 = backed_up(cli, make_conn)
    db = FakeDb(AFTER)
    conn = make_conn(db, before={'update1': lambda d: d.fires.pop(3)})

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert 'put back 2' in out
    assert '1 id(s) in the file are no longer in the table' in out
    assert 3 not in db.fires


@pytest.mark.parametrize('apply', [False, True])
def test_the_fires_restore_refuses_a_file_with_no_fires(cli, make_conn, apply: bool) -> None:
    # Restoring it would put nothing back and blank every version 2 fire.
    s3 = FakeS3()
    put_file(s3, FIRES_KEY, fires_table({}))
    db = FakeDb(AFTER)

    code, out = cli.run(make_conn(db), s3, 'restore-fires', '--key', FIRES_KEY, *(['--apply'] if apply else []))

    assert code == 1
    assert 'holds no fires' in out
    assert cli.connects == []  # the database was never opened
    assert db.fires == AFTER


@pytest.mark.parametrize('command', ['restore-fires', 'restore-ticker-stats'])
def test_a_failure_before_any_write_does_not_say_the_restore_stopped_part_way(
    cli, make_conn, command: str
) -> None:
    if command == 'restore-fires':
        s3, key, db = backed_up(cli, make_conn), FIRES_KEY, FakeDb(AFTER)
    else:
        s3, key = FakeS3(), STATS_KEY
        code, out = cli.run(make_conn(FakeDb(stats={'AAPL': stats_row('AAPL')})), s3, 'export-ticker-stats')
        assert code == 0, out
        db = FakeDb(stats={'AAPL': stats_row('AAPL', inversion_quintile=1)})
    conn = make_conn(db, fail_on={'declare': psycopg2.OperationalError('the link dropped')})

    code, out = cli.run(conn, s3, command, '--key', key, '--apply')

    assert code == 1
    assert f'FAILED {command}: OperationalError' in out
    assert 'stopped part way' not in out and 're-running' not in out
    assert conn.updates == []


def test_a_failed_first_blanking_batch_says_the_restore_stopped_part_way(cli, make_conn) -> None:
    # Nothing to put back: the blanking is the first write, and it counts as one.
    s3 = backed_up(cli, make_conn, {1: ('1', 'fulltape', 1)})
    db = FakeDb({1: ('1', 'fulltape', 1), 7: ('3', 'fulltape', 2)})
    conn = make_conn(db, fail_on={'blank1': psycopg2.OperationalError('the link dropped')})

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1
    assert put_backs(conn) == []
    assert 're-running --apply is safe' in out


def test_a_failed_ticker_update_says_the_restore_stopped_part_way(cli, make_conn) -> None:
    s3 = FakeS3()
    code, out = cli.run(make_conn(FakeDb(stats={'AAPL': stats_row('AAPL')})), s3, 'export-ticker-stats')
    assert code == 0, out
    db = FakeDb(stats={'AAPL': stats_row('AAPL', inversion_quintile=1)})
    conn = make_conn(db, fail_on={'stats_update': psycopg2.OperationalError('the link dropped')})

    code, out = cli.run(conn, s3, 'restore-ticker-stats', '--key', STATS_KEY, '--apply')

    assert code == 1
    assert 'FAILED restore-ticker-stats: OperationalError' in out
    assert 're-running --apply is safe' in out


def test_a_drop_at_commit_says_the_restore_stopped_part_way(cli, make_conn) -> None:
    # The batch was sent, and a drop at COMMIT does not say whether it landed.
    s3 = backed_up(cli, make_conn)
    drop = psycopg2.OperationalError('server closed the connection')
    conn = make_conn(FakeDb(AFTER), fail_on={'commit': drop}, closes_on='commit')

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1
    assert 'the restore stopped part way; re-running --apply is safe' in out


def test_the_restore_counts_ids_the_table_no_longer_has(cli, make_conn) -> None:
    s3 = backed_up(cli, make_conn)
    after = {k: v for k, v in AFTER.items() if k != 4}  # fire 4 was deleted
    db = FakeDb(after)

    code, out = cli.run(make_conn(db), s3, 'restore-fires', '--key', FIRES_KEY)
    assert code == 0, out
    assert '1 id(s) in the file are no longer in the table' in out
    assert 'would put back 2' in out

    code, out = cli.run(make_conn(db), s3, 'restore-fires', '--key', FIRES_KEY, '--apply')
    assert code == 0, out  # counted and printed, not an error
    assert '1 id(s) in the file are no longer in the table' in out
    assert 4 not in db.fires  # never recreated
    assert db.fires[1] == BEFORE[1] and db.fires[3] == BEFORE[3]


@pytest.mark.parametrize(
    ('a', 'b', 'same'),
    [
        ('12.3', '12.30', True),
        ('12.30', '12.3', True),
        ('10', '10.0000', True),
        ('-100', '-100', True),
        ('0', '-0', True),
        ('12.3400000000000001', '12.34', False),  # beyond a float's digits, still different
        ('12.3', '12.31', False),
        ('1', '10', False),
        ('NaN', 'NaN', True),
        ('NaN', 'nan', True),
        ('NaN', '0', False),
        ('0', 'NaN', False),
        ('Infinity', 'Infinity', True),
        ('Infinity', '-Infinity', False),
        (None, None, True),
        (None, '0', False),
        ('0', None, False),
    ],
)
def test_numbers_compare_as_numbers_not_text(a, b, same: bool) -> None:
    assert lob.same_number(a, b) is same


def test_a_value_equal_as_a_number_is_not_sent(cli, make_conn) -> None:
    rows = {**BEFORE, 7: ('NaN', 'fulltape', 1)}
    s3 = backed_up(cli, make_conn, rows)
    # Fire 1 holds 10.50 (the file says 10.5), fire 7 holds NaN as the file does.
    db = FakeDb({**rows, 1: ('10.50', 'fulltape', 1), 3: ('9.9', 'fulltape', 2)})
    conn = make_conn(db)

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert put_backs(conn) == [([3], ['7.25'], [None], [None])]
    assert db.fires[1] == ('10.50', 'fulltape', 1)  # left exactly as it was


def test_a_fire_that_holds_nothing_now_is_put_back_when_the_file_holds_a_value(cli, make_conn) -> None:
    # The scan reads every fire, not only the ones with a value: a row blanked
    # since the backup (by hand, or by a half-done undo) is a row to put back.
    s3 = backed_up(cli, make_conn)
    db = FakeDb({**BEFORE, 1: (None, None, None)})
    conn = make_conn(db)

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert put_backs(conn) == [([1], ['10.5'], ['fulltape'], [1])]
    assert db.fires == BEFORE


def test_a_changed_source_or_version_alone_is_sent(cli, make_conn) -> None:
    s3 = backed_up(cli, make_conn, {1: ('5', 'fulltape', 1), 2: ('6', 'bot_eod', 1)})
    db = FakeDb({1: ('5', 'bot_eod', 1), 2: ('6', 'bot_eod', 3)})
    conn = make_conn(db)

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert [p[0] for p in put_backs(conn)] == [[1, 2]]
    assert db.fires == {1: ('5', 'fulltape', 1), 2: ('6', 'bot_eod', 1)}


def test_the_restore_refuses_a_file_holding_the_new_version(cli, make_conn) -> None:
    s3 = FakeS3()
    put_file(s3, FIRES_KEY, fires_table({**BEFORE, 9: ('4', 'fulltape', 2)}))
    db = FakeDb(AFTER)

    code, out = cli.run(make_conn(db), s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1
    assert '1 row(s) in the file' in out and f'version {lob.NEW_RULE_VERSION} or above' in out
    assert cli.connects == []  # the database was never opened
    assert db.fires == AFTER


def test_the_restore_refuses_a_value_that_is_not_a_number(cli, make_conn) -> None:
    s3 = FakeS3()
    put_file(s3, FIRES_KEY, fires_table({1: ('abc', 'fulltape', 1)}))

    code, out = cli.run(make_conn(FakeDb(AFTER)), s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1 and 'is not a number' in out
    assert 'abc' not in out  # the cell stays out of the log
    assert cli.connects == []


def test_the_restore_refuses_a_file_that_holds_an_id_twice(cli, make_conn) -> None:
    s3 = FakeS3()
    table = pa.Table.from_arrays(
        [pa.array([1, 1], pa.int64()), pa.array(['1', '2']), pa.array(['fulltape'] * 2), pa.array([1, 1], pa.int16())],
        schema=lob.FIRES_SCHEMA,
    )
    put_file(s3, FIRES_KEY, table)

    code, out = cli.run(make_conn(FakeDb(AFTER)), s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1 and 'twice' in out
    assert cli.connects == []


def corrupt_body(s3: FakeS3, key: str) -> None:
    body = s3.objects[key]['Body']
    s3.objects[key]['Body'] = body[:-1] + bytes([body[-1] ^ 1])


def wrong_rows(s3: FakeS3, key: str) -> None:
    s3.objects[key]['Metadata']['rows'] = '99'


def stats_file(s3: FakeS3, key: str) -> None:
    put_file(s3, key, pa.Table.from_pylist([], schema=lob.STATS_SCHEMA))


def not_parquet(s3: FakeS3, key: str) -> None:
    body = b'this is not a parquet file'
    s3.objects[key] = {'Body': body, 'Metadata': {'rows': '1', 'sha256': hashlib.sha256(body).hexdigest()}}


def no_sha(s3: FakeS3, key: str) -> None:
    del s3.objects[key]['Metadata']['sha256']


@pytest.mark.parametrize(
    ('damage', 'message'),
    [
        (corrupt_body, 'does not match its sha256'),
        (no_sha, 'does not match its sha256'),
        (wrong_rows, 'does not hold the rows'),
        (stats_file, "schema is not the backup's"),
        (not_parquet, 'not a readable Parquet file'),
        (lambda s3, key: s3.objects.pop(key), 'no object in R2'),
    ],
)
def test_the_restore_checks_the_download_before_touching_the_database(
    cli, make_conn, damage, message: str
) -> None:
    s3 = backed_up(cli, make_conn)
    damage(s3, FIRES_KEY)
    db = FakeDb(AFTER)
    conn = make_conn(db)

    code, out = cli.run(conn, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1
    assert message in out
    assert cli.connects == []  # the database is opened only after the file checks out
    assert conn.statements == [] and db.fires == AFTER


# ── The ticker stats ─────────────────────────────────────────────────────────


def test_restore_ticker_stats(cli, make_conn) -> None:
    frozen = {'AAPL': stats_row('AAPL'), 'TSLA': stats_row('TSLA', inversion_quintile=None, inversion_blend=None, inversion_lcb_21d=None)}
    s3 = FakeS3()
    code, out = cli.run(make_conn(FakeDb(stats=frozen)), s3, 'export-ticker-stats')
    assert code == 0, out
    # Then the live refit rewrote both tickers and the same night added NVDA; GONE was removed.
    refit_time = datetime(2026, 12, 11, 23, 55, tzinfo=UTC)
    live = {
        'AAPL': stats_row('AAPL', inversion_quintile=2, inversion_blend='0.5', inversion_n_90d=7, updated_at=refit_time),
        'TSLA': stats_row('TSLA', inversion_quintile=5, inversion_lcb_21d='0.9', updated_at=refit_time),
        'NVDA': stats_row('NVDA', updated_at=refit_time),
    }
    gone = stats_row('GONE')
    file_with_gone = pq.read_table(io.BytesIO(s3.objects[STATS_KEY]['Body'])).to_pylist()
    file_with_gone.append(dict(zip(lob.STATS_COLUMNS, gone)))
    put_file(s3, STATS_KEY, pa.Table.from_pylist(file_with_gone, schema=lob.STATS_SCHEMA))
    db = FakeDb(stats=live)

    # A dry run writes nothing.
    conn = make_conn(db)
    code, out = cli.run(conn, s3, 'restore-ticker-stats', '--key', STATS_KEY)
    assert code == 0, out
    assert conn.updates == [] and db.stats == live
    assert '3 tickers in the file' in out and 'would put back 2' in out
    assert '1 ticker(s) in the file are no longer in the table' in out
    assert 'dry run' in out and '--apply' in out

    # --apply sends one UPDATE with the seven columns and updated_at from the file.
    conn = make_conn(db)
    code, out = cli.run(conn, s3, 'restore-ticker-stats', '--key', STATS_KEY, '--apply')
    assert code == 0, out
    assert conn.updates == [norm(lob.STATS_UPDATE_SQL)]
    text = conn.updates[0]
    for column in lob.STATS_RESTORED:
        assert f'{column} = u.{column}' in text or f'{column} = u.{column}::numeric' in text
    assert len(lob.STATS_RESTORED) == 7 and 'updated_at' in lob.STATS_RESTORED
    assert 'NOW()' not in text.upper()
    (params,) = conn.writes(lob.STATS_UPDATE_SQL)
    assert params[0] == ['AAPL', 'TSLA']
    assert params[-1] == [frozen['AAPL'][7], frozen['TSLA'][7]]  # the file's timestamps
    assert db.stats['AAPL'] == frozen['AAPL'] and db.stats['TSLA'] == frozen['TSLA']
    assert db.stats['NVDA'] == live['NVDA']  # not in the file, left alone
    assert 'GONE' not in db.stats

    # Run again: nothing differs, so nothing is sent.
    conn = make_conn(db)
    code, out = cli.run(conn, s3, 'restore-ticker-stats', '--key', STATS_KEY, '--apply')
    assert code == 0, out
    assert conn.updates == []


def test_ticker_stats_compare_numerics_as_numbers(cli, make_conn) -> None:
    s3 = FakeS3()
    cli.run(make_conn(FakeDb(stats={'AAPL': stats_row('AAPL', inversion_blend='0.1740')})), s3, 'export-ticker-stats')
    db = FakeDb(stats={'AAPL': stats_row('AAPL', inversion_blend='0.174')})  # the same number
    conn = make_conn(db)

    code, out = cli.run(conn, s3, 'restore-ticker-stats', '--key', STATS_KEY, '--apply')

    assert code == 0, out
    assert conn.updates == []
    assert 'would put back' not in out and 'put back 0' in out


def test_a_ticker_restore_that_leaves_a_difference_exits_1_with_the_count(cli, make_conn) -> None:
    frozen = {'AAPL': stats_row('AAPL'), 'TSLA': stats_row('TSLA')}
    s3 = FakeS3()
    code, out = cli.run(make_conn(FakeDb(stats=frozen)), s3, 'export-ticker-stats')
    assert code == 0, out
    live = {'AAPL': stats_row('AAPL', inversion_quintile=2), 'TSLA': stats_row('TSLA', inversion_quintile=5)}
    db = FakeDb(stats=live)
    # The live refit writes AAPL again after the put-back; the second cursor is
    # the check that reads the tickers once more.
    conn = make_conn(
        db, before={'declare2': lambda d: d.stats.__setitem__('AAPL', stats_row('AAPL', inversion_quintile=3))}
    )

    code, out = cli.run(conn, s3, 'restore-ticker-stats', '--key', STATS_KEY, '--apply')

    assert code == 1
    assert 'still differs from the file' in out and '1 ticker(s) to put back' in out
    assert 're-run --apply' in out
    assert 'put back 2' in out
    assert db.stats['TSLA'] == frozen['TSLA']


def test_a_ticker_restore_that_matches_the_file_reads_the_table_again_and_exits_0(cli, make_conn) -> None:
    frozen = {'AAPL': stats_row('AAPL')}
    s3 = FakeS3()
    cli.run(make_conn(FakeDb(stats=frozen)), s3, 'export-ticker-stats')
    conn = make_conn(FakeDb(stats={'AAPL': stats_row('AAPL', inversion_quintile=2)}))

    code, out = cli.run(conn, s3, 'restore-ticker-stats', '--key', STATS_KEY, '--apply')

    assert code == 0, out
    assert conn.declares == 2  # the comparison and the check
    assert 'still differs' not in out


@pytest.mark.parametrize('apply', [False, True])
def test_the_ticker_restore_refuses_a_file_with_no_tickers(cli, make_conn, apply: bool) -> None:
    s3 = FakeS3()
    stats_file(s3, STATS_KEY)
    db = FakeDb(stats={'AAPL': stats_row('AAPL')})

    code, out = cli.run(make_conn(db), s3, 'restore-ticker-stats', '--key', STATS_KEY, *(['--apply'] if apply else []))

    assert code == 1
    assert 'holds no tickers' in out
    assert cli.connects == []


def test_the_ticker_stats_restore_refuses_a_fires_file(cli, make_conn) -> None:
    s3 = backed_up(cli, make_conn)

    code, out = cli.run(make_conn(FakeDb(stats={'AAPL': stats_row('AAPL')})), s3, 'restore-ticker-stats', '--key', FIRES_KEY, '--apply')

    assert code == 1 and "schema is not the backup's" in out
    assert cli.connects == []


# ── The command line ─────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    'argv',
    [
        [],
        ['bogus'],
        ['restore-fires'],
        ['restore-fires', '--key', ''],
        ['restore-ticker-stats'],
        ['export-fires', '--apply'],
        ['restore-fires', '--key', 'k', '--dry-run'],
    ],
)
def test_bad_arguments_exit_2_before_touching_anything(cli, make_conn, argv: list[str]) -> None:
    with pytest.raises(SystemExit) as stop:
        cli.run(make_conn(FakeDb(BEFORE)), FakeS3(), *argv)

    assert stop.value.code == 2
    assert cli.connects == [] and cli.clients == []


def test_missing_env_exits_2_naming_only_the_variable(cli, make_conn, monkeypatch) -> None:
    monkeypatch.delenv('R2_BUCKET_FULLTAPE')

    code, out = cli.run(make_conn(FakeDb(BEFORE)), FakeS3(), 'export-fires')

    assert code == 2
    assert 'R2_BUCKET_FULLTAPE' in out
    assert DSN_SECRET not in out and R2_SECRET not in out
    assert cli.connects == [] and cli.clients == []


def test_a_bad_r2_endpoint_exits_2_without_showing_it(cli, make_conn) -> None:
    error = ValueError(f'Invalid endpoint: {ENV["R2_ENDPOINT_URL"]}')

    code, out = cli.run(make_conn(FakeDb(BEFORE)), error, 'export-fires')

    assert code == 2
    assert 'FAILED R2 client: ValueError' in out
    assert 'acct-marker' not in out
    assert cli.connects == []


def test_main_builds_its_clients_from_the_environment(cli, make_conn) -> None:
    cli.run(make_conn(FakeDb(BEFORE)), FakeS3(), 'export-fires', '--dry-run')

    (dsn,), connect_kwargs = cli.connects[0]
    assert dsn == ENV['DATABASE_URL']
    assert connect_kwargs['application_name'] == 'lottery-exit-backup'
    assert connect_kwargs['connect_timeout'] == 30
    client_args, client_kwargs = cli.clients[0]
    assert client_args == ('s3',)
    assert client_kwargs['endpoint_url'] == ENV['R2_ENDPOINT_URL']
    assert client_kwargs['aws_secret_access_key'] == R2_SECRET
    assert client_kwargs['region_name'] == 'auto'
    assert client_kwargs['verify'] is True
    assert client_kwargs['config'].signature_version == 's3v4'
    assert client_kwargs['config'].retries == {'mode': 'standard', 'max_attempts': 5}


def test_uploads_use_one_thread(cli, make_conn) -> None:
    # A client shared by upload threads once sent requests without TLS verification.
    s3 = FakeS3()
    cli.run(make_conn(FakeDb(BEFORE)), s3, 'export-fires')
    assert [c.use_threads for c in s3.transfer_configs] == [False]


def test_the_key_comes_from_todays_date_in_new_york(cli, make_conn, monkeypatch) -> None:
    monkeypatch.setattr(lob, '_today_et', lambda: date(2027, 1, 2))
    s3 = FakeS3()

    code, out = cli.run(make_conn(FakeDb(BEFORE)), s3, 'export-fires')

    assert code == 0, out
    assert list(s3.objects) == ['backups/lottery-flow-inversion/2027-01-02-v1.parquet']


@pytest.mark.parametrize(
    'where',
    ['connect', 'statement', 'r2_head', 'r2_get', 'restore_statement'],
)
def test_errors_never_print_the_connection_string(cli, make_conn, where: str) -> None:
    dsn = ENV['DATABASE_URL']
    endpoint = ENV['R2_ENDPOINT_URL']
    s3 = FakeS3()
    argv: tuple[str, ...] = ('export-fires',)
    if where == 'connect':
        conn: FakeConnection | Exception = psycopg2.ProgrammingError(f'could not connect to {dsn}')
    elif where == 'statement':
        conn = make_conn(FakeDb(BEFORE), fail_on={'count': psycopg2.OperationalError(f'server at {dsn} closed')})
    elif where == 'r2_head':
        conn = make_conn(FakeDb(BEFORE))
        s3.head_error = ClientError({'Error': {'Code': 'AccessDenied', 'Message': f'denied for {endpoint}'}}, 'HeadObject')
    elif where == 'r2_get':
        s3 = backed_up(cli, make_conn)
        conn = make_conn(FakeDb(AFTER))

        def get(Bucket, Key):
            raise ClientError({'Error': {'Code': 'AccessDenied', 'Message': f'denied for {endpoint}'}}, 'GetObject')

        s3.get_object = get
        argv = ('restore-fires', '--key', FIRES_KEY)
    else:
        s3 = backed_up(cli, make_conn)
        conn = make_conn(FakeDb(AFTER), fail_on={'update1': psycopg2.OperationalError(f'lost {dsn}')})
        argv = ('restore-fires', '--key', FIRES_KEY, '--apply')

    code, out = cli.run(conn, s3, *argv)

    assert code == 1
    assert 'FAILED' in out
    for secret in (DSN_SECRET, 'ep-marker', 'acct-marker', R2_SECRET, 'ACCESS-KEY-MARKER'):
        assert secret not in out


def test_a_restore_cannot_open_the_database(cli, make_conn) -> None:
    s3 = backed_up(cli, make_conn)
    down = psycopg2.ProgrammingError(f'could not connect to {ENV["DATABASE_URL"]}')

    code, out = cli.run(down, s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 1
    assert 'FAILED database connection: ProgrammingError' in out
    assert DSN_SECRET not in out


def test_a_long_restore_says_where_it_is(cli, make_conn, monkeypatch) -> None:
    monkeypatch.setattr(lob, 'WRITE_BATCH', 1)
    monkeypatch.setattr(lob, 'PROGRESS_EVERY', 2)
    s3 = backed_up(cli, make_conn)

    code, out = cli.run(make_conn(FakeDb(AFTER)), s3, 'restore-fires', '--key', FIRES_KEY, '--apply')

    assert code == 0, out
    assert 'put back 2 of 3 fire(s)' in out  # after batch 2; batch 3 is not a multiple of 2


# The ticker file is checked as the fires file is, before the database is opened.


def test_the_ticker_restore_refuses_a_value_that_is_not_a_number(cli, make_conn) -> None:
    s3 = FakeS3()
    bad = dict(zip(lob.STATS_COLUMNS, stats_row('AAPL', inversion_blend='abc')))
    put_file(s3, STATS_KEY, pa.Table.from_pylist([bad], schema=lob.STATS_SCHEMA))

    code, out = cli.run(make_conn(FakeDb(stats={'AAPL': stats_row('AAPL')})), s3, 'restore-ticker-stats', '--key', STATS_KEY, '--apply')

    assert code == 1 and 'is not a number' in out and 'abc' not in out
    assert cli.connects == []


def test_the_ticker_restore_refuses_a_file_that_holds_a_ticker_twice(cli, make_conn) -> None:
    s3 = FakeS3()
    row = dict(zip(lob.STATS_COLUMNS, stats_row('AAPL')))
    put_file(s3, STATS_KEY, pa.Table.from_pylist([row, row], schema=lob.STATS_SCHEMA))

    code, out = cli.run(make_conn(FakeDb(stats={'AAPL': stats_row('AAPL')})), s3, 'restore-ticker-stats', '--key', STATS_KEY, '--apply')

    assert code == 1 and 'twice' in out
    assert cli.connects == []


def test_a_rejected_ticker_update_exits_1_and_changes_nothing(cli, make_conn) -> None:
    s3 = FakeS3()
    cli.run(make_conn(FakeDb(stats={'AAPL': stats_row('AAPL')})), s3, 'export-ticker-stats')
    live = {'AAPL': stats_row('AAPL', inversion_quintile=1)}
    db = FakeDb(stats=live)
    reject = psycopg2.errors.NumericValueOutOfRange(f'out of range {CELL_MARKER}')
    conn = make_conn(db, fail_on={'stats_update': reject})

    code, out = cli.run(conn, s3, 'restore-ticker-stats', '--key', STATS_KEY, '--apply')

    assert code == 1
    assert 'NumericValueOutOfRange' in out and CELL_MARKER not in out
    assert 're-running --apply is safe' in out
    assert db.stats == live
