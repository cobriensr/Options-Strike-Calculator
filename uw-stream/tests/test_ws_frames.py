"""Tests for ``utils.ws_frames``: what UW's websocket frames say, read in one place.

Every payload here is made up.
"""

from __future__ import annotations

import pytest

from utils.ws_frames import is_join_ack


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        ({"response": {}, "status": "ok"}, True),
        ({"response": {"made": "up"}, "status": "ok", "extra": 1}, True),
        ({"status": "ok"}, False),
        ({"response": {}}, False),
        ({"response": {}, "status": "error"}, False),
        ({"ticker": "SPY", "net_call_prem": "1.00"}, False),
        ({}, False),
        (None, False),
        ("ok", False),
        (["response", "status"], False),
        (5, False),
    ],
)
def test_is_join_ack(payload, expected):
    assert is_join_ack(payload) is expected
