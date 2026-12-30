"""Tests for sidecar/src/sentry_setup.py.

Covers: init_sentry() is safe to call with or without SENTRY_DSN,
capture_exception and capture_message always log and only forward to
Sentry when initialized, and capture_exception files one Sentry event.
"""

from __future__ import annotations

import importlib.util
import io
import json
import logging
import secrets
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest
import sentry_sdk

import sentry_setup

# Shared mocks that tests inspect. Installed per-test via the _reset_state
# fixture by monkeypatching sentry_setup.log and sentry_setup._capture_log
# directly — NOT by clobbering sys.modules["logger_setup"], which would break
# sibling test files that depend on the real logger_setup module.
# `mock_log` is the sidecar logger (init, capture_message, before_send);
# `mock_capture_log` is the logger of capture_exception's own line.
mock_log = MagicMock()
mock_capture_log = MagicMock()

# The module's own logger for capture_exception's line, taken at import time,
# before the _reset_state fixture swaps it for the mock.
REAL_CAPTURE_LOG = sentry_setup._capture_log

# The name of that logger. It is not a child of "sidecar", and init_sentry
# tells the SDK's logging integration to ignore it.
CAPTURE_LOGGER = "sentry_setup.capture"


# Credential-shaped fixtures are assembled at runtime so no complete
# credential literal (URL userinfo, password=/token=/api_key= pairs,
# Bearer values, Vercel Blob tokens) appears in this source file. Secret
# scanners flag those even when fake. Hosts use the reserved `.invalid`
# TLD. The assembled strings are what the tests exercise; only the source
# spelling is split.
MASK = "***"


def _dsn(scheme: str, user: str, pw: str | None, host: str, path: str = "") -> str:
    """Build ``scheme://user[:pw]@host<path>``."""
    userinfo = user if pw is None else f"{user}:{pw}"
    return f"{scheme}://{userinfo}@{host}{path}"


def _kv(key: str, value: str, sep: str = "=") -> str:
    """Build a ``key<sep>value`` pair (``password=...``, ``token=...``)."""
    return f"{key}{sep}{value}"


def _bearer(token: str, word: str = "Bearer") -> str:
    """Build an ``Authorization`` scheme + value (``Bearer <token>``)."""
    return f"{word} {token}"


FAKE_SENTRY_DSN = _dsn("https", "fake", None, "sentry.example.invalid", "/1")
VERCEL_BLOB_PREFIX = "vercel_blob_rw_"


@pytest.fixture(autouse=True)
def _reset_state(monkeypatch: pytest.MonkeyPatch) -> None:
    """Each test starts with Sentry uninitialized and the mock log reset."""
    monkeypatch.setattr(sentry_setup, "_sentry_enabled", False)
    # Monkeypatch sentry_setup.log (the module-level `log` symbol
    # that capture_exception and capture_message call) with our
    # MagicMock. monkeypatch auto-restores after each test, so no
    # cross-file pollution.
    mock_log.reset_mock()
    mock_capture_log.reset_mock()
    monkeypatch.setattr(sentry_setup, "log", mock_log)
    monkeypatch.setattr(sentry_setup, "_capture_log", mock_capture_log)
    # Ensure env vars don't leak across tests
    monkeypatch.delenv("SENTRY_DSN", raising=False)
    monkeypatch.delenv("RAILWAY_ENVIRONMENT", raising=False)
    monkeypatch.delenv("RAILWAY_DEPLOYMENT_ID", raising=False)


class TestInitSentry:
    def test_no_op_when_dsn_missing(self) -> None:
        sentry_setup.init_sentry()
        assert sentry_setup.is_enabled() is False
        # Should log a single info line explaining it's disabled
        mock_log.info.assert_any_call("SENTRY_DSN not set — Sentry disabled")

    def test_no_op_when_dsn_empty_string(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("SENTRY_DSN", "")
        sentry_setup.init_sentry()
        assert sentry_setup.is_enabled() is False

    def test_no_op_when_dsn_whitespace(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("SENTRY_DSN", "   ")
        sentry_setup.init_sentry()
        assert sentry_setup.is_enabled() is False

    def test_idempotent_second_call(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Once initialized, calling init again is a no-op.

        (With DSN unset, both calls take the same 'disabled' branch, so
        idempotency there is not meaningful — only the 'enabled' path has
        the _sentry_enabled guard.)
        """
        monkeypatch.setenv("SENTRY_DSN", FAKE_SENTRY_DSN)
        mock_sentry_sdk = MagicMock()
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)

        sentry_setup.init_sentry()
        assert mock_sentry_sdk.init.call_count == 1
        assert sentry_setup.is_enabled() is True

        # Second call should NOT re-invoke sentry_sdk.init
        sentry_setup.init_sentry()
        assert mock_sentry_sdk.init.call_count == 1

    def test_init_initializes_when_dsn_present(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """With a valid DSN, Sentry init is invoked and is_enabled() returns True."""
        monkeypatch.setenv("SENTRY_DSN", FAKE_SENTRY_DSN)
        monkeypatch.setenv("RAILWAY_ENVIRONMENT", "production")

        mock_sentry_sdk = MagicMock()
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)

        sentry_setup.init_sentry()

        assert sentry_setup.is_enabled() is True
        mock_sentry_sdk.init.assert_called_once()
        init_kwargs = mock_sentry_sdk.init.call_args.kwargs
        assert init_kwargs["dsn"] == FAKE_SENTRY_DSN
        assert init_kwargs["environment"] == "production"
        assert init_kwargs["sample_rate"] == pytest.approx(1.0)
        assert init_kwargs["traces_sample_rate"] == pytest.approx(0.0)
        assert init_kwargs["server_name"] == "futures-sidecar"
        assert init_kwargs["include_local_variables"] is False

    def test_init_swallows_sdk_failure(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """A Sentry init exception must not block sidecar startup."""
        monkeypatch.setenv("SENTRY_DSN", FAKE_SENTRY_DSN)

        mock_sentry_sdk = MagicMock()
        mock_sentry_sdk.init.side_effect = RuntimeError("simulated init failure")
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)

        # Must not raise
        sentry_setup.init_sentry()
        assert sentry_setup.is_enabled() is False
        # And the failure should be logged
        assert any(
            "Failed to initialize Sentry" in str(call)
            for call in mock_log.error.call_args_list
        )

    def test_init_environment_defaults_to_production(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """With DSN set but no RAILWAY_ENVIRONMENT, environment defaults to production."""
        monkeypatch.setenv("SENTRY_DSN", FAKE_SENTRY_DSN)

        mock_sentry_sdk = MagicMock()
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)

        sentry_setup.init_sentry()

        init_kwargs = mock_sentry_sdk.init.call_args.kwargs
        assert init_kwargs["environment"] == "production"


class TestCaptureExceptionDisabled:
    def test_logs_without_forwarding_when_disabled(self) -> None:
        exc = ValueError("test error")
        sentry_setup.capture_exception(exc)
        mock_capture_log.error.assert_called_once()
        # The line goes through its own logger, not the sidecar one.
        mock_log.error.assert_not_called()

    def test_logs_context_when_disabled(self) -> None:
        exc = ValueError("test error")
        sentry_setup.capture_exception(exc, context={"symbol": "ES"})
        # Should still log, with context somewhere in the message
        args, _ = mock_capture_log.error.call_args
        assert any("context" in str(a) for a in args) or any(
            "ES" in str(a) for a in args
        )


class TestCaptureMessageDisabled:
    def test_logs_without_forwarding_when_disabled(self) -> None:
        sentry_setup.capture_message("warn event", level="warning")
        mock_log.warning.assert_called_once()

    def test_logs_with_context_when_disabled(self) -> None:
        sentry_setup.capture_message(
            "reconnect gap", level="warning", context={"gap_s": 75}
        )
        mock_log.warning.assert_called_once()


class TestApplyScope:
    """Phase 5d — _apply_scope helper extracted from capture_* fns."""

    def test_apply_tags_only(self) -> None:
        scope = MagicMock()
        sentry_setup._apply_scope(scope, {"component": "archive"}, None)
        scope.set_tag.assert_called_once_with("component", "archive")
        scope.set_extra.assert_not_called()

    def test_apply_context_only(self) -> None:
        scope = MagicMock()
        sentry_setup._apply_scope(scope, None, {"symbol": "ES"})
        scope.set_tag.assert_not_called()
        scope.set_extra.assert_called_once_with("symbol", "ES")

    def test_apply_both(self) -> None:
        scope = MagicMock()
        sentry_setup._apply_scope(
            scope,
            {"component": "archive"},
            {"symbol": "ES", "horizon_days": 30},
        )
        scope.set_tag.assert_called_once_with("component", "archive")
        # Both context kv pairs land as extras.
        assert scope.set_extra.call_count == 2

    def test_apply_neither_is_noop(self) -> None:
        scope = MagicMock()
        sentry_setup._apply_scope(scope, None, None)
        scope.set_tag.assert_not_called()
        scope.set_extra.assert_not_called()


class TestCaptureExceptionEnabled:
    def test_forwards_to_sentry_when_enabled(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Set up Sentry as enabled with a mock sentry_sdk
        monkeypatch.setenv("SENTRY_DSN", FAKE_SENTRY_DSN)
        mock_sentry_sdk = MagicMock()
        # new_scope needs to return a context manager that yields a scope
        mock_scope = MagicMock()
        mock_sentry_sdk.new_scope.return_value.__enter__.return_value = mock_scope
        mock_sentry_sdk.new_scope.return_value.__exit__.return_value = None
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)

        sentry_setup.init_sentry()
        assert sentry_setup.is_enabled() is True

        exc = ValueError("forwarded")
        sentry_setup.capture_exception(exc, context={"symbol": "ES"})

        mock_sentry_sdk.capture_exception.assert_called_once_with(exc)
        mock_scope.set_extra.assert_called_once_with("symbol", "ES")

    def test_init_registers_before_send_scrubber(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Every outgoing event goes through the credential scrubber;
        send_default_pii is left at the SDK default (not passed)."""
        monkeypatch.setenv("SENTRY_DSN", FAKE_SENTRY_DSN)
        mock_sentry_sdk = MagicMock()
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)

        sentry_setup.init_sentry()

        init_kwargs = mock_sentry_sdk.init.call_args.kwargs
        assert init_kwargs["before_send"] is sentry_setup._before_send
        assert "send_default_pii" not in init_kwargs


@pytest.fixture
def real_capture_log(monkeypatch: pytest.MonkeyPatch) -> logging.Logger:
    """capture_exception's real logger, in place of the autouse mock."""
    monkeypatch.setattr(sentry_setup, "_capture_log", REAL_CAPTURE_LOG)
    return REAL_CAPTURE_LOG


class TestCaptureExceptionFilesOneEvent:
    """capture_exception's own log line is printed once and files no event.

    The SDK's logging integration turns every ERROR record into a Sentry event,
    so a line logged at ERROR beside `sentry_sdk.capture_exception` would file
    a second event for the same failure. The line goes through a logger of its
    own that `init_sentry` tells the integration to ignore.
    """

    def test_the_sdk_gets_one_event_of_the_exceptions_type(
        self, real_capture_log: logging.Logger, sentry_events: Callable[..., Any]
    ) -> None:
        transport = sentry_events()

        sentry_setup.capture_exception(
            ValueError("boom"),
            context={"symbol": "ES"},
            tags={"component": "test"},
        )

        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "ValueError"
        assert event["tags"]["component"] == "test"
        assert event["extra"]["symbol"] == "ES"

    def test_the_logger_has_one_handler_and_no_sidecar_ancestor(
        self, real_capture_log: logging.Logger
    ) -> None:
        """One handler, and no `sidecar` logger above it to print the line again."""
        assert real_capture_log.name == CAPTURE_LOGGER
        assert len(real_capture_log.handlers) == 1
        assert real_capture_log.propagate is True
        ancestors = []
        node = real_capture_log.parent
        while node is not None:
            ancestors.append(node.name)
            node = node.parent
        assert "sidecar" not in ancestors
        assert real_capture_log.name != "sidecar"
        assert not real_capture_log.name.startswith("sidecar.")

    def test_the_line_is_printed_once_as_json_at_level_error(
        self, real_capture_log: logging.Logger, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The handler was built at import time with the stdout of that moment, so
        # capsys cannot see it: swap its stream for a buffer.
        (handler,) = real_capture_log.handlers
        assert isinstance(handler, logging.StreamHandler)
        buffer = io.StringIO()
        monkeypatch.setattr(handler, "stream", buffer)

        sentry_setup.capture_exception(ValueError("boom"), context={"symbol": "ES"})

        (line,) = buffer.getvalue().splitlines()
        entry = json.loads(line)
        assert entry["level"] == "error"
        assert entry["msg"].startswith("ValueError: boom")
        assert "ES" in entry["msg"]

    def test_init_tells_the_sdk_to_ignore_the_logger(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("SENTRY_DSN", FAKE_SENTRY_DSN)
        monkeypatch.setitem(sys.modules, "sentry_sdk", MagicMock())
        ignore = MagicMock()
        monkeypatch.setattr(sentry_setup, "ignore_logger", ignore)

        sentry_setup.init_sentry()

        ignore.assert_called_once_with(CAPTURE_LOGGER)

    def test_init_still_starts_sentry_when_the_sdk_has_no_ignore_logger(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("SENTRY_DSN", FAKE_SENTRY_DSN)
        mock_sentry_sdk = MagicMock()
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)
        monkeypatch.setattr(sentry_setup, "ignore_logger", None)

        sentry_setup.init_sentry()

        assert sentry_setup.is_enabled() is True
        mock_sentry_sdk.init.assert_called_once()

    def test_the_module_loads_when_the_sdk_logging_integration_is_missing(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A missing SDK must not stop the sidecar importing sentry_setup.

        The module is loaded a second time under another name, so the real one
        keeps its `ignore_logger`.
        """
        monkeypatch.setitem(sys.modules, "sentry_sdk.integrations.logging", None)
        spec = importlib.util.spec_from_file_location(
            "sentry_setup_without_sdk", Path(sentry_setup.__file__)
        )
        assert spec is not None
        assert spec.loader is not None
        module = importlib.util.module_from_spec(spec)

        spec.loader.exec_module(module)

        assert module.ignore_logger is None


class TestEventTags:
    """`event_tags` puts tags on the events filed inside its block, and only there."""

    def test_does_nothing_when_sentry_is_disabled(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        mock_sentry_sdk = MagicMock()
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)
        ran: list[bool] = []

        with sentry_setup.event_tags({"reason": "wrong"}):
            ran.append(True)

        assert ran == [True]
        mock_sentry_sdk.new_scope.assert_not_called()

    def test_tags_a_forked_scope_that_ends_with_the_block(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(sentry_setup, "_sentry_enabled", True)
        mock_sentry_sdk = MagicMock()
        mock_scope = MagicMock()
        mock_sentry_sdk.new_scope.return_value.__enter__.return_value = mock_scope
        mock_sentry_sdk.new_scope.return_value.__exit__.return_value = None
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)

        with sentry_setup.event_tags({"reason": "missing"}):
            mock_scope.set_tag.assert_called_once_with("reason", "missing")
            mock_sentry_sdk.new_scope.return_value.__exit__.assert_not_called()

        mock_sentry_sdk.new_scope.return_value.__exit__.assert_called_once()

    def test_a_block_that_raises_still_ends_the_scope_and_the_error_escapes(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(sentry_setup, "_sentry_enabled", True)
        mock_sentry_sdk = MagicMock()
        mock_sentry_sdk.new_scope.return_value.__exit__.return_value = None
        monkeypatch.setitem(sys.modules, "sentry_sdk", mock_sentry_sdk)

        with (
            pytest.raises(RuntimeError, match="sink down"),
            sentry_setup.event_tags({"reason": "wrong"}),
        ):
            raise RuntimeError("sink down")

        mock_sentry_sdk.new_scope.return_value.__exit__.assert_called_once()


def _failing_frame() -> tuple[BaseException, str]:
    """An exception raised under a frame that holds a local nothing scrubs.

    The local's name is not one `_SENSITIVE_KEYS` blanks, and its value is built
    at run time, so the source lines the SDK sends beside a frame don't hold it.
    """
    expected = f"plainvalue-{secrets.token_hex(8)}"
    try:
        raise RuntimeError("query failed")
    except RuntimeError as exc:
        return exc, expected


class TestFrameLocals:
    """Frame locals stay out of the events a real client sends.

    The client is built from `init_sentry`'s own options over an in-memory
    transport (see `sentry_events` in tests/conftest.py), and the check is on the
    bytes it would have sent.
    """

    def test_a_local_variable_value_is_not_in_the_payload(
        self, sentry_events: Callable[..., Any]
    ) -> None:
        transport = sentry_events()
        exc, expected = _failing_frame()

        sentry_sdk.capture_exception(exc)

        (event,) = transport.events()
        frames = event["exception"]["values"][0]["stacktrace"]["frames"]
        # Without a frame holding the local the check below would prove nothing.
        assert "_failing_frame" in [frame["function"] for frame in frames]
        assert expected.encode() not in b"".join(transport.payloads)

    def test_the_sdk_default_would_send_the_same_local(
        self, sentry_events: Callable[..., Any]
    ) -> None:
        """The control: with the option left out, the same exception carries the
        local, so the test above is able to fail."""
        transport = sentry_events(without=("include_local_variables",))
        exc, expected = _failing_frame()

        sentry_sdk.capture_exception(exc)

        assert expected.encode() in b"".join(transport.payloads)


# ---------------------------------------------------------------------------
# Credential redaction — log lines + Sentry before_send
# ---------------------------------------------------------------------------

SECRET = "s3cr3t" + "-pw"
HUNTER2 = "hunt" + "er2"
PG_HOST = "db.example.invalid"
# A database driver echoes the offending conninfo for a malformed DSN.
_PG_DSN = _dsn("postgresql", "neon_user", SECRET, PG_HOST, "/neondb")
PG_DSN_ERROR = f'invalid dsn: missing "=" after "{_PG_DSN}" in connection info string'
PG_KV_ERROR = (
    f"connection to server failed: host={PG_HOST} user=neon_user "
    f"{_kv('password', SECRET)} dbname=neondb sslmode=require"
)


def _logged_text(log_method: MagicMock) -> str:
    """Render every call on a mocked log method the way logging would."""
    return "\n".join(
        c.args[0] % c.args[1:] if len(c.args) > 1 else str(c.args[0])
        for c in log_method.call_args_list
    )


class TestRedactCredentials:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            (
                _dsn("postgresql", "u", SECRET, "h:5432", "/db?sslmode=require"),
                "postgresql://***@h:5432/db?sslmode=require",
            ),
            (_dsn("postgres", "u", SECRET, "h", "/db"), "postgres://***@h/db"),
            (_dsn("redis", "default", SECRET, "cache:6379"), "redis://***@cache:6379"),
            (
                _dsn("https", "u", SECRET, "api.example.com", "/x"),
                "https://***@api.example.com/x",
            ),
            (
                _kv("password", SECRET) + " dbname=db",
                _kv("password", MASK) + " dbname=db",
            ),
            (
                _kv("password", f"'{SECRET} with space'", sep=" = "),
                _kv("password", MASK, sep=" = "),
            ),
            (_kv("sslpassword", SECRET), _kv("sslpassword", MASK)),
            (_kv("PASSWORD", SECRET), _kv("PASSWORD", MASK)),
            (
                "postgresql://h/db?user=u&" + _kv("password", SECRET),
                "postgresql://h/db?user=u&" + _kv("password", MASK),
            ),
        ],
    )
    def test_masks_credentials(self, raw: str, expected: str) -> None:
        assert sentry_setup.redact_credentials(raw) == expected

    @pytest.mark.parametrize(
        "text",
        [
            "db pool saturated: could not borrow a connection within 10.0s",
            'password authentication failed for user "neon_user"',
            "https://example.com/path/index.html?q=1",
            "contact ops@example.com about the outage",
            "csrf_token is missing; tokens rotate hourly",
            "the bearer of bad news",
            "password reset required for user neon_user",
            "",
        ],
    )
    def test_normal_text_passes_through(self, text: str) -> None:
        assert sentry_setup.redact_credentials(text) == text


class TestRedactionHardening:
    """Review follow-ups to the first redaction pass (items 1-6)."""

    # Item 1 — unencoded ``@ / # ?`` in the password: mask up to the LAST @.
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            (
                _dsn("postgresql", "user", "p@ss:w/rd#x?y", "host", "/db"),
                "postgresql://***@host/db",
            ),
            (
                (
                    'invalid dsn: missing "=" after '
                    f'"{_dsn("postgresql", "u", "p@ss/w#x", PG_HOST, "/neondb")}"'
                    " in connection"
                ),
                (
                    'invalid dsn: missing "=" after '
                    f'"postgresql://***@{PG_HOST}/neondb" in connection'
                ),
            ),
            (_dsn("postgresql", "u", "p@@ss", "host"), "postgresql://***@host"),
            # Glued prefix longer than a scheme still gets its userinfo masked.
            (
                "x" * 40 + _dsn("postgresql", "u", "pw", "h"),
                "x" * 40 + "postgresql://***@h",
            ),
        ],
    )
    def test_password_with_unencoded_delimiters_is_masked_whole(
        self, raw: str, expected: str
    ) -> None:
        assert sentry_setup.redact_credentials(raw) == expected

    # Fail-closed pass: the regex's 200-char / 8-run bounds must not leak.
    @pytest.mark.parametrize("length", [300, 5_000])
    def test_long_password_is_masked(self, length: int) -> None:
        password = "a" * length
        dsn = _dsn("postgresql", "neon_user", password, PG_HOST, "/db")
        raw = f'connect failed: "{dsn}"'
        out = sentry_setup.redact_credentials(raw)
        assert out == f'connect failed: "postgresql://***@{PG_HOST}/db"'
        assert "aaaa" not in out

    @pytest.mark.parametrize("runs", [12, 50])
    def test_password_with_many_at_runs_is_masked(self, runs: int) -> None:
        password = "x@" * runs + "tail"
        raw = _dsn("postgresql", "u", password, "host", "/db")
        out = sentry_setup.redact_credentials(raw)
        assert out == "postgresql://***@host/db"
        assert "tail" not in out

    @pytest.mark.parametrize(
        "raw",
        [
            "fetch https://api.example.com/v1 failed for ops@example.com",
            "fetch https://api.example.com/v1\tfailed for ops@example.com",
            'url="https://example.com/x" owner="ops@example.com"',
            "<https://example.com/x>@not-userinfo",
        ],
    )
    def test_url_and_later_at_are_not_joined_across_boundaries(self, raw: str) -> None:
        # Neither pass joins a URL to an @ in a later word: spaces, tabs,
        # quotes and <> end the userinfo, keeping debug context intact.
        assert sentry_setup.redact_credentials(raw) == raw
        assert sentry_setup._mask_userinfo_fail_closed(raw) == raw

    def test_fail_closed_pass_leaves_regex_masked_span_alone(self) -> None:
        raw = "postgresql://***@host/db"
        assert sentry_setup._mask_userinfo_fail_closed(raw) == raw

    def test_url_with_at_in_path_is_accepted_over_redaction(self) -> None:
        # Greedy-to-last-@ cannot tell a path @ from a password @; masking
        # more than needed is the accepted trade-off.
        out = sentry_setup.redact_credentials("https://example.com/path/a@b?q=1")
        assert out == "https://***@b?q=1"

    # Item 2 — bytes.
    def test_bytes_are_decoded_redacted_and_returned_as_str(self) -> None:
        raw = _dsn("postgresql", "u", SECRET, "h", "/db").encode() + b"\xff"
        out = sentry_setup._redact_value(raw)
        assert isinstance(out, str)
        assert SECRET not in out
        assert out.startswith("postgresql://***@h/db")
        token_bytes = bytearray(_kv("token", "abc").encode())
        assert sentry_setup._redact_value(token_bytes) == _kv("token", MASK)

    # Item 3 — DSN wrapped across traceback lines. Only line breaks are
    # spanned; a DSN split by a space is NOT a supported case (allowing
    # spaces would join prose URLs to later email addresses).
    @pytest.mark.parametrize("newline", ["\n", "\r\n"])
    def test_dsn_split_across_newline_is_masked(self, newline: str) -> None:
        split_pw = SECRET[:3] + newline + SECRET[3:]
        raw = _dsn("postgresql", "neon_user", split_pw, "host", "/db")
        out = sentry_setup.redact_credentials(raw)
        assert out == "postgresql://***@host/db"

    def test_userinfo_window_is_bounded(self) -> None:
        """A scheme more than ~200 chars from the next @ is not joined to it,
        so one stray @ can't swallow a whole paragraph."""
        raw = "see https://example.com/" + "x" * 300 + " mail ops@example.com"
        assert sentry_setup.redact_credentials(raw) == raw

    # Item 5 — token / API-key / bearer / Vercel Blob patterns.
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            (_kv("token", "abc123") + "&x=1", _kv("token", MASK) + "&x=1"),
            (_kv("TOKEN", "abc123"), _kv("TOKEN", MASK)),
            (_kv("api_key", "k1"), _kv("api_key", MASK)),
            (_kv("API-KEY", "k1"), _kv("API-KEY", MASK)),
            (_kv("apikey", "k1"), _kv("apikey", MASK)),
            (
                _kv("access_token", "t1") + " " + _kv("refresh_token", "t2"),
                _kv("access_token", MASK) + " " + _kv("refresh_token", MASK),
            ),
            (
                "wss://api.x.com/socket?" + _kv("token", "abc"),
                "wss://api.x.com/socket?" + _kv("token", MASK),
            ),
            (
                "Authorization: " + _bearer("abc.def-ghi"),
                "Authorization: " + _bearer(MASK),
            ),
            (
                'headers={"Authorization": "' + _bearer("xyz12345abc", "bearer") + '"}',
                'headers={"Authorization": "' + _bearer(MASK, "bearer") + '"}',
            ),
            (
                "put failed for " + VERCEL_BLOB_PREFIX + "AbC123_xyz9",
                "put failed for " + VERCEL_BLOB_PREFIX + MASK,
            ),
            (_kv("password", "'unclosed") + " quote", _kv("password", MASK) + " quote"),
        ],
    )
    def test_token_patterns_are_masked(self, raw: str, expected: str) -> None:
        assert sentry_setup.redact_credentials(raw) == expected

    # Item 6 — sensitive-named frame vars and extras are blanked.
    def test_sensitive_named_keys_are_blanked_whatever_the_value(self) -> None:
        event = {
            "exception": {
                "values": [
                    {
                        "stacktrace": {
                            "frames": [
                                {
                                    "vars": {
                                        "dsn": "'opaque-no-pattern'",
                                        "Password": HUNTER2,
                                        "PASSWD": "x",
                                        "secret": ["a", "b"],
                                        "Token": 12345,
                                        "api_key": {"nested": "k"},
                                        "APIKEY": None,
                                        "timeout_s": 10.0,
                                    }
                                }
                            ]
                        }
                    }
                ]
            },
            "extra": {"dsn": "raw", "symbol": "ES"},
        }
        out = sentry_setup._before_send(event, {})
        frame_vars = out["exception"]["values"][0]["stacktrace"]["frames"][0]["vars"]
        for key in (
            "dsn",
            "Password",
            "PASSWD",
            "secret",
            "Token",
            "api_key",
            "APIKEY",
        ):
            assert frame_vars[key] == "[redacted]"
        assert frame_vars["timeout_s"] == 10.0
        assert out["extra"] == {"dsn": "[redacted]", "symbol": "ES"}

    def test_log_line_blanks_sensitive_context_keys(self) -> None:
        sentry_setup.capture_exception(
            ValueError("boom"), context={"password": HUNTER2, "phase": "boot"}
        )
        logged = _logged_text(mock_capture_log.error)
        assert HUNTER2 not in logged
        assert "[redacted]" in logged
        assert "boot" in logged

    # Adversarial performance: every pattern is bounded/linear.
    @pytest.mark.parametrize(
        "payload",
        [
            "a://" * 25_000 + "@",
            "a://" + "x" * 99_990 + "@",
            "a:// " * 20_000 + "@",
            "x@" * 50_000 + " a://",
            ("x" * 199 + "@") * 500 + " a://",
            "@a:/" * 25_000 + " a://",
            "a." * 50_000,
            _kv("password", "'") * 10_000,
            _kv("password", "") + "\\x" * 50_000,
            "password" + " " * 100_000,
            _bearer("") * 14_000,
            _kv("token", "") * 16_000,
            "postgresql://" * 7_700 + "@",
        ],
        ids=lambda p: repr(p[:12]),
    )
    def test_adversarial_100kb_input_redacts_fast(self, payload: str) -> None:
        import timeit

        assert len(payload) >= 96_000
        # Best of 3 to keep a loaded CI box from flaking the bound; the
        # worst case measured locally is ~25 ms.
        elapsed = min(
            timeit.repeat(
                lambda: sentry_setup.redact_credentials(payload), number=1, repeat=3
            )
        )
        assert elapsed < 0.1, f"redaction took {elapsed * 1000:.1f} ms"


class TestCaptureRedactsLogLines:
    def test_capture_exception_redacts_dsn_in_message(self) -> None:
        sentry_setup.capture_exception(RuntimeError(PG_DSN_ERROR))
        logged = _logged_text(mock_capture_log.error)
        assert SECRET not in logged
        assert f"postgresql://***@{PG_HOST}/neondb" in logged

    def test_capture_exception_redacts_libpq_password(self) -> None:
        sentry_setup.capture_exception(RuntimeError(PG_KV_ERROR))
        logged = _logged_text(mock_capture_log.error)
        assert SECRET not in logged
        assert _kv("password", MASK) in logged

    def test_capture_exception_redacts_context(self) -> None:
        sentry_setup.capture_exception(
            ValueError("boom"),
            context={"dsn": _dsn("postgresql", "u", SECRET, "h", "/db")},
        )
        logged = _logged_text(mock_capture_log.error)
        assert SECRET not in logged
        assert "boom" in logged

    def test_capture_exception_names_the_type_before_a_plain_message(self) -> None:
        sentry_setup.capture_exception(ValueError("plain failure"))
        assert _logged_text(mock_capture_log.error) == "ValueError: plain failure"

    def test_capture_exception_logs_the_type_alone_when_the_message_is_empty(
        self,
    ) -> None:
        """`RuntimeError()` printed an empty line: the type is what is left to
        tell the Railway logs which failure it was."""
        sentry_setup.capture_exception(RuntimeError())
        assert _logged_text(mock_capture_log.error) == "RuntimeError"

    def test_capture_exception_names_the_type_ahead_of_the_context(self) -> None:
        sentry_setup.capture_exception(KeyError("row"), context={"symbol": "ES"})
        logged = _logged_text(mock_capture_log.error)
        assert logged.startswith("KeyError: 'row' (context=")
        assert "ES" in logged

    def test_capture_message_redacts(self) -> None:
        sentry_setup.capture_message(f"retrying {PG_KV_ERROR}")
        logged = _logged_text(mock_log.warning)
        assert SECRET not in logged


def _event_with_secrets() -> dict:
    """A Sentry-event-shaped dict with the secret in every text surface."""
    return {
        "level": "error",
        "message": f"db down: {PG_KV_ERROR}",
        "logentry": {"message": PG_DSN_ERROR, "formatted": PG_DSN_ERROR},
        "exception": {
            "values": [
                {
                    "type": "OperationalError",
                    "value": PG_DSN_ERROR,
                    "stacktrace": {
                        "frames": [
                            {
                                "function": "get_pool",
                                "lineno": 74,
                                "vars": {
                                    "dsn": "'"
                                    + _dsn("postgresql", "u", SECRET, "h", "/db")
                                    + "'",
                                    "timeout_s": 10.0,
                                },
                            }
                        ]
                    },
                }
            ]
        },
        "breadcrumbs": {
            "values": [{"category": "log", "message": PG_KV_ERROR, "level": "warning"}]
        },
        "extra": {"context": (_kv("password", SECRET), 3)},
        "tags": {"component": "db"},
    }


class TestBeforeSend:
    def test_scrubs_every_text_surface(self) -> None:
        import json

        result = sentry_setup._before_send(_event_with_secrets(), {})

        assert SECRET not in json.dumps(result)
        exc_value = result["exception"]["values"][0]
        assert exc_value["value"].startswith("invalid dsn: missing")
        assert _kv("password", MASK) in result["breadcrumbs"]["values"][0]["message"]
        assert _kv("password", MASK) in result["message"]
        # Non-string leaves and structure are preserved.
        assert exc_value["stacktrace"]["frames"][0]["vars"]["timeout_s"] == 10.0
        assert result["extra"]["context"][1] == 3
        assert result["tags"] == {"component": "db"}

    def test_normal_event_passes_through_unchanged(self) -> None:
        event = {
            "level": "warning",
            "message": "db health probe: pool saturated (healthy but busy)",
            "exception": {"values": [{"type": "ValueError", "value": "boom"}]},
            "breadcrumbs": {"values": [{"message": "GET /health 200"}]},
        }
        assert sentry_setup._before_send(event, {}) == event

    @pytest.mark.parametrize(
        "event",
        [
            {},
            {"exception": None, "breadcrumbs": "not-a-dict", "extra": 42},
            {"exception": {"values": [None, 7, object()]}},
            {"message": None, "logentry": {"params": [b"bytes", 1.5, None]}},
        ],
    )
    def test_never_raises_on_odd_event_shapes(self, event: dict) -> None:
        result = sentry_setup._before_send(event, None)
        assert isinstance(result, dict)
        assert result.keys() == event.keys()

    def test_scrub_failure_sends_minimal_value_free_event(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A redactor bug must not ship the raw event: only envelope fields,
        exception TYPES and tags survive, plus a fixed message."""

        def _boom(_value: object) -> object:
            raise RecursionError("too deep")

        monkeypatch.setattr(sentry_setup, "_redact_value", _boom)
        event = _event_with_secrets()
        event["event_id"] = "abc123"
        event["timestamp"] = "2026-10-01T00:00:00Z"

        out = sentry_setup._before_send(event, {})

        assert out == {
            "event_id": "abc123",
            "timestamp": "2026-10-01T00:00:00Z",
            "level": "error",
            "message": "sidecar event dropped: redaction failed",
            "exception": {"values": [{"type": "OperationalError"}]},
            "tags": {"component": "db"},
        }
        mock_log.warning.assert_called_once()
        assert "RecursionError" in _logged_text(mock_log.warning)

    def test_scrub_failure_on_non_dict_event_still_returns_minimal(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def _boom(_value: object) -> object:
            raise ValueError("bad")

        monkeypatch.setattr(sentry_setup, "_redact_value", _boom)

        out = sentry_setup._before_send(["not", "a", "dict"], None)

        assert out == {
            "message": "sidecar event dropped: redaction failed",
            "level": "error",
        }
