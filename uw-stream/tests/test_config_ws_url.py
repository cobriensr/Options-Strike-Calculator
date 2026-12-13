"""The websocket URL carries ``checkCompression=true`` after the token.

From 2026-12-20 00:00 New York time UW refuses any handshake that does not
offer permessage-deflate (HTTP 400). ``checkCompression=true`` makes the server
enforce that today, so a regression in the compression offer shows up at
deploy, not at the cutover. The URL still carries the API key, so these tests
also pin that the new shape scrubs the key from logs and Sentry events and that
the egress trace URL, built from the host alone, does not change.
"""

from __future__ import annotations

from config import Settings
from egress import trace_url
from logger_setup import scrub_log_tokens
from sentry_setup import _scrub_tokens

_KEY = "SUPER_SECRET_UW_KEY"
_SCRUBBED_URL = "wss://api.unusualwhales.com/socket?token=REDACTED&checkCompression=true"


def _ws_url() -> str:
    settings = Settings(  # type: ignore[call-arg]
        database_url="postgresql://test",
        uw_api_key=_KEY,
        ws_channels="flow-alerts",
        _env_file=None,
    )
    return settings.ws_url


def test_ws_url_asks_the_server_to_check_compression_after_the_token() -> None:
    assert _ws_url() == (f"wss://api.unusualwhales.com/socket?token={_KEY}&checkCompression=true")


def test_scrub_log_tokens_redacts_the_key_and_keeps_the_compression_flag() -> None:
    assert scrub_log_tokens(f"connecting to {_ws_url()}") == f"connecting to {_SCRUBBED_URL}"


def test_scrub_log_tokens_redacts_the_key_inside_an_exception_text() -> None:
    text = f"server rejected WebSocket connection: HTTP 400 for {_ws_url()} (retrying)"

    out = scrub_log_tokens(text)

    assert _KEY not in out
    assert _SCRUBBED_URL in out


def test_sentry_scrub_redacts_the_key_in_nested_event_data() -> None:
    event = {
        "message": f"handshake failed for {_ws_url()}",
        "breadcrumbs": {"values": [{"data": {"url": _ws_url()}}]},
        "extra": {"urls": [_ws_url(), (_ws_url(),)]},
    }

    out = _scrub_tokens(event)

    assert _KEY not in repr(out)
    assert out["message"] == f"handshake failed for {_SCRUBBED_URL}"
    assert out["breadcrumbs"]["values"][0]["data"]["url"] == _SCRUBBED_URL
    assert out["extra"]["urls"] == [_SCRUBBED_URL, (_SCRUBBED_URL,)]


def test_the_trace_url_is_unchanged_by_the_compression_param() -> None:
    url = trace_url(_ws_url())

    assert url == "https://api.unusualwhales.com/cdn-cgi/trace"
    assert _KEY not in url
    assert "checkCompression" not in url
