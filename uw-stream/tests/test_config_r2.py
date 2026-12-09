"""The four R2 settings the Periscope archive reads (config.Settings).

They are optional and have no validator: the archive's own ``archive_config`` judges
them, and a bad R2 setup must never stop the service booting. The two keys are
``SecretStr``, so they stay out of ``repr``.
"""

from __future__ import annotations

from pydantic import SecretStr

from config import Settings

# Throwaway test fixtures, never credentials.
_ACCESS_KEY = "fixture-access-key-id"
_SECRET_KEY = "fixture-secret-access-key"
_ENDPOINT = "https://fixture-account.r2.example"
_BUCKET = "fixture-bucket"


def test_r2_variables_are_optional_and_secret(monkeypatch):
    # conftest removes the four names from the environment, so nothing is set.
    unset = Settings(_env_file=None)  # type: ignore[call-arg]

    assert unset.r2_access_key_id.get_secret_value() == ""
    assert unset.r2_secret_access_key.get_secret_value() == ""
    assert unset.r2_endpoint_url == ""
    assert unset.r2_bucket_fulltape == ""

    monkeypatch.setenv("R2_ACCESS_KEY_ID", _ACCESS_KEY)
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", _SECRET_KEY)
    monkeypatch.setenv("R2_ENDPOINT_URL", _ENDPOINT)
    monkeypatch.setenv("R2_BUCKET_FULLTAPE", _BUCKET)

    configured = Settings(_env_file=None)  # type: ignore[call-arg]

    assert isinstance(configured.r2_access_key_id, SecretStr)
    assert isinstance(configured.r2_secret_access_key, SecretStr)
    assert configured.r2_access_key_id.get_secret_value() == _ACCESS_KEY
    assert configured.r2_secret_access_key.get_secret_value() == _SECRET_KEY
    assert configured.r2_endpoint_url == _ENDPOINT
    assert configured.r2_bucket_fulltape == _BUCKET
    # Neither key reaches a log line that prints the settings.
    shown = repr(configured) + str(configured)
    assert _ACCESS_KEY not in shown
    assert _SECRET_KEY not in shown


def test_a_partial_or_malformed_r2_setup_does_not_stop_the_service_booting(monkeypatch):
    # Only the bucket is set, and the endpoint is not https: Settings still builds.
    # archive_config names what is wrong; main reports it to Sentry and carries on.
    monkeypatch.setenv("R2_BUCKET_FULLTAPE", _BUCKET)
    monkeypatch.setenv("R2_ENDPOINT_URL", "http://not-https.example")

    settings = Settings(_env_file=None)  # type: ignore[call-arg]

    assert settings.r2_bucket_fulltape == _BUCKET
    assert settings.r2_endpoint_url == "http://not-https.example"
    assert settings.r2_access_key_id.get_secret_value() == ""
