"""Self-tests for the no-database guard in sidecar/conftest.py.

The conftest installs a psycopg2 mock whose connect() and
ThreadedConnectionPool(...) record the attempt and raise a BaseException,
forces DATABASE_URL to a fake, and removes the other database and
writable-store env names. Each block is proven here: the in-process tests
provoke an attempt directly, and the subprocess tests run a probe suite under
a copy of the real conftest, because the forced env, the unconditional mock
and the session-end check cannot be observed from inside the session they
guard.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path
from unittest.mock import MagicMock

import psycopg2
import psycopg2.pool
import pytest

import db
from conftest import BLOCKED_ENV_NAMES, FAKE_DATABASE_URL, DatabaseAccessBlocked

DSN = "postgresql://user:hunter2@invalid.invalid/db"
MESSAGE = "tests must not connect to a database"


def test_psycopg2_is_the_mock_not_the_driver():
    assert isinstance(psycopg2, MagicMock)
    assert isinstance(psycopg2.pool, MagicMock)


def test_connect_is_blocked_and_recorded(db_block_attempts):
    with pytest.raises(DatabaseAccessBlocked, match=MESSAGE):
        psycopg2.connect(DSN)
    assert db_block_attempts.new == ["psycopg2.connect"]
    db_block_attempts.discard()


def test_pool_construction_is_blocked_and_recorded(db_block_attempts):
    with pytest.raises(DatabaseAccessBlocked, match=MESSAGE):
        psycopg2.pool.ThreadedConnectionPool(1, 2, DSN)
    assert db_block_attempts.new == ["psycopg2.pool.ThreadedConnectionPool"]
    db_block_attempts.discard()


def test_the_health_probe_cannot_reach_a_database(monkeypatch, db_block_attempts):
    # The production path: src/db.py's is_db_healthy() with the fake settings
    # calls psycopg2.connect, the one connection the sidecar makes. The probe
    # runs on a worker thread and catches Exception only, so the guard's
    # BaseException still reaches the caller, and nothing is left cached or
    # in flight.
    monkeypatch.setattr(db, "_state", db._ProbeState())
    with pytest.raises(DatabaseAccessBlocked, match=MESSAGE):
        db.is_db_healthy()
    assert db_block_attempts.new == ["psycopg2.connect"]
    assert db._state.probe is None
    assert db._state.ok is None
    db_block_attempts.discard()


def test_a_test_that_patches_connect_replaces_the_stub(monkeypatch):
    # tests/test_db.py patches psycopg2.connect this way.
    connect = MagicMock()
    monkeypatch.setattr(psycopg2, "connect", connect)
    assert psycopg2.connect(DSN) is connect.return_value


def test_a_test_that_patches_the_pool_replaces_the_stub(monkeypatch):
    # The pool stub stays as a second line of defence: a pool added back later
    # is blocked until its tests patch it, as here.
    factory = MagicMock()
    monkeypatch.setattr(psycopg2.pool, "ThreadedConnectionPool", factory)
    assert psycopg2.pool.ThreadedConnectionPool(1, 2, DSN) is factory.return_value


def test_blocked_error_is_not_an_exception():
    # Library code wraps connects in `except Exception`; a plain Exception
    # subclass would be swallowed and the suite would go green.
    assert not issubclass(DatabaseAccessBlocked, Exception)


def test_message_does_not_echo_the_dsn(db_block_attempts):
    with pytest.raises(DatabaseAccessBlocked) as caught:
        psycopg2.connect(DSN)
    db_block_attempts.discard()
    assert "hunter2" not in str(caught.value)


def test_the_fake_url_is_in_place():
    assert os.environ["DATABASE_URL"] == FAKE_DATABASE_URL


# ── Subprocess probes ────────────────────────────────────────────────────────


def _run_probe(
    tmp_path: Path,
    probe_source: str,
    extra_files=None,
    extra_args=(),
    extra_env=None,
):
    """Run a probe suite under a copy of the real conftest in an empty dir."""
    shutil.copy(Path(__file__).resolve().parent.parent / "conftest.py", tmp_path)
    (tmp_path / "test_probe.py").write_text(textwrap.dedent(probe_source))
    for rel, source in (extra_files or {}).items():
        (tmp_path / rel).write_text(textwrap.dedent(source))
    env = dict(os.environ)
    env.update(dict.fromkeys(BLOCKED_ENV_NAMES, "set-by-the-parent-run"))
    env["DATABASE_URL"] = "postgresql://real:secret@invalid.invalid/prod"
    env.update(extra_env or {})
    env["PYTHONPATH"] = str(tmp_path)
    return subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-p",
            "no:cacheprovider",
            *extra_args,
            "--rootdir",
            str(tmp_path),
            str(tmp_path),
        ],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=180,
    )


def test_env_is_forced_to_the_fake_and_scrubbed(tmp_path):
    result = _run_probe(
        tmp_path,
        """
        import os
        from conftest import BLOCKED_ENV_NAMES, FAKE_DATABASE_URL

        # What a source module read at import (collection) time would see,
        # before any fixture has run: config.Settings() validates then.
        URL_AT_IMPORT = os.environ.get("DATABASE_URL")
        LEAKED_AT_IMPORT = [n for n in BLOCKED_ENV_NAMES if n in os.environ]

        def test_import_time_sees_only_the_fake():
            assert URL_AT_IMPORT == FAKE_DATABASE_URL
            assert LEAKED_AT_IMPORT == []

        def test_database_url_is_the_fake():
            assert os.environ["DATABASE_URL"] == FAKE_DATABASE_URL

        def test_every_other_blocked_name_is_gone():
            leaked = [n for n in BLOCKED_ENV_NAMES if n in os.environ]
            assert leaked == []

        def test_a_sets_values_and_never_cleans_up():
            os.environ["DATABASE_URL"] = "postgresql://real:secret@invalid.invalid/p"
            os.environ["BLOB_READ_WRITE_TOKEN"] = "leaked"

        def test_b_does_not_see_what_test_a_left():
            assert os.environ["DATABASE_URL"] == FAKE_DATABASE_URL
            assert "BLOB_READ_WRITE_TOKEN" not in os.environ
        """,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_an_exported_sentry_dsn_never_reaches_a_test(tmp_path):
    # SENTRY_DSN is not a database name, but init_sentry() reads it, so a DSN
    # exported in the developer's shell would reach a real client the first time
    # a test called an unpatched init_sentry(). The names are spelled out here
    # because the probe's conftest copy is the thing under test: reading the
    # list from it would pass vacuously once the entry was dropped.
    result = _run_probe(
        tmp_path,
        """
        import os

        import pytest

        FAKE_DSN = "https://public@sentry.example.invalid/1"

        # What a source module read at import (collection) time would see.
        DSN_AT_IMPORT = os.environ.get("SENTRY_DSN")

        @pytest.fixture
        def own_fake_dsn(monkeypatch):
            # The shape of tests/conftest.py's sentry_events fixture.
            monkeypatch.setenv("SENTRY_DSN", FAKE_DSN)

        def test_import_time_sees_no_dsn():
            assert DSN_AT_IMPORT is None

        # .get() rather than `in os.environ`: a failure then prints one value,
        # not the whole environment.
        def test_a_test_sees_no_dsn():
            assert os.environ.get("SENTRY_DSN") is None

        def test_a_fixture_still_sets_its_own_fake(own_fake_dsn):
            assert os.environ.get("SENTRY_DSN") == FAKE_DSN

        def test_the_fake_does_not_outlive_its_test():
            assert os.environ.get("SENTRY_DSN") is None
        """,
        extra_env={"SENTRY_DSN": "https://parent@sentry.example.invalid/9"},
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_the_mock_replaces_a_driver_imported_first(tmp_path):
    # A plugin that imports the real psycopg2 before the conftest loads used
    # to make the conftest skip its mock; the mock is now unconditional.
    #
    # The plugin records whether it really imported the driver. Without that
    # the probe would pass vacuously in a venv that lacks psycopg2 (the plugin's
    # `except ImportError` would leave nothing for the conftest to replace), so
    # the probe asserts the preload happened.
    result = _run_probe(
        tmp_path,
        """
        import sys
        from unittest.mock import MagicMock

        import preload_psycopg2

        def test_the_plugin_really_imported_the_driver_first():
            assert preload_psycopg2.PRELOADED_REAL

        def test_the_mock_won():
            assert isinstance(sys.modules["psycopg2"], MagicMock)
            assert isinstance(sys.modules["psycopg2.pool"], MagicMock)
        """,
        extra_files={
            "preload_psycopg2.py": """
                PRELOADED_REAL = False
                try:
                    import psycopg2  # the real driver, imported first
                    import psycopg2.pool  # noqa: F401

                    PRELOADED_REAL = True
                except ImportError:
                    pass
            """
        },
        extra_args=("-p", "preload_psycopg2"),
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_swallowed_attempt_fails_the_session(tmp_path):
    result = _run_probe(
        tmp_path,
        """
        import psycopg2

        def test_swallows_the_block():
            try:
                psycopg2.connect("postgresql://x@invalid.invalid/db")
            except BaseException:
                pass
        """,
    )
    output = result.stdout + result.stderr
    assert result.returncode != 0, output
    assert "psycopg2.connect" in output
    assert MESSAGE in output


def test_discarding_in_a_self_test_does_not_hide_an_earlier_offender(tmp_path):
    # test_a swallows the block; test_b is a well-behaved self-test that
    # discards its own attempt. Wiping the whole log (the old `.clear()`)
    # would erase test_a's entry and turn the session green.
    result = _run_probe(
        tmp_path,
        """
        import psycopg2
        import pytest
        from conftest import DatabaseAccessBlocked

        def test_a_swallows_the_block():
            try:
                psycopg2.connect("postgresql://x@invalid.invalid/db")
            except BaseException:
                pass

        def test_b_self_test_discards_its_own_attempt(db_block_attempts):
            with pytest.raises(DatabaseAccessBlocked):
                psycopg2.connect("postgresql://x@invalid.invalid/db")
            assert db_block_attempts.new == ["psycopg2.connect"]
            db_block_attempts.discard()
        """,
    )
    output = result.stdout + result.stderr
    assert result.returncode != 0, output
    assert "tried 1 time(s)" in output
