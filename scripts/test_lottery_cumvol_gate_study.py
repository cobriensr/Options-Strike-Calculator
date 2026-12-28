"""Tests for the volume-gate study's entry script (scripts/lottery_cumvol_gate_study.py).

R2, Neon and the real tapes are never reached. A mock reader replaces `TapeReader.from_env`, the
env-file helpers of ml/src's anchor_backfill_extract are replaced at that module's boundary, and
every tape, reference file and report folder lives under tmp_path. Every tape and reference is
made up. Run:

    ml/.venv/Scripts/python -m pytest scripts/test_lottery_cumvol_gate_study.py -q
"""

from __future__ import annotations

import gzip
import itertools
import json
import re
import subprocess
import sys
from collections import Counter
from datetime import UTC, date, datetime, timedelta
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


def write_tape(folder: Path, day: str) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    rows = _tape_rows(day)
    table = pa.table({name: [r[name] for r in rows] for name, _ in _COLUMNS}, schema=pa.schema(list(_COLUMNS)))
    path = folder / f'{day}-fulltape.parquet'
    pq.write_table(table, path)
    return path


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


@pytest.fixture
def replaying(monkeypatch, tmp_path, ledger_store):
    """Everything `main([..., 'replay', ...])` reaches outside this file, replaced: the env file
    (never read), the R2 listing and the downloads. The days `add_day` writes are the landed
    days unless a test sets `plumbing.landed`. `run()` checks that each call was recorded."""
    helpers = study._load_helpers()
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
        files[date.fromisoformat(day)] = write_tape(tmp_path / 'tapes', day)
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
    head = subprocess.run(
        ['git', 'rev-parse', 'HEAD'], cwd=study.REPO_ROOT, capture_output=True, text=True, check=True
    ).stdout.strip()
    assert meta['git_sha'] == head
    line = next(line for line in capsys.readouterr().out.splitlines() if line.startswith(DAY))
    assert 'replayed' in line
    assert f'secs={meta["secs"]}' in line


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
