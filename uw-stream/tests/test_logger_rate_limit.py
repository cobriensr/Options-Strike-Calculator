"""Unit tests for src/logger_setup.RateLimitedLogger — Phase 3.5 (M3).

A UW wire-format change can flip thousands of payloads per second into
a warning branch. Without per-(scope, kind) throttling, ``log.warning``
alone would saturate the asyncio loop on JSON serialization and stdout
writes, plus burn the Sentry quota on every call.

Tests use a manually-controlled monotonic clock so we don't have to
sleep through real-time intervals.
"""

from __future__ import annotations

import json as _json
import logging as _logging
from datetime import datetime
from unittest.mock import patch

import pytest

from logger_setup import (
    MALFORMED_PAYLOAD_LOG_INTERVAL_S,
    JsonFormatter,
    RateLimitedLogger,
    rate_limited_log,
    scrub_log_tokens,
)


@pytest.fixture(autouse=True)
def sentry_events(monkeypatch) -> list[tuple[str, dict]]:
    """Every ``capture_message`` the throttled logger sends, patched at
    ``sentry_setup``, the boundary it sends through. With Sentry off the real
    one would log a warning line of its own into the assertions below."""
    import sentry_setup

    events: list[tuple[str, dict]] = []
    monkeypatch.setattr(sentry_setup, "capture_message", lambda msg, **kw: events.append((msg, kw)))
    return events


@pytest.fixture(autouse=True)
def _reset_singleton_state():
    """Clear the module-level singleton's bucket dict before AND after
    every test.

    The singleton is process-global, so a test that fires `(scope,
    kind)` X and another test that asserts on first-call behavior for
    the same key would silently couple via the leaked bucket. Clearing
    in both setup and teardown removes any test-order dependency.
    """
    rate_limited_log._state.clear()
    yield
    rate_limited_log._state.clear()


class _FakeClock:
    """Manually-advanceable monotonic clock."""

    def __init__(self, start: float = 1000.0) -> None:
        self._t = start

    def __call__(self) -> float:
        return self._t

    def advance(self, seconds: float) -> None:
        self._t += seconds


def _capture_warnings(monkeypatch) -> list[tuple[tuple, dict]]:
    """Patch the module-level ``log.warning`` and record every call.

    Returns a list of (positional_args, kwargs) per call so tests can
    assert both the formatted message and the structured ``extra``.
    """
    import logger_setup as ls_mod

    captured: list[tuple[tuple, dict]] = []

    def _record(*args, **kwargs):
        captured.append((args, kwargs))

    monkeypatch.setattr(ls_mod.log, "warning", _record)
    return captured


def test_first_call_logs_immediately(monkeypatch):
    captured = _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    rl.warning(scope="router", kind="malformed_envelope", message="bad frame")

    assert len(captured) == 1
    args, kwargs = captured[0]
    assert args[0] == "bad frame"
    assert kwargs["extra"]["scope"] == "router"
    assert kwargs["extra"]["kind"] == "malformed_envelope"


def test_first_call_logs_remaining_suppressed(monkeypatch):
    """1000 identical errors in <1s collapse to exactly 1 underlying log
    call. After the window expires, the next call emits a summary AND
    the new event — so 2 total log calls land at that point.
    """
    captured = _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    # Fire 1000 identical errors at t=0.
    for _ in range(1000):
        rl.warning(
            scope="router",
            kind="malformed_envelope",
            message="bad frame",
        )

    # Only the first one made it through.
    assert len(captured) == 1

    # Advance past the window and fire one more.
    clock.advance(61.0)
    rl.warning(
        scope="router",
        kind="malformed_envelope",
        message="bad frame",
    )

    # Now 3 underlying calls exist:
    #  1. The original head-of-window warning
    #  2. The summary line for 999 suppressed
    #  3. The new head-of-window warning
    assert len(captured) == 3

    summary_args, summary_kwargs = captured[1]
    # Summary uses the printf-style %d — count is one of the args.
    assert 999 in summary_args
    assert summary_kwargs["extra"]["suppressed_count"] == 999
    assert summary_kwargs["extra"]["scope"] == "router"
    assert summary_kwargs["extra"]["kind"] == "malformed_envelope"

    # The new event is logged in full.
    new_args, _new_kwargs = captured[2]
    assert new_args[0] == "bad frame"


def test_distinct_scope_kind_tuples_have_separate_buckets(monkeypatch):
    """Two different (scope, kind) keys both log their first occurrence
    even when fired back-to-back in the same window.
    """
    captured = _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    rl.warning(scope="router", kind="malformed_envelope", message="A")
    rl.warning(scope="router", kind="non_dict_payload", message="B")
    rl.warning(scope="flow_alerts", kind="malformed_envelope", message="C")

    # Three distinct buckets → three head-of-window log calls.
    assert len(captured) == 3
    msgs = [c[0][0] for c in captured]
    assert msgs == ["A", "B", "C"]


def test_no_summary_when_only_first_call_in_window(monkeypatch):
    """A bucket with no suppressed events should NOT emit a summary
    line on window rollover — only a fresh head-of-window log.
    """
    captured = _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    rl.warning(scope="router", kind="malformed_envelope", message="X")
    clock.advance(120.0)
    rl.warning(scope="router", kind="malformed_envelope", message="X")

    # 2 head-of-window logs, NO summary in between.
    assert len(captured) == 2
    # Neither log is a summary (the summary contains "suppressed").
    for args, _kwargs in captured:
        assert "suppressed" not in str(args[0])


def test_extra_payload_only_on_head_of_window(monkeypatch):
    """``extra`` is forwarded only on the head-of-window call. Suppressed
    occurrences never push their ``extra`` through — that's the whole
    point of the throttle (avoid log volume + Sentry quota burn).
    """
    captured = _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    rl.warning(
        scope="router",
        kind="malformed_envelope",
        message="bad",
        extra={"sample": "payload-1"},
    )
    rl.warning(
        scope="router",
        kind="malformed_envelope",
        message="bad",
        extra={"sample": "payload-2"},  # suppressed → never logged
    )

    assert len(captured) == 1
    _args, kwargs = captured[0]
    assert kwargs["extra"]["sample"] == "payload-1"


def test_default_interval_matches_constant():
    """The constant is the public knob for the throttle window — make
    sure the default arg in the constructor uses it.
    """
    rl = RateLimitedLogger()
    assert rl._interval_s == MALFORMED_PAYLOAD_LOG_INTERVAL_S


def test_module_singleton_is_shared(monkeypatch):
    """``rate_limited_log`` is the module-level singleton — patching
    its underlying ``log.warning`` should still capture every call from
    every callsite that imports it.
    """
    import logger_setup as ls_mod

    captured: list[tuple[tuple, dict]] = []

    def _record(*args, **kwargs):
        captured.append((args, kwargs))

    monkeypatch.setattr(ls_mod.log, "warning", _record)

    # Reset the singleton's bucket so prior tests don't interfere.
    rate_limited_log._state.clear()

    rate_limited_log.warning(
        scope="singleton-test",
        kind="probe",
        message="hello from singleton",
    )

    assert len(captured) == 1
    assert captured[0][0][0] == "hello from singleton"


@pytest.mark.parametrize("n", [1, 5, 50, 500])
def test_summary_count_equals_n_minus_1_for_n_calls(monkeypatch, n):
    """N identical calls in one window → first logs, then N-1 are
    suppressed. After window rollover, the summary count is exactly N-1.
    """
    captured = _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    for _ in range(n):
        rl.warning(scope="s", kind="k", message="m")

    clock.advance(61.0)
    # Trigger window rollover by firing one more call.
    rl.warning(scope="s", kind="k", message="m")

    # Summary expected only when n > 1 (otherwise no suppressions).
    if n == 1:
        # 1 head + 1 new head (no summary in between).
        assert len(captured) == 2
        return

    assert len(captured) == 3  # head + summary + new head
    _summary_args, summary_kwargs = captured[1]
    assert summary_kwargs["extra"]["suppressed_count"] == n - 1


def test_window_uses_monotonic_clock_by_default():
    """Default clock should be ``time.monotonic`` so wall-clock jumps
    (NTP corrections, container migrations) don't reset the throttle.
    """
    import time as time_mod

    rl = RateLimitedLogger()
    assert rl._clock is time_mod.monotonic


def test_warning_does_not_raise_on_unhashable_extra(monkeypatch):
    """Defensive: ``extra`` containing nested objects shouldn't crash
    the throttle. (Logger itself stringifies via JsonFormatter at write
    time — we're not asserting JSON shape, just that no exception
    propagates back to the caller's hot path.)
    """
    _capture_warnings(monkeypatch)
    rl = RateLimitedLogger(interval_s=60.0, clock=_FakeClock())

    # Should not raise.
    rl.warning(
        scope="x",
        kind="y",
        message="m",
        extra={"nested": {"deep": [1, 2, 3]}},
    )


def test_module_singleton_state_does_not_leak_across_tests():
    """Sanity: the module-level singleton is a long-lived object. Tests
    that touch it should clean up after themselves. We exercise the
    cleanup pattern documented in the module header here as a smoke
    check so future test additions follow the same convention.
    """
    rate_limited_log._state.clear()
    assert rate_limited_log._state == {}


def test_patched_logger_module_singleton_does_not_blow_up_on_reset():
    """Reset → first call → reset cycle should be safe. Covers the
    'tests may run in any order' case where one test resets the state
    after another seeded it.
    """
    with patch("logger_setup.log.warning"):
        rate_limited_log._state.clear()
        rate_limited_log.warning(scope="a", kind="b", message="c")
        rate_limited_log._state.clear()
        # Re-fire — should treat as fresh head-of-window.
        rate_limited_log.warning(scope="a", kind="b", message="c")


# ──────────────────────────────────────────────────────────────────────────
# ``key`` (a per-product window) and ``error`` (a window that reaches Sentry).
#
# futures_front_month throttles its failures per root: six roots failing at
# once must each be named, where one (scope, kind) window would name one.
# ──────────────────────────────────────────────────────────────────────────


def _capture(monkeypatch, level: str) -> list[tuple[tuple, dict]]:
    import logger_setup as ls_mod

    captured: list[tuple[tuple, dict]] = []
    monkeypatch.setattr(ls_mod.log, level, lambda *a, **k: captured.append((a, k)))
    return captured


def test_distinct_keys_have_separate_windows(monkeypatch):
    captured = _capture_warnings(monkeypatch)
    rl = RateLimitedLogger(interval_s=60.0, clock=_FakeClock())

    for product in ("ES", "NQ"):
        for _ in range(3):
            rl.warning(
                scope="front_month",
                kind="failed",
                message="lookup failed",
                extra={"product": product},
                key=product,
            )

    assert [kw["extra"]["product"] for _args, kw in captured] == ["ES", "NQ"]


def test_the_summary_line_of_a_keyed_window_names_its_key(monkeypatch):
    """Six roots' summaries read alike (the head message is the same), so the
    key is what tells them apart."""
    captured = _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    for key in ("ES", "NQ"):
        for _ in range(3):
            rl.warning(scope="front_month", kind="failed", message="lookup failed", key=key)
    clock.advance(61.0)
    for key in ("ES", "NQ"):
        rl.warning(scope="front_month", kind="failed", message="lookup failed", key=key)

    summaries = [kw["extra"] for _args, kw in captured if "suppressed_count" in kw["extra"]]
    assert [(s["key"], s["suppressed_count"]) for s in summaries] == [("ES", 2), ("NQ", 2)]


def test_the_summary_line_of_an_unkeyed_window_has_no_key_field(monkeypatch):
    captured = _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    for _ in range(3):
        rl.warning(scope="router", kind="malformed", message="bad frame")
    clock.advance(61.0)
    rl.warning(scope="router", kind="malformed", message="bad frame")

    summary = captured[1][1]["extra"]
    assert summary["suppressed_count"] == 2
    assert "key" not in summary


def test_a_call_without_a_key_is_its_own_window_not_a_keyed_one(monkeypatch):
    captured = _capture_warnings(monkeypatch)
    rl = RateLimitedLogger(interval_s=60.0, clock=_FakeClock())

    rl.warning(scope="s", kind="k", message="m", key="ES")
    rl.warning(scope="s", kind="k", message="m")
    rl.warning(scope="s", kind="k", message="m")

    assert len(captured) == 2


def test_error_logs_at_error_level_and_throttles_like_warning(monkeypatch):
    errors = _capture(monkeypatch, "error")
    warnings = _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    for _ in range(5):
        rl.error(
            scope="front_month",
            kind="failed",
            message="lookup failed",
            extra={"err": "boom"},
            key="ES",
        )
    assert len(errors) == 1
    args, kwargs = errors[0]
    assert args[0] == "lookup failed"
    assert kwargs["extra"] == {
        "scope": "front_month",
        "kind": "failed",
        "err": "boom",
    }
    assert warnings == []

    # The next window's summary is a warning (a breadcrumb), then a new error.
    clock.advance(61.0)
    rl.error(scope="front_month", kind="failed", message="lookup failed", key="ES")
    assert len(errors) == 2
    assert len(warnings) == 1
    assert 4 in warnings[0][0]
    assert warnings[0][1]["extra"]["suppressed_count"] == 4


def test_a_warning_does_not_hide_an_error_of_the_same_kind(monkeypatch):
    """A transient failure (a warning) a few seconds before a genuine one of
    the same kind must not swallow the error that reaches Sentry."""
    errors = _capture(monkeypatch, "error")
    warnings = _capture_warnings(monkeypatch)
    rl = RateLimitedLogger(interval_s=60.0, clock=_FakeClock())

    rl.warning(scope="s", kind="k", message="m", key="ES")
    rl.error(scope="s", kind="k", message="m", key="ES")

    assert len(warnings) == 1
    assert len(errors) == 1


# ──────────────────────────────────────────────────────────────────────────
# ``error`` is the line that must reach Sentry. The SDK no longer turns an
# error log record into an event (init_sentry sets event_level=None), so the
# head of each window sends its own event, and the throttle bounds events as
# it bounds lines.
# ──────────────────────────────────────────────────────────────────────────


def test_error_sends_one_sentry_error_event_per_window(monkeypatch, sentry_events):
    _capture(monkeypatch, "error")
    _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    for _ in range(5):
        rl.error(
            scope="futures_trades",
            kind="tally_load_failed",
            message="load failed",
            extra={"product": "ES", "err": "boom"},
            key="ES",
        )

    assert sentry_events == [
        (
            "load failed",
            {
                "level": "error",
                "tags": {"component": "futures_trades", "kind": "tally_load_failed"},
                "context": {
                    "scope": "futures_trades",
                    "kind": "tally_load_failed",
                    "product": "ES",
                    "err": "boom",
                },
            },
        )
    ]

    # The next window sends its own; the summary line that closes the old one
    # is a warning and is not an event.
    clock.advance(61.0)
    rl.error(scope="futures_trades", kind="tally_load_failed", message="load failed", key="ES")
    assert len(sentry_events) == 2


def test_error_sends_an_event_for_each_key(monkeypatch, sentry_events):
    """Six roots failing at once are six lines, and six events."""
    _capture(monkeypatch, "error")
    rl = RateLimitedLogger(interval_s=60.0, clock=_FakeClock())

    for product in ("ES", "NQ", "ES", "NQ"):
        rl.error(scope="s", kind="k", message="m", extra={"product": product}, key=product)

    assert [kw["context"]["product"] for _, kw in sentry_events] == ["ES", "NQ"]


def test_a_warning_never_sends_a_sentry_event(monkeypatch, sentry_events):
    _capture_warnings(monkeypatch)
    clock = _FakeClock()
    rl = RateLimitedLogger(interval_s=60.0, clock=clock)

    for _ in range(3):
        rl.warning(scope="s", kind="k", message="m", key="ES")
    clock.advance(61.0)  # the window's summary line is a warning too
    rl.warning(scope="s", kind="k", message="m", key="ES")

    assert sentry_events == []


# ──────────────────────────────────────────────────────────────────────────
# AUD-L12b: token scrubbing in the PLAIN-LOG path (JsonFormatter).
#
# Sentry already scrubbed ``?token=<key>`` via sentry_setup._before_send, but
# the JSON formatter wrote messages/extra/exc verbatim — so the WS handshake
# URL (which embeds the UW API key) could land in stdout / the Railway log
# drain in plaintext. These pin the formatter's redaction.
# ──────────────────────────────────────────────────────────────────────────

_WS_URL = "wss://api.unusualwhales.com/socket?token=SUPER_SECRET_KEY"


def _format(record: _logging.LogRecord) -> dict:
    """Run a record through JsonFormatter and parse the emitted JSON line."""
    return _json.loads(JsonFormatter().format(record))


def test_scrub_log_tokens_redacts_and_preserves_shape() -> None:
    out = scrub_log_tokens(f"connecting to {_WS_URL}")
    assert "SUPER_SECRET_KEY" not in out
    assert "token=REDACTED" in out


def test_scrub_log_tokens_noop_without_token() -> None:
    assert scrub_log_tokens("just a plain message") == "just a plain message"


def test_scrub_log_tokens_handles_aliases() -> None:
    assert "X" not in scrub_log_tokens("u?api_key=X")
    assert "Y" not in scrub_log_tokens("u?key=Y")


def test_formatter_scrubs_token_in_message() -> None:
    record = _logging.LogRecord(
        name="uw-stream",
        level=_logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="connecting to %s",
        args=(_WS_URL,),
        exc_info=None,
    )
    entry = _format(record)
    assert "SUPER_SECRET_KEY" not in entry["msg"]
    assert "token=REDACTED" in entry["msg"]


def test_formatter_scrubs_token_in_string_extra() -> None:
    record = _logging.LogRecord(
        name="uw-stream",
        level=_logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="connecting",
        args=(),
        exc_info=None,
    )
    record.ws_url = _WS_URL  # caller-attached extra
    entry = _format(record)
    assert "SUPER_SECRET_KEY" not in _json.dumps(entry)
    assert "token=REDACTED" in entry["ws_url"]


def test_formatter_scrubs_token_in_nested_extra() -> None:
    """A non-string extra (dict) carrying the URL must still be scrubbed by
    the whole-line guard so no path leaks the secret."""
    record = _logging.LogRecord(
        name="uw-stream",
        level=_logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="connecting",
        args=(),
        exc_info=None,
    )
    record.detail = {"url": _WS_URL}
    line = JsonFormatter().format(record)
    assert "SUPER_SECRET_KEY" not in line


def test_formatter_scrubs_token_in_exception_text() -> None:
    try:
        raise RuntimeError(f"handshake failed for {_WS_URL}")
    except RuntimeError:
        import sys

        record = _logging.LogRecord(
            name="uw-stream",
            level=_logging.ERROR,
            pathname=__file__,
            lineno=1,
            msg="boom",
            args=(),
            exc_info=sys.exc_info(),
        )
    entry = _format(record)
    assert "SUPER_SECRET_KEY" not in entry["exc"]
    assert "token=REDACTED" in entry["exc"]


# ──────────────────────────────────────────────────────────────────────────
# An `extra` must not replace one of the line's own fields.
#
# The formatter writes `level`, `time`, `service` and `msg` (and `exc` when the
# record has an exception), then copies every `extra` over them. A caller that
# named a key `time` (net_flow's rejection log did, for the raw tick stamp) got
# `"time": 0` on the line in place of the wall clock. A colliding extra now goes
# out under an `extra_` prefix and the formatter's own value stays.
# ──────────────────────────────────────────────────────────────────────────


def _record_with_extra(extra: dict, *, exc_info=None) -> _logging.LogRecord:
    """The record ``log.info("a message", extra=extra)`` makes, built the way logging builds it."""
    return _logging.getLogger("extra-collision").makeRecord(
        "extra-collision", _logging.INFO, __file__, 1, "a message", (), exc_info, extra=extra
    )


def test_formatter_keeps_its_own_fields_when_an_extra_has_the_same_name() -> None:
    entry = _format(
        _record_with_extra(
            {"time": 0, "level": "x", "service": "other", "exc": "not a traceback", "kind": "k"}
        )
    )

    assert datetime.fromisoformat(entry["time"]).tzinfo is not None  # the wall clock, not 0
    assert entry["level"] == "info"
    assert entry["service"] == "uw-stream"
    assert entry["msg"] == "a message"
    assert "exc" not in entry  # no exception on this record: the field is not there to overwrite
    assert entry["extra_time"] == 0
    assert entry["extra_level"] == "x"
    assert entry["extra_service"] == "other"
    assert entry["extra_exc"] == "not a traceback"
    # An extra with any other name is forwarded as it always was.
    assert entry["kind"] == "k"


def test_formatter_keeps_the_traceback_when_an_extra_is_named_exc() -> None:
    try:
        raise RuntimeError("boom")
    except RuntimeError:
        import sys

        record = _record_with_extra({"exc": "the extra"}, exc_info=sys.exc_info())

    entry = _format(record)

    assert "RuntimeError: boom" in entry["exc"]
    assert entry["extra_exc"] == "the extra"


def test_formatter_does_not_prefix_an_extra_that_does_not_collide() -> None:
    entry = _format(_record_with_extra({"raw_time": 0, "timestamp": 5}))

    assert entry["raw_time"] == 0
    assert entry["timestamp"] == 5
    assert not any(key.startswith("extra_") for key in entry)
