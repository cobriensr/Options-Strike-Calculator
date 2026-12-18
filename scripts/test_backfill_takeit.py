"""Tests for scripts/backfill_takeit.py, which refuses to run.

The script rescores every labeled lottery and Silent Boom fire with the
stored columns, bypassing the TypeScript pin that keeps live Take-It scoring
on 0 for both ETF diffs. The fire ETF diff repair of 2026-12-17 filled those
columns for fires through 2026-11-06, so a run would now rescore about 900K
fires on real ETF values and overwrite takeit_prob and takeit_model_version.
The refusal stays until the next Take-It retrain decides the question
(docs/superpowers/specs/live-data-integrity-2026-11-06.md, open question 3;
docs/superpowers/plans/2026-12-17-fire-etf-diff-repair.md).

No database. The database client is replaced at the module boundary
(psycopg2.connect), and a connection attempt fails the test. The suite's
guard in scripts/conftest.py backs that up.

Run, from the repo root:
    ml/.venv/Scripts/python -m pytest -q scripts/test_backfill_takeit.py
"""

from __future__ import annotations

import runpy
import sys
from pathlib import Path
from unittest import mock

import pytest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "backfill_takeit.py"

# The script imports ml.src.takeit (repo root on the path) and is imported by
# its bare module name, as the sibling tests import theirs.
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))

import backfill_takeit as bt  # noqa: E402

SPEC = "docs/superpowers/specs/live-data-integrity-2026-11-06.md"
PLAN = "docs/superpowers/plans/2026-12-17-fire-etf-diff-repair.md"


@pytest.fixture
def fake_database_url(monkeypatch):
    """Give a run a URL to connect to, so a missing refusal reaches the connect.

    Without one the script exits non-zero on "DATABASE_URL not set", and a
    test that only checks the exit code would pass without any refusal.
    """
    monkeypatch.setenv("DATABASE_URL", "postgresql://nobody:x@db.invalid/none")


@pytest.fixture
def no_database():
    """Replace the database client and the rescoring work at the module edge."""
    with (
        mock.patch("psycopg2.connect") as connect,
        mock.patch.object(bt, "backfill_one_alert_type") as backfill,
        mock.patch.object(bt, "_load_bundles") as load_bundles,
    ):
        yield mock.Mock(connect=connect, backfill=backfill, load_bundles=load_bundles)


def run_main(monkeypatch, *argv: str) -> pytest.ExceptionInfo[SystemExit]:
    monkeypatch.setattr(sys, "argv", ["backfill_takeit.py", *argv])
    with pytest.raises(SystemExit) as excinfo:
        bt.main()
    return excinfo


@pytest.mark.parametrize(
    "argv",
    [
        (),
        ("--alert-type", "lottery"),
        ("--alert-type", "silentboom"),
        ("--alert-type", "both", "--batch-size", "500"),
        ("--alert-type", "lottery", "--dry-run"),
    ],
    ids=["no-args", "lottery", "silentboom", "both", "dry-run"],
)
def test_main_refuses_every_form_of_the_command(
    monkeypatch, capsys, fake_database_url, no_database, argv
):
    excinfo = run_main(monkeypatch, *argv)

    assert excinfo.value.code not in (0, None)
    assert excinfo.value.code == 1
    err = capsys.readouterr().err
    assert "backfill_takeit.py is disabled" in err
    # Neither the rescoring nor the database was touched.
    no_database.backfill.assert_not_called()
    no_database.load_bundles.assert_not_called()
    no_database.connect.assert_not_called()


def test_refusal_names_the_decision_and_says_why(
    monkeypatch, capsys, fake_database_url, no_database
):
    run_main(monkeypatch)

    err = capsys.readouterr().err
    assert SPEC in err
    assert "open question 3" in err
    assert PLAN in err
    # Why: it scores with the stored ETF columns, bypassing the pin.
    assert "stored spy_etf_diff and qqq_etf_diff" in err
    assert "pin" in err
    assert "takeit_prob" in err
    assert "takeit_model_version" in err
    # What lifts it.
    assert "next Take-It retrain" in err


def test_refusal_comes_before_argument_parsing(
    monkeypatch, capsys, fake_database_url, no_database
):
    """A bad flag and an unknown override flag still meet the refusal.

    argparse would exit 2 with "invalid choice" or "unrecognized arguments"
    if it ran first. There is no flag that lifts the refusal (R7).
    """
    excinfo = run_main(
        monkeypatch, "--alert-type", "bogus", "--force", "--i-know-what-i-am-doing"
    )

    assert excinfo.value.code == 1
    err = capsys.readouterr().err
    assert "backfill_takeit.py is disabled" in err
    assert "invalid choice" not in err
    assert "unrecognized arguments" not in err
    no_database.connect.assert_not_called()


def test_refusal_comes_before_the_database_url_check(monkeypatch, capsys, no_database):
    """With no DATABASE_URL set, the exit is still the refusal, not the URL error."""
    monkeypatch.delenv("DATABASE_URL", raising=False)

    run_main(monkeypatch, "--alert-type", "lottery")

    err = capsys.readouterr().err
    assert "backfill_takeit.py is disabled" in err
    assert "DATABASE_URL not set" not in err


def test_running_the_file_as_a_script_hits_the_refusal(
    monkeypatch, capsys, fake_database_url
):
    """The `if __name__ == "__main__"` entry reaches main() and so the refusal."""
    monkeypatch.setattr(sys, "argv", [str(SCRIPT), "--alert-type", "both"])
    with mock.patch("psycopg2.connect") as connect:
        with pytest.raises(SystemExit) as excinfo:
            runpy.run_path(str(SCRIPT), run_name="__main__")

    assert excinfo.value.code == 1
    assert "backfill_takeit.py is disabled" in capsys.readouterr().err
    connect.assert_not_called()
