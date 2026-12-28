"""Tests for the volume-gate study's entry script (scripts/lottery_cumvol_gate_study.py).

R2, Neon and the real tapes are never reached. A mock reader replaces `TapeReader.from_env`, the
env-file helpers of ml/src's anchor_backfill_extract are replaced at that module's boundary, and
every tape, reference file and report folder lives under tmp_path. Every tape and reference is
made up. Run:

    ml/.venv/Scripts/python -m pytest scripts/test_lottery_cumvol_gate_study.py -q
"""

from __future__ import annotations

import functools
import gzip
import itertools
import json
import re
import shutil
import subprocess
import sys
from collections import Counter
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from zoneinfo import ZoneInfo

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import _cumvol_engine as engine  # noqa: E402
import ledger_fakes  # noqa: E402
import lottery_cumvol_gate_study as study  # noqa: E402
import research_ledger.ledger  # noqa: E402
from _cumvol_stats import BOOTSTRAP_SEED  # noqa: E402
from _tape_reader import TapeReader, TapeReadError  # noqa: E402
from research_ledger import registry  # noqa: E402
from research_ledger.store import LedgerError  # noqa: E402

SLUG = 'lottery-cumvol-gate'
ET = ZoneInfo('America/New_York')
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
DAY = '2026-12-01'  # a Tuesday
DAY2 = '2026-12-02'
WS_CHECK = {'ms_mode': 'truncate', 'ids_match': True}
CHAIN_A = 'SPY261201C00600000'  # the contract that fires under day-sum only

# ── The research ledger ─────────────────────────────────────────────────────
#
# Every run of `main` after the arguments parse is one run of the ledger. Each test that calls
# `main` goes through `_recorded`, so it also checks that the run was recorded and how it ended.


@pytest.fixture(autouse=True)
def _no_provenance(monkeypatch):
    """Each run records where it ran from: two git calls at its start, and at its finish the git
    blob hash of every repo module loaded in the process. Together they cost 0.2 to 0.5 s a run
    here (more in a full suite, which loads more modules), and this file ends about fifty runs.
    Nothing below reads those fields, so both are skipped.

    These are private names of the ledger, patched on purpose: a rename there fails this fixture
    at once (`setattr` raises on a missing name), and ml/tests/test_research_ledger_cli.py patches
    `_git` the same way. Leave them patched."""
    monkeypatch.setattr(research_ledger.ledger, '_repo_modules', dict)
    monkeypatch.setattr(research_ledger.ledger, '_git', lambda *args: None)


def _runs(ledger_store) -> list[tuple[dict, dict | None]]:
    return ledger_fakes.runs(ledger_store.client, SLUG)


def _run_ids(ledger_store) -> set[str]:
    return {start['run_id'] for start, _ in _runs(ledger_store)}


def _recorded(ledger_store, argv: list[str]) -> int:
    """`study.main(argv)`, after which this test's ledger holds exactly one new run of the
    study. It finished `ok` for exit code 0; for any other code it finished `error`, naming
    that code."""
    before = _run_ids(ledger_store)
    code = study.main(argv)
    new = [finish for start, finish in _runs(ledger_store) if start['run_id'] not in before]
    assert len(new) == 1, f'{len(new)} new runs of {SLUG}, not one'
    [finish] = new
    assert finish is not None, 'the run has a start record and no finish'
    if code == 0:
        assert finish['status'] == 'ok'
        assert finish['error'] is None
    else:
        assert finish['status'] == 'error'
        assert finish['error'] == {'type': 'ExitCode', 'message': str(code)}
    return code


def _last_run(ledger_store) -> tuple[dict, dict]:
    start, finish = _runs(ledger_store)[-1]
    assert finish is not None
    return start, finish


# ── A made-up Full Tape day ─────────────────────────────────────────────────

_COLUMNS = (
    ('id', pa.string()),
    ('underlying_symbol', pa.string()),
    ('option_chain_id', pa.string()),
    ('option_type', pa.string()),
    ('strike', pa.float64()),
    ('expiry', pa.date32()),
    ('executed_at', pa.timestamp('us', tz='UTC')),
    ('price', pa.float64()),
    ('size', pa.int32()),
    ('underlying_price', pa.float64()),
    ('tags', pa.string()),
    ('implied_volatility', pa.float64()),
    ('delta', pa.float64()),
    ('open_interest', pa.int32()),
    ('volume', pa.int32()),
    ('nbbo_ask', pa.float64()),
    ('canceled', pa.bool_()),
)

# What `_tape_rows` holds, counted by hand. Chain A has 7 prints, chain B 150 and chain C 143.
# Chain B also carries one canceled print (dropped uncounted), one of size 0, two repeats of an
# id and three prints of the evening before.
ROWS_KEPT = 300
ROWS_READ = 307
NULL_VOLUME = 7  # chain A's prints carry no UW volume
BAD_SIZE_ROWS = 1
DUP_ID_ROWS = 2
OFF_DATE_ROWS = 3


def _occ(root: str, expiry: date, cp: str, strike: float) -> str:
    """A made-up OCC contract id: root, YYMMDD, C or P, strike x 1000 in 8 digits."""
    return f'{root}{expiry:%y%m%d}{cp}{round(strike * 1000):08d}'


def _et(day: date, hour: int, minute: int = 0, second: int = 0) -> datetime:
    return datetime(day.year, day.month, day.day, hour, minute, second, tzinfo=ET)


def _tape_rows(day: str) -> list[dict]:
    """About 300 prints over three 0 DTE chains. Chain A is the morning example: 300 contracts
    at 09:00 ET, then six 10-lot ask prints from 11:00 ET. The cron's 7-minute slice holds 50
    contracts at the fifth burst print, too few for the cumulative gate on its own sizes
    (window7), and the day's 350 clear it (day-sum). A has no UW volume, so uw-volume sees 0.
    A's open interest is 1,000. Chains B and C trade small sizes against a huge open interest,
    so they never fire."""
    d = date.fromisoformat(day)
    ids = (f'00000000-0000-4000-8000-{n:012d}' for n in itertools.count(1))

    def row(root, cp, strike, when, price, size, *, oi, volume, tags='{ask_side,bullish}', canceled=False):
        return {
            'id': next(ids),
            'underlying_symbol': root,
            'option_chain_id': _occ(root, d, cp, strike),
            'option_type': 'call' if cp == 'C' else 'put',
            'strike': strike,
            'expiry': d,
            'executed_at': when,
            'price': price,
            'size': size,
            'underlying_price': 601.25,
            'tags': tags,
            'implied_volatility': 0.4,
            'delta': 0.3,
            'open_interest': oi,
            'volume': volume,
            'nbbo_ask': round(price + 0.1, 2),
            'canceled': canceled,
        }

    rows = [row('SPY', 'C', 600.0, _et(d, 9), 2.0, 300, oi=1000, volume=None)]
    for k, price in enumerate([1.0, 1.1, 1.2, 1.3, 1.4, 1.5]):
        when = _et(d, 11) + timedelta(seconds=30 * k)
        rows.append(row('SPY', 'C', 600.0, when, price, 10, oi=1000, volume=None))
    chain_b = [
        row('QQQ', 'C', 500.0, _et(d, 10) + timedelta(seconds=30 * k), 1.0, 1, oi=1_000_000, volume=k + 1,
            tags='{bid_side,bearish}')
        for k in range(150)
    ]
    chain_c = [
        row('SPY', 'P', 590.0, _et(d, 10) + timedelta(seconds=30 * k), 1.0, 1, oi=1_000_000, volume=k + 1,
            tags='{mid_side}')
        for k in range(143)
    ]
    late = _et(d, 12)
    extras = [
        row('QQQ', 'C', 500.0, late, 1.0, 1, oi=1_000_000, volume=1, canceled=True),
        row('QQQ', 'C', 500.0, late, 1.0, 0, oi=1_000_000, volume=1),
        *({**chain_b[k], 'executed_at': late + timedelta(seconds=k)} for k in range(DUP_ID_ROWS)),
        *(
            row('QQQ', 'C', 500.0, _et(d - timedelta(days=1), 20) + timedelta(minutes=k), 1.0, 1,
                oi=1_000_000, volume=1)
            for k in range(OFF_DATE_ROWS)
        ),
    ]
    rows += chain_b + chain_c + extras
    assert len(rows) == ROWS_READ
    return rows


def write_tape_rows(folder: Path, day: str, rows: list[dict]) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    table = pa.table({name: [r[name] for r in rows] for name, _ in _COLUMNS}, schema=pa.schema(list(_COLUMNS)))
    path = folder / f'{day}-fulltape.parquet'
    pq.write_table(table, path)
    return path


def write_tape(folder: Path, day: str) -> Path:
    return write_tape_rows(folder, day, _tape_rows(day))


def _copy_into(template: Path, folder: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    return Path(shutil.copyfile(template, folder / template.name))


# ── The pure helpers ────────────────────────────────────────────────────────


def test_the_constants_are_the_briefs(tmp_path):
    assert study.STUDY == SLUG
    assert study.STUDY_WINDOW == ('2026-09-08', '2026-12-24')
    assert study.FIDELITY_WINDOW == ('2026-12-01', '2026-12-24')
    assert study.PORT_PARITY_DAYS == ('2026-10-26', '2026-10-27', '2026-10-28')
    assert study.DEFAULT_OUT_DIR == study.REPO_ROOT / 'docs' / 'tmp' / 'lottery-cumvol-gate'
    assert study.DEFAULT_TAPES_DIR == study.REPO_ROOT / 'docs' / 'tmp' / 'lottery-tapes'
    assert study.REPLAY_CODE == (
        'scripts/_cumvol_engine.py',
        'scripts/_cumvol_pricing.py',
        'scripts/lottery_detector_py.py',
        'uw-stream/src/market_calendar.py',
    )
    assert study.day_path(tmp_path, DAY) == tmp_path / 'days' / f'{DAY}.parquet'
    assert study.meta_path(tmp_path, DAY) == tmp_path / 'days' / f'{DAY}.meta.json'
    assert study.no_tape_path(tmp_path, DAY) == tmp_path / 'days' / f'{DAY}.no-tape.json'


def test_the_study_is_registered_under_its_slug_and_entry_file():
    assert registry.STUDIES[SLUG] == registry.Study(
        slug=SLUG,
        entry_files=('scripts/lottery_cumvol_gate_study.py',),
        modules=(),
        make_targets=(),
    )


def test_every_replay_code_file_exists():
    for relative in study.REPLAY_CODE:
        assert (study.REPO_ROOT / relative).is_file(), relative


def test_replay_stamp_changes_with_engine_bytes_and_ws_settings(monkeypatch, tmp_path):
    names = ('a.py', 'b.py', 'c.py', 'd.py')
    for name in names:
        (tmp_path / name).write_bytes(f'# {name}\n'.encode())
    monkeypatch.setattr(study, 'REPLAY_CODE', tuple(str(tmp_path / name) for name in names))
    base = study.replay_stamp(WS_CHECK)

    assert len(base) == 64
    assert set(base) <= set('0123456789abcdef')
    assert study.replay_stamp(dict(WS_CHECK)) == base
    # Each of the four files counts.
    for name in names:
        path = tmp_path / name
        original = path.read_bytes()
        path.write_bytes(original + b'#\n')
        assert study.replay_stamp(WS_CHECK) != base, name
        path.write_bytes(original)
    assert study.replay_stamp(WS_CHECK) == base
    # Both ws-check settings count; nothing else the mapping holds does.
    assert study.replay_stamp({'ms_mode': 'round', 'ids_match': True}) != base
    assert study.replay_stamp({'ms_mode': 'truncate', 'ids_match': False}) != base
    assert study.replay_stamp({**WS_CHECK, 'run_id': 'x', 'ms_trunc_share': 0.5}) == base
    # The order of the files counts, and so does where one file ends and the next begins.
    first, second = tmp_path / 'a.py', tmp_path / 'b.py'
    one, two = first.read_bytes(), second.read_bytes()
    first.write_bytes(two)
    second.write_bytes(one)
    assert study.replay_stamp(WS_CHECK) != base
    first.write_bytes(one + b'#')  # the same bytes in the same order, cut one byte later
    second.write_bytes(two)
    cut_after = study.replay_stamp(WS_CHECK)
    first.write_bytes(one)
    second.write_bytes(b'#' + two)
    assert study.replay_stamp(WS_CHECK) != cut_after


_SAMPLE = {'str': 'x', 'float64': 1.0, 'int64': 1, 'Int64': 1, 'boolean': True, 'bool': True}


def _day_files(out_dir: Path, day: str, *, stamp: str | None = 's1', fires: int = 1, parquet: bool = True):
    """What a replayed day leaves: a Parquet of `fires` rows and, last, its meta."""
    study.day_path(out_dir, day).parent.mkdir(parents=True, exist_ok=True)
    if parquet:
        rows = [
            {**{col: _SAMPLE[kind] for col, kind in engine.FRAME_DTYPES.items()}, 'date': day, 'trigger_ms': k}
            for k in range(fires)
        ]
        pd.DataFrame(rows).astype(engine.FRAME_DTYPES).to_parquet(study.day_path(out_dir, day), index=False)
    meta = {'date': day} if stamp is None else {'date': day, 'stamp': stamp}
    study.meta_path(out_dir, day).write_text(json.dumps(meta), encoding='utf-8')


def test_read_days_returns_the_fires_the_metas_and_the_days_it_lacks(tmp_path):
    _day_files(tmp_path, '2026-12-01', fires=2)
    study.no_tape_path(tmp_path, '2026-12-02').write_text('{}', encoding='utf-8')
    _day_files(tmp_path, '2026-12-03', parquet=False)  # a meta whose Parquet is gone
    _day_files(tmp_path, '2026-12-04', parquet=True)
    study.meta_path(tmp_path, '2026-12-04').unlink()  # a crash between the Parquet and its meta
    _day_files(tmp_path, '2026-12-05')  # a Saturday: not a trading day, so never read
    _day_files(tmp_path, '2026-12-07', stamp='s1')

    fires, metas, not_replayed, no_tape = study.read_days(tmp_path, ('2026-12-01', '2026-12-07'))

    assert list(fires.columns) == list(engine.FRAME_DTYPES)
    assert fires['date'].tolist() == ['2026-12-01', '2026-12-01', '2026-12-07']
    assert [meta['date'] for meta in metas] == ['2026-12-01', '2026-12-07']
    assert not_replayed == ['2026-12-03', '2026-12-04']
    assert no_tape == ['2026-12-02']


def test_read_days_of_an_empty_folder_lists_every_trading_day_as_not_replayed(tmp_path):
    fires, metas, not_replayed, no_tape = study.read_days(tmp_path, ('2026-12-03', '2026-12-08'))

    assert fires.empty
    assert {col: str(dtype) for col, dtype in fires.dtypes.items()} == {
        col: str(pd.Series(dtype=kind).dtype) for col, kind in engine.FRAME_DTYPES.items()
    }
    assert metas == []
    assert not_replayed == ['2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08']
    assert no_tape == []


def test_read_days_counts_a_meta_it_cannot_read_as_not_replayed(tmp_path):
    _day_files(tmp_path, '2026-12-01')
    study.meta_path(tmp_path, '2026-12-01').write_text('{not json', encoding='utf-8')
    _day_files(tmp_path, '2026-12-02')
    study.meta_path(tmp_path, '2026-12-02').write_text('[1]', encoding='utf-8')

    fires, metas, not_replayed, _ = study.read_days(tmp_path, ('2026-12-01', '2026-12-02'))

    assert fires.empty
    assert metas == []
    assert not_replayed == ['2026-12-01', '2026-12-02']


def test_read_days_refuses_mixed_stamps(tmp_path):
    _day_files(tmp_path, '2026-12-01', stamp='s1')
    _day_files(tmp_path, '2026-12-02', stamp='s2')

    with pytest.raises(study.MixedStamps) as caught:
        study.read_days(tmp_path, ('2026-12-01', '2026-12-02'))

    assert '2026-12-01' in str(caught.value)
    assert '2026-12-02' in str(caught.value)


def test_read_days_counts_a_meta_with_no_stamp_as_another_stamp(tmp_path):
    _day_files(tmp_path, '2026-12-01', stamp='s1')
    _day_files(tmp_path, '2026-12-02', stamp=None)

    with pytest.raises(study.MixedStamps):
        study.read_days(tmp_path, ('2026-12-01', '2026-12-02'))


def test_read_days_ignores_the_stamp_of_a_day_outside_its_window(tmp_path):
    _day_files(tmp_path, '2026-12-01', stamp='s1')
    _day_files(tmp_path, '2026-12-02', stamp='s2')

    fires, metas, _, _ = study.read_days(tmp_path, ('2026-12-02', '2026-12-02'))

    assert [meta['stamp'] for meta in metas] == ['s2']
    assert len(fires) == 1


# ── The command line ────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    'argv',
    [
        pytest.param([], id='no subcommand'),
        pytest.param(['frobnicate'], id='an unknown subcommand'),
        pytest.param(['replay', '--from', '2026-09-07', '--to', '2026-09-10'], id='from before the window'),
        pytest.param(['replay', '--from', '2026-12-01', '--to', '2026-12-25'], id='to after the window'),
        pytest.param(['replay', '--from', '2026-12-05', '--to', '2026-12-01'], id='from after to'),
        pytest.param(['replay', '--from', '2026-12-1', '--to', '2026-12-02'], id='not a date'),
        pytest.param(['replay', '--from', '20261201', '--to', '2026-12-02'], id='a compact date'),
        pytest.param(['replay', '--dates', '2026-12-01', '2026-09-07'], id='a listed date before the window'),
        pytest.param(['replay', '--dates', '2026-12-01', '2026-12-25'], id='a listed date after the window'),
        pytest.param(
            ['replay', '--dates', '2026-12-01', '--from', '2026-12-01', '--to', '2026-12-02'],
            id='dates and a range',
        ),
        pytest.param(['replay', '--from', '2026-12-01'], id='a from with no to'),
        pytest.param(['replay'], id='no dates'),
        pytest.param(['fidelity'], id='fidelity with no window'),
        pytest.param(['fidelity', '--from', '2026-12-01'], id='fidelity with a from and no to'),
        pytest.param(['fidelity', '--from', '2026-12-05', '--to', '2026-12-01'], id='fidelity from after to'),
        pytest.param(['fidelity', '--from', '2026-12-01', '--to', '2026-12-25'], id='fidelity to after the window'),
        pytest.param(['fidelity', '--dates', '2026-12-01'], id='fidelity takes no --dates'),
        pytest.param(['ws-check', '--from', '2026-12-01'], id='ws-check takes no dates'),
    ],
)
def test_dates_outside_the_study_window_are_a_usage_error_with_no_run(argv, ledger_store, capsys):
    with pytest.raises(SystemExit) as stop:
        study.main(argv)

    assert stop.value.code == 2
    assert capsys.readouterr().err  # the parser says why
    # A usage error exits before the run block opens, so it writes no record.
    assert _runs(ledger_store) == []


@pytest.mark.parametrize('text', ['2026-12-1', '20261201', '2026-W49-2', '2026-12-01T00:00', ' 2026-12-01'])
def test_a_date_not_written_yyyy_mm_dd_is_called_that_and_not_a_window_error(text, ledger_store, capsys):
    # `20261201` and `2026-W49-2` are dates to Python but not the study's spelling of one.
    with pytest.raises(SystemExit) as stop:
        study.main(['replay', '--from', text, '--to', '2026-12-02'])

    assert stop.value.code == 2
    err = capsys.readouterr().err
    assert 'not a date (YYYY-MM-DD)' in err
    assert 'outside the study window' not in err


def test_the_help_says_what_the_study_is_in_one_whole_sentence(capsys, ledger_store):
    first = (study.__doc__ or '').split('\n')[0]
    assert first.endswith('.')

    with pytest.raises(SystemExit) as stop:
        study.main(['--help'])

    assert stop.value.code == 0
    assert ' '.join(first.split()) in ' '.join(capsys.readouterr().out.split())
    assert _runs(ledger_store) == []


@pytest.mark.parametrize(
    ('args', 'window'),
    [
        pytest.param(SimpleNamespace(command='port-parity'), ('2026-10-26', '2026-10-28'), id='port-parity'),
        pytest.param(SimpleNamespace(command='ws-check'), (None, None), id='ws-check'),
        pytest.param(
            SimpleNamespace(command='replay', dates=None, from_date='2026-12-01', to_date='2026-12-03'),
            ('2026-12-01', '2026-12-03'),
            id='a range',
        ),
        pytest.param(
            SimpleNamespace(command='replay', dates=['2026-12-02', '2026-12-04'], from_date=None, to_date=None),
            ('2026-12-02', '2026-12-04'),
            id='dates',
        ),
        pytest.param(
            SimpleNamespace(command='report', from_date='2026-12-01', to_date='2026-12-24'),
            ('2026-12-01', '2026-12-24'),
            id='report',
        ),
        pytest.param(
            SimpleNamespace(command='fidelity', from_date='2026-12-01', to_date='2026-12-24'),
            ('2026-12-01', '2026-12-24'),
            id='fidelity',
        ),
    ],
)
def test_each_command_declares_its_own_window(args, window):
    assert study._declared_window(args) == window


@pytest.mark.parametrize(
    ('command', 'seed'),
    [('report', BOOTSTRAP_SEED), ('replay', None), ('port-parity', None), ('ws-check', None), ('fidelity', None)],
)
def test_only_the_report_is_seeded(command, seed):
    assert study._seed(SimpleNamespace(command=command)) == seed


# ── replay ──────────────────────────────────────────────────────────────────


@pytest.fixture(scope='module')
def tape_template(tmp_path_factory):
    """Each made-up tape day, written once for the module: `tape_template(day)` is the path of a
    file to copy, never to open for writing (a test that damages a tape damages its own copy)."""
    folder = tmp_path_factory.mktemp('tape-templates')
    written: dict[str, Path] = {}

    def template(day: str) -> Path:
        if day not in written:
            written[day] = write_tape(folder, day)
        return written[day]

    return template


GIT_SHA = 'f' * 40


@pytest.fixture
def replaying(monkeypatch, tmp_path, ledger_store, tape_template):
    """Everything `main([..., 'replay', ...])` reaches outside this file, replaced: the env file
    (never read), the R2 listing, the downloads and the `git` call that stamps a day's meta (a
    process spawn per replay run; the two tests of `_git_sha` below run it for real). The days
    `add_day` writes are the landed days unless a test sets `plumbing.landed`. `run()` checks
    that each call was recorded."""
    helpers = study._load_helpers()
    monkeypatch.setattr(study, '_git_sha', lambda: GIT_SHA)
    env_file = tmp_path / 'env.local'
    files: dict[date, Path] = {}
    reader = mock.create_autospec(TapeReader, instance=True)
    plumbing = SimpleNamespace(
        ledger_store=ledger_store,
        reader=reader,
        files=files,
        failures={},
        landed=None,
        out_dir=tmp_path / 'out',
        env_file=env_file,
        from_env=mock.Mock(return_value=reader),
        resolve=mock.Mock(return_value=env_file),
        load_env=mock.Mock(),
    )

    def fetch_day(day, deadline=None):
        if day in plumbing.failures:
            raise plumbing.failures[day]
        return files.get(day)

    reader.landed_days.side_effect = lambda: set(files if plumbing.landed is None else plumbing.landed)
    reader.fetch_day.side_effect = fetch_day
    monkeypatch.setattr(study.TapeReader, 'from_env', plumbing.from_env)
    monkeypatch.setattr(helpers, 'resolve_env_file', plumbing.resolve)
    monkeypatch.setattr(helpers, 'load_env_local', plumbing.load_env)

    def add_day(day: str) -> Path:
        files[date.fromisoformat(day)] = _copy_into(tape_template(day), tmp_path / 'tapes')
        return files[date.fromisoformat(day)]

    def write_ws_check(**fields) -> None:
        plumbing.out_dir.mkdir(parents=True, exist_ok=True)
        (plumbing.out_dir / 'ws_check.json').write_text(json.dumps({**WS_CHECK, **fields}), encoding='utf-8')

    plumbing.add_day = add_day
    plumbing.write_ws_check = write_ws_check
    plumbing.run = lambda *args, shared=(): _recorded(
        ledger_store, ['--out-dir', str(plumbing.out_dir), *shared, 'replay', *args]
    )
    plumbing.fetched = lambda: [call.args[0] for call in reader.fetch_day.call_args_list]
    plumbing.released = lambda: [call.args[0] for call in reader.release.call_args_list]
    write_ws_check()
    return plumbing


def _meta(out_dir: Path, day: str) -> dict:
    return json.loads(study.meta_path(out_dir, day).read_text(encoding='utf-8'))


NINE_VARIANTS = [
    ('gate=window7:entry=known_at', {'version': 'window7', 'entry': 'known_at', 'known_at': 'scanEnd + 5 s'}),
    ('gate=window7:entry=detector', {'version': 'window7', 'entry': 'detector', 'known_at': None}),
    ('gate=uw-volume:entry=known_at', {'version': 'uw-volume', 'entry': 'known_at', 'known_at': 'scanEnd + 5 s'}),
    ('gate=uw-volume:entry=detector', {'version': 'uw-volume', 'entry': 'detector', 'known_at': None}),
    ('gate=day-sum:entry=known_at', {'version': 'day-sum', 'entry': 'known_at', 'known_at': 'scanEnd + 5 s'}),
    ('gate=day-sum:entry=detector', {'version': 'day-sum', 'entry': 'detector', 'known_at': None}),
    ('gate=streaming:entry=known_at', {'version': 'streaming', 'entry': 'known_at', 'known_at': 'trigger + 5 s'}),
    (
        'gate=streaming:entry=cron',
        {'version': 'streaming', 'entry': 'cron', 'known_at': 'first scanEnd ≥ trigger, + 5 s'},
    ),
    ('gate=streaming:entry=detector', {'version': 'streaming', 'entry': 'detector', 'known_at': None}),
]


def test_replay_records_one_run_with_the_nine_variants_and_the_window(replaying):
    replaying.add_day(DAY)

    assert replaying.run('--from', DAY, '--to', DAY) == 0

    start, finish = _last_run(replaying.ledger_store)
    assert finish['observed_window'] == {'start': DAY, 'end': DAY}
    assert start['declared_window'] == {'start': DAY, 'end': DAY}
    assert start['seeds'] is None
    assert start['params'] == {
        'out_dir': str(replaying.out_dir),
        'env_file': None,
        'command': 'replay',
        'from_date': DAY,
        'to_date': DAY,
        'dates': None,
    }
    assert [(item['name'], item['params']) for item in finish['variants']] == NINE_VARIANTS
    assert set(finish['metrics']) == {
        'days_replayed', 'fires_window7', 'fires_uw-volume', 'fires_day-sum', 'fires_streaming',
    }
    assert finish['metrics']['days_replayed'] == 1
    assert finish['attachments'] == []  # the per-day files are not attached
    replaying.from_env.assert_called_once_with(replaying.out_dir / 'tape-cache')
    replaying.reader.close.assert_called_once_with()
    assert replaying.fetched() == [date(2026, 12, 1)]
    assert replaying.released() == [date(2026, 12, 1)]

    frame = pd.read_parquet(study.day_path(replaying.out_dir, DAY))
    assert list(frame.columns) == list(engine.FRAME_DTYPES)
    by_version = {version: frame[frame['version'] == version] for version in engine.ALL_VERSIONS}
    assert by_version['window7'].empty
    assert by_version['uw-volume'].empty
    # The metrics are the fire counts of what was replayed, version by version (day-sum holds the one fire).
    assert finish['metrics'] == {
        'days_replayed': 1, **{f'fires_{version}': len(rows) for version, rows in by_version.items()}
    }
    assert finish['metrics']['fires_day-sum'] == 1
    [fire] = by_version['day-sum'].to_dict('records')
    assert fire['option_chain_id'] == CHAIN_A
    assert fire['date'] == DAY
    assert fire['is_first']
    assert fire['known_at_status'] == 'priced'
    # The cron run that stored it stood at 11:02 plus the 16 s Vercel offset (port-parity's is 17 s).
    assert fire['scan_end_ms'] == _ms(_et(date(2026, 12, 1), 11, 2, 16))
    assert _meta(replaying.out_dir, DAY)['stamp'] == study.replay_stamp(WS_CHECK)


def test_replay_writes_the_days_counters_and_settings_to_its_meta(replaying, capsys):
    replaying.add_day(DAY)

    assert replaying.run('--from', DAY, '--to', DAY) == 0

    start, _ = _last_run(replaying.ledger_store)
    meta = _meta(replaying.out_dir, DAY)
    assert set(meta) == {
        'date', 'stamp', 'git_sha', 'run_id', 'scan_offset_ms', 'ms_mode', 'ids_match', 'rows_read',
        'rows_kept', 'null_volume', 'off_date_rows', 'bad_size_rows', 'dup_id_rows', 'fires_by_version', 'secs',
    }
    assert meta['date'] == DAY
    assert meta['run_id'] == start['run_id']
    assert meta['scan_offset_ms'] == 16_000
    assert (meta['ms_mode'], meta['ids_match']) == ('truncate', True)
    assert meta['rows_read'] == ROWS_READ
    assert meta['rows_kept'] == ROWS_KEPT
    assert meta['null_volume'] == NULL_VOLUME
    assert meta['bad_size_rows'] == BAD_SIZE_ROWS
    assert meta['dup_id_rows'] == DUP_ID_ROWS
    assert meta['off_date_rows'] == OFF_DATE_ROWS
    frame = pd.read_parquet(study.day_path(replaying.out_dir, DAY))
    assert list(meta['fires_by_version']) == list(engine.ALL_VERSIONS)
    assert meta['fires_by_version'] == {v: int((frame['version'] == v).sum()) for v in engine.ALL_VERSIONS}
    assert meta['fires_by_version']['window7'] == 0
    assert meta['fires_by_version']['day-sum'] == 1
    assert isinstance(meta['secs'], float)
    assert meta['git_sha'] == GIT_SHA
    line = next(line for line in capsys.readouterr().out.splitlines() if line.startswith(DAY))
    assert 'replayed' in line
    assert f'secs={meta["secs"]}' in line


def test_the_git_stamp_is_the_head_of_this_checkout():
    head = subprocess.run(
        ['git', 'rev-parse', 'HEAD'], cwd=study.REPO_ROOT, capture_output=True, text=True, check=True
    ).stdout.strip()
    assert study._git_sha() == head


@pytest.mark.parametrize(
    'answer',
    [
        OSError('no git'),
        subprocess.CalledProcessError(128, 'git'),
        subprocess.TimeoutExpired('git', 10),
        SimpleNamespace(stdout='\n'),
    ],
    ids=['no git', 'not a repository', 'too slow', 'no answer'],
)
def test_the_git_stamp_is_none_when_git_cannot_say(monkeypatch, answer):
    run = mock.Mock(return_value=answer) if isinstance(answer, SimpleNamespace) else mock.Mock(side_effect=answer)
    monkeypatch.setattr(study.subprocess, 'run', run)

    assert study._git_sha() is None


def test_replay_skips_a_day_with_the_current_stamp_and_redoes_a_stale_one(replaying, capsys):
    replaying.add_day(DAY)
    replaying.add_day(DAY2)
    assert replaying.run('--from', DAY, '--to', DAY2) == 0
    first_run = _last_run(replaying.ledger_store)[0]['run_id']
    stale = _meta(replaying.out_dir, DAY2)
    stale['stamp'] = 'stale'
    study.meta_path(replaying.out_dir, DAY2).write_text(json.dumps(stale), encoding='utf-8')
    replaying.reader.fetch_day.reset_mock()
    capsys.readouterr()

    assert replaying.run('--from', DAY, '--to', DAY2) == 0

    assert replaying.fetched() == [date(2026, 12, 2)]
    start, finish = _last_run(replaying.ledger_store)
    assert _meta(replaying.out_dir, DAY)['run_id'] == first_run  # left as it was
    assert _meta(replaying.out_dir, DAY2)['run_id'] == start['run_id']
    assert _meta(replaying.out_dir, DAY2)['stamp'] == study.replay_stamp(WS_CHECK)
    # A skipped day is not read, so it is not observed.
    assert finish['observed_window'] == {'start': DAY2, 'end': DAY2}
    assert finish['metrics']['days_replayed'] == 1
    out = capsys.readouterr().out
    assert f'{DAY} skipped' in out
    assert f'{DAY2} replayed' in out


@pytest.mark.parametrize('damage', ['no day file', 'unreadable meta'])
def test_replay_redoes_a_day_whose_files_do_not_vouch_for_it(replaying, damage):
    replaying.add_day(DAY)
    assert replaying.run('--from', DAY, '--to', DAY) == 0
    if damage == 'no day file':
        study.day_path(replaying.out_dir, DAY).unlink()
    else:
        study.meta_path(replaying.out_dir, DAY).write_text('{not json', encoding='utf-8')
    replaying.reader.fetch_day.reset_mock()

    assert replaying.run('--from', DAY, '--to', DAY) == 0

    assert replaying.fetched() == [date(2026, 12, 1)]
    assert study.day_path(replaying.out_dir, DAY).is_file()
    assert _meta(replaying.out_dir, DAY)['stamp'] == study.replay_stamp(WS_CHECK)


def test_replay_hands_the_ws_check_settings_to_the_loader_and_restamps_on_a_change(replaying, monkeypatch):
    calls = []
    real = study.load_tape_day

    def spy(parquet, day, **kwargs):
        calls.append(kwargs)
        return real(parquet, day, **kwargs)

    monkeypatch.setattr(study, 'load_tape_day', spy)
    replaying.add_day(DAY)
    assert replaying.run('--from', DAY, '--to', DAY) == 0
    first = _meta(replaying.out_dir, DAY)['stamp']

    replaying.write_ws_check(ms_mode='round', ids_match=False)
    assert replaying.run('--from', DAY, '--to', DAY) == 0

    assert calls == [
        {'ms_mode': 'truncate', 'ids_match': True},
        {'ms_mode': 'round', 'ids_match': False},
    ]
    meta = _meta(replaying.out_dir, DAY)
    assert meta['stamp'] == study.replay_stamp({'ms_mode': 'round', 'ids_match': False}) != first
    assert (meta['ms_mode'], meta['ids_match']) == ('round', False)


@pytest.mark.parametrize(
    'text',
    [
        None,
        'not json',
        '[1, 2]',
        json.dumps({'ms_mode': 'floor', 'ids_match': True}),
        json.dumps({'ms_mode': 'round'}),
        json.dumps({'ids_match': True}),
        json.dumps({'ms_mode': 'round', 'ids_match': 'yes'}),
    ],
    ids=['missing', 'not json', 'not an object', 'unknown ms_mode', 'no ids_match', 'no ms_mode', 'ids_match not a bool'],
)
def test_replay_refuses_without_a_usable_ws_check(replaying, capsys, text):
    replaying.add_day(DAY)
    path = replaying.out_dir / 'ws_check.json'
    if text is None:
        path.unlink()
    else:
        path.write_text(text, encoding='utf-8')

    assert replaying.run('--from', DAY, '--to', DAY) == 2

    assert 'ws-check' in capsys.readouterr().err
    replaying.resolve.assert_not_called()
    replaying.from_env.assert_not_called()
    assert not (replaying.out_dir / 'days').exists()


def test_a_study_folder_outside_the_ledgers_roots_is_refused_before_anything_is_read(
    replaying, ledger_store
):
    # Only docs/tmp/, ml/experiments/ and ml/plots/ (and pytest's own base folder) can be
    # attached from; a folder anywhere else stops the run before the env file or R2 is reached.
    outside = study.REPO_ROOT / 'docs' / 'not-under-tmp' / 'lottery-cumvol-gate'
    replaying.add_day(DAY)

    with pytest.raises(LedgerError, match='outside docs/tmp/'):
        study.main(['--out-dir', str(outside), 'replay', '--from', DAY, '--to', DAY])

    assert not outside.exists()
    replaying.resolve.assert_not_called()
    replaying.from_env.assert_not_called()
    _, finish = _last_run(ledger_store)
    assert finish['status'] == 'error'


def test_replay_needs_an_env_file(replaying, capsys):
    replaying.resolve.return_value = None

    assert replaying.run('--from', DAY, '--to', DAY) == 2

    assert 'pass --env-file' in capsys.readouterr().err
    replaying.from_env.assert_not_called()


def test_the_env_file_option_reaches_the_resolver_and_the_loader(replaying):
    replaying.add_day(DAY)

    assert replaying.run('--from', DAY, '--to', DAY, shared=('--env-file', 'my.env')) == 0

    replaying.resolve.assert_called_once_with('my.env')
    replaying.load_env.assert_called_once_with(replaying.env_file)
    start, _ = _last_run(replaying.ledger_store)
    assert start['params']['env_file'] == 'my.env'


def test_replay_reports_a_failed_day_by_class_and_exits_1(replaying, capsys):
    replaying.add_day(DAY)
    replaying.add_day(DAY2)
    replaying.failures[date(2026, 12, 1)] = TapeReadError(
        'fulltape/2026-12-01-fulltape.parquet: R2 request failed (made-up detail)'
    )

    assert replaying.run('--from', DAY, '--to', DAY2) == 1

    captured = capsys.readouterr()
    assert f'{DAY} FAILED: TapeReadError' in captured.err
    assert 'made-up detail' not in captured.err + captured.out
    assert 'fulltape/' not in captured.err + captured.out
    assert not study.day_path(replaying.out_dir, DAY).exists()
    assert not study.meta_path(replaying.out_dir, DAY).exists()
    assert study.meta_path(replaying.out_dir, DAY2).is_file()  # the run went on
    assert 'failed=1' in captured.out
    replaying.reader.close.assert_called_once_with()
    assert replaying.released() == [date(2026, 12, 1), date(2026, 12, 2)]
    _, finish = _last_run(replaying.ledger_store)
    assert finish['metrics']['days_replayed'] == 1
    assert finish['observed_window'] == {'start': DAY2, 'end': DAY2}  # the failed fetch read nothing


def test_replay_fails_a_day_the_lake_listed_and_then_did_not_hold(replaying, capsys):
    replaying.landed = {date(2026, 12, 1)}  # listed, but no object to fetch

    assert replaying.run('--from', DAY, '--to', DAY) == 1

    captured = capsys.readouterr()
    assert f'{DAY} FAILED: TapeReadError' in captured.err
    assert not study.meta_path(replaying.out_dir, DAY).exists()
    assert not study.no_tape_path(replaying.out_dir, DAY).exists()  # it was listed, so it is not "no tape"


def test_replay_reports_a_corrupt_tape_by_class_and_goes_on(replaying, capsys):
    replaying.add_day(DAY)
    replaying.add_day(DAY2)
    corrupt = replaying.files[date(2026, 12, 1)]
    corrupt.write_bytes(b'this is not a parquet file')
    with pytest.raises(Exception) as caught:
        engine.load_tape_day(corrupt, date(2026, 12, 1), ms_mode='truncate', ids_match=True)
    named = type(caught.value).__name__

    assert replaying.run('--from', DAY, '--to', DAY2) == 1

    captured = capsys.readouterr()
    assert f'{DAY} FAILED: {named}' in captured.err
    assert str(corrupt) not in captured.err + captured.out
    assert not study.meta_path(replaying.out_dir, DAY).exists()
    assert study.meta_path(replaying.out_dir, DAY2).is_file()
    assert replaying.released() == [date(2026, 12, 1), date(2026, 12, 2)]
    assert _last_run(replaying.ledger_store)[1]['observed_window'] == {'start': DAY, 'end': DAY2}


def test_a_failed_day_file_write_leaves_no_meta_so_the_day_is_redone(replaying, monkeypatch, capsys):
    replaying.add_day(DAY)
    write_parquet = study.write_parquet_atomic

    def refuse(frame, path):
        raise OSError('disk full at /made-up/place')

    monkeypatch.setattr(study, 'write_parquet_atomic', refuse)

    assert replaying.run('--from', DAY, '--to', DAY) == 1

    captured = capsys.readouterr()
    assert f'{DAY} FAILED: OSError' in captured.err
    assert '/made-up/place' not in captured.err + captured.out
    assert not study.day_path(replaying.out_dir, DAY).exists()
    assert not study.meta_path(replaying.out_dir, DAY).exists()
    assert replaying.released() == [date(2026, 12, 1)]

    # The disk has room again: the next run replays the day.
    monkeypatch.setattr(study, 'write_parquet_atomic', write_parquet)

    assert replaying.run('--from', DAY, '--to', DAY) == 0

    assert _meta(replaying.out_dir, DAY)['stamp'] == study.replay_stamp(WS_CHECK)
    assert study.day_path(replaying.out_dir, DAY).is_file()
    assert replaying.fetched() == [date(2026, 12, 1), date(2026, 12, 1)]


def test_a_stale_day_whose_meta_cannot_be_written_keeps_no_old_meta_over_its_new_parquet(
    replaying, monkeypatch, capsys
):
    replaying.add_day(DAY)
    assert replaying.run('--from', DAY, '--to', DAY) == 0
    replaying.write_ws_check(ms_mode='round')  # the day's meta now carries a stale stamp
    write_json = study.write_json_atomic

    def refuse_a_meta(payload, path):
        if path.name.endswith('.meta.json'):
            raise OSError('disk full at /made-up/place')
        write_json(payload, path)

    monkeypatch.setattr(study, 'write_json_atomic', refuse_a_meta)

    assert replaying.run('--from', DAY, '--to', DAY) == 1

    captured = capsys.readouterr()
    assert f'{DAY} FAILED: OSError' in captured.err
    assert '/made-up/place' not in captured.err + captured.out
    # The new Parquet is in place, and the meta that vouched for the old one is gone, so the day
    # reads as not replayed (not as replayed under a stamp the code no longer has).
    assert study.day_path(replaying.out_dir, DAY).is_file()
    assert not study.meta_path(replaying.out_dir, DAY).exists()
    _, metas, not_replayed, _ = study.read_days(replaying.out_dir, (DAY, DAY))
    assert metas == []
    assert not_replayed == [DAY]


def test_replay_counts_a_no_tape_marker_it_cannot_write_as_a_failed_day(replaying, monkeypatch, capsys):
    replaying.add_day(DAY)  # DAY2 has no tape
    write_json = study.write_json_atomic

    def refuse_a_marker(payload, path):
        if path.name.endswith('.no-tape.json'):
            raise OSError('disk full at /made-up/place')
        write_json(payload, path)

    monkeypatch.setattr(study, 'write_json_atomic', refuse_a_marker)

    assert replaying.run('--from', DAY, '--to', DAY2) == 1

    captured = capsys.readouterr()
    assert f'{DAY2} FAILED: OSError' in captured.err.splitlines()
    assert '/made-up/place' not in captured.err + captured.out
    assert 'replayed=1 skipped=0 no_tape=0 failed=1' in captured.out
    assert study.meta_path(replaying.out_dir, DAY).is_file()  # the other day was replayed
    _, finish = _last_run(replaying.ledger_store)
    assert finish['metrics']['days_replayed'] == 1  # and the run still recorded its metrics


@pytest.mark.parametrize(
    ('where', 'error', 'code', 'said'),
    [
        pytest.param(
            'from_env',
            TapeReadError('R2 is not configured: missing R2_ENDPOINT_URL'),
            2,
            'R2 reader could not be built: TapeReadError',
            id='R2 is not configured',
        ),
        pytest.param(
            'from_env',
            OSError('cannot make /made-up/cache'),
            1,
            'R2 reader could not be built: OSError',
            id='the cache folder cannot be made',
        ),
        pytest.param(
            'landed_days',
            TapeReadError('listing fulltape/ failed (made-up detail)'),
            1,
            'listing the landed tape days failed: TapeReadError',
            id='the listing fails',
        ),
    ],
)
def test_replay_reports_a_reader_it_cannot_build_or_list_by_class(replaying, capsys, where, error, code, said):
    # A missing R2 setting is a missing prerequisite (exit 2); any other failure is a failure (exit 1).
    if where == 'from_env':
        replaying.from_env.side_effect = error
    else:
        replaying.reader.landed_days.side_effect = error

    assert replaying.run('--from', DAY, '--to', DAY) == code

    err = capsys.readouterr().err
    assert said in err.splitlines()
    assert 'R2_ENDPOINT_URL' not in err
    assert '/made-up' not in err
    assert 'made-up detail' not in err
    assert not (replaying.out_dir / 'days').exists()
    if where == 'landed_days':
        replaying.reader.close.assert_called_once_with()
    else:
        replaying.reader.close.assert_not_called()  # there was no reader to close


def test_replay_reports_a_reader_that_cannot_clean_its_cache_by_class_and_exits_1(replaying, capsys):
    replaying.add_day(DAY)
    replaying.reader.close.side_effect = OSError('cannot delete /made-up/cache/file')

    # The day itself replays; the failed clean-up is what makes the run end 1.
    assert replaying.run('--from', DAY, '--to', DAY) == 1

    captured = capsys.readouterr()
    assert 'closing the tape reader failed: OSError' in captured.err.splitlines()
    assert '/made-up/cache' not in captured.err + captured.out
    assert study.meta_path(replaying.out_dir, DAY).is_file()
    _, finish = _last_run(replaying.ledger_store)
    assert finish['metrics']['days_replayed'] == 1


def test_replay_marks_an_unlanded_session_no_tape(replaying):
    replaying.add_day('2026-12-03')  # a Thursday
    # Friday 12-04 and Monday 12-07 are sessions with no tape; 12-05 and 12-06 are a weekend.

    assert replaying.run('--from', '2026-12-03', '--to', '2026-12-07') == 0

    days = replaying.out_dir / 'days'
    assert sorted(path.name for path in days.iterdir()) == [
        '2026-12-03.meta.json',
        '2026-12-03.parquet',
        '2026-12-04.no-tape.json',
        '2026-12-07.no-tape.json',
    ]
    marker = json.loads(study.no_tape_path(replaying.out_dir, '2026-12-04').read_text(encoding='utf-8'))
    assert set(marker) == {'date', 'checked_at'}
    assert marker['date'] == '2026-12-04'
    assert datetime.fromisoformat(marker['checked_at']).utcoffset() == timedelta(0)
    assert replaying.fetched() == [date(2026, 12, 3)]
    _, finish = _last_run(replaying.ledger_store)
    assert finish['observed_window'] == {'start': '2026-12-03', 'end': '2026-12-03'}  # no tape, nothing read


def test_replay_replaces_a_no_tape_marker_when_the_tape_lands(replaying):
    replaying.add_day('2026-12-03')
    assert replaying.run('--from', '2026-12-03', '--to', '2026-12-04') == 0
    assert study.no_tape_path(replaying.out_dir, '2026-12-04').is_file()

    replaying.add_day('2026-12-04')
    assert replaying.run('--from', '2026-12-03', '--to', '2026-12-04') == 0

    assert not study.no_tape_path(replaying.out_dir, '2026-12-04').exists()
    assert _meta(replaying.out_dir, '2026-12-04')['stamp'] == study.replay_stamp(WS_CHECK)
    assert study.day_path(replaying.out_dir, '2026-12-04').is_file()


def test_the_study_window_bounds_are_inclusive(replaying):
    replaying.landed = set()

    assert replaying.run('--from', '2026-09-08', '--to', '2026-09-08') == 0  # the first day
    assert replaying.run('--from', '2026-12-24', '--to', '2026-12-24') == 0  # the last day, a half day

    assert study.no_tape_path(replaying.out_dir, '2026-09-08').is_file()
    assert study.no_tape_path(replaying.out_dir, '2026-12-24').is_file()
    replaying.reader.fetch_day.assert_not_called()
    _, finish = _last_run(replaying.ledger_store)
    assert finish['metrics']['days_replayed'] == 0


def test_replay_with_dates_takes_the_listed_sessions_only(replaying, capsys):
    replaying.add_day(DAY)
    replaying.add_day(DAY2)

    # Given out of order, with a Saturday among them and one day twice.
    assert replaying.run('--dates', '2026-12-05', DAY2, DAY, DAY2) == 0

    assert '2026-12-05 is not a session' in capsys.readouterr().out
    start, finish = _last_run(replaying.ledger_store)
    assert start['declared_window'] == {'start': DAY, 'end': '2026-12-05'}
    assert start['params']['dates'] == [DAY, DAY2, '2026-12-05']
    assert finish['observed_window'] == {'start': DAY, 'end': DAY2}
    # Two days replayed, and the second one's fire is added to the first one's.
    assert finish['metrics']['days_replayed'] == 2
    assert finish['metrics']['fires_day-sum'] == 2
    assert sorted(path.name for path in (replaying.out_dir / 'days').iterdir()) == [
        f'{DAY}.meta.json', f'{DAY}.parquet', f'{DAY2}.meta.json', f'{DAY2}.parquet',
    ]
    assert replaying.fetched() == [date(2026, 12, 1), date(2026, 12, 2)]


# ── port-parity ─────────────────────────────────────────────────────────────

PARITY_DAYS = study.PORT_PARITY_DAYS
# The bursts each made-up websocket day holds: six 25-lot ask prints, at 0, 30, 60, 90, `trigger` and
# 150 s from the burst's start. The fifth clears the detector's gates on the window's own sizes, so it
# is the trigger. The cron's scans stand 17 s into each minute. SPY's trigger falls at 2:16.5, after a
# 16 s scan and before a 17 s one: a port with a 16 s offset stores the fire a minute late. QQQ's falls
# at 2:17.5, after a 17 s scan and before an 18 s one: a port with an 18 s offset stores it a minute early.
# A day with no burst holds three prints, too few to fire.
# (ticker, hour, minute ET of the burst's start, the trigger's second in the burst, minutes after the
# start of the run that stores the fire)
BURSTS = {
    '2026-10-26': [('SPY', 11, 0, 136.5, 2)],
    '2026-10-27': [('SPY', 12, 0, 136.5, 2), ('QQQ', 13, 30, 137.5, 3)],
    '2026-10-28': [],
}
STRIKES = {'SPY': 600.0, 'QQQ': 500.0}
# The 401 run minutes of an EDT day, 09:25 to 16:05 ET, as UTC clock times.
MINUTES = [f'{m // 60:02d}:{m % 60:02d}' for m in range(13 * 60 + 25, 20 * 60 + 6)]


def _ms(moment: datetime) -> int:
    return (moment - EPOCH) // timedelta(milliseconds=1)


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _ws_line(d: date, ticker: str, when: datetime, size: int) -> list:
    strike = STRIKES[ticker]
    return [
        ticker, _occ(ticker, d, 'C', strike), 'C', strike, d.isoformat(), _ms(when), 1.5, size, 6001.0, 'ask',
        0.4, 0.3, 0.01, 1000,
    ]


def _ws_tape_lines(day: str) -> list[list]:
    d = date.fromisoformat(day)
    lines = [
        _ws_line(d, ticker, _et(d, hour, minute) + timedelta(seconds=seconds), 25)
        for ticker, hour, minute, trigger, _ in BURSTS[day]
        for seconds in (0, 30, 60, 90, trigger, 150)
    ]
    if not BURSTS[day]:
        lines = [_ws_line(d, 'SPY', _et(d, 10) + timedelta(seconds=30 * k), 25) for k in range(3)]
    return sorted(lines, key=lambda line: line[5])


def _burst_fires(day: str) -> list[tuple[str, str, datetime, datetime]]:
    """(ticker, chain, trigger, run minute) of each burst. The run that stores the fire is the first
    whose scan, 17 s into its minute, comes after the trigger."""
    d = date.fromisoformat(day)
    return [
        (
            ticker,
            _occ(ticker, d, 'C', STRIKES[ticker]),
            _et(d, hour, minute) + timedelta(seconds=trigger),
            _et(d, hour, minute) + timedelta(minutes=run_after),
        )
        for ticker, hour, minute, trigger, run_after in BURSTS[day]
    ]


def _reference(day: str) -> dict:
    """What replay-day.ts would write for the made-up tape: its keys, the fires known by
    construction, a `perRun` entry for each of the 401 run minutes."""
    fires = _burst_fires(day)
    per_minute = Counter(f'{run_minute.astimezone(UTC):%H:%M}' for _, _, _, run_minute in fires)
    return {
        'summary': {
            'day': day, 'tapeRows': len(_ws_tape_lines(day)), 'replayFires': len(fires), 'liveFires': 0,
            'exact': 0, 'drifted': 0, 'missing': len(fires), 'liveNotInReplay': 0,
        },
        'perRun': [{'min': label, 'fires': per_minute.get(label, 0)} for label in MINUTES],
        'missingByRunMin': dict(per_minute),
        'missingSample': [
            {
                'chain': chain, 'ticker': ticker, 't': _iso(trigger), 'firstRunMin': _iso(run_minute),
                'mode': 'A_intraday_0DTE',
            }
            for ticker, chain, trigger, run_minute in fires
        ],
    }


@pytest.fixture
def parity(tmp_path, ledger_store):
    tapes = tmp_path / 'tapes'
    tapes.mkdir()
    for day in PARITY_DAYS:
        with gzip.open(tapes / f'tape-{day}.jsonl.gz', 'wt', encoding='utf-8') as handle:
            for line in _ws_tape_lines(day):
                handle.write(json.dumps(line) + '\n')
        (tapes / f'replay-{day}.json').write_text(json.dumps(_reference(day)), encoding='utf-8')
    plumbing = SimpleNamespace(ledger_store=ledger_store, tapes=tapes, out_dir=tmp_path / 'out')

    def edit(day: str, change) -> None:
        path = tapes / f'replay-{day}.json'
        reference = json.loads(path.read_text(encoding='utf-8'))
        change(reference)
        path.write_text(json.dumps(reference), encoding='utf-8')

    plumbing.edit = edit
    plumbing.report = lambda: json.loads((plumbing.out_dir / 'port_parity.json').read_text(encoding='utf-8'))
    plumbing.run = lambda: _recorded(
        ledger_store, ['--out-dir', str(plumbing.out_dir), 'port-parity', '--tapes-dir', str(tapes)]
    )
    return plumbing


def _put_minute(label: str, fires: int):
    def change(reference: dict) -> None:
        next(entry for entry in reference['perRun'] if entry['min'] == label)['fires'] = fires

    return change


def test_port_parity_matches_a_synthetic_ts_result(parity, capsys):
    assert parity.run() == 0

    start, finish = _last_run(parity.ledger_store)
    assert finish['variants'] == []  # a check records no candidates
    assert finish['observed_window'] == {'start': '2026-10-26', 'end': '2026-10-28'}
    assert start['declared_window'] == {'start': '2026-10-26', 'end': '2026-10-28'}
    assert [item['name'] for item in finish['attachments']] == ['port_parity.json']
    assert start['params']['tapes_dir'] == str(parity.tapes)
    report = parity.report()
    assert report['ok'] is True
    assert set(report['days']) == set(PARITY_DAYS)
    assert report['days']['2026-10-27'] == {
        'port_fires': 2,
        'reference_fires': 2,
        'minutes_checked': 401,
        'mismatched_minutes': [],
        'samples_checked': 2,
        'sample_misses': [],
        'ok': True,
    }
    assert report['days']['2026-10-28']['port_fires'] == 0
    out = capsys.readouterr().out
    for day in PARITY_DAYS:
        assert f'{day} ok' in out


def test_port_parity_finds_a_run_minute_whose_count_differs(parity, capsys):
    parity.edit('2026-10-27', _put_minute('14:00', 1))  # a quiet minute the reference says fired

    assert parity.run() == 1

    out = capsys.readouterr().out
    assert '2026-10-27 MISMATCH' in out
    assert '14:00' in out
    day = parity.report()['days']['2026-10-27']
    assert day['ok'] is False
    assert day['port_fires'] == day['reference_fires'] == 2
    assert day['mismatched_minutes'] == [{'min': '14:00', 'port': 0, 'reference': 1}]
    assert parity.report()['ok'] is False
    _, finish = _last_run(parity.ledger_store)
    assert [item['name'] for item in finish['attachments']] == ['port_parity.json']  # a mismatch is recorded too


def test_port_parity_finds_a_minute_the_reference_lacks_and_the_port_has(parity):
    def drop_the_minute(reference: dict) -> None:
        reference['perRun'] = [entry for entry in reference['perRun'] if entry['min'] != '16:02']

    parity.edit('2026-10-27', drop_the_minute)  # the SPY burst's minute, 12:02 ET

    assert parity.run() == 1

    assert parity.report()['days']['2026-10-27']['mismatched_minutes'] == [
        {'min': '16:02', 'port': 1, 'reference': 0}
    ]


def test_port_parity_finds_a_different_total(parity):
    def one_more(reference: dict) -> None:
        reference['summary']['replayFires'] += 1

    parity.edit('2026-10-26', one_more)

    assert parity.run() == 1

    day = parity.report()['days']['2026-10-26']
    assert (day['port_fires'], day['reference_fires']) == (1, 2)
    assert day['mismatched_minutes'] == []
    assert day['ok'] is False


def test_port_parity_finds_a_sampled_fire_first_emitted_in_another_minute(parity, capsys):
    _, chain, trigger, run_minute = _burst_fires('2026-10-27')[0]
    shifted = _iso(run_minute + timedelta(minutes=1))

    def move(reference: dict) -> None:
        reference['missingSample'][0]['firstRunMin'] = shifted

    parity.edit('2026-10-27', move)

    assert parity.run() == 1

    [miss] = parity.report()['days']['2026-10-27']['sample_misses']
    assert miss == {
        'chain': chain,
        't': _iso(trigger),
        'first_run_min': shifted,
        'port_first_run_min': _iso(run_minute),
    }
    assert 'MISMATCH' in capsys.readouterr().out


def test_port_parity_finds_a_sampled_fire_the_port_never_stored(parity):
    def add_a_sample(reference: dict) -> None:
        reference['missingSample'].append({**reference['missingSample'][0], 'chain': 'SPY261027C00123000'})

    parity.edit('2026-10-27', add_a_sample)

    assert parity.run() == 1

    [miss] = parity.report()['days']['2026-10-27']['sample_misses']
    assert miss['chain'] == 'SPY261027C00123000'
    assert miss['port_first_run_min'] is None
    assert parity.report()['days']['2026-10-27']['samples_checked'] == 3


NOTE = 'reference from an earlier replay-day.ts; check 10-27 first'


@pytest.mark.parametrize('day', ['2026-10-26', '2026-10-28'])
def test_a_mismatch_on_the_first_or_last_day_alone_blames_the_reference_but_still_fails(parity, capsys, day):
    parity.edit(day, _put_minute('14:00', 1))

    assert parity.run() == 1

    assert NOTE in capsys.readouterr().out


@pytest.mark.parametrize(
    'days',
    [['2026-10-27'], ['2026-10-26', '2026-10-27'], ['2026-10-26', '2026-10-27', '2026-10-28']],
    ids=['only the 27th', 'the 26th and 27th', 'all three'],
)
def test_a_mismatch_on_the_deciding_day_blames_the_port(parity, capsys, days):
    for day in days:
        parity.edit(day, _put_minute('14:00', 1))

    assert parity.run() == 1

    assert NOTE not in capsys.readouterr().out


def test_a_first_day_that_cannot_be_read_does_not_blame_the_reference(parity, capsys):
    with gzip.open(parity.tapes / 'tape-2026-10-26.jsonl.gz', 'wt', encoding='utf-8') as handle:
        handle.write('not json\n')

    assert parity.run() == 1

    captured = capsys.readouterr()
    assert '2026-10-26 FAILED: ValueError' in captured.err
    assert NOTE not in captured.out


def test_port_parity_lists_the_first_twenty_mismatched_minutes_and_records_them_all(parity, capsys):
    quiet = [label for label in MINUTES if label not in ('16:02', '17:33')][:25]

    def bump_all(reference: dict) -> None:
        for label in quiet:
            _put_minute(label, 1)(reference)

    parity.edit('2026-10-27', bump_all)

    assert parity.run() == 1

    lines = capsys.readouterr().out.splitlines()
    header = next(i for i, line in enumerate(lines) if line.startswith('2026-10-27 MISMATCH'))
    detail = list(itertools.takewhile(lambda line: line.startswith(' '), lines[header + 1 :]))
    assert [line.split()[0] for line in detail if re.match(r'\s+\d\d:\d\d ', line)] == quiet[:20]
    assert '  ... and 5 more minutes' in detail  # the count past the cap, not the whole count
    assert [entry['min'] for entry in parity.report()['days']['2026-10-27']['mismatched_minutes']] == quiet


@pytest.mark.parametrize(
    ('breakage', 'named'),
    [
        pytest.param('tape', 'ValueError', id='a tape line that is not JSON'),
        pytest.param('reference', 'KeyError', id='a reference with no perRun'),
    ],
)
def test_port_parity_reports_a_day_it_cannot_read_by_class_and_checks_the_rest(parity, capsys, breakage, named):
    if breakage == 'tape':
        with gzip.open(parity.tapes / 'tape-2026-10-27.jsonl.gz', 'wt', encoding='utf-8') as handle:
            handle.write('this line is not json made-up-detail\n')
    else:
        parity.edit('2026-10-27', lambda reference: reference.pop('perRun'))

    assert parity.run() == 1

    captured = capsys.readouterr()
    # The class and nothing after it: an exception's text can quote a key, a path or a line of the file.
    assert f'2026-10-27 FAILED: {named}' in captured.err.splitlines()
    assert 'made-up-detail' not in captured.err + captured.out
    assert '2026-10-26 ok' in captured.out
    assert '2026-10-28 ok' in captured.out
    assert parity.report()['days']['2026-10-27'] == {'error': named, 'ok': False}
    assert parity.report()['ok'] is False


def test_port_parity_observes_only_the_days_it_could_read(parity, capsys):
    parity.edit('2026-10-28', lambda reference: reference.pop('perRun'))  # the last day cannot be read

    assert parity.run() == 1

    assert '2026-10-28 FAILED: KeyError' in capsys.readouterr().err
    start, finish = _last_run(parity.ledger_store)
    assert start['declared_window'] == {'start': '2026-10-26', 'end': '2026-10-28'}
    assert finish['observed_window'] == {'start': '2026-10-26', 'end': '2026-10-27'}


def test_port_parity_lists_the_first_twenty_missed_samples_and_records_them_all(parity, capsys):
    def add_samples(reference: dict) -> None:
        # Sampled fires the port never stored: made-up contracts, one per minute.
        for k in range(25):
            when = f'2026-10-27T15:{k:02d}:05.000Z'
            reference['missingSample'].append(
                {
                    'chain': f'ZZZ261027C{k:08d}', 'ticker': 'ZZZ', 't': when,
                    'firstRunMin': f'2026-10-27T15:{k:02d}:00.000Z', 'mode': 'A_intraday_0DTE',
                }
            )

    parity.edit('2026-10-27', add_samples)

    assert parity.run() == 1

    lines = capsys.readouterr().out.splitlines()
    header = next(i for i, line in enumerate(lines) if line.startswith('2026-10-27 MISMATCH'))
    detail = list(itertools.takewhile(lambda line: line.startswith(' '), lines[header + 1 :]))
    listed = [line for line in detail if line.lstrip().startswith('sample ')]
    assert [line.split()[1] for line in listed] == [f'ZZZ261027C{k:08d}' for k in range(20)]
    assert '  ... and 5 more samples' in detail  # the count past the cap, not the whole count
    misses = parity.report()['days']['2026-10-27']['sample_misses']
    assert [miss['chain'] for miss in misses] == [f'ZZZ261027C{k:08d}' for k in range(25)]
    assert all(miss['port_first_run_min'] is None for miss in misses)


def test_port_parity_refuses_when_a_tape_or_a_reference_is_missing(parity, capsys):
    (parity.tapes / 'replay-2026-10-28.json').unlink()
    (parity.tapes / 'tape-2026-10-26.jsonl.gz').unlink()

    assert parity.run() == 2

    err = capsys.readouterr().err
    assert 'replay-2026-10-28.json' in err
    assert 'tape-2026-10-26.jsonl.gz' in err
    assert not (parity.out_dir / 'port_parity.json').exists()
    _, finish = _last_run(parity.ledger_store)
    assert finish['observed_window'] is None  # nothing was read


# ── ws-check and fidelity: the Neon reads ───────────────────────────────────
#
# Neon is replaced at the boundary of ml/src's anchor_backfill_extract (`connect_neon`), as
# test_lottery_exit_study.py's `neon` fixture does: a FakeNeon answers the SELECTs the two commands
# send from rows held in memory, and records each one. The clock is `study._now_ct`. Every id, chain
# and price below is made up.

CT = ZoneInfo('America/Chicago')
TEXT, INT4, BOOL, DATE_TYPE, NUMERIC, TSTZ = 25, 23, 16, 1082, 1700, 1184
WS_COLUMNS = [
    ('ws_trade_id', TEXT),
    ('option_chain', TEXT),
    ('executed_at', TSTZ),
    ('price', NUMERIC),
    ('size', INT4),
    ('side', TEXT),
    ('implied_volatility', NUMERIC),
    ('delta', NUMERIC),
    ('open_interest', INT4),
    ('underlying_price', NUMERIC),
    ('canceled', BOOL),
    ('volume', TEXT),
]
FIRE_COLUMNS = [
    ('date', DATE_TYPE),
    ('option_chain_id', TEXT),
    ('trigger_time_ct', TSTZ),
    ('inserted_at', TSTZ),
    ('entry_price', NUMERIC),
]
SESSION = date(2026, 12, 29)  # a Tuesday: the tape and websocket day ws-check samples
WS_NOW = datetime(2026, 12, 30, 16, 0, tzinfo=CT)  # the Wednesday after it, 16:00 CT
NUMERIC_FIELDS = ('price', 'size', 'iv', 'delta', 'oi', 'spot')
MISMATCH_FIELDS = ('price', 'size', 'side', 'iv', 'delta', 'oi', 'spot')
SECRET_TEXT = 'postgres://reader:hunter2@db.example.invalid/prod'  # what a driver error can hold


def _us(moment: datetime) -> int:
    return (moment - EPOCH) // timedelta(microseconds=1)


def test_the_check_constants_are_the_briefs():
    assert study.FIDELITY_BAR == 0.95
    assert study.FIRE_KEY_TOLERANCE_MS == 1
    assert study.FIRST_FIRE_TOLERANCE_MIN == 1
    assert study.ENTRY_PRICE_TOLERANCE == 0.005
    assert study.LIVE_MAX_LAG_MIN == 30
    assert study.IDS_MATCH_MIN == 0.99
    assert study.MISMATCH_TOLERANCE == 1e-4
    assert study.WS_SAMPLE_ROOTS == ('SPY', 'QQQ')
    assert study.WS_CHAINS_PER_ROOT == 10
    assert study.WS_SAMPLE_MINUTES == 15
    assert study.WS_MAX_PROBES == 3


# ── the made-up Full Tape and websocket rows ────────────────────────────────

SIDE_OF_TAGS = {'{ask_side,bullish}': 'ask', '{bid_side,bearish}': 'bid', '{mid_side}': 'mid', '{}': 'no_side'}
SPY_COUNTS = tuple(range(12, 0, -1))  # 12 SPY chains: 12 prints in the busiest, 1 in the last
QQQ_COUNTS = tuple(range(11, 0, -1))
N_WS_ROWS = sum(SPY_COUNTS[:10]) + sum(QQQ_COUNTS[:10])  # the ten busiest chains of each: 75 + 65


def _sample_chains(day: date) -> list[str]:
    """The chains ws-check should pick on `day`: the ten busiest SPY, then the ten busiest QQQ."""
    return [_occ('SPY', day, 'C', 600 + k) for k in range(10)] + [_occ('QQQ', day, 'C', 500 + k) for k in range(10)]


@functools.cache
def _sample_tape_rows(day: date) -> tuple[dict, ...]:
    """A made-up Full Tape for `day`, the session ws-check samples. Between 10:00 and 10:15 ET the
    busiest SPY and QQQ 0 DTE chains trade 12 and 11 times, down to once each. Prints ws-check must not
    count are mixed in: 30 canceled and 5 zero-priced prints in the window on the last SPY chain (which
    would put it in the top ten if counted), a 1 DTE SPY chain, a SPY chain trading after 10:30 and an
    IWM chain. Each print has its own millisecond, plus 0.7 ms, so that truncating and rounding to the
    millisecond give different times."""
    ids = (f'2222abcd-ef00-4000-8000-{n:012d}' for n in itertools.count(1))  # with letters: case matters
    ticks = itertools.count()
    start = _et(day, 10)

    def row(root, strike, expiry, *, at=None, price=None, canceled=False):
        n = next(ticks)
        when = start + timedelta(milliseconds=5_000 * n + 123, microseconds=700) if at is None else at
        px = round(1.0 + 0.01 * (n % 50), 2) if price is None else price
        return {
            'id': next(ids),
            'underlying_symbol': root,
            'option_chain_id': _occ(root, expiry, 'C', strike),
            'option_type': 'call',
            'strike': float(strike),
            'expiry': expiry,
            'executed_at': when,
            'price': px,
            'size': 1 + n % 7,
            'underlying_price': round(600 + 0.01 * n, 2),
            'tags': list(SIDE_OF_TAGS)[n % 4],
            'implied_volatility': round(0.2 + 0.001 * n, 4),
            'delta': round(0.3 + 0.001 * n, 4),
            'open_interest': 1000 + n,
            'volume': 100 + 10 * n,
            'nbbo_ask': round(px + 0.1, 2),
            'canceled': canceled,
        }

    rows = []
    for root, base, counts in (('SPY', 600, SPY_COUNTS), ('QQQ', 500, QQQ_COUNTS)):
        for k, count in enumerate(counts):
            rows += [row(root, base + k, day) for _ in range(count)]
    inside = start + timedelta(minutes=1, microseconds=900)
    last_spy = 600 + len(SPY_COUNTS) - 1
    rows += [row('SPY', last_spy, day, at=inside + timedelta(milliseconds=7 * i), canceled=True) for i in range(30)]
    rows += [row('SPY', last_spy, day, at=inside + timedelta(milliseconds=7 * i), price=0.0) for i in range(5)]
    rows += [row('SPY', 650, day + timedelta(days=1), at=inside + timedelta(milliseconds=7 * i)) for i in range(15)]
    rows += [row('SPY', 700, day, at=_et(day, 10, 30) + timedelta(milliseconds=7 * i)) for i in range(20)]
    rows += [row('IWM', 200, day, at=inside + timedelta(milliseconds=7 * i)) for i in range(40)]
    return tuple(rows)


def _sampled(day: date) -> list[dict]:
    """The tape rows the check should join: prints of the chosen chains in 10:00-10:15 ET that are not
    canceled and have a price."""
    start = _et(day, 10)
    chains = set(_sample_chains(day))
    return [
        r
        for r in _sample_tape_rows(day)
        if r['option_chain_id'] in chains
        and start <= r['executed_at'] < start + timedelta(minutes=15)
        and not r['canceled']
        and r['price'] > 0
    ]


def _ws_tuple(r: dict, *, mode: str = 'truncate', trade_id: str | None = None) -> tuple:
    """The `ws_option_trades` row the websocket would have stored for a tape row, in WS_COLUMNS order, with
    its time cut to the millisecond by `mode`."""
    us = _us(r['executed_at'])
    ms = us // 1000 if mode == 'truncate' else (us + 500) // 1000
    return (
        r['id'] if trade_id is None else trade_id,
        r['option_chain_id'],
        EPOCH + timedelta(milliseconds=ms),
        Decimal(str(r['price'])),
        r['size'],
        SIDE_OF_TAGS[r['tags']],
        Decimal(str(r['implied_volatility'])),
        Decimal(str(r['delta'])),
        r['open_interest'],
        Decimal(str(r['underlying_price'])),
        False,
        str(r['volume']),
    )


def _ws_rows(day: date, **how) -> list[tuple]:
    return [_ws_tuple(r, **how) for r in _sampled(day)]


def _ws_frame(rows: list[tuple]) -> pd.DataFrame:
    """The frame a cursor of the ws query gives."""
    return study.frame_from_cursor(SimpleNamespace(description=WS_COLUMNS, fetchall=lambda: rows))


def _tape_frame(rows: list[dict]) -> pd.DataFrame:
    """The frame the study reads from the tape sample."""
    return pd.DataFrame(
        {
            'id': [r['id'] for r in rows],
            'chain': [r['option_chain_id'] for r in rows],
            't_us': [_us(r['executed_at']) for r in rows],
            'price': [float(r['price']) for r in rows],
            'size': [float(r['size']) for r in rows],
            'tags': [r['tags'] for r in rows],
            'iv': [r['implied_volatility'] for r in rows],
            'delta': [r['delta'] for r in rows],
            'oi': [float(r['open_interest']) for r in rows],
            'spot': [r['underlying_price'] for r in rows],
            'volume': [float(r['volume']) for r in rows],
        }
    )


def _measure(ws_rows: list[tuple] | None = None, tape_rows: list[dict] | None = None) -> dict:
    ws_rows = _ws_rows(SESSION) if ws_rows is None else ws_rows
    tape_rows = _sampled(SESSION) if tape_rows is None else tape_rows
    return study.measure_ws_check(_ws_frame(ws_rows), _tape_frame(tape_rows))


def _edit(rows: list[tuple], indices, column: str, change) -> list[tuple]:
    """`rows` with `change(old)` put in the named WS_COLUMNS column of each row at `indices`."""
    at = [name for name, _ in WS_COLUMNS].index(column)
    out = list(rows)
    for i in indices:
        out[i] = (*out[i][:at], change(out[i][at]), *out[i][at + 1 :])
    return out


# ── the window, the session and the chains ──────────────────────────────────


@pytest.mark.parametrize(
    ('now', 'open_'),
    [
        pytest.param(datetime(2026, 12, 29, 15, 0, tzinfo=CT), True, id='Tuesday 15:00'),
        pytest.param(datetime(2026, 12, 29, 14, 59, 59, tzinfo=CT), False, id='Tuesday 14:59:59'),
        pytest.param(datetime(2026, 12, 29, 17, 59, 59, tzinfo=CT), True, id='Tuesday 17:59:59'),
        pytest.param(datetime(2026, 12, 29, 18, 0, tzinfo=CT), False, id='Tuesday 18:00'),
        pytest.param(datetime(2026, 12, 28, 16, 0, tzinfo=CT), False, id='Monday 16:00'),
        pytest.param(datetime(2026, 12, 30, 16, 0, tzinfo=CT), True, id='Wednesday 16:00'),
        pytest.param(datetime(2026, 12, 31, 16, 0, tzinfo=CT), True, id='Thursday 16:00'),
        pytest.param(datetime(2027, 1, 1, 16, 0, tzinfo=CT), True, id='Friday 16:00'),
        pytest.param(datetime(2027, 1, 2, 16, 0, tzinfo=CT), False, id='Saturday 16:00'),
        pytest.param(datetime(2027, 1, 3, 16, 0, tzinfo=CT), False, id='Sunday 16:00'),
        pytest.param(datetime(2026, 12, 29, 21, 0, tzinfo=UTC), True, id='21:00 UTC is 15:00 CT'),
        pytest.param(datetime(2026, 12, 29, 20, 59, tzinfo=UTC), False, id='20:59 UTC is 14:59 CT'),
    ],
)
def test_the_ws_check_window_is_tuesday_to_friday_1500_to_1800_ct(now, open_):
    assert study._ws_check_open(now) is open_


def test_the_clock_is_central_time_and_aware():
    now = study._now_ct()

    assert now.tzinfo is not None
    assert now.utcoffset() == now.astimezone(CT).utcoffset()


def test_probe_days_are_the_three_latest_landed_days_before_today_newest_first():
    landed = {date(2026, 12, day) for day in (31, 30, 29, 28, 24)}

    assert study._probe_days(landed, date(2026, 12, 30)) == [date(2026, 12, 29), date(2026, 12, 28), date(2026, 12, 24)]
    assert study._probe_days(landed, date(2026, 12, 29)) == [date(2026, 12, 28), date(2026, 12, 24)]
    assert study._probe_days({date(2026, 12, 30)}, date(2026, 12, 30)) == []  # today's tape has not landed
    assert study._probe_days(set(), date(2026, 12, 30)) == []


def test_pick_chains_takes_the_ten_busiest_of_each_root_in_the_window():
    lo = _us(_et(SESSION, 10))
    hi = lo + 15 * 60 * 1_000_000
    spy = [_occ('SPY', SESSION, 'C', 600 + k) for k in range(12)]
    counts = [3] * 5 + [2] * 6 + [1]  # chains 5-10 tie at 2 prints: the id breaks the tie
    rows = [(chain, lo + 1_000_000) for chain, n in zip(spy, counts, strict=True) for _ in range(n)]
    rows += [(spy[11], lo - 1)] * 4 + [(spy[11], hi)] * 4  # the last chain's other prints are outside
    rows += [('IWM261229C00200000', lo + 5)] * 50  # a root that is not sampled
    qqq = [_occ('QQQ', SESSION, 'C', 500 + k) for k in range(3)]
    rows += [(chain, lo) for chain in qqq]  # a print at the window's first microsecond counts
    rows.reverse()  # the contract id, not the order the prints arrive in, breaks a tie
    frame = pd.DataFrame(rows, columns=['chain', 't_us'])

    picked = study._pick_chains(frame, lo, hi)

    assert picked == [*spy[:10], *qqq]
    # The first microsecond is in the window and the last is out.
    assert study._pick_chains(pd.DataFrame([(qqq[0], hi)], columns=['chain', 't_us']), lo, hi) == []
    assert study._pick_chains(pd.DataFrame([(qqq[0], hi - 1)], columns=['chain', 't_us']), lo, hi) == [qqq[0]]
    assert study._pick_chains(pd.DataFrame([], columns=['chain', 't_us']), lo, hi) == []


def test_the_tape_sample_reaches_one_second_either_side_of_the_window(tmp_path):
    # A websocket time cut to the millisecond can sit in the window while its tape print sits just outside.
    base = _sample_tape_rows(SESSION)[0]
    start, end = _et(SESSION, 10), _et(SESSION, 10, 15)
    second, microsecond = timedelta(seconds=1), timedelta(microseconds=1)
    edges = {
        'before-out': start - second - microsecond,
        'before-in': start - second,
        'after-in': end + second - microsecond,
        'after-out': end + second,
    }
    rows = [{**base, 'id': f'edge-{name}', 'executed_at': when} for name, when in edges.items()]

    sample = study._read_tape_sample(write_tape_rows(tmp_path, SESSION.isoformat(), rows), SESSION)

    assert sorted(sample['id']) == ['edge-after-in', 'edge-before-in']


# ── measuring the websocket against the tape ────────────────────────────────


def test_measure_joins_on_the_trade_id_and_finds_truncated_times():
    result = _measure()

    assert result == {
        'n_ws_rows': N_WS_ROWS,
        'n_joined': N_WS_ROWS,
        'join': 'id',
        'ids_match_share': 1.0,
        'ids_match': True,
        'volume_present_share': 1.0,
        'volume_equal_share': 1.0,
        'ms_trunc_share': 1.0,
        'ms_round_share': 0.0,
        'ms_mode': 'truncate',
        'mismatch': dict.fromkeys(MISMATCH_FIELDS, 0.0),
    }


def test_measure_finds_rounded_times():
    result = _measure(_ws_rows(SESSION, mode='round'))

    assert (result['ms_trunc_share'], result['ms_round_share'], result['ms_mode']) == (0.0, 1.0, 'round')
    assert result['join'] == 'id'


def test_measure_calls_a_tie_between_the_modes_truncate():
    # A time that is neither: no row's millisecond is the truncated or the rounded one.
    shifted = _edit(_ws_rows(SESSION), range(N_WS_ROWS), 'executed_at', lambda t: t + timedelta(milliseconds=7))

    result = _measure(shifted)

    assert (result['ms_trunc_share'], result['ms_round_share']) == (0.0, 0.0)
    assert result['ms_mode'] == 'truncate'


def test_measure_counts_the_share_of_each_mode_over_the_joined_rows():
    rows = _ws_rows(SESSION)
    three_rounded = _edit(rows, range(3), 'executed_at', lambda t: t + timedelta(milliseconds=1))

    result = _measure(three_rounded)

    assert result['ms_trunc_share'] == pytest.approx(1 - 3 / N_WS_ROWS)
    assert result['ms_round_share'] == pytest.approx(3 / N_WS_ROWS)
    assert result['ms_mode'] == 'truncate'


def test_measure_drops_canceled_and_unpriced_websocket_rows_as_the_cron_does():
    rows = _ws_rows(SESSION)
    canceled = _edit(rows, [0, 1], 'canceled', lambda _: True)
    unpriced = _edit(canceled, [2], 'price', lambda _: Decimal('0'))
    unpriced = _edit(unpriced, [3], 'price', lambda _: Decimal('-1'))

    result = _measure(unpriced)

    assert result['n_ws_rows'] == N_WS_ROWS - 4
    assert result['n_joined'] == N_WS_ROWS - 4
    assert result['ids_match_share'] == 1.0


@pytest.mark.parametrize(
    ('unknown', 'join', 'ids_match'),
    [(0, 'id', True), (1, 'id', True), (2, 'fallback', False)],
    ids=['all ids known', 'one id of 100 unknown: 0.99 is a match', 'two of 100 unknown: 0.98 is not'],
)
def test_measure_takes_ids_as_matching_from_99_percent(unknown, join, ids_match):
    tape = _sampled(SESSION)[:100]
    ws = _edit(_ws_rows(SESSION)[:100], range(unknown), 'ws_trade_id', lambda _: 'ffffffff-0000-4000-8000-000000000000')

    result = _measure(ws, tape)

    assert result['ids_match_share'] == (100 - unknown) / 100
    assert result['join'] == join
    assert result['ids_match'] is ids_match
    assert result['n_ws_rows'] == 100
    # A websocket row the tape does not hold is left out of the shares over the joined rows, and counted in
    # those over the websocket rows: volume is there on every row, and equal on every joined one.
    assert (result['volume_present_share'], result['volume_equal_share'], result['ms_trunc_share']) == (1.0, 1.0, 1.0)


def test_measure_compares_ids_in_lower_case():
    shouted = _edit(_ws_rows(SESSION), range(N_WS_ROWS), 'ws_trade_id', str.upper)

    result = _measure(shouted)

    assert result['join'] == 'id'
    assert result['ids_match_share'] == 1.0


def test_measure_compares_a_tape_id_in_upper_case_too():
    shouted = [{**r, 'id': r['id'].upper()} for r in _sampled(SESSION)]

    result = _measure(tape_rows=shouted)

    assert (result['join'], result['ids_match_share'], result['n_joined']) == ('id', 1.0, N_WS_ROWS)


def test_measure_joins_a_repeated_tape_id_to_its_first_print():
    tape = _sampled(SESSION)
    repeat = {**tape[0], 'price': tape[0]['price'] + 5, 'executed_at': tape[0]['executed_at'] + timedelta(seconds=1)}

    result = _measure(tape_rows=[*tape, repeat])

    assert result['n_joined'] == N_WS_ROWS
    assert result['mismatch']['price'] == 0.0


@pytest.mark.parametrize('mode', ['truncate', 'round'])
def test_measure_falls_back_to_chain_time_price_and_size_when_ids_differ(mode):
    strangers = [
        _ws_tuple(r, mode=mode, trade_id=f'ffffffff-0000-4000-8000-{n:012d}') for n, r in enumerate(_sampled(SESSION))
    ]

    result = _measure(strangers)

    assert result['join'] == 'fallback'
    assert result['ids_match'] is False
    assert result['ids_match_share'] == 0.0
    assert result['n_joined'] == N_WS_ROWS
    assert result['ms_mode'] == mode
    # Under the fallback a mode's share is its unique matches over the websocket rows.
    assert (result['ms_trunc_share'], result['ms_round_share']) == ((1.0, 0.0) if mode == 'truncate' else (0.0, 1.0))
    assert result['mismatch'] == dict.fromkeys(MISMATCH_FIELDS, 0.0)


def _twinned_tape() -> list[dict]:
    """The sampled prints and a twin of the first: the same chain, price and size, 0.3 ms earlier. The first
    is at .7 ms and the twin at .4: truncated, both are in the same millisecond and neither can be told from
    the other; rounded, the first is in the next millisecond and each is the only print of its key."""
    tape = _sampled(SESSION)
    twin = {**tape[0], 'id': 'aaaaaaaa-0000-4000-8000-000000000001'}
    twin['executed_at'] = tape[0]['executed_at'] - timedelta(microseconds=300)
    return [*tape, twin]


@pytest.mark.parametrize('mode', ['truncate', 'round'])
def test_measure_fallback_keeps_unique_matches_only(mode):
    rows = _twinned_tape()
    strangers = [_ws_tuple(r, mode=mode, trade_id=f'ffffffff-0000-4000-8000-{n:012d}') for n, r in enumerate(rows)]

    result = _measure(strangers, rows)

    assert result['join'] == 'fallback'
    assert result['n_ws_rows'] == len(rows)
    if mode == 'truncate':
        # Cut to the millisecond, the first print and its twin share a key on both sides: neither is paired.
        assert (result['ms_trunc_share'], result['ms_round_share']) == ((len(rows) - 2) / len(rows), 0.0)
        assert result['n_joined'] == len(rows) - 2
    else:
        # Rounded, each is the one print of its key.
        assert (result['ms_trunc_share'], result['ms_round_share']) == (0.0, 1.0)
        assert result['n_joined'] == len(rows)
    assert result['ms_mode'] == mode


@pytest.mark.parametrize('repeated_on', ['the websocket', 'the tape'])
def test_measure_fallback_pairs_only_a_key_that_is_unique_on_both_sides(repeated_on):
    # An exact repeat of the first print (the same chain, time, price and size) under another id.
    tape = _sampled(SESSION)
    first = _ws_tuple(tape[0], trade_id='ffffffff-0000-4000-8000-0000000000aa')
    strangers = [_ws_tuple(r, trade_id=f'ffffffff-0000-4000-8000-{n:012d}') for n, r in enumerate(tape)]
    if repeated_on == 'the websocket':
        ws_rows, tape_rows = [*strangers, first], tape
    else:
        ws_rows, tape_rows = strangers, [*tape, {**tape[0], 'id': 'aaaaaaaa-0000-4000-8000-0000000000bb'}]

    result = _measure(ws_rows, tape_rows)

    assert result['join'] == 'fallback'
    assert result['n_joined'] == N_WS_ROWS - 1  # the repeated print is unpaired, and so is its repeat
    assert result['n_ws_rows'] == len(ws_rows)


def test_measure_counts_a_numeric_difference_over_one_ten_thousandth_as_a_mismatch():
    rows = _ws_rows(SESSION)
    edited = _edit(rows, [0, 1, 2], 'price', lambda p: p + Decimal('0.0002'))  # over the tolerance
    edited = _edit(edited, [3, 4], 'price', lambda p: p + Decimal('0.00005'))  # under it
    edited = _edit(edited, [5, 6, 7, 8], 'size', lambda s: s + 1)
    edited = _edit(edited, [9, 10], 'side', lambda s: 'bid' if s != 'bid' else 'ask')
    edited = _edit(edited, [11], 'implied_volatility', lambda v: v + Decimal('0.0002'))
    edited = _edit(edited, [12, 13, 14, 15, 16], 'delta', lambda _: None)  # a number on the tape, nothing here
    edited = _edit(edited, [17], 'open_interest', lambda _: None)
    edited = _edit(edited, range(18, 24), 'underlying_price', lambda s: s + Decimal('0.001'))

    mismatch = _measure(edited)['mismatch']

    assert mismatch == {
        'price': 3 / N_WS_ROWS,
        'size': 4 / N_WS_ROWS,
        'side': 2 / N_WS_ROWS,
        'iv': 1 / N_WS_ROWS,
        'delta': 5 / N_WS_ROWS,
        'oi': 1 / N_WS_ROWS,
        'spot': 6 / N_WS_ROWS,
    }


def test_measure_counts_a_missing_value_on_both_sides_as_equal_and_on_one_as_different():
    tape = _sampled(SESSION)
    tape_frame = _tape_frame(tape)
    tape_frame.loc[[0, 1], 'iv'] = float('nan')
    ws = _edit(_ws_rows(SESSION), [0, 2], 'implied_volatility', lambda _: None)  # row 0: both missing; 2: ws only

    result = study.measure_ws_check(_ws_frame(ws), tape_frame)

    assert result['mismatch']['iv'] == 2 / N_WS_ROWS  # rows 1 (tape only) and 2 (ws only)


def test_measure_reads_the_websocket_side_from_the_tags_the_tape_has():
    # A tape side that is no_side, ask, bid or mid against live's own: only a different word is a mismatch.
    tape = [dict(r, tags='{mid_side,bearish}') for r in _sampled(SESSION)]

    mismatch = _measure(tape_rows=tape)['mismatch']

    assert mismatch['side'] == sum(SIDE_OF_TAGS[r['tags']] != 'mid' for r in _sampled(SESSION)) / N_WS_ROWS


def test_measure_reports_volume_absent_as_zero_shares():
    without = [(*row[:-1], None) for row in _ws_rows(SESSION)]

    result = _measure(without)

    assert result['volume_present_share'] == 0.0
    assert result['volume_equal_share'] == 0.0
    assert result['join'] == 'id'  # nothing else changes


def test_measure_counts_volume_present_over_websocket_rows_and_equal_over_joined_rows():
    rows = _ws_rows(SESSION)
    partial = _edit(rows, range(10), 'volume', lambda _: None)  # ten rows send no volume
    partial = _edit(partial, range(10, 14), 'volume', lambda v: str(int(v) + 1))  # four send another
    partial = _edit(partial, [14], 'volume', lambda v: str(int(v) + 0.00005))  # inside the tolerance

    result = _measure(partial)

    assert result['volume_present_share'] == (N_WS_ROWS - 10) / N_WS_ROWS
    assert result['volume_equal_share'] == (N_WS_ROWS - 14) / N_WS_ROWS


def test_measure_an_empty_sample_is_zero_rows_and_no_division():
    result = study.measure_ws_check(_ws_frame([]), _tape_frame(_sampled(SESSION)))

    assert result['n_ws_rows'] == 0
    assert result['n_joined'] == 0
    assert result['ids_match_share'] == 0.0
    assert result['ms_mode'] == 'truncate'


# ── the two commands' Neon and clock stand-ins ──────────────────────────────


class FakeNeon:
    """Answers the SELECTs the two commands send, from rows in memory, and records every statement.
    Anything that is not a SELECT, or is not one of the three, fails the run."""

    def __init__(self):
        self.ws_rows: list[tuple] = []  # in WS_COLUMNS order
        self.fires: dict[str, list[tuple]] = {}  # day -> rows in FIRE_COLUMNS order
        self.statements: list[tuple[str, object]] = []
        self.connections: list[SimpleNamespace] = []
        self.connect_error: Exception | None = None
        self.query_error: Exception | None = None
        self.query_error_from = 0  # the statements that run before `query_error` is raised
        self.day_errors: dict[str, Exception] = {}  # day -> raised reading its fires

    def connect(self, _env_file):
        if self.connect_error is not None:
            print(f'the driver says: {self.connect_error}')  # what utils.get_connection prints to stdout
            raise self.connect_error
        conn = SimpleNamespace(closed=False)
        conn.cursor = lambda: FakeCursor(self)
        conn.close = lambda: setattr(conn, 'closed', True)
        self.connections.append(conn)
        return conn

    def queries(self, table: str) -> list[object]:
        return [params for sql, params in self.statements if f'FROM {table}' in sql]


class FakeCursor:
    def __init__(self, db: FakeNeon):
        self.db = db
        self.description = None
        self._rows: list[tuple] = []

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def execute(self, sql, params=None):
        assert sql.lstrip().upper().startswith('SELECT'), f'the study only reads: {sql!r}'
        self.db.statements.append((sql, params))
        if self.db.query_error is not None and len(self.db.statements) > self.db.query_error_from:
            raise self.db.query_error
        if 'FROM ws_option_trades' in sql and 'LIMIT 1' in sql:
            lo, hi = params
            hit = any(lo <= row[2] < hi for row in self.db.ws_rows)
            self.description, self._rows = [('present', INT4)], [(1,)] if hit else []
        elif 'FROM ws_option_trades' in sql:
            lo, hi, chains = params
            self.description = WS_COLUMNS
            self._rows = [r for r in self.db.ws_rows if lo <= r[2] < hi and r[1] in chains]
        elif 'FROM lottery_finder_fires' in sql:
            (day,) = params
            if day in self.db.day_errors:
                raise self.db.day_errors[day]
            self.description, self._rows = FIRE_COLUMNS, list(self.db.fires.get(day, []))
        else:
            raise AssertionError(f'unexpected statement: {sql!r}')

    def fetchall(self):
        return self._rows


@pytest.fixture(scope='module')
def sample_tape_template(tmp_path_factory):
    """Each made-up ws-check tape, written once for the module (see `tape_template`)."""
    folder = tmp_path_factory.mktemp('sample-tape-templates')
    written: dict[date, Path] = {}

    def template(day: date) -> Path:
        if day not in written:
            written[day] = write_tape_rows(folder, day.isoformat(), list(_sample_tape_rows(day)))
        return written[day]

    return template


@pytest.fixture
def checking(monkeypatch, tmp_path, ledger_store, sample_tape_template):
    """Everything `main([..., 'ws-check'])` and `main([..., 'fidelity', ...])` reach outside this file,
    replaced: the clock (WS_NOW, a Wednesday afternoon, until a test sets `plumbing.now`), the env file
    (never read), the R2 listing and downloads, and the Neon connection. It starts armed for a good
    `ws-check`: the tape and the websocket rows of SESSION, and SESSION and the day before as the landed days.
    `ws_run` and `fidelity_run` check that each call was recorded (see `_recorded`)."""
    helpers = study._load_helpers()
    env_file = tmp_path / 'env.local'
    db = FakeNeon()
    reader = mock.create_autospec(TapeReader, instance=True)
    plumbing = SimpleNamespace(
        ledger_store=ledger_store,
        db=db,
        reader=reader,
        files={},
        failures={},
        landed={date(2026, 12, 28), SESSION},
        now=WS_NOW,
        stop_at=None,  # (statements run, the time the clock reads from then on)
        out_dir=tmp_path / 'out',
        env_file=env_file,
        from_env=mock.Mock(return_value=reader),
        resolve=mock.Mock(return_value=env_file),
        load_env=mock.Mock(),
    )

    def fetch_day(day, deadline=None):
        if day in plumbing.failures:
            raise plumbing.failures[day]
        return plumbing.files.get(day)

    def clock():
        if plumbing.stop_at is not None and len(db.statements) >= plumbing.stop_at[0]:
            return plumbing.stop_at[1]
        return plumbing.now

    def add_session(day: date, **how) -> None:
        plumbing.files[day] = _copy_into(sample_tape_template(day), tmp_path / 'tapes')
        db.ws_rows += _ws_rows(day, **how)

    reader.landed_days.side_effect = lambda: set(plumbing.landed)
    reader.fetch_day.side_effect = fetch_day
    monkeypatch.setattr(study, '_now_ct', clock)
    monkeypatch.setattr(study.TapeReader, 'from_env', plumbing.from_env)
    monkeypatch.setattr(helpers, 'resolve_env_file', plumbing.resolve)
    monkeypatch.setattr(helpers, 'load_env_local', plumbing.load_env)
    monkeypatch.setattr(helpers, 'connect_neon', db.connect)
    plumbing.add_session = add_session
    plumbing.fetched = lambda: [call.args[0] for call in reader.fetch_day.call_args_list]
    plumbing.released = lambda: [call.args[0] for call in reader.release.call_args_list]
    plumbing.ws_run = lambda *shared: _recorded(
        ledger_store, ['--out-dir', str(plumbing.out_dir), *shared, 'ws-check']
    )
    plumbing.fidelity_run = lambda *args, shared=(): _recorded(
        ledger_store, ['--out-dir', str(plumbing.out_dir), *shared, 'fidelity', *args]
    )
    plumbing.ws_result = lambda: json.loads((plumbing.out_dir / 'ws_check.json').read_text(encoding='utf-8'))
    plumbing.fidelity_result = lambda: json.loads((plumbing.out_dir / 'fidelity.json').read_text(encoding='utf-8'))
    add_session(SESSION)
    return plumbing


def _nothing_written(checking, *names: str) -> None:
    for name in names:
        assert not (checking.out_dir / name).exists(), name


# ── ws-check ────────────────────────────────────────────────────────────────


def test_ws_check_refuses_outside_its_window(checking, capsys):
    checking.now = datetime(2026, 12, 28, 16, 0, tzinfo=CT)  # a Monday: `_ws_check_open` has the rest

    assert checking.ws_run() == 2

    err = capsys.readouterr().err
    assert '15:00' in err
    assert '18:00' in err
    assert checking.db.statements == []
    assert checking.db.connections == []
    checking.resolve.assert_not_called()
    checking.from_env.assert_not_called()
    _nothing_written(checking, 'ws_check.json')


def test_ws_check_refuses_when_no_session_has_ws_rows(checking, capsys):
    checking.db.ws_rows.clear()

    assert checking.ws_run() == 2

    assert 'no landed tape day' in capsys.readouterr().err
    checking.reader.fetch_day.assert_not_called()
    checking.reader.close.assert_called_once_with()
    assert all(conn.closed for conn in checking.db.connections)
    _nothing_written(checking, 'ws_check.json')


def test_ws_check_refuses_when_nothing_has_landed(checking, capsys):
    checking.landed = set()

    assert checking.ws_run() == 2

    assert 'no landed tape day' in capsys.readouterr().err
    assert checking.db.statements == []


def test_ws_check_probes_the_three_latest_landed_days_before_today_newest_first(checking):
    checking.db.ws_rows.clear()
    checking.landed = {date(2026, 12, day) for day in (30, 29, 28, 24, 23)}  # the 30th is today
    # The fourth day back has rows; websocket rows last about three days, so it is not looked at.
    checking.db.ws_rows += _ws_rows(date(2026, 12, 23))

    assert checking.ws_run() == 2

    assert checking.db.queries('ws_option_trades') == [
        (_et(date(2026, 12, day), 10), _et(date(2026, 12, day), 10, 1)) for day in (29, 28, 24)
    ]


def test_ws_check_takes_the_newest_landed_day_that_has_ws_rows(checking):
    day = date(2026, 12, 28)
    checking.db.ws_rows.clear()  # the 29th has none
    checking.add_session(day)

    assert checking.ws_run() == 0

    assert checking.ws_result()['session'] == '2026-12-28'
    assert checking.fetched() == [day]
    # It stopped at the hit: the 28th's probe is the last probe.
    probes = [params for sql, params in checking.db.statements if 'LIMIT 1' in sql]
    assert [p[0].date() for p in probes] == [date(2026, 12, 29), date(2026, 12, 28)]


def test_ws_check_writes_shares_and_picks_truncate(checking):
    assert checking.ws_run() == 0

    start, _ = _last_run(checking.ledger_store)
    assert checking.ws_result() == {
        'session': SESSION.isoformat(),
        'chains': _sample_chains(SESSION),
        'n_ws_rows': N_WS_ROWS,
        'n_joined': N_WS_ROWS,
        'join': 'id',
        'ids_match_share': 1.0,
        'ids_match': True,
        'volume_present_share': 1.0,
        'volume_equal_share': 1.0,
        'ms_trunc_share': 1.0,
        'ms_round_share': 0.0,
        'ms_mode': 'truncate',
        'mismatch': dict.fromkeys(MISMATCH_FIELDS, 0.0),
        'run_id': start['run_id'],
    }


def test_ws_check_records_one_run_with_the_session_and_its_file(checking):
    assert checking.ws_run() == 0

    start, finish = _last_run(checking.ledger_store)
    assert start['declared_window'] == {'start': None, 'end': None}
    assert start['seeds'] is None
    assert start['params'] == {'out_dir': str(checking.out_dir), 'env_file': None, 'command': 'ws-check'}
    assert finish['observed_window'] == {'start': SESSION.isoformat(), 'end': SESSION.isoformat()}
    assert finish['variants'] == []  # a check records no candidates
    assert [item['name'] for item in finish['attachments']] == ['ws_check.json']
    assert set(finish['metrics']) == {
        'n_ws_rows', 'n_joined', 'ids_match_share', 'volume_present_share', 'volume_equal_share',
        'ms_trunc_share', 'ms_round_share',
    }  # fmt: skip
    assert finish['metrics']['n_joined'] == N_WS_ROWS
    # The sample is one bounded read: the 15 minutes from 10:00 ET, for the chosen chains.
    sample = [
        (sql, params) for sql, params in checking.db.statements if 'ws_option_trades' in sql and 'LIMIT 1' not in sql
    ]
    [(sql, params)] = sample
    assert params == (_et(SESSION, 10), _et(SESSION, 10, 15), _sample_chains(SESSION))
    assert ' '.join(sql.split()) == (
        "SELECT ws_trade_id::text AS ws_trade_id, option_chain, executed_at, price, size, side, "
        "implied_volatility, delta, open_interest, underlying_price, canceled, raw_payload->>'volume' AS volume "
        'FROM ws_option_trades WHERE executed_at >= %s AND executed_at < %s AND option_chain = ANY(%s)'
    )
    probe = [sql for sql, _ in checking.db.statements if 'LIMIT 1' in sql]
    assert ' '.join(probe[0].split()) == (
        'SELECT 1 AS present FROM ws_option_trades WHERE executed_at >= %s AND executed_at < %s LIMIT 1'
    )
    # The tape day is fetched once and released, the reader built from the study folder and closed, and
    # every connection closed.
    checking.from_env.assert_called_once_with(checking.out_dir / 'tape-cache')
    assert checking.fetched() == [SESSION]
    assert checking.released() == [SESSION]
    checking.reader.close.assert_called_once_with()
    assert len(checking.db.connections) == 2
    assert all(conn.closed for conn in checking.db.connections)
    checking.resolve.assert_called_once_with(None)
    checking.load_env.assert_called_once_with(checking.env_file)


def test_ws_check_needs_an_env_file(checking, capsys):
    checking.resolve.return_value = None

    assert checking.ws_run() == 2

    assert 'pass --env-file' in capsys.readouterr().err
    checking.from_env.assert_not_called()
    assert checking.db.statements == []


@pytest.mark.parametrize(
    ('where', 'error', 'code', 'said'),
    [
        pytest.param(
            'from_env',
            TapeReadError('R2 is not configured: missing R2_ENDPOINT_URL'),
            2,
            'R2 reader could not be built: TapeReadError',
            id='R2 is not configured',
        ),
        pytest.param(
            'landed_days',
            TapeReadError('listing fulltape/ failed (made-up detail)'),
            1,
            'listing the landed tape days failed: TapeReadError',
            id='the listing fails',
        ),
    ],
)
def test_ws_check_reports_a_reader_it_cannot_build_or_list_by_class(checking, capsys, where, error, code, said):
    if where == 'from_env':
        checking.from_env.side_effect = error
    else:
        checking.reader.landed_days.side_effect = error

    assert checking.ws_run() == code

    err = capsys.readouterr().err
    assert said in err.splitlines()
    assert 'R2_ENDPOINT_URL' not in err
    assert 'made-up detail' not in err
    assert checking.db.statements == []
    _nothing_written(checking, 'ws_check.json')


def test_ws_check_refuses_when_the_tape_has_no_spy_or_qqq_0dte_prints_in_the_window(checking, capsys):
    # The tape served for the 28th holds contracts that expire on the 29th: one day out, no 0 DTE chain.
    day = date(2026, 12, 28)
    checking.landed = {day}
    checking.files[day] = checking.files[SESSION]
    checking.db.ws_rows[:] = _edit(
        _ws_rows(SESSION), range(N_WS_ROWS), 'executed_at', lambda t: t - timedelta(days=1)
    )  # so the probe finds the 28th's 10:00 ET minute

    assert checking.ws_run() == 2

    assert 'no SPY or QQQ 0 DTE prints' in capsys.readouterr().err
    assert checking.released() == [day]
    assert len(checking.db.queries('ws_option_trades')) == 1  # the probe; no sample was read
    _nothing_written(checking, 'ws_check.json')


def test_ws_check_refuses_when_the_sampled_chains_have_no_websocket_rows(checking, capsys):
    # The probe finds a row in the 10:00 ET minute, but none for the chains the tape names.
    other = ('ffffffff-0000-4000-8000-000000000001', 'ZZZ261229C00001000', *checking.db.ws_rows[0][2:])
    checking.db.ws_rows[:] = [other]

    assert checking.ws_run() == 2

    assert 'no websocket rows' in capsys.readouterr().err
    _nothing_written(checking, 'ws_check.json')


def test_ws_check_fails_when_no_websocket_row_joins_the_tape(checking, capsys):
    strangers = [
        _ws_tuple(r, trade_id=f'ffffffff-0000-4000-8000-{n:012d}') for n, r in enumerate(_sampled(SESSION))
    ]
    checking.db.ws_rows[:] = _edit(strangers, range(N_WS_ROWS), 'price', lambda p: p + Decimal('7'))

    assert checking.ws_run() == 1

    assert 'joined nothing' in capsys.readouterr().err
    _nothing_written(checking, 'ws_check.json')


def _surfaced_by_class(checking, capsys, name: str, hidden: tuple[str, ...] = ()) -> None:
    """The run said what failed by its class alone, nothing a connection string or a path could be in
    (`hidden`), and left no result: the reader was closed and every connection it opened too."""
    captured = capsys.readouterr()
    assert name in captured.err
    for text in ('hunter2', 'postgres://', *hidden):
        assert text not in captured.err + captured.out
    _nothing_written(checking, 'ws_check.json')
    checking.reader.close.assert_called_once_with()
    assert all(conn.closed for conn in checking.db.connections)


def test_ws_check_neon_connect_failure(checking, capsys):
    checking.db.connect_error = RuntimeError(f'could not connect to {SECRET_TEXT}')

    assert checking.ws_run() == 1

    _surfaced_by_class(checking, capsys, 'RuntimeError')
    checking.reader.fetch_day.assert_not_called()


@pytest.mark.parametrize('after', [0, 1], ids=['the probe fails', 'the sample read fails'])
def test_ws_check_neon_query_failure(checking, capsys, after):
    checking.db.query_error = ConnectionError(f'server closed the connection to {SECRET_TEXT}')
    checking.db.query_error_from = after

    assert checking.ws_run() == 1

    _surfaced_by_class(checking, capsys, 'ConnectionError')
    # The tape was fetched only when the probe passed, and released either way it ended.
    assert checking.released() == ([SESSION] if after else [])


def test_ws_check_tape_fetch_failure(checking, capsys):
    checking.failures[SESSION] = TapeReadError('fulltape/2026-12-29-fulltape.parquet: R2 request failed (made-up)')

    assert checking.ws_run() == 1

    _surfaced_by_class(checking, capsys, 'TapeReadError', hidden=('fulltape/', 'made-up'))
    assert checking.released() == [SESSION]
    assert _last_run(checking.ledger_store)[1]['observed_window'] is None  # nothing was read


def test_ws_check_reports_a_tape_it_cannot_read_by_class(checking, capsys):
    corrupt = checking.files[SESSION]
    corrupt.write_bytes(b'this is not a parquet file')
    with pytest.raises(Exception) as caught:
        study._read_tape_sample(corrupt, SESSION)
    named = type(caught.value).__name__

    assert checking.ws_run() == 1

    _surfaced_by_class(checking, capsys, named, hidden=(str(corrupt),))
    assert checking.released() == [SESSION]


# ── fidelity: what each replayed day and each live day holds ────────────────

DAY1, DAY2, DAY3 = '2026-12-01', '2026-12-02', '2026-12-03'  # a Tuesday to a Thursday
WINDOW = ('--from', DAY1, '--to', DAY3)


def _at(day: str, hour: int, minute: int, second: int = 0, millisecond: int = 0) -> int:
    """Epoch milliseconds of an Eastern clock time on `day`."""
    return _ms(_et(date.fromisoformat(day), hour, minute, second)) + millisecond


def _instant(ms: int) -> datetime:
    return EPOCH + timedelta(milliseconds=ms)


def _c(tag: str) -> str:
    """A made-up contract id."""
    return f'T{tag}261201C00100000'


def _fire(chain: str, trigger_ms: int, scan_end_ms: int, entry: float = 1.25, **columns) -> dict:
    """One replayed fire, as `_replayed_day` takes it."""
    return {'option_chain_id': chain, 'trigger_ms': trigger_ms, 'scan_end_ms': scan_end_ms, 'entry_price': entry, **columns}


def _live(day: str, chain: str, trigger_ms: int, inserted_ms: int, entry: str = '1.2500') -> tuple:
    """One `lottery_finder_fires` row in FIRE_COLUMNS order, as psycopg2 returns it."""
    return (date.fromisoformat(day), chain, _instant(trigger_ms), _instant(inserted_ms), Decimal(entry))


_DAY_PARQUETS: dict[str, bytes] = {}  # the Parquet bytes of each set of fires `_replayed_day` has written


def _replayed_day(out_dir: Path, day: str, fires=(), *, stamp: str | None = 's1', run_id: str | None = 'run-a') -> None:
    """What a replayed day leaves: a Parquet of window7 fires of the main group (unless a fire says
    otherwise) and, last, its meta. The same fires are written once and copied after (a test speed-up)."""
    rows = [
        {**{col: _SAMPLE[kind] for col, kind in engine.FRAME_DTYPES.items()}, 'version': 'window7', 'group': 'main',
         'date': day, **fire}
        for fire in fires
    ]  # fmt: skip
    study.day_path(out_dir, day).parent.mkdir(parents=True, exist_ok=True)
    if (key := repr(rows)) not in _DAY_PARQUETS:
        frame = pd.DataFrame(rows, columns=list(engine.FRAME_DTYPES)).astype(engine.FRAME_DTYPES)
        _DAY_PARQUETS[key] = bytes(frame.to_parquet(None, index=False))
    study.day_path(out_dir, day).write_bytes(_DAY_PARQUETS[key])
    meta = {'date': day, **({} if stamp is None else {'stamp': stamp}), **({} if run_id is None else {'run_id': run_id})}
    study.meta_path(out_dir, day).write_text(json.dumps(meta), encoding='utf-8')


def _matched(day: str, chain: str, minute: int = 0) -> tuple[dict, tuple]:
    """A fire both sides have: triggered at 10:`minute`:07 ET, emitted by the run whose scan stands at
    10:`minute`:16, and stored by live 5 s after that scan."""
    trigger, scan_end = _at(day, 10, minute, 7), _at(day, 10, minute, 16)
    return _fire(chain, trigger, scan_end), _live(day, chain, trigger, scan_end + 5_000)


def _populate(checking, day: str, both='', replay_only='', live_only='', **meta) -> None:
    """The replay's file and live's rows for `day`: one contract with a fire on each side for each tag in
    `both`, one for the replay alone for each in `replay_only`, one for live alone for each in `live_only`
    (each a string of tags or a list of them)."""
    replay = [_matched(day, _c(tag))[0] for tag in [*both, *replay_only]]
    checking.db.fires[day] = [_matched(day, _c(tag))[1] for tag in [*both, *live_only]]
    _replayed_day(checking.out_dir, day, replay, **meta)


def _bad_runs(tmp_path: Path, *days: str, text: str | None = None) -> Path:
    path = tmp_path / 'bad-runs.csv'
    body = 'date,reason\n' + ''.join(f'{day},a run timed out\n' for day in days)
    path.write_text(body if text is None else text, encoding='utf-8')
    return path


# ── fidelity: refusals ──────────────────────────────────────────────────────


def test_fidelity_refuses_from_1800_ct(checking, capsys):
    checking.now = datetime(2026, 12, 28, 18, 0, tzinfo=CT)
    _populate(checking, DAY1, both='A')

    assert checking.fidelity_run('--from', DAY1, '--to', DAY1) == 2

    assert 'Neon sleeps' in capsys.readouterr().err
    assert checking.db.connections == []
    checking.resolve.assert_not_called()
    _nothing_written(checking, 'fidelity.json', 'fidelity_days.csv')


def test_fidelity_refuses_before_0500_ct(checking, capsys):
    checking.now = datetime(2026, 12, 28, 4, 59, tzinfo=CT)
    _populate(checking, DAY1, both='A')

    assert checking.fidelity_run('--from', DAY1, '--to', DAY1) == 2

    assert 'Neon sleeps' in capsys.readouterr().err
    assert checking.db.connections == []


def test_fidelity_runs_at_0500_ct(checking):
    checking.now = datetime(2026, 12, 28, 5, 0, tzinfo=CT)
    _populate(checking, DAY1, both='A')

    assert checking.fidelity_run('--from', DAY1, '--to', DAY1) == 0


def test_fidelity_refuses_with_a_missing_day_file(checking, capsys):
    _populate(checking, DAY1, both='A')
    _populate(checking, DAY3, both='A')  # the 2nd has neither a day file nor a no-tape marker

    assert checking.fidelity_run(*WINDOW) == 2

    err = capsys.readouterr().err
    assert DAY2 in err
    assert 'neither' in err
    assert checking.db.connections == []
    checking.resolve.assert_not_called()
    _nothing_written(checking, 'fidelity.json', 'fidelity_days.csv')


def test_fidelity_refuses_on_mixed_stamps(checking, capsys):
    _populate(checking, DAY1, both='A', stamp='s1')
    _populate(checking, DAY2, both='A', stamp='s2')
    _populate(checking, DAY3, both='A', stamp='s1')

    assert checking.fidelity_run(*WINDOW) == 2

    assert 'stamps' in capsys.readouterr().err
    assert checking.db.connections == []
    _nothing_written(checking, 'fidelity.json')


def test_fidelity_refuses_when_no_day_is_left_to_compare(checking, capsys, tmp_path):
    study.no_tape_path(checking.out_dir, DAY1).parent.mkdir(parents=True)
    study.no_tape_path(checking.out_dir, DAY1).write_text('{}', encoding='utf-8')
    _populate(checking, DAY2, both='A')

    assert checking.fidelity_run('--from', DAY1, '--to', DAY2, '--bad-runs', str(_bad_runs(tmp_path, DAY2))) == 2

    assert 'no replayed day is left' in capsys.readouterr().err
    assert checking.db.connections == []
    _nothing_written(checking, 'fidelity.json')


@pytest.mark.parametrize(
    ('text', 'said'),
    [
        pytest.param(None, 'cannot be read', id='a file that is not there'),
        pytest.param('day,reason\n2026-12-02,x\n', 'no "date" column', id='no date column'),
        pytest.param('date,reason\n2026-12-2,x\n', 'line 2: not a date', id='a date not written yyyy-mm-dd'),
        pytest.param('date,reason\n20261202,x\n', 'line 2: not a date', id='a compact date'),
        pytest.param('date,reason\n2026-12-02,x\n,\n', 'line 3: not a date', id='an empty date'),
        pytest.param('', 'no "date" column', id='an empty file'),
    ],
)
def test_a_bad_runs_file_it_cannot_use_is_refused_by_what_is_wrong_with_it(tmp_path, text, said):
    path = tmp_path / 'bad-runs.csv'
    if text is not None:
        path.write_text(text, encoding='utf-8')

    with pytest.raises(study.BadRunsError) as refused:
        study._read_bad_runs(path)

    assert said in str(refused.value)
    assert str(tmp_path) not in str(refused.value)  # no path of the machine


def test_fidelity_refuses_a_bad_runs_file_it_cannot_use(checking, capsys, tmp_path):
    _populate(checking, DAY1, both='A')

    assert checking.fidelity_run('--from', DAY1, '--to', DAY1, '--bad-runs', str(tmp_path / 'missing.csv')) == 2

    err = capsys.readouterr().err
    assert 'cannot be read' in err
    assert str(tmp_path) not in err
    assert checking.db.connections == []
    _nothing_written(checking, 'fidelity.json')


def test_the_bad_runs_file_takes_a_byte_order_mark_blank_lines_and_extra_columns(tmp_path):
    path = tmp_path / 'bad-runs.csv'
    path.write_bytes('﻿date,reason,note\n2026-12-02,timed out,x\n\n2026-12-03 ,missed,\n'.encode())

    assert study._read_bad_runs(path) == {'2026-12-02', '2026-12-03'}


def test_fidelity_needs_an_env_file(checking, capsys):
    _populate(checking, DAY1, both='A')
    checking.resolve.return_value = None

    assert checking.fidelity_run('--from', DAY1, '--to', DAY1) == 2

    assert 'pass --env-file' in capsys.readouterr().err
    assert checking.db.connections == []
    _nothing_written(checking, 'fidelity.json')


# ── fidelity: the comparison ────────────────────────────────────────────────


def test_fidelity_jaccard_and_pass_flag(checking, tmp_path):
    _populate(checking, DAY1, both='ABC', replay_only='E', live_only='D', run_id='run-a')
    _populate(checking, DAY2, both='AB', run_id='run-b')
    _populate(checking, DAY3, replay_only='Z', live_only='A', run_id='run-c')  # a bad day
    bad = _bad_runs(tmp_path, DAY3)

    assert checking.fidelity_run(*WINDOW, '--bad-runs', str(bad)) == 0

    result = checking.fidelity_result()
    assert result['per_day'] == [
        {'date': DAY1, 'jaccard': 0.6, 'live': 4, 'replay': 4, 'both': 3},
        {'date': DAY2, 'jaccard': 1.0, 'live': 2, 'replay': 2, 'both': 2},
    ]
    # The overall figure pools the contract-days (5 of 7), not the days' mean (0.8).
    assert result['contract_day_jaccard'] == pytest.approx(5 / 7)
    assert result['passed'] is False
    assert result['bad_days'] == [DAY3]
    assert result['days'] == [DAY1, DAY2]
    assert result['replay_run_ids'] == ['run-a', 'run-b']  # the bad day's file is not a source of the figure
    # The bad day left the figure, but it was read, and so it is observed.
    _, finish = _last_run(checking.ledger_store)
    assert finish['observed_window'] == {'start': DAY1, 'end': DAY3}
    assert [params for params in checking.db.queries('lottery_finder_fires')] == [(DAY1,), (DAY2,), (DAY3,)]


@pytest.mark.parametrize(
    ('both', 'live_only', 'replay_only', 'passed'),
    [
        pytest.param(19, 1, 0, True, id='19 of 20: exactly 0.95'),
        pytest.param(19, 0, 1, True, id='19 of 20 the other way'),
        pytest.param(18, 1, 1, False, id='18 of 20: 0.9'),
        pytest.param(20, 0, 0, True, id='all'),
        pytest.param(0, 2, 2, False, id='none'),
    ],
)
def test_fidelity_passes_at_a_contract_day_jaccard_of_exactly_the_bar(both, live_only, replay_only, passed):
    tags = [f'{n:02d}' for n in range(both + live_only + replay_only)]
    live_rows = [_matched(DAY1, _c(tag))[1] for tag in tags[: both + live_only]]
    replay_rows = [{'date': DAY1, **_matched(DAY1, _c(tag))[0]} for tag in [*tags[:both], *tags[both + live_only :]]]
    live = study.frame_from_cursor(SimpleNamespace(description=FIRE_COLUMNS, fetchall=lambda: live_rows))

    figures = study.compare_fidelity({DAY1: live}, pd.DataFrame(replay_rows), [DAY1])

    assert figures['contract_day_jaccard'] == both / (both + live_only + replay_only)
    assert figures['passed'] is passed


def test_fidelity_of_a_day_with_no_fire_on_either_side_agrees_but_gives_no_pooled_figure():
    live = study.frame_from_cursor(SimpleNamespace(description=FIRE_COLUMNS, fetchall=list))

    figures = study.compare_fidelity({DAY1: live}, study._empty_fires(), [DAY1])

    assert figures['per_day'] == [{'date': DAY1, 'jaccard': 1.0, 'live': 0, 'replay': 0, 'both': 0}]
    # Nothing was compared, so the day does not pass by agreeing about nothing.
    assert figures['contract_day_jaccard'] is None
    assert figures['passed'] is False
    assert figures['fire_key_jaccard'] is None


def test_fidelity_counts_only_window7_fires_of_the_main_group_at_any_entry_price(checking):
    day = DAY1
    trigger, scan_end = _at(day, 10, 0, 7), _at(day, 10, 0, 16)
    _replayed_day(
        checking.out_dir,
        day,
        [
            _fire(_c('A'), trigger, scan_end, entry=0.05),  # under the feed's 0.10 floor, yet a stored fire
            _fire(_c('B'), trigger, scan_end, version='day-sum'),
            _fire(_c('C'), trigger, scan_end, version='uw-volume'),
            _fire(_c('D'), trigger, scan_end, version='streaming'),
            _fire(_c('E'), trigger, scan_end, group='index'),
        ],
    )
    checking.db.fires[day] = [_live(day, _c('A'), trigger, scan_end + 5_000, '0.0500')]

    assert checking.fidelity_run('--from', day, '--to', day) == 0

    result = checking.fidelity_result()
    assert result['per_day'] == [{'date': day, 'jaccard': 1.0, 'live': 1, 'replay': 1, 'both': 1}]
    assert result['passed'] is True


def test_fidelity_key_match_tolerates_one_ms_not_two(checking):
    day = DAY1
    trigger, scan_end = _at(day, 10, 0, 7), _at(day, 10, 0, 16)
    offsets = {'A': 0, 'B': 1, 'C': -1, 'D': 2, 'E': -2}  # live's trigger against the replay's, in ms
    _replayed_day(checking.out_dir, day, [_fire(_c(tag), trigger, scan_end) for tag in offsets])
    checking.db.fires[day] = [
        # Live stored a matched fire 5 s after the run, and one it cannot match 100 s after.
        _live(day, _c(tag), trigger + offset, scan_end + (5_000 if abs(offset) <= 1 else 100_000))
        for tag, offset in offsets.items()
    ]

    assert checking.fidelity_run('--from', day, '--to', day) == 0

    result = checking.fidelity_result()
    assert result['contract_day_jaccard'] == 1.0
    assert result['fire_key_jaccard'] == 3 / (5 + 5 - 3)
    # The unmatched fires' 100 s are not in the quantiles.
    assert result['inserted_minus_scan_end_s'] == {'p10': 5.0, 'median': 5.0, 'p90': 5.0}


def test_match_keys_pairs_one_to_one_nearest_first_within_the_tolerance():
    assert study._match_keys([100], [100]) == [(0, 0)]
    assert study._match_keys([100], [101]) == [(0, 0)]
    assert study._match_keys([100], [99]) == [(0, 0)]
    assert study._match_keys([100], [102]) == []
    assert study._match_keys([100], [98]) == []
    assert study._match_keys([], [100]) == []
    assert study._match_keys([100], []) == []
    # A replay fire serves one live fire: the second has nothing left within 1 ms. The first live fire
    # (in time order) takes it, being the nearest-first walk's first step.
    assert study._match_keys([100, 101], [101]) == [(0, 0)]
    # The nearest of two candidates wins; a tie goes to the earlier one.
    assert study._match_keys([100], [99, 100]) == [(0, 1)]
    assert study._match_keys([100], [99, 101]) == [(0, 0)]
    # Each live fire takes the nearest replay fire still free.
    assert study._match_keys([100, 101], [100, 102]) == [(0, 0), (1, 1)]


def test_fidelity_first_fire_minute_and_entry_match_rates(checking):
    day = DAY1
    trigger = _at(day, 10, 0, 7)
    late = _at(day, 10, 30, 7)
    replay, live = [], []

    def both(tag, replay_scan, live_inserted, replay_entry, live_entry):
        replay.append(_fire(_c(tag), trigger, replay_scan, replay_entry))
        live.append(_live(day, _c(tag), trigger, live_inserted, live_entry))

    # live's minute is (inserted_at - 16 s) floored to the minute, the replay's is (scan_end - 16 s)'s
    both('1', _at(day, 10, 0, 16), _at(day, 10, 0, 21), 1.25, '1.2500')  # 10:00 and 10:00: 0 apart
    both('2', _at(day, 10, 0, 16), _at(day, 10, 2, 5), 1.255, '1.2500')  # 10:00 and 10:01 (a 16 s offset); entry 0.005 apart
    both('3', _at(day, 10, 0, 16), _at(day, 10, 3, 10), 2.0051, '2.0000')  # 10:00 and 10:02: 2 apart; entry 0.0051 apart
    both('4', _at(day, 10, 1, 16), _at(day, 10, 0, 21), 3.0, '3.0000')  # the replay a minute later: 1 apart
    both('5', _at(day, 10, 3, 16), _at(day, 10, 0, 21), 4.0, '4.0000')  # the replay 3 minutes later
    # A second fire on contract 1 whose timing is far apart: only each side's first fire counts.
    replay.append(_fire(_c('1'), late, _at(day, 10, 30, 16), 1.0))
    live.append(_live(day, _c('1'), late, _at(day, 10, 40, 21), '1.0000'))
    # Contracts one side alone has take no part in the timing and the entry rates.
    replay.append(_fire(_c('R'), trigger, _at(day, 10, 0, 16), 9.0))
    live.append(_live(day, _c('L'), trigger, _at(day, 10, 0, 21), '9.0000'))
    # Both sides hand the fires over latest first: a contract's first fire is its earliest trigger, not its first row.
    _replayed_day(checking.out_dir, day, replay[::-1])
    checking.db.fires[day] = live[::-1]

    assert checking.fidelity_run('--from', day, '--to', day) == 0

    result = checking.fidelity_result()
    assert result['first_fire_within_1min_share'] == 3 / 5  # contracts 1, 2 and 4 of the five both have
    assert result['entry_price_match_rate'] == 5 / 6  # six matched fires; the third is 0.0051 apart
    # Live's insert against the replay's emitting scan, over the six matched fires, linearly interpolated.
    assert result['inserted_minus_scan_end_s'] == pytest.approx({'p10': -115.0, 'median': 57.0, 'p90': 389.5})
    assert result['fire_key_jaccard'] == 6 / (7 + 7 - 6)


def test_fidelity_has_no_timing_or_entry_rate_when_no_fire_matches(checking):
    day = DAY1
    trigger, scan_end = _at(day, 10, 0, 7), _at(day, 10, 0, 16)
    _replayed_day(checking.out_dir, day, [_fire(_c('A'), trigger, scan_end)])
    checking.db.fires[day] = [_live(day, _c('B'), trigger, scan_end + 5_000)]

    assert checking.fidelity_run('--from', day, '--to', day) == 0

    result = checking.fidelity_result()
    assert result['contract_day_jaccard'] == 0.0
    assert result['passed'] is False
    assert result['fire_key_jaccard'] == 0.0
    assert result['first_fire_within_1min_share'] is None
    assert result['entry_price_match_rate'] is None
    assert result['inserted_minus_scan_end_s'] == {'p10': None, 'median': None, 'p90': None}


def test_fidelity_leaves_out_a_no_tape_day(checking):
    _populate(checking, DAY1, both='A')
    _populate(checking, DAY2, both='A', replay_only='B')
    study.no_tape_path(checking.out_dir, DAY3).write_text('{}', encoding='utf-8')
    checking.db.fires[DAY3] = [_matched(DAY3, _c('Z'))[1]]  # live has fires on that day; nothing to compare

    assert checking.fidelity_run(*WINDOW) == 0

    result = checking.fidelity_result()
    assert result['days'] == [DAY1, DAY2]
    assert result['no_tape_days'] == [DAY3]
    assert result['bad_days'] == []
    assert result['contract_day_jaccard'] == pytest.approx(2 / 3)  # 1 of 1 on the 1st, 1 of 2 on the 2nd
    assert checking.db.queries('lottery_finder_fires') == [(DAY1,), (DAY2,)]  # it was not read, so not observed
    assert _last_run(checking.ledger_store)[1]['observed_window'] == {'start': DAY1, 'end': DAY2}


def test_fidelity_ignores_a_bad_run_date_that_is_not_a_replayed_day_of_the_window(checking, tmp_path, capsys):
    # Friday the 4th and Monday the 7th are replayed; the Saturday between them is not a trading day.
    _populate(checking, '2026-12-04', both='A')
    _populate(checking, '2026-12-07', both='A')
    study.no_tape_path(checking.out_dir, '2026-12-07').unlink(missing_ok=True)
    bad = _bad_runs(tmp_path, '2026-11-30', '2026-12-05', '2026-12-30')  # before the window, a Saturday, after

    assert checking.fidelity_run('--from', '2026-12-04', '--to', '2026-12-07', '--bad-runs', str(bad)) == 0

    result = checking.fidelity_result()
    assert result['bad_days'] == []
    assert result['days'] == ['2026-12-04', '2026-12-07']
    assert '3 date(s) in the bad-runs file are not a replayed day of the window' in capsys.readouterr().out


def test_fidelity_without_a_bad_runs_file_counts_every_replayed_day(checking, capsys):
    _populate(checking, DAY1, both='A')

    assert checking.fidelity_run('--from', DAY1, '--to', DAY1) == 0

    assert checking.fidelity_result()['bad_days'] == []
    assert 'no --bad-runs' in capsys.readouterr().out


# ── fidelity: the run ───────────────────────────────────────────────────────


def test_fidelity_reads_the_briefs_query_for_each_day(checking):
    _populate(checking, DAY1, both='A')
    _populate(checking, DAY2, both='A')

    assert checking.fidelity_run('--from', DAY1, '--to', DAY2) == 0

    sqls = [sql for sql, _ in checking.db.statements]
    assert [' '.join(sql.split()) for sql in sqls] == [
        'SELECT date, option_chain_id, trigger_time_ct, inserted_at, entry_price FROM lottery_finder_fires '
        "WHERE date = %s AND inserted_at <= trigger_time_ct + INTERVAL '30 minutes' "
        "AND underlying_symbol NOT IN ('SPXW', 'NDXP', 'RUTW') ORDER BY id"
    ] * 2
    assert [params for _, params in checking.db.statements] == [(DAY1,), (DAY2,)]
    # The roots it leaves out are the engine's index and excluded roots.
    assert {'SPXW', 'NDXP', 'RUTW'} == engine.INDEX_ROOTS | engine.EXCLUDED_ROOTS
    assert all(conn.closed for conn in checking.db.connections)
    assert len(checking.db.connections) == 2  # one a day


def test_fidelity_records_one_run_with_its_window_files_and_figures(checking):
    _populate(checking, DAY1, both='AB', live_only='C', run_id='run-a')
    _populate(checking, DAY2, both='A', run_id='run-b')

    assert checking.fidelity_run('--from', DAY1, '--to', DAY2) == 0

    start, finish = _last_run(checking.ledger_store)
    assert start['declared_window'] == {'start': DAY1, 'end': DAY2}
    assert start['seeds'] is None
    assert start['params'] == {
        'out_dir': str(checking.out_dir),
        'env_file': None,
        'command': 'fidelity',
        'from_date': DAY1,
        'to_date': DAY2,
        'bad_runs': None,
    }
    assert finish['observed_window'] == {'start': DAY1, 'end': DAY2}
    assert finish['variants'] == []
    assert [item['name'] for item in finish['attachments']] == ['fidelity.json', 'fidelity_days.csv']
    result = checking.fidelity_result()
    assert set(result) == {
        'window', 'bad_days', 'days', 'stamp', 'replay_run_ids', 'contract_day_jaccard', 'passed', 'per_day',
        'fire_key_jaccard', 'inserted_minus_scan_end_s', 'first_fire_within_1min_share', 'entry_price_match_rate',
        'run_id', 'no_tape_days',
    }  # fmt: skip
    assert result['window'] == [DAY1, DAY2]
    assert result['stamp'] == 's1'
    assert result['replay_run_ids'] == ['run-a', 'run-b']
    assert result['run_id'] == start['run_id']
    assert result['contract_day_jaccard'] == pytest.approx(3 / 4)
    assert result['passed'] is False
    assert set(finish['metrics']) == {
        'days_compared', 'contract_day_jaccard', 'fire_key_jaccard', 'first_fire_within_1min_share',
        'entry_price_match_rate', 'passed',
    }  # fmt: skip
    assert finish['metrics']['days_compared'] == 2
    assert finish['metrics']['passed'] is False
    table = pd.read_csv(checking.out_dir / 'fidelity_days.csv')
    assert list(table.columns) == ['date', 'jaccard', 'live', 'replay', 'both']
    assert table.to_dict('records') == result['per_day']


def test_fidelity_stopped_by_the_clock_part_way_writes_nothing(checking, capsys):
    _populate(checking, DAY1, both='A')
    _populate(checking, DAY2, both='A')
    # The clock reads 18:00 CT once the first day's query has run.
    checking.stop_at = (1, datetime(2026, 12, 30, 18, 0, tzinfo=CT))

    assert checking.fidelity_run('--from', DAY1, '--to', DAY2) == 2

    assert f'Neon sleeps from 18:00 CT: stopped before {DAY2}' in capsys.readouterr().err
    assert checking.db.queries('lottery_finder_fires') == [(DAY1,)]
    assert all(conn.closed for conn in checking.db.connections)
    _nothing_written(checking, 'fidelity.json', 'fidelity_days.csv')


def test_fidelity_neon_query_failure_on_one_day(checking, capsys):
    _populate(checking, DAY1, both='A')
    _populate(checking, DAY2, both='A')
    _populate(checking, DAY3, both='A')
    checking.db.day_errors[DAY2] = ConnectionError(f'server closed the connection to {SECRET_TEXT}')

    assert checking.fidelity_run(*WINDOW) == 1

    captured = capsys.readouterr()
    assert f'{DAY2} FAILED: ConnectionError' in captured.err.splitlines()
    assert 'hunter2' not in captured.err + captured.out
    assert 'postgres://' not in captured.err + captured.out
    assert checking.db.queries('lottery_finder_fires') == [(DAY1,), (DAY2,)]  # it stopped at the failure
    assert all(conn.closed for conn in checking.db.connections)
    _nothing_written(checking, 'fidelity.json', 'fidelity_days.csv')
    assert _last_run(checking.ledger_store)[1]['observed_window'] == {'start': DAY1, 'end': DAY1}


def test_fidelity_neon_connect_failure(checking, capsys):
    _populate(checking, DAY1, both='A')
    checking.db.connect_error = RuntimeError(f'could not connect to {SECRET_TEXT}')

    assert checking.fidelity_run('--from', DAY1, '--to', DAY1) == 1

    captured = capsys.readouterr()
    assert f'{DAY1} FAILED: RuntimeError' in captured.err.splitlines()
    assert 'hunter2' not in captured.err + captured.out  # not even the driver's own print
    assert 'postgres://' not in captured.err + captured.out
    _nothing_written(checking, 'fidelity.json', 'fidelity_days.csv')


def test_fidelity_reports_a_day_file_it_cannot_read_by_class(checking, capsys):
    _populate(checking, DAY1, both='A')
    study.day_path(checking.out_dir, DAY1).write_bytes(b'this is not a parquet file')
    with pytest.raises(Exception) as caught:
        study.read_days(checking.out_dir, (DAY1, DAY1))
    named = type(caught.value).__name__

    assert checking.fidelity_run('--from', DAY1, '--to', DAY1) == 1

    err = capsys.readouterr().err
    assert f'reading the replayed days failed: {named}' in err.splitlines()  # the class, not its text
    assert str(checking.out_dir) not in err
    assert checking.db.connections == []
    _nothing_written(checking, 'fidelity.json')
