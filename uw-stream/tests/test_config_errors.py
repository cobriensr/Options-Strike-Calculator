"""``hide_input_in_errors`` in ``Settings.model_config`` leaves pydantic's ``input_value`` out
of a ``Settings`` validation error, as nightly's config does. A validator's own message is
printed as written.
"""

from __future__ import annotations

import os

import pytest
from pydantic import ValidationError

from config import Settings

# Made up. Long, with two distinct ends: the whole and each end are checked.
_HEAD = "QZJV"
_TAIL = "WKXY"
_MADE_UP = _HEAD + "m" * 200 + _TAIL


@pytest.fixture(autouse=True)
def _no_setting_in_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    """Unset every variable ``Settings`` reads, so a test's input is only what it sets."""
    for name in list(os.environ):
        if name.lower() in Settings.model_fields:
            monkeypatch.delenv(name)


def _error_texts() -> tuple[str, str]:
    """Build ``Settings`` from the environment alone, and return the error it raises."""
    with pytest.raises(ValidationError) as excinfo:
        Settings(_env_file=None)  # type: ignore[call-arg]
    return str(excinfo.value), repr(excinfo.value)


def _assert_no_input(text: str) -> None:
    assert "input_value" not in text
    assert _MADE_UP not in text
    assert _HEAD not in text
    assert _TAIL not in text


@pytest.mark.parametrize(
    ("missing", "present"),
    [("database_url", "uw_api_key"), ("uw_api_key", "database_url")],
)
def test_a_missing_required_field_is_named_without_the_input(
    monkeypatch: pytest.MonkeyPatch, missing: str, present: str
) -> None:
    monkeypatch.setenv(present.upper(), _MADE_UP)

    for text in _error_texts():
        assert f"{missing}\n  Field required" in text
        _assert_no_input(text)


def test_an_unparseable_value_is_named_with_the_reason_and_without_the_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DATABASE_URL", "made-up-database-url")
    monkeypatch.setenv("UW_API_KEY", "made-up-api-key")
    monkeypatch.setenv("PORT", _MADE_UP)

    for text in _error_texts():
        assert "port\n  Input should be a valid integer" in text
        _assert_no_input(text)


def test_a_model_validator_error_names_the_blank_variable_without_the_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DATABASE_URL", "made-up-database-url")
    monkeypatch.setenv("UW_API_KEY", "made-up-api-key")
    monkeypatch.setenv("KV_REST_API_URL", _MADE_UP)

    for text in _error_texts():
        assert "KV_REST_API_TOKEN is blank" in text
        _assert_no_input(text)
