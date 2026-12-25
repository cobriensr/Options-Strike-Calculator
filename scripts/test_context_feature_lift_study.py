"""Tests for the context feature lift study's run of the research ledger
(scripts/context_feature_lift_study.py).

Neon is never reached: the study's `load_env`, `psycopg2.connect` and
`pd.read_sql` are replaced, and `read_sql` hands back a made-up frame. The report
goes to a file under `tmp_path`. Run:

    ml/.venv/Scripts/python -m pytest scripts/test_context_feature_lift_study.py -q
"""

from __future__ import annotations

import hashlib
import sys
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import context_feature_lift_study as study  # noqa: E402
import ledger_fakes  # noqa: E402

SLUG = 'context-feature-lift'
ROWS = 120
# Twelve session days, every other day of a stretch of September.
DAYS = [date(2026, 9, 1) + timedelta(days=2 * n) for n in range(12)]
MADE_UP_URL = 'postgresql://made_up_user:made_up_pass@localhost:5432/made_up_db'
REAL_LOAD_ENV = study.load_env  # before any test replaces it


def lift_frame() -> pd.DataFrame:
    """What the query returns: a row a fire, with its session date, both outcome
    columns and the seven features. A fifth of the fires have no flow outcome, so
    the end-of-day one stands in for them."""
    rng = np.random.RandomState(7)
    frame = pd.DataFrame({'date': [DAYS[n % len(DAYS)] for n in range(ROWS)]})
    frame['realized_flow_inversion_pct'] = rng.normal(20, 60, ROWS)
    frame['realized_eod_pct'] = rng.normal(0, 60, ROWS)
    frame.loc[::5, 'realized_flow_inversion_pct'] = np.nan
    for feature in study.FEATURES:
        frame[feature] = rng.normal(0, 1, ROWS)
    return frame


@pytest.fixture
def plumbing(tmp_path, monkeypatch):
    """The study with its outside reach replaced. `queries` holds each SQL text
    `read_sql` was given; `connected` each URL `connect` was given; `closed` each
    connection closed."""
    seen = SimpleNamespace(
        report=tmp_path / 'report.md', queries=[], connected=[], closed=[]
    )

    def fake_connect(url):
        seen.connected.append(url)
        return SimpleNamespace(close=lambda: seen.closed.append(url))

    def fake_read_sql(query, conn):
        seen.queries.append(query)
        return lift_frame()

    monkeypatch.setattr(study, 'load_env', lambda: None)  # the real one reads .env.local
    monkeypatch.setattr(study, 'REPORT_PATH', seen.report)
    monkeypatch.setattr(study.psycopg2, 'connect', fake_connect)
    monkeypatch.setattr(study.pd, 'read_sql', fake_read_sql)
    monkeypatch.setenv('DATABASE_URL', MADE_UP_URL)
    return seen


def test_a_run_is_recorded_with_its_dates_its_report_and_its_numbers(
    plumbing, ledger_store, monkeypatch
):
    declared = ledger_fakes.spy_on_observe_all_history(monkeypatch)

    study.main()

    assert plumbing.report.is_file()
    assert plumbing.connected == [MADE_UP_URL]
    assert len(plumbing.closed) == 1
    start, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'ok'
    assert finish['error'] is None
    # The query bounds its window against the database's own CURRENT_DATE, so the
    # study declares none; every row it reads carries its session date, so the run
    # records the dates it read and never all history.
    assert start['params'] == {}
    assert start['declared_window'] == {'start': None, 'end': None}
    assert start['seeds'] is None
    assert declared == []
    assert finish['observed_window'] == {
        'start': DAYS[0].isoformat(),
        'end': DAYS[-1].isoformat(),
    }
    # Each of the seven features is scored STRONG, MODERATE or SKIP, so each is a candidate
    # (owner decision D2, 2026-12-25), in the order the study scores them.
    assert finish['variants'] == [{'name': feature, 'params': {}} for feature in study.FEATURES]
    # The report as it was written.
    [kept] = finish['attachments']
    body = plumbing.report.read_bytes()
    assert kept['name'] == 'report.md'
    assert kept['size'] == len(body)
    assert kept['sha256'] == hashlib.sha256(body).hexdigest()
    # The headline numbers the study prints, a figure a feature where it has one.
    assert set(finish['metrics']) == {
        'n_rows',
        'n_strong',
        'n_moderate',
        'lift_pct',
        'monotonicity',
    }
    assert set(finish['metrics']['lift_pct']) == set(study.FEATURES)
    assert set(finish['metrics']['monotonicity']) == set(study.FEATURES)


def test_the_query_selects_the_session_date(plumbing, ledger_store):
    study.main()

    [query] = plumbing.queries
    # `date` is in the select list, not only in the WHERE clause: the rows carry
    # their session dates, and the run's observed window comes from them.
    select_list = query.split('FROM')[0]
    assert 'f.date' in select_list
    assert 'f.date >= CURRENT_DATE' in query
    # Every column the analysis reads is still selected.
    for column in ('f.realized_flow_inversion_pct', 'f.realized_eod_pct'):
        assert column in select_list
    for feature in study.FEATURES:
        assert f'f.{feature}' in select_list


def test_a_failed_query_ends_the_run_in_error_and_keeps_nothing(
    plumbing, ledger_store, monkeypatch
):
    def lost(query, conn):
        raise RuntimeError('connection lost')

    monkeypatch.setattr(study.pd, 'read_sql', lost)

    with pytest.raises(RuntimeError, match='connection lost'):
        study.main()

    assert not plumbing.report.exists()
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'error'
    assert finish['error'] == {'type': 'RuntimeError', 'message': 'connection lost'}
    # Nothing was read, so no window and nothing scored; nothing was written, so nothing to keep.
    assert finish['observed_window'] is None
    assert finish['variants'] == []
    assert finish['attachments'] == []
    assert finish['metrics'] == {}


def test_every_feature_is_declared_before_the_first_is_scored(
    plumbing, ledger_store, monkeypatch
):
    def cannot_score(df, feature):
        raise ValueError('cannot score')

    monkeypatch.setattr(study, 'analyze_feature', cannot_score)

    with pytest.raises(ValueError, match='cannot score'):
        study.main()

    # The first feature failed, yet the record names all seven the study was to score.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'error'
    assert [variant['name'] for variant in finish['variants']] == study.FEATURES
    assert finish['attachments'] == []


def test_a_failed_report_write_ends_the_run_in_error_without_numbers(
    plumbing, ledger_store, monkeypatch
):
    def half_a_file(self, text, *args, **kwargs):
        self.write_bytes(b'# half')
        raise OSError('disk full')

    monkeypatch.setattr(Path, 'write_text', half_a_file)

    with pytest.raises(OSError, match='disk full'):
        study.main()

    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'error'
    assert finish['error'] == {'type': 'OSError', 'message': 'disk full'}
    # The days were read before the report failed; the report was never written
    # whole, so none is kept and no figure is recorded.
    assert finish['observed_window'] == {
        'start': DAYS[0].isoformat(),
        'end': DAYS[-1].isoformat(),
    }
    assert finish['attachments'] == []
    assert finish['metrics'] == {}


def test_a_missing_env_file_ends_the_run_in_error_before_anything_connects(
    plumbing, ledger_store, monkeypatch, tmp_path
):
    # The study's own `load_env`, pointed at a path with no env file behind it.
    monkeypatch.setattr(study, 'load_env', REAL_LOAD_ENV)
    monkeypatch.setattr(study, 'ENV_FILE', tmp_path / 'no-such.env')

    with pytest.raises(SystemExit, match='Missing env file'):
        study.main()

    assert plumbing.connected == []
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'error'
    assert finish['error']['type'] == 'SystemExit'
    assert finish['observed_window'] is None
    assert finish['attachments'] == []
    assert finish['metrics'] == {}


def test_the_run_opens_before_the_env_file_is_read(plumbing, ledger_store, monkeypatch):
    # `load_env` runs inside the run, so a missing env file ends the run in error
    # (the test above) instead of raising before any run exists.
    started: list[int] = []

    def load_env():
        started.append(len(ledger_fakes.runs(ledger_store.client, SLUG)))

    monkeypatch.setattr(study, 'load_env', load_env)

    study.main()

    assert started == [1]
