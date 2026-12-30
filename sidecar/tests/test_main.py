"""Tests for sidecar/src/main.py.

The entry point: what it starts and in what order, what it needs to boot, and
how it shuts down.

Mock strategy:
- All side-effecting subsystems (start_health_server, init_sentry,
  wait_for_shutdown, the warm-up thread) are monkeypatched so the test doesn't
  make any I/O or block.
"""

from __future__ import annotations

import signal
from unittest.mock import MagicMock

import pytest

import auth
import config
import main


@pytest.fixture()
def patched_subsystems(monkeypatch: pytest.MonkeyPatch) -> dict[str, MagicMock]:
    """Replace every side-effecting call inside main() with a MagicMock.

    Returned dict lets each test assert which subsystems did or did not
    run.
    """
    mocks = {
        "init_sentry": MagicMock(),
        "start_health_server": MagicMock(),
        "wait_for_shutdown": MagicMock(),
        # `threading.Thread` as `main` sees it: the Take-It warm-up thread.
        "Thread": MagicMock(),
    }

    monkeypatch.setattr(main, "init_sentry", mocks["init_sentry"])
    monkeypatch.setattr(main, "start_health_server", mocks["start_health_server"])
    monkeypatch.setattr(main, "wait_for_shutdown", mocks["wait_for_shutdown"])
    # Replace the name `threading` inside `main`, not an attribute of the shared
    # module, which everything else that imports it would see.
    monkeypatch.setattr(main, "threading", MagicMock(Thread=mocks["Thread"]))
    # Signal registration is process-global; never let a test install
    # the real shutdown handler into the pytest process.
    monkeypatch.setattr(main.signal, "signal", MagicMock())

    return mocks


# ---------------------------------------------------------------------------
# Config — regression guards for the Databento removal (2026-09-29)
#
# DATABENTO_API_KEY is referenced below only to delete it from the
# environment, proving neither Settings() nor main() requires it any more,
# and to assert Settings has no databento_api_key field.
# ---------------------------------------------------------------------------


def test_settings_constructs_without_databento_api_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Settings() must not require DATABENTO_API_KEY. Databento was
    removed, and a leftover required field would raise a ValidationError
    at config.py import time — taking the whole sidecar (SHAP + archive
    serving) down once the key is deleted from Railway."""
    monkeypatch.delenv("DATABENTO_API_KEY", raising=False)

    settings = config.Settings()

    assert not hasattr(settings, "databento_api_key")


def test_settings_constructs_without_database_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Settings() runs at import, so a required field for a variable Railway no
    longer holds would stop the sidecar at boot."""
    monkeypatch.delenv("DATABASE_URL", raising=False)

    # _env_file=None so a developer's local sidecar/.env can't satisfy a
    # required field and mask a regression.
    settings = config.Settings(_env_file=None)

    assert not hasattr(settings, "database_url")


# ---------------------------------------------------------------------------
# main() — boot
# ---------------------------------------------------------------------------


def test_main_boots_without_database_url(
    monkeypatch: pytest.MonkeyPatch,
    patched_subsystems: dict[str, MagicMock],
) -> None:
    """The sidecar reads nothing from Neon, so removing DATABASE_URL from
    Railway must not make it exit at boot."""
    monkeypatch.delenv("DATABASE_URL", raising=False)

    main.main()

    patched_subsystems["init_sentry"].assert_called_once()
    patched_subsystems["start_health_server"].assert_called_once()
    patched_subsystems["wait_for_shutdown"].assert_called_once()


def test_main_boots_without_databento_api_key(
    monkeypatch: pytest.MonkeyPatch,
    patched_subsystems: dict[str, MagicMock],
) -> None:
    """DATABENTO_API_KEY is no longer required: main() must boot through to the
    HTTP server without it rather than sys.exit(1) (the pre-removal behavior
    that would have taken SHAP + archive serving down with it)."""
    monkeypatch.delenv("DATABENTO_API_KEY", raising=False)

    main.main()

    patched_subsystems["start_health_server"].assert_called_once()
    patched_subsystems["wait_for_shutdown"].assert_called_once()


# ---------------------------------------------------------------------------
# main() — boot order
# ---------------------------------------------------------------------------


def test_main_starts_the_takeit_warm_up_after_the_server(
    monkeypatch: pytest.MonkeyPatch,
    patched_subsystems: dict[str, MagicMock],
) -> None:
    """The warm-up (a load failure of a new image shows up at deploy time) runs
    on a daemon thread, so it neither holds up boot nor outlives the process,
    and starts once the server is up and SIGTERM has a handler."""
    order: list[str] = []
    patched_subsystems["start_health_server"].side_effect = lambda **_kw: order.append(
        "server"
    )
    monkeypatch.setattr(
        main.signal, "signal", MagicMock(side_effect=lambda *_a: order.append("signal"))
    )
    thread = patched_subsystems["Thread"]
    thread.return_value.start.side_effect = lambda: order.append("warm-up")
    patched_subsystems["wait_for_shutdown"].side_effect = lambda: order.append("wait")

    main.main()

    thread.assert_called_once_with(
        target=main.takeit_server.warm_current_versions,
        name="takeit-warm-up",
        daemon=True,
    )
    thread.return_value.start.assert_called_once_with()
    assert order == ["server", "signal", "signal", "warm-up", "wait"]


# ---------------------------------------------------------------------------
# main() — short shared secrets
# ---------------------------------------------------------------------------


def _boot_errors(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [
        r.getMessage()
        for r in caplog.records
        if r.name == "sidecar" and r.levelname == "ERROR"
    ]


def test_main_logs_one_error_naming_a_short_secret_and_not_its_value(
    monkeypatch: pytest.MonkeyPatch,
    patched_subsystems: dict[str, MagicMock],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The error names the variable. It carries no value and no length, not
    even the minimum, and a short secret does not stop the boot."""
    short = "short-shared-value"  # 18 characters
    monkeypatch.setenv(auth.SHARED_SECRET_ENV, short)
    monkeypatch.setenv(auth.SEED_TOKEN_ENV, "t" * 40)

    main.main()

    errors = _boot_errors(caplog)
    assert len(errors) == 1
    assert auth.SHARED_SECRET_ENV in errors[0]
    assert auth.SEED_TOKEN_ENV not in errors[0]
    assert short not in errors[0]
    assert "18" not in errors[0]
    assert str(auth.MIN_SECRET_LEN) not in errors[0]
    patched_subsystems["start_health_server"].assert_called_once()
    patched_subsystems["wait_for_shutdown"].assert_called_once()


def test_main_names_every_short_secret_in_the_one_error(
    monkeypatch: pytest.MonkeyPatch,
    patched_subsystems: dict[str, MagicMock],
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setenv(auth.SHARED_SECRET_ENV, "x" * 7)
    monkeypatch.setenv(auth.SEED_TOKEN_ENV, "y" * 9)

    main.main()

    errors = _boot_errors(caplog)
    assert len(errors) == 1
    assert auth.SHARED_SECRET_ENV in errors[0]
    assert auth.SEED_TOKEN_ENV in errors[0]
    assert "xxx" not in errors[0]
    assert "yyy" not in errors[0]


@pytest.mark.parametrize(
    ("shared", "seed"),
    [(None, None), ("", ""), ("a" * 32, "b" * 32), ("a" * 64, None)],
    ids=["unset", "empty", "at-the-minimum", "long"],
)
def test_main_logs_no_secret_error_when_no_secret_is_short(
    monkeypatch: pytest.MonkeyPatch,
    patched_subsystems: dict[str, MagicMock],
    caplog: pytest.LogCaptureFixture,
    shared: str | None,
    seed: str | None,
) -> None:
    for name, value in ((auth.SHARED_SECRET_ENV, shared), (auth.SEED_TOKEN_ENV, seed)):
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)

    main.main()

    assert _boot_errors(caplog) == []


def test_main_wires_health_server_with_the_seeder_only(
    patched_subsystems: dict[str, MagicMock],
) -> None:
    """The health server gets the archive seeder, and no database, Databento or
    Theta reporter (all three are gone)."""
    main.main()

    kwargs = patched_subsystems["start_health_server"].call_args.kwargs
    assert kwargs["port"] == main.settings.port
    assert kwargs["seed_is_busy"] is main.archive_seeder.is_seeding
    assert set(kwargs) == {"port", "seed_archive", "seed_is_busy"}


# ---------------------------------------------------------------------------
# main() — seed_callable branch
# ---------------------------------------------------------------------------


def test_main_builds_seed_callable_when_archive_env_present(
    monkeypatch: pytest.MonkeyPatch,
    patched_subsystems: dict[str, MagicMock],
) -> None:
    """When ARCHIVE_MANIFEST_URL + BLOB_READ_WRITE_TOKEN are set, main()
    must define a seed_callable that delegates to archive_seeder and
    pass it to start_health_server."""
    monkeypatch.setenv("ARCHIVE_MANIFEST_URL", "https://example.com/m.json")
    monkeypatch.setenv("BLOB_READ_WRITE_TOKEN", "blob-token")
    monkeypatch.setenv("ARCHIVE_ROOT", "/tmp/archive-test")

    # Stub archive_seeder.seed_from_manifest so calling the closure is safe.
    fake_result = MagicMock()
    fake_result.as_dict.return_value = {"ok": True, "files": 3}
    fake_seed = MagicMock(return_value=fake_result)
    monkeypatch.setattr(main.archive_seeder, "seed_from_manifest", fake_seed)

    main.main()

    # The callable should have been forwarded to start_health_server
    # under the seed_archive kwarg.
    kwargs = patched_subsystems["start_health_server"].call_args.kwargs
    seed_callable = kwargs["seed_archive"]
    assert seed_callable is not None

    # Invoking it must call archive_seeder with the env-derived args.
    result = seed_callable()
    assert result == {"ok": True, "files": 3}
    fake_seed.assert_called_once_with(
        "https://example.com/m.json", "/tmp/archive-test", "blob-token"
    )


def test_main_disables_seed_callable_when_archive_env_missing(
    monkeypatch: pytest.MonkeyPatch,
    patched_subsystems: dict[str, MagicMock],
) -> None:
    """Without the archive env vars, seed_archive must be None so the
    health server rejects POST /admin/seed-archive with 401."""
    monkeypatch.delenv("ARCHIVE_MANIFEST_URL", raising=False)
    monkeypatch.delenv("BLOB_READ_WRITE_TOKEN", raising=False)

    main.main()

    kwargs = patched_subsystems["start_health_server"].call_args.kwargs
    assert kwargs["seed_archive"] is None


# ---------------------------------------------------------------------------
# shutdown() — graceful signal handler
# ---------------------------------------------------------------------------


@pytest.fixture()
def shutdown_fixtures(monkeypatch: pytest.MonkeyPatch) -> dict[str, MagicMock]:
    """Patch every side effect inside shutdown(): time.sleep + sys.exit.
    Also reset the module-level _shutting_down flag so each test starts
    from a clean slate."""
    monkeypatch.setattr(main, "_shutting_down", False)

    mocks = {
        "time_sleep": MagicMock(),
        "sys_exit": MagicMock(side_effect=SystemExit(0)),
    }

    monkeypatch.setattr(main.time, "sleep", mocks["time_sleep"])
    monkeypatch.setattr(main.sys, "exit", mocks["sys_exit"])

    return mocks


def test_shutdown_exits_zero(
    shutdown_fixtures: dict[str, MagicMock],
) -> None:
    """shutdown exits 0 and marks the process as shutting down."""
    with pytest.raises(SystemExit):
        main.shutdown(signal.SIGTERM, None)

    shutdown_fixtures["sys_exit"].assert_called_once_with(0)
    assert main._shutting_down is True


def test_shutdown_sleeps_before_exiting(
    shutdown_fixtures: dict[str, MagicMock],
) -> None:
    """The grace sleep runs BEFORE the exit, so an in-flight request can
    finish."""
    call_order: list[str] = []
    shutdown_fixtures["time_sleep"].side_effect = lambda _s: call_order.append("sleep")

    def fake_exit(_code: int) -> None:
        call_order.append("exit")
        raise SystemExit(0)

    shutdown_fixtures["sys_exit"].side_effect = fake_exit

    with pytest.raises(SystemExit):
        main.shutdown(signal.SIGINT, None)

    assert call_order == ["sleep", "exit"]


def test_shutdown_is_idempotent(
    shutdown_fixtures: dict[str, MagicMock],
) -> None:
    """A second SIGTERM must early-return without re-running cleanup —
    Railway can fire SIGTERM repeatedly if the container is slow to die."""
    # First call sets _shutting_down=True and exits.
    with pytest.raises(SystemExit):
        main.shutdown(signal.SIGTERM, None)

    shutdown_fixtures["time_sleep"].reset_mock()
    shutdown_fixtures["sys_exit"].reset_mock()

    # Second call: _shutting_down is already True, so the function
    # must return immediately without re-running any cleanup.
    main.shutdown(signal.SIGTERM, None)

    shutdown_fixtures["time_sleep"].assert_not_called()
    shutdown_fixtures["sys_exit"].assert_not_called()


# ---------------------------------------------------------------------------
# wait_for_shutdown() — keeps the process alive for the daemon HTTP thread
# ---------------------------------------------------------------------------


def test_wait_for_shutdown_returns_immediately_when_already_shutting_down(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "_shutting_down", True)
    sleep_mock = MagicMock()
    monkeypatch.setattr(main.time, "sleep", sleep_mock)

    main.wait_for_shutdown()

    sleep_mock.assert_not_called()


def test_wait_for_shutdown_blocks_until_flag_flips(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The loop keeps sleeping while the process is live and exits once
    shutdown has begun."""
    monkeypatch.setattr(main, "_shutting_down", False)
    sleep_calls: list[float] = []

    def _fake_sleep(s: float) -> None:
        sleep_calls.append(s)
        if len(sleep_calls) >= 3:
            main._shutting_down = True

    monkeypatch.setattr(main.time, "sleep", _fake_sleep)

    main.wait_for_shutdown()

    assert sleep_calls == [1.0, 1.0, 1.0]


def test_wait_for_shutdown_propagates_signal_handler_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """shutdown() ends the process with sys.exit(0) from the signal
    handler, which surfaces as SystemExit out of the sleep. The wait
    must not swallow it."""
    monkeypatch.setattr(main, "_shutting_down", False)
    monkeypatch.setattr(main.time, "sleep", MagicMock(side_effect=SystemExit(0)))

    with pytest.raises(SystemExit) as exc_info:
        main.wait_for_shutdown()

    assert exc_info.value.code == 0


# ---------------------------------------------------------------------------
# Signal handler registration & __main__ guard
# ---------------------------------------------------------------------------


def test_main_registers_signal_handlers_before_waiting(
    monkeypatch: pytest.MonkeyPatch,
    patched_subsystems: dict[str, MagicMock],
) -> None:
    """main() must register shutdown for SIGTERM AND SIGINT before
    parking in wait_for_shutdown, so Railway scaledown / Ctrl-C both
    trigger graceful drain."""
    call_order: list[str] = []
    signal_mock = MagicMock(side_effect=lambda *_a: call_order.append("signal"))
    monkeypatch.setattr(main.signal, "signal", signal_mock)
    patched_subsystems["wait_for_shutdown"].side_effect = lambda: call_order.append(
        "wait"
    )

    main.main()

    registered_signals = {call.args[0] for call in signal_mock.call_args_list}
    assert signal.SIGTERM in registered_signals
    assert signal.SIGINT in registered_signals
    # Both handlers must be the same shutdown function.
    for call in signal_mock.call_args_list:
        assert call.args[1] is main.shutdown
    assert call_order == ["signal", "signal", "wait"]


def test_module_has_main_guard() -> None:
    """The `if __name__ == '__main__': main()` guard must exist so
    Railway's `python -m src.main` boot actually starts the server.

    We can't import-as-main without re-running the whole module
    (including the side-effecting subsystem imports), so we assert on
    the source bytes instead. Cheap, deterministic, and catches the
    one regression we care about: someone deletes the guard.
    """
    import inspect

    source = inspect.getsource(main)
    assert 'if __name__ == "__main__":' in source
    # The guard's body must call main() — not some other entry point.
    assert "main()" in source.split('if __name__ == "__main__":')[1]
