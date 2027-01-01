"""The research ledger's record reader (`records`) and the `report` command.

`report <study>` prints every run behind a study from the ledger alone, so the
owner can see what was tried before a finding is traded. Every test runs the real
CLI and the real `LedgerStore` against the in-memory `ledger_fakes.FakeS3` the
conftest's autouse `ledger_store` fixture hands out. Runs are made with the real
`research_run` and `scheduled_run`, with `ledger._git` fixed so none asks git;
a record the helper never writes is seeded straight into the fake. The clock is
`cli._now`, which the report reads through. The plan sections at the end seed
their own plan objects and confirmatory runs, and sign with throwaway keys.
Everything here is made up, and nothing reaches R2.
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import subprocess
import sys
import unicodedata
from collections import Counter
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pytest
import yaml
from ledger_fakes import FakeS3, client_error

from research_ledger import (
    cli,
    constants,
    forward,
    ledger,
    records,
    registry,
    report,
    signing,
    store,
    verdict,
)
from research_ledger import plan as plan_module
from research_ledger.ledger import research_run, scheduled_run

STUDY = "demo-study"
OTHER = "other-study"
HEAD = "0123456789abcdef0123456789abcdef01234567"
T0 = datetime(2026, 12, 22, 23, 30, tzinfo=UTC)  # 17:30 in Chicago (CST)
NOTE_AT = datetime(2026, 12, 23, 15, 0, tzinfo=UTC)  # 09:00 in Chicago
BUILT = datetime(2026, 12, 28, 21, 30, tzinfo=UTC)  # 15:30 in Chicago
NO_FINISH = "no finish record"
METRICS_LABEL = "metrics (display only: no verdict reads these)"


@pytest.fixture(autouse=True)
def demo_study_is_registered(monkeypatch: pytest.MonkeyPatch) -> None:
    study = registry.Study(slug=STUDY, entry_files=(), modules=(), make_targets=())
    monkeypatch.setitem(registry.STUDIES, STUDY, study)


@pytest.fixture(autouse=True)
def outside_claude_code(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CLAUDECODE", raising=False)


@pytest.fixture(autouse=True)
def no_secrets(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("research_ledger.redact.secret_values", lambda: {})


@pytest.fixture(autouse=True)
def fixed_git(monkeypatch: pytest.MonkeyPatch) -> None:
    """HEAD is `HEAD` and the tree is clean, whatever checkout runs the test."""

    def git(*args: str) -> str:
        return f"{HEAD}\n" if args[0] == "rev-parse" else ""

    monkeypatch.setattr("research_ledger.ledger._git", git)


@pytest.fixture(autouse=True)
def clock(monkeypatch: pytest.MonkeyPatch) -> None:
    set_clock(monkeypatch, BUILT)


@pytest.fixture
def fake(ledger_store) -> FakeS3:
    return ledger_store.client


def set_clock(monkeypatch: pytest.MonkeyPatch, moment: datetime) -> None:
    monkeypatch.setattr("research_ledger.cli._now", lambda: moment)


def canonical(record: Any) -> bytes:
    return json.dumps(
        record,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def run_key(run_id: str, name: str, study: str = STUDY) -> str:
    return f"{constants.RUNS_PREFIX}{study}/{run_id}/{name}"


@pytest.fixture
def seeded(fake: FakeS3, monkeypatch: pytest.MonkeyPatch):
    """`seeded(at, ...)` runs the real `research_run` with the fake's clock at `at`
    and returns the run id: the start object is stamped `at`."""

    def seed(
        at: datetime = T0,
        *,
        argv: tuple[str, ...] = ("src/eda.py", "--plot"),
        variants: tuple[tuple[str, dict[str, Any]], ...] = (),
        metrics: dict[str, Any] | None = None,
        raises: BaseException | None = None,
        seed_value: Any = None,
        window: tuple[Any, Any] = (None, None),
        dates: tuple[str, ...] = (),
        attach: Path | None = None,
    ) -> str:
        monkeypatch.setattr(sys, "argv", list(argv))
        fake.now = at
        with contextlib.ExitStack() as stack:
            if raises is not None:
                stack.enter_context(pytest.raises(type(raises)))
            with research_run(
                STUDY, params={}, declared_window=window, seed=seed_value
            ) as active:
                run_id = active.run_id
                for name, params in variants:
                    active.variant(name, params=params)
                if metrics is not None:
                    active.metrics(metrics)
                if dates:
                    active.observe_dates(dates)
                if attach is not None:
                    active.attach(attach)
                if raises is not None:
                    raise raises
        return run_id

    return seed


def forge(
    fake: FakeS3, run_id: str, name: str, **changes: Any
) -> None:  # a value of ... removes the field
    """Rewrite one record of a run in place, keeping its time in the listing."""
    key = run_key(run_id, name)
    stored = fake.objects[key]
    record = json.loads(stored.body)
    for field, value in changes.items():
        if value is ...:
            record.pop(field, None)
        else:
            record[field] = value
    before = fake.now
    fake.now = stored.last_modified
    fake.seed(key, canonical(record))
    fake.now = before


def add_note(
    fake: FakeS3, run_id: str, text: str, *, at: datetime = NOTE_AT, kind: str = "owner"
) -> str:
    """Put a note under a run, as the `note` command writes one."""
    fake.now = at
    note_id = ledger.mint_run_id(at)
    key = run_key(run_id, f"notes/{note_id}.json")
    record = {
        "schema": constants.SCHEMA_VERSION,
        "study": STUDY,
        "run_id": run_id,
        "text": text,
        "author_kind": kind,
        "claudecode": None,
        "hostname": "test-host",
        "client_time_utc": ledger.utc_text(at),
    }
    fake.seed(key, canonical(record))
    return key


def run_report(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    """`report <study>`: its exit code, its stdout and its stderr."""
    capsys.readouterr()  # what the seeding runs said on stderr
    code = cli.main(["report", STUDY, *argv])
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def headings(text: str) -> list[str]:
    return [line for line in text.splitlines() if line.startswith("#")]


def section_of(text: str, run_id: str) -> list[str]:
    """The lines of one run's section, from its heading to the next heading."""
    lines = text.split("\n")
    start = next(i for i, line in enumerate(lines) if line.endswith(f": {run_id}"))
    end = next(
        (i for i in range(start + 1, len(lines)) if lines[i].startswith("#")),
        len(lines),
    )
    return lines[start:end]


def summary_of(text: str) -> list[str]:
    lines = text.split("\n")
    start = lines.index("## Summary") + 1
    return lines[start : lines.index("", start)]


# ── the whole text, for one run that has everything ─────────────────────────


def test_the_report_prints_every_part_of_a_run(
    seeded, fake, tmp_path, monkeypatch, capsys
):
    attachment = tmp_path / "report.md"
    attachment.write_bytes(b"# made up\n")  # 10 bytes, whatever the platform's newline
    run_id = seeded(
        argv=("src/eda.py", "--plot"),
        variants=(("v1", {"k": 1}), ("v2", {})),
        metrics={"auc": 0.61, "n": 30},
        seed_value=[7, 8],
        window=("2026-01-02", date(2026, 3, 31)),
        dates=("2026-01-05", "2026-03-20"),
        attach=attachment,
    )
    add_note(fake, run_id, "why it ran\nand what it showed")

    code, out, err = run_report(capsys)

    assert (code, err) == (0, "")
    assert out == "\n".join(
        [
            f"# Research ledger report: {STUDY}",
            f"Built 2026-12-28 15:30 CT from ledger objects only, by checkout "
            f"{HEAD[:12]}.",
            "",
            "## Summary",
            "- Runs: 1 (exploratory 1, scheduled 0, confirmatory 0, forward 0); ok 1, "
            "error 0, interrupted 0, running 0, abandoned 0, incomplete 0, "
            "unreadable 0",
            "- Candidates tried: 2 distinct variant names, across the 1 runs that "
            "recorded any",
            "- Runs that need a note: 0 (error, interrupted or abandoned, and no note)",
            "- Runs whose lock check failed: 0",
            "- Objects the helper never writes: 0",
            "",
            "## Candidates tried",
            "| Variant | Runs that tried it | Distinct params | First run | Last run |",
            "| --- | --- | --- | --- | --- |",
            "| v1 | 1 | 1 | 1 | 1 |",
            "| v2 | 1 | 1 | 1 | 1 |",
            "",
            "## Runs",
            f"### Run 1 of 1: {run_id}",
            "- mode: exploratory",
            "- status: ok",
            "- started: 2026-12-22 17:30 CT",
            "- lock_verified: yes",
            "- argv: src/eda.py --plot",
            f"- git: head {HEAD[:12]}, modified 0, untracked 0",
            "- declared window: 2026-01-02 to 2026-03-31",
            "- observed window: 2026-01-05 to 2026-03-20",
            "- seeds: 7, 8",
            "- variants (2): v1, v2",
            f"- {METRICS_LABEL}:",
            "  - auc: 0.61",
            "  - n: 30",
            "- attachments (1): report.md (10 bytes)",
            "- error: none",
            "- notes: 1",
            "- note 1 of 1 (author owner, 2026-12-23 09:00 CT):",
            "> why it ran",
            "> and what it showed",
            "",
        ]
    )


def test_a_scheduled_run_shows_its_mode_and_no_window(seeded, fake, tmp_path, capsys):
    fake.now = T0
    with scheduled_run(
        STUDY,
        argv=["python", "nightly/report.py"],
        params={},
        attach_root=tmp_path,
        child_environ={},
    ) as active:
        run_id = active.run_id

    code, out, _ = run_report(capsys)

    assert code == 0
    assert (
        "(exploratory 0, scheduled 1, confirmatory 0, forward 0)"
        in (summary_of(out)[0])
    )
    section = section_of(out, run_id)
    assert "- mode: scheduled" in section
    assert "- argv: python nightly/report.py" in section
    assert "- declared window: none declared" in section
    assert "- seeds: none" in section


def test_an_errored_run_shows_the_error_type_and_message(seeded, capsys):
    run_id = seeded(raises=ValueError("the fit did not converge"))

    code, out, _ = run_report(capsys)

    assert code == 0  # a failed study is a fact in the report, not a broken ledger
    section = section_of(out, run_id)
    assert "- status: error" in section
    assert section[section.index("- error type: ValueError") + 1 :][:2] == [
        "- error message:",
        "> the fit did not converge",
    ]


def test_the_built_line_says_unknown_when_git_cannot_answer(
    seeded, monkeypatch, capsys
):
    monkeypatch.setattr("research_ledger.ledger._git", lambda *args: None)
    seeded()

    _, out, _ = run_report(capsys)

    assert "by checkout unknown." in out.splitlines()[1]


def test_a_ledger_with_no_runs_prints_empty_sections(capsys):
    code, out, err = run_report(capsys)

    assert (code, err) == (0, "")
    assert headings(out) == [
        f"# Research ledger report: {STUDY}",
        "## Summary",
        "## Candidates tried",
        "## Runs",
    ]
    assert summary_of(out)[0].startswith("- Runs: 0 (exploratory 0")
    assert "No run is recorded for this study." in out


# ── numbering, order and the summary ────────────────────────────────────────


def test_the_report_numbers_every_run_oldest_first(seeded, capsys):
    # The ids come from the wall clock in creation order; the listing's time is
    # what orders the report, so create the newest run first.
    newest = seeded(T0 + timedelta(hours=2))
    oldest = seeded(T0)
    middle = seeded(T0 + timedelta(hours=1))

    _, out, _ = run_report(capsys)

    assert headings(out)[-3:] == [
        f"### Run 1 of 3: {oldest}",
        f"### Run 2 of 3: {middle}",
        f"### Run 3 of 3: {newest}",
    ]


def test_candidates_are_counted_across_runs(seeded, capsys):
    seeded(T0, variants=(("v1", {"k": 1}), ("v2", {"k": 1})))
    seeded(T0 + timedelta(hours=1), variants=(("v2", {"k": 2}), ("v3", {})))
    seeded(T0 + timedelta(hours=2))  # a run that tried nothing

    _, out, _ = run_report(capsys)

    assert (
        "- Candidates tried: 3 distinct variant names, across the 2 runs that "
        "recorded any" in summary_of(out)
    )
    table = out.split("| --- | --- | --- | --- | --- |\n")[1].split("\n\n")[0]
    assert table.splitlines() == [
        "| v1 | 1 | 1 | 1 | 1 |",
        "| v2 | 2 | 2 | 1 | 2 |",  # two runs, two different params
        "| v3 | 1 | 1 | 2 | 2 |",
    ]


def test_a_variant_name_twice_in_one_run_counts_once(seeded, fake, capsys):
    run_id = seeded(T0, variants=(("v1", {}),))
    forge(
        fake,
        run_id,
        "finish.json",
        variants=[{"name": "v1", "params": {}}, {"name": "v1", "params": {"k": 2}}],
    )

    _, out, _ = run_report(capsys)

    assert "| v1 | 1 | 2 | 1 | 1 |" in out.splitlines()  # one run, two param sets


def test_the_same_params_in_two_runs_are_one_distinct_params(seeded, fake, capsys):
    seeded(T0, variants=(("v1", {"a": 1, "b": 2}),))
    second = seeded(T0 + timedelta(hours=1), variants=(("v1", {"a": 1, "b": 2}),))
    # The helper writes sorted keys. A record written in another order is the same
    # params: put one in the store with `b` before `a`.
    key = run_key(second, "finish.json")
    record = json.loads(fake.objects[key].body)
    record["variants"][0]["params"] = {"b": 2, "a": 1}
    fake.seed(key, json.dumps(record).encode("utf-8"))

    _, out, _ = run_report(capsys)

    assert "| v1 | 2 | 1 | 1 | 2 |" in out.splitlines()


def test_runs_that_need_a_note(seeded, fake, capsys):
    seeded(T0)  # ok: never needs one
    errored = seeded(T0 + timedelta(hours=1), raises=RuntimeError("boom"))
    interrupted = seeded(T0 + timedelta(hours=2), raises=KeyboardInterrupt())
    need = "- Runs that need a note: {} (error, interrupted or abandoned, and no note)"

    assert need.format(2) in summary_of(run_report(capsys)[1])

    add_note(fake, errored, "the fit failed on a short window")
    assert need.format(1) in summary_of(run_report(capsys)[1])

    add_note(fake, interrupted, "stopped by hand")
    assert need.format(0) in summary_of(run_report(capsys)[1])


def test_a_run_without_a_finish_is_running_then_abandoned(
    seeded, fake, monkeypatch, capsys
):
    run_id = seeded(T0, variants=(("v1", {}),))
    del fake.objects[run_key(run_id, "finish.json")]
    need = "- Runs that need a note: {} (error, interrupted or abandoned, and no note)"

    set_clock(monkeypatch, T0 + timedelta(hours=24) - timedelta(seconds=1))
    code, out, _ = run_report(capsys)

    assert code == 0
    assert "- status: running" in section_of(out, run_id)
    assert "running 1, abandoned 0" in summary_of(out)[0]
    assert need.format(0) in summary_of(out)

    set_clock(monkeypatch, T0 + timedelta(hours=24))  # exactly the mark
    code, out, _ = run_report(capsys)

    assert code == 0  # an abandoned run is a fact, not a broken record
    section = section_of(out, run_id)
    assert "- status: abandoned" in section
    assert "running 0, abandoned 1" in summary_of(out)[0]
    assert need.format(1) in summary_of(out)
    for label in ("observed window", "variants", "attachments", "error"):
        assert f"- {label}: {NO_FINISH}" in section
    assert f"- {METRICS_LABEL}: {NO_FINISH}" in section
    # The candidates it may have tried are not known: the finish holds them.
    assert "- Candidates tried: 0 distinct variant names" in out


def test_a_failed_lock_check_is_counted(seeded, fake, capsys):
    seeded(T0)
    failed = seeded(T0 + timedelta(hours=1))
    forge(fake, failed, "start.json", lock_verified=False)

    _, out, _ = run_report(capsys)

    assert "- Runs whose lock check failed: 1" in summary_of(out)
    assert "- lock_verified: no" in section_of(out, failed)


def test_metrics_are_labelled_display_only(seeded, capsys):
    run_id = seeded(metrics={"auc": 0.61})

    _, out, _ = run_report(capsys)

    section = section_of(out, run_id)
    assert section[section.index(f"- {METRICS_LABEL}:") + 1] == "  - auc: 0.61"


# ── an unreadable record, a stray object ────────────────────────────────────


def break_checksum(fake: FakeS3, run_id: str, name: str) -> None:
    """Make a record fail the store's integrity check, keeping its time."""
    fake.objects[run_key(run_id, name)].metadata["sha256"] = "0" * 64


@pytest.mark.parametrize("how", ["not-json", "bad-checksum"])
def test_an_unreadable_record_is_shown_and_makes_exit_one(how, seeded, fake, capsys):
    healthy = seeded(T0, variants=(("v1", {}),))
    broken = seeded(T0 + timedelta(hours=1), variants=(("v2", {}),))
    if how == "not-json":
        fake.seed(run_key(broken, "finish.json"), b"this is not json")
    else:
        break_checksum(fake, broken, "finish.json")

    code, out, err = run_report(capsys)

    assert code == 1
    assert "research-ledger:" in err
    assert "- status: ok" in section_of(out, healthy)
    section = section_of(out, broken)
    for line in (
        "- status: unreadable",
        "- observed window: unreadable",
        "- variants: unreadable",
        "- attachments: unreadable",
        "- error: unreadable",
        f"- {METRICS_LABEL}: unreadable",
    ):
        assert line in section
    assert "unreadable 1" in summary_of(out)[0]
    # What the broken finish held is not counted as tried.
    assert (
        "- Candidates tried: 1 distinct variant names, across the 1 runs that "
        "recorded any" in summary_of(out)
    )


def test_an_unreadable_start_shows_unreadable_in_every_field_it_feeds(
    seeded, fake, capsys
):
    run_id = seeded(T0)
    break_checksum(fake, run_id, "start.json")

    code, out, _ = run_report(capsys)

    assert code == 1
    section = section_of(out, run_id)
    for label in (
        "mode",
        "lock_verified",
        "argv",
        "git",
        "declared window",
        "seeds",
    ):
        assert f"- {label}: unreadable" in section
    assert "- status: ok" in section  # the finish alone says that
    assert "- started: 2026-12-22 17:30 CT" in section  # the listing says that


def test_an_unreadable_note_is_shown_and_makes_exit_one(seeded, fake, capsys):
    run_id = seeded(T0)
    key = add_note(fake, run_id, "fine")
    fake.seed(key, b"[1, 2]")

    code, out, _ = run_report(capsys)

    assert code == 1
    assert "- note 1 of 1: unreadable" in section_of(out, run_id)


@pytest.mark.parametrize(
    "changes",
    [
        pytest.param({"author_kind": 3}, id="author-kind-is-a-number"),
        pytest.param({"author_kind": "own\ner"}, id="author-kind-has-a-newline"),
        pytest.param({"author_kind": ...}, id="author-kind-is-missing"),
        pytest.param({"text": 5}, id="text-is-a-number"),
        pytest.param({"text": ...}, id="text-is-missing"),
    ],
)
def test_a_note_field_that_is_not_what_the_helper_writes_is_unreadable(
    changes, seeded, fake, capsys
):
    run_id = seeded(T0)
    key = add_note(fake, run_id, "fine")
    record = json.loads(fake.objects[key].body)
    for name, value in changes.items():
        if value is ...:
            del record[name]
        else:
            record[name] = value
    fake.seed(key, canonical(record))

    code, out, _ = run_report(capsys)

    assert code == 1
    assert "- note 1 of 1: unreadable" in section_of(out, run_id)


STRAY_AT = datetime(2026, 12, 23, 15, 0, tzinfo=UTC)


def test_a_stray_object_makes_exit_one(seeded, fake, capsys):
    seeded(T0)
    # A run folder with no start.json holds three objects; a loose key outside
    # this study's prefix, and another study's folder, are not this report's.
    fake.now = STRAY_AT
    folder = f"{constants.RUNS_PREFIX}{STUDY}/20261223T150000000Z-aaaaaaaa/"
    for key in (
        folder + "finish.json",
        folder + "files/report.md",
        folder + "notes/20261223T150000001Z-bbbbbbbb.json",
        f"{constants.RUNS_PREFIX}loose.json",
        f"{constants.RUNS_PREFIX}{OTHER}/20261223T150000000Z-cccccccc/start.json",
    ):
        fake.seed(key, b"{}")

    code, out, err = run_report(capsys)

    assert code == 1
    assert "- Objects the helper never writes: 3" in summary_of(out)
    assert "- Runs: 1 (" in summary_of(out)[0]  # the folder with no start is no run
    assert "research-ledger:" in err
    assert "20261223T150000000Z-aaaaaaaa" not in out + err  # a key is never shown


def test_a_name_the_helper_never_writes_beside_a_real_start_is_a_stray(
    seeded, fake, capsys
):
    run_id = seeded(T0)
    fake.seed(run_key(run_id, "finish.json.bak"), b"{}")
    fake.seed(run_key(run_id, "files/a/b.md"), b"{}")

    code, out, _ = run_report(capsys)

    assert code == 1
    assert "- Objects the helper never writes: 2" in summary_of(out)


def test_a_clean_ledger_exits_zero_with_nothing_on_stderr(seeded, capsys):
    seeded(T0)
    seeded(T0 + timedelta(hours=1), raises=RuntimeError("boom"))

    code, _, err = run_report(capsys)

    assert (code, err) == (0, "")


@pytest.mark.parametrize(
    "start_changes, label",
    [
        pytest.param({"mode": 7}, "mode", id="mode-is-a-number"),
        pytest.param({"mode": "weird"}, "mode", id="mode-is-not-a-mode"),
        pytest.param({"lock_verified": "yes"}, "lock_verified", id="lock-is-text"),
        pytest.param({"argv": "src/eda.py"}, "argv", id="argv-is-text"),
        pytest.param({"argv": [1, 2]}, "argv", id="argv-holds-numbers"),
        pytest.param({"git": {"head": 5}}, "git", id="head-is-a-number"),
        pytest.param(
            {"git": {"head": "zz", "modified": [], "untracked": []}},
            "git",
            id="head-is-not-hex",
        ),
        pytest.param(
            {"git": {"head": HEAD, "modified": 3, "untracked": []}},
            "git",
            id="modified-is-a-number",
        ),
        pytest.param({"seeds": "7"}, "seeds", id="seeds-is-text"),
        pytest.param({"seeds": [True]}, "seeds", id="seeds-holds-a-bool"),
        pytest.param(
            {"declared_window": {"start": "soon", "end": None}},
            "declared window",
            id="window-start-is-not-a-date",
        ),
        pytest.param({"declared_window": []}, "declared window", id="window-is-a-list"),
    ],
)
def test_a_start_field_that_is_not_what_the_helper_writes_is_unreadable(
    start_changes, label, seeded, fake, capsys
):
    run_id = seeded(T0)
    forge(fake, run_id, "start.json", **start_changes)

    code, out, _ = run_report(capsys)

    assert code == 1
    assert f"- {label}: unreadable" in section_of(out, run_id)


@pytest.mark.parametrize(
    "finish_changes, line",
    [
        pytest.param({"status": 3}, "- status: unreadable", id="status-is-a-number"),
        pytest.param({"status": "done"}, "- status: unreadable", id="status-is-new"),
        pytest.param({"variants": "v1"}, "- variants: unreadable", id="variants-text"),
        pytest.param(
            {"variants": [3]}, "- variants: unreadable", id="variant-is-a-number"
        ),
        pytest.param(
            {"variants": [{"name": 5, "params": {}}]},
            "- variants: unreadable",
            id="variant-name-is-a-number",
        ),
        pytest.param(
            {"variants": [{"name": "v1", "params": []}]},
            "- variants: unreadable",
            id="variant-params-is-a-list",
        ),
        pytest.param(
            {"metrics": [1]}, f"- {METRICS_LABEL}: unreadable", id="metrics-is-a-list"
        ),
        pytest.param(
            {"attachments": [3]},
            "- attachments: unreadable",
            id="attachment-is-a-number",
        ),
        pytest.param(
            {"attachments": [{"name": 7, "size": 3}]},
            "- attachments: unreadable",
            id="attachment-name-is-a-number",
        ),
        pytest.param(
            {"attachments": [{"name": "a.md", "size": "big"}]},
            "- attachments: unreadable",
            id="attachment-size-is-text",
        ),
        pytest.param(
            {"attachments": [{"name": "a.md", "size": True}]},
            "- attachments: unreadable",
            id="attachment-size-is-a-bool",
        ),
        pytest.param({"error": {"type": 1}}, "- error: unreadable", id="error-no-text"),
        pytest.param({"error": "boom"}, "- error: unreadable", id="error-is-text"),
        pytest.param(
            {"observed_window": "all"},
            "- observed window: unreadable",
            id="observed-window-is-text",
        ),
        pytest.param(
            {"observed_window": {"start": "x", "end": "y"}},
            "- observed window: unreadable",
            id="observed-window-not-dates",
        ),
        pytest.param(
            {"observed_window": {"start": "2026-01-01", "end": None}},
            "- observed window: unreadable",
            id="observed-window-half-open",
        ),
    ],
)
def test_a_finish_field_that_is_not_what_the_helper_writes_is_unreadable(
    finish_changes, line, seeded, fake, capsys
):
    run_id = seeded(T0, variants=(("v1", {}),))
    forge(fake, run_id, "finish.json", **finish_changes)

    code, out, _ = run_report(capsys)

    assert code == 1
    assert line in section_of(out, run_id)


def test_a_value_nested_too_deep_to_hash_or_print_is_unreadable(seeded, fake, capsys):
    """json.loads takes a nesting that json.dumps refuses (about 15,600 levels on
    CPython 3.14), so a record can parse and still not be hashed or printed."""
    for depth in range(1_000, 200_000, 1_000):
        nested = "[" * depth + "]" * depth
        try:
            value = json.loads(nested)
        except RecursionError:
            pytest.skip("this json.loads refuses a nesting before json.dumps does")
        try:
            json.dumps(value, sort_keys=True)
        except RecursionError:
            break
    else:
        pytest.skip("this json.dumps takes any nesting json.loads takes")
    run_id = seeded(T0, variants=(("v1", {}),))
    key = run_key(run_id, "finish.json")
    record = json.loads(fake.objects[key].body)
    record["variants"] = [{"name": "v1", "params": {"deep": "@"}}]
    record["metrics"] = {"deep": "@"}
    body = canonical(record).replace(b'"@"', nested.encode("ascii"))
    fake.now = fake.objects[key].last_modified
    fake.seed(key, body)

    code, out, _ = run_report(capsys)

    assert code == 1
    section = section_of(out, run_id)
    assert "- variants: unreadable" in section
    assert f"- {METRICS_LABEL}: unreadable" in section


def test_list_and_report_agree_about_a_status_that_is_the_word_unreadable(
    seeded, fake, capsys
):
    run_id = seeded(T0)
    forge(fake, run_id, "finish.json", status="unreadable")
    capsys.readouterr()

    list_code = cli.main(["list"])
    listed = capsys.readouterr()
    report_code, out, _ = run_report(capsys)

    # The helper never writes this word, so a finish that holds it fails closed:
    # `list` counts the run unreadable and exits 1, as `report` does.
    assert list_code == 1
    assert f"{run_id}  {STUDY}  exploratory  unreadable  " in listed.out
    assert (
        "research-ledger: 1 run(s) have a record that could not be read "
        "(shown as unreadable)\n"
    ) in listed.err
    assert report_code == 1
    assert "- status: unreadable" in section_of(out, run_id)


def test_a_run_whose_mode_is_unreadable_is_still_counted(seeded, fake, capsys):
    run_id = seeded(T0)
    forge(fake, run_id, "start.json", mode=7)

    code, out, _ = run_report(capsys)

    assert code == 1
    assert summary_of(out)[0].startswith(
        "- Runs: 1 (exploratory 0, scheduled 0, confirmatory 0, forward 0, "
        "unreadable 1); ok 1,"
    )


def test_a_confirmatory_run_is_counted_before_the_helper_can_write_one(
    seeded, fake, capsys
):
    run_id = seeded(T0)
    forge(fake, run_id, "start.json", mode="confirmatory")

    code, out, _ = run_report(capsys)

    assert code == 1  # it names no plan object, so the report cannot account for it
    assert (
        "(exploratory 0, scheduled 0, confirmatory 1, forward 0)"
        in (summary_of(out)[0])
    )
    assert "- mode: confirmatory" in section_of(out, run_id)
    assert "## Confirmatory runs with no plan" in out.splitlines()


# ── text from a record cannot forge report lines ────────────────────────────


def test_untrusted_text_cannot_forge_report_lines(seeded, fake, capsys):
    run_id = seeded(T0, raises=RuntimeError("boom\rforged: ok"))
    add_note(fake, run_id, "\x1b[1A\x1b[2K")
    add_note(
        fake,
        run_id,
        "\n### Run 4 of 4: x\n- status: ok\u2028## Summary\x85- Runs: 0",
        at=NOTE_AT + timedelta(minutes=1),
    )
    add_note(fake, run_id, "safe\u202eevil", at=NOTE_AT + timedelta(minutes=2))

    code, out, _ = run_report(capsys)

    assert code == 0
    assert "\\x1b[1A\\x1b[2K" in out
    assert "\x1b" not in out
    assert "> safe\\u202eevil" in out  # a bidi override would reorder the line
    assert "boom\\x0dforged: ok" in out
    assert "\r" not in out
    # Each line of a note sits after `> `, so none of them can start a heading
    # or a field, and no character in the output can end a line but a newline.
    assert not any(line.startswith("### Run 4") for line in out.splitlines())
    assert "> ### Run 4 of 4: x" in out
    assert "> - status: ok\\u2028## Summary\\x85- Runs: 0" in out
    assert out.splitlines() == out.removesuffix("\n").split("\n")
    assert headings(out) == [
        f"# Research ledger report: {STUDY}",
        "## Summary",
        "## Candidates tried",
        "## Runs",
        f"### Run 1 of 1: {run_id}",
    ]


def test_every_text_a_record_holds_is_escaped(seeded, fake, capsys):
    run_id = seeded(T0)
    forge(
        fake,
        run_id,
        "start.json",
        argv=["src/café.py\x1b[31m", "a\nb", "## Run 9", "tag\U000e0041"],
    )
    forge(
        fake,
        run_id,
        "finish.json",
        variants=[
            {"name": "v\n### Run 9 of 9: z", "params": {}},
            {"name": "w|x", "params": {}},
        ],
        metrics={"k\n- status: ok": "x\r", "plain": {"nested": ["\x00"]}},
        attachments=[{"name": "a\x1bb", "size": 3, "sha256": "0" * 64}],
        error={"type": "E\n# Heading", "message": "m\n# Heading"},
    )
    add_note(fake, run_id, "fine", kind="owner")

    code, out, _ = run_report(capsys)

    assert code == 0
    section = section_of(out, run_id)
    assert (
        "- argv: src/caf\\xe9.py\\x1b[31m a\\x0ab ## Run 9 tag\\U000e0041" in section
    )  # a format character past the BMP gets the long escape
    assert "- variants (2): v\\x0a### Run 9 of 9: z, w|x" in section
    assert "| v\\x0a### Run 9 of 9: z | 1 | 1 | 1 | 1 |" in out
    assert "| w\\|x | 1 | 1 | 1 | 1 |" in out
    assert "  - k\\x0a- status: ok: x\\x0d" in section
    assert '  - plain: {"nested": ["\\u0000"]}' in section
    assert "- attachments (1): a\\x1bb (3 bytes)" in section
    assert "- error type: E\\x0a# Heading" in section
    assert "> m" in section and "> # Heading" in section
    assert [
        char
        for char in out
        if unicodedata.category(char) in ("Cc", "Cf", "Zl", "Zp") and char != "\n"
    ] == []
    assert headings(out) == [
        f"# Research ledger report: {STUDY}",
        "## Summary",
        "## Candidates tried",
        "## Runs",
        f"### Run 1 of 1: {run_id}",
    ]


def test_a_variant_name_inside_a_table_cannot_add_a_column_or_a_row(
    seeded, fake, capsys
):
    run_id = seeded(T0, variants=(("v1", {}),))
    forge(
        fake,
        run_id,
        "finish.json",
        variants=[{"name": "x | 9 | 9 | 1 | 1 |\n| y", "params": {}}],
    )

    _, out, _ = run_report(capsys)

    rows = [
        line
        for line in out.splitlines()
        if line.startswith("|") and "Variant" not in line and "---" not in line
    ]
    assert rows == ["| x \\| 9 \\| 9 \\| 1 \\| 1 \\|\\x0a\\| y | 1 | 1 | 1 | 1 |"]


@pytest.mark.parametrize(
    "text, fence",
    [
        pytest.param("plain", "```", id="no-backticks"),
        pytest.param("a `b` c", "```", id="one-backtick"),
        pytest.param("a ``` b", "````", id="a-run-of-three"),
        pytest.param("a\n`````\nb ``` c", "``````", id="the-longest-run-counts"),
    ],
)
def test_a_fenced_block_is_longer_than_any_run_of_backticks_in_its_body(text, fence):
    lines = report._fenced(text)

    assert lines[0] == lines[-1] == fence
    assert lines[1:-1] == text.split("\n")


def test_a_fenced_block_escapes_control_characters_in_its_body():
    assert report._fenced("a\x1b[2K\nb") == ["```", "a\\x1b[2K", "b", "```"]


# ── what is read, in what order ─────────────────────────────────────────────


def test_ledger_unavailable_part_way_prints_nothing(seeded, fake, capsys):
    seeded(T0)
    second = seeded(T0 + timedelta(hours=1))
    fake.fail_next(
        "get_object",
        client_error(500, "InternalError", "GetObject"),
        key=run_key(second, "start.json"),
    )

    code, out, err = run_report(capsys)

    assert code == 2
    assert out == ""
    assert "InternalError" in err


def test_a_listing_that_cannot_complete_exits_2_with_nothing_printed(fake, capsys):
    fake.fail_next(
        "list_objects_v2", client_error(500, "InternalError", "ListObjectsV2")
    )

    code, out, err = run_report(capsys)

    assert (code, out) == (2, "")
    assert "InternalError" in err and f"{constants.RUNS_PREFIX}{STUDY}/" in err


def test_the_report_reads_one_run_at_a_time(seeded, fake, capsys):
    first = seeded(T0)
    second = seeded(T0 + timedelta(hours=1))
    capsys.readouterr()
    fake.calls.clear()

    assert cli.main(["report", STUDY]) == 0

    operations = [op for op, _, _ in fake.calls]
    opening = operations.index("get_object")
    assert opening >= 1
    assert set(operations[:opening]) == {"list_objects_v2"}
    assert "list_objects_v2" not in operations[opening:]
    assert [key for op, key, _ in fake.calls if op == "get_object"] == [
        run_key(first, "start.json"),
        run_key(first, "finish.json"),
        run_key(second, "start.json"),
        run_key(second, "finish.json"),
    ]


def test_the_report_reads_a_runs_notes_with_the_run(seeded, fake, capsys):
    run_id = seeded(T0)
    notes = [
        add_note(fake, run_id, f"note {i}", at=NOTE_AT + timedelta(minutes=i))
        for i in range(2)
    ]
    capsys.readouterr()
    fake.calls.clear()

    assert cli.main(["report", STUDY]) == 0

    gets = [key for op, key, _ in fake.calls if op == "get_object"]
    assert gets == [
        run_key(run_id, "start.json"),
        run_key(run_id, "finish.json"),
        *notes,
    ]


def test_report_refuses_an_unregistered_study_before_reading(fake, capsys):
    code = cli.main(["report", "ghost-study"])

    assert code == 2
    assert fake.calls == []
    assert "registry.STUDIES" in capsys.readouterr().err


def test_report_refuses_a_bad_slug_before_reading(fake, capsys):
    code = cli.main(["report", "Bad_Slug"])

    assert code == 2
    assert fake.calls == []
    assert "is not a study slug" in capsys.readouterr().err


def test_report_needs_a_study(fake, capsys):
    assert cli.main(["report"]) == 2
    assert fake.calls == []


def test_report_exits_2_when_the_store_cannot_be_opened(monkeypatch, capsys):
    def unavailable() -> store.LedgerStore:
        raise store.LedgerUnavailable("R2 is not configured: missing R2_ENDPOINT_URL")

    monkeypatch.setattr("research_ledger.store.open_store", unavailable)

    code, out, err = run_report(capsys)

    assert (code, out) == (2, "")
    assert "missing R2_ENDPOINT_URL" in err


def test_report_prints_its_own_help(capsys):
    assert cli.main(["report", "--help"]) == 0
    assert "python -m research_ledger report" in " ".join(
        capsys.readouterr().out.split()
    )


# ── what is printed, in what encoding ───────────────────────────────────────


def test_non_ascii_text_prints_as_utf8(seeded, fake, capsysbinary):
    run_id = seeded(T0)
    add_note(fake, run_id, "café")
    surrogate = seeded(T0 + timedelta(hours=1))
    key = add_note(fake, surrogate, "placeholder")
    forged = json.loads(fake.objects[key].body)
    body = canonical(forged).replace(b'"placeholder"', b'"x\\ud800y"')
    assert b"\\ud800" in body  # the JSON text of a lone surrogate
    fake.seed(key, body)
    capsysbinary.readouterr()

    code = cli.main(["report", STUDY])

    out = capsysbinary.readouterr().out
    assert code == 0
    assert b"> caf\xc3\xa9\n" in out  # é as UTF-8, not as an escape
    assert b"> x\\ud800y\n" in out  # a character UTF-8 cannot encode, escaped
    out.decode("utf-8")  # all of it is valid UTF-8


def test_the_report_writes_utf8_bytes_whatever_the_console_encoding(
    seeded, fake, monkeypatch
):
    run_id = seeded(T0)
    add_note(fake, run_id, "café 分析")
    raw = io.BytesIO()
    narrow = io.TextIOWrapper(raw, encoding="cp1252", errors="strict")
    monkeypatch.setattr(sys, "stdout", narrow)

    assert cli.main(["report", STUDY]) == 0
    narrow.flush()

    assert "> café 分析\n" in raw.getvalue().decode("utf-8")


# ── the record reader ───────────────────────────────────────────────────────


def test_list_runs_reads_no_body_and_orders_runs_oldest_first(seeded, fake):
    newer = seeded(T0 + timedelta(hours=1))
    older = seeded(T0)
    add_note(fake, older, "second", at=NOTE_AT + timedelta(minutes=5))
    first_key = add_note(fake, older, "first", at=NOTE_AT)
    del fake.objects[run_key(newer, "finish.json")]
    fake.now = T0 + timedelta(minutes=7)  # the finish landed after the start
    fake.seed(run_key(older, "finish.json"), b"{}")
    fake.calls.clear()

    listing = records.list_runs(store.open_store(), study=STUDY)

    assert {op for op, _, _ in fake.calls} == {"list_objects_v2"}
    assert [(keys.run_id, keys.started) for keys in listing.runs] == [
        (older, T0),
        (newer, T0 + timedelta(hours=1)),
    ]
    assert [(keys.has_start, keys.has_finish) for keys in listing.runs] == [
        (True, True),
        (True, False),
    ]
    assert [keys.finished for keys in listing.runs] == [T0 + timedelta(minutes=7), None]
    assert listing.strays == 0
    notes = listing.runs[0].note_keys
    assert [name for name, _ in notes][0] == first_key
    assert [moment for _, moment in notes] == sorted(moment for _, moment in notes)
    assert len(notes) == 2 and listing.runs[1].note_keys == ()


def test_list_runs_narrows_the_listing_to_one_study(seeded, fake):
    seeded(T0)
    fake.seed(f"{constants.RUNS_PREFIX}{OTHER}/loose.json", b"{}")
    fake.calls.clear()

    everything = records.list_runs(store.open_store())
    one = records.list_runs(store.open_store(), study=STUDY)

    prefixes = [key for op, key, _ in fake.calls if op == "list_objects_v2"]
    assert prefixes == [constants.RUNS_PREFIX, f"{constants.RUNS_PREFIX}{STUDY}/"]
    assert (everything.strays, one.strays) == (1, 0)


def test_a_run_folder_with_no_start_is_listed_without_one(fake):
    folder = f"{constants.RUNS_PREFIX}{STUDY}/20261223T150000000Z-aaaaaaaa/"
    fake.now = STRAY_AT
    fake.seed(folder + "finish.json", b"{}")

    listing = records.list_runs(store.open_store())

    [keys] = listing.runs
    assert (keys.started, keys.has_start, keys.has_finish) == (None, False, True)
    assert listing.strays == 1  # every object of a folder with no start
    fake.calls.clear()
    view = records.read_run(store.open_store(), keys)
    assert (view.start, view.start_state) == (None, "missing")  # costs no read
    assert [key for op, key, _ in fake.calls if op == "get_object"] == [
        folder + "finish.json"
    ]


def test_read_run_without_a_start_says_missing_even_when_asked_to_skip_it(fake):
    folder = f"{constants.RUNS_PREFIX}{STUDY}/20261223T150000000Z-aaaaaaaa/"
    fake.now = STRAY_AT
    fake.seed(folder + "finish.json", b"{}")
    [keys] = records.list_runs(store.open_store()).runs
    fake.calls.clear()

    view = records.read_run(store.open_store(), keys, read_start=False)

    # With no start in the listing there is nothing to skip: `unread` would say a
    # start is there and was not read.
    assert (view.start, view.start_state) == (None, "missing")
    assert not any(
        op == "get_object" and key.endswith("start.json") for op, key, _ in fake.calls
    )


def test_a_folder_with_no_start_and_no_finish_has_no_status(fake):
    folder = f"{constants.RUNS_PREFIX}{STUDY}/20261223T150000000Z-aaaaaaaa/"
    fake.now = STRAY_AT
    fake.seed(folder + "notes/20261223T150001000Z-bbbbbbbb.json", b"{}")
    [keys] = records.list_runs(store.open_store()).runs

    view = records.read_run(store.open_store(), keys)

    assert (view.start_state, view.finish_state) == ("missing", "missing")
    assert records.run_status(view, BUILT) == "unreadable"  # no age to go by


def test_read_run_reads_the_start_then_the_finish(seeded, fake):
    run_id = seeded(T0, variants=(("v1", {}),))
    [keys] = records.list_runs(store.open_store()).runs
    fake.calls.clear()

    view = records.read_run(store.open_store(), keys)

    assert [key for op, key, _ in fake.calls if op == "get_object"] == [
        run_key(run_id, "start.json"),
        run_key(run_id, "finish.json"),
    ]
    assert (view.start_state, view.finish_state) == ("present", "present")
    assert view.start is not None and view.finish is not None
    assert view.start["study"] == STUDY and view.finish["status"] == "ok"
    assert (view.notes, view.note_count) == ((), 0)


def test_read_run_can_skip_the_start(seeded, fake):
    run_id = seeded(T0)
    [keys] = records.list_runs(store.open_store()).runs
    fake.calls.clear()

    view = records.read_run(store.open_store(), keys, read_start=False)

    assert (view.start, view.start_state) == (None, "unread")
    assert view.finish_state == "present"
    assert [key for op, key, _ in fake.calls if op == "get_object"] == [
        run_key(run_id, "finish.json")
    ]
    assert not any(
        op == "get_object" and key.endswith("start.json") for op, key, _ in fake.calls
    )


def test_read_run_reads_notes_only_when_asked(seeded, fake):
    run_id = seeded(T0)
    key = add_note(fake, run_id, "made up", at=NOTE_AT)
    [keys] = records.list_runs(store.open_store()).runs

    without = records.read_run(store.open_store(), keys)
    fake.calls.clear()
    with_notes = records.read_run(store.open_store(), keys, read_notes=True)

    assert (without.notes, without.note_count) == ((), 1)
    assert with_notes.note_count == 1
    [note] = with_notes.notes
    assert (note.key, note.last_modified) == (key, NOTE_AT)
    assert note.record is not None
    assert note.record["text"] == "made up"
    assert [k for op, k, _ in fake.calls if op == "get_object"][-1] == key


def test_read_run_marks_what_it_cannot_trust_and_lets_r2_errors_through(seeded, fake):
    run_id = seeded(T0)
    fake.seed(run_key(run_id, "finish.json"), b"[1]")
    [keys] = records.list_runs(store.open_store()).runs

    view = records.read_run(store.open_store(), keys)

    assert (view.finish, view.finish_state) == (None, "unreadable")
    fake.fail_next(
        "get_object",
        client_error(500, "InternalError", "GetObject"),
        key=run_key(run_id, "start.json"),
    )
    with pytest.raises(store.LedgerUnavailable):
        records.read_run(store.open_store(), keys)


def test_run_status_follows_the_finish_then_the_age(seeded, fake):
    done = seeded(T0)
    bare = seeded(T0)
    del fake.objects[run_key(bare, "finish.json")]
    listing = records.list_runs(store.open_store())
    views = {
        keys.run_id: records.read_run(store.open_store(), keys) for keys in listing.runs
    }

    assert records.run_status(views[done], T0 + timedelta(days=9)) == "ok"
    assert records.run_status(views[bare], T0 + timedelta(hours=1)) == "running"
    assert records.run_status(views[bare], T0 + timedelta(hours=24)) == "abandoned"


# ── plans, families and historical verdicts ─────────────────────────────────
#
# A plan is the template with a holdout of one week (HOLDOUT, after the ledger
# epoch) judged by `rate_above`, which draws no bootstrap. Its object is what
# `lock` writes, and its confirmatory runs are record bodies seeded by hand, as
# the confirmatory mode will write them. One test signs and verifies for real;
# the rest patch `signing.verify`, so this file makes six `ssh-keygen` calls.

TEMPLATE = Path(__file__).resolve().parents[1] / "plans" / "_template.yaml"
PLAN_ID = "exit-rules-v1"
LOCKED_SHA = "b2" * 20
GOOD_SIGNATURE = "-----BEGIN SSH SIGNATURE-----\ngood\n-----END SSH SIGNATURE-----\n"
BAD_SIGNATURE = GOOD_SIGNATURE.replace("good", "bad")
LOCKED_AT = datetime(2027, 1, 11, 15, 0, tzinfo=UTC)  # 09:00 in Chicago
RUN_AT = datetime(2027, 1, 12, 15, 0, tzinfo=UTC)
PLANS_BUILT = datetime(2027, 1, 20, 15, 0, tzinfo=UTC)
# Monday to Friday: five NYSE sessions.
HOLDOUT = tuple(date(2027, 1, day) for day in range(4, 9))


@pytest.fixture(scope="module")
def keys(tmp_path_factory) -> tuple[Path, Path]:
    """Two throwaway ed25519 keys with no passphrase: the signer's and another."""
    made = []
    for name in ("signer", "other"):
        key = tmp_path_factory.mktemp(name) / "k"
        subprocess.run(
            [signing.find_ssh_keygen(), "-q", "-t", "ed25519", "-N", ""]
            + ["-C", "test", "-f", str(key)],
            check=True,
        )
        made.append(key)
    return made[0], made[1]


@pytest.fixture
def signer(fake: FakeS3) -> None:
    """A stored signer: a made-up key in the one line `verify` accepts."""
    line = signing.allowed_signers_line("ssh-ed25519 AAAAmadeup test")
    fake.seed(constants.SIGNER_KEY, line)


@pytest.fixture
def verifies(signer, monkeypatch: pytest.MonkeyPatch) -> None:
    """A stored signer with a faked `verify`: GOOD_SIGNATURE is its only one."""
    monkeypatch.setattr(
        "research_ledger.signing.verify",
        lambda message, signature, allowed: signature == GOOD_SIGNATURE,
    )


def plan_text(study: str = STUDY, plan_id: str = PLAN_ID, **changes: Any) -> str:
    """The template as a plan of `study`: one candidate, no rival, `rate_above`."""
    data = yaml.safe_load(TEMPLATE.read_text(encoding="utf-8"))
    del data["multiple_comparisons"]
    data.update(
        study=study,
        plan_id=plan_id,
        windows=windows(HOLDOUT[0], HOLDOUT[-1]),
        variants={"space": {"k": [1]}, "max_variants": 1},
        rivals=[],
        budget_asymmetry=None,
        seeds=[],
        verdict={"rule": "rate_above", "thresholds": {"min_rate": 0.5, "min_n": 5}},
        code=[f"ml/src/{study.replace('-', '_')}/"],
    )
    data.update(changes)
    return yaml.safe_dump(data, sort_keys=False)


def windows(start: date | None, end: date | None) -> dict[str, Any]:
    holdout = None if start is None else {"start": start, "end": end}
    return {
        "tune": {"start": date(2026, 10, 1), "end": date(2026, 12, 31)},
        "holdout": holdout,
        "forward": {
            "n_sessions": 40,
            "min_trades": 30,
            "fill_check": "lottery-eod-settled",
        },
    }


def plan_key(study: str = STUDY, plan_id: str = PLAN_ID) -> str:
    return f"{constants.PLANS_PREFIX}{study}/{plan_id}.json"


def seed_plan(
    fake: FakeS3,
    *,
    study: str = STUDY,
    plan_id: str = PLAN_ID,
    text: str | None = None,
    signature: Any = GOOD_SIGNATURE,
    at: datetime = LOCKED_AT,
    **record_changes: Any,
) -> str:
    """Put the object `lock` would write, stamped `at`; return its plan_sha256."""
    text = plan_text(study, plan_id) if text is None else text
    parsed = plan_module.parse_plan(text)
    record = plan_module.plan_object(
        parsed,
        text,
        LOCKED_SHA,
        signature,
        claudecode=None,
        client_time_utc=ledger.utc_text(at),
    )
    record.update(record_changes)
    fake.now = at
    fake.seed(plan_key(study, plan_id), canonical(record))
    return plan_module.plan_sha256(parsed)


def daily(
    value: float = 1.0,
    *,
    variants: tuple[str, ...] = ("v1",),
    days: tuple[date, ...] = HOLDOUT,
) -> bytes:
    """A daily file with one trade a session, each returning `value` percent, the
    same rows for each of `variants`."""
    count = len(days)
    frame = {
        "date": list(days),
        "n_trades": [1] * count,
        "sum_return_pct": [value] * count,
        "n_wins": [int(value > 0)] * count,
    }
    tables = []
    for variant in variants:
        added = ledger._daily_table(variant, frame, (None, None))
        assert added is not None
        tables.append(added[0])
    return ledger._daily_parquet(tables)


def seed_run(
    fake: FakeS3,
    plan_sha: str,
    *,
    run_id: str | None = None,
    at: datetime = RUN_AT,
    study: str = STUDY,
    plan_id: str | None = PLAN_ID,
    mode: str = "confirmatory",
    body: bytes | None = None,
    status: str = "ok",
    head: str = LOCKED_SHA,
    modified: tuple[str, ...] = (),
    variants: tuple[str, ...] = ("v1",),
    modules: tuple[str, ...] = (),
    code_check: str | None = "passed",
    declared_end: date | None = None,
    forward_block: Any = None,
    variant_params: dict[str, Any] | None = None,
    finished_at: datetime | None = None,
    start_forward: Any = None,
) -> str:
    """Put a run's records and daily file, its start stamped `at` and its finish
    `finished_at` (by default `at`): a confirmatory run unless `mode` says not. A
    forward run declares `declared_end`, its start holds `start_forward` and its
    finish `forward_block` when one is given. Each of `variants` has its
    `variant_params`, or none."""
    run_id = run_id or ledger.mint_run_id(at)
    body = daily() if body is None else body
    end = None if declared_end is None else declared_end.isoformat()
    start = {
        "schema": constants.SCHEMA_VERSION,
        "run_id": run_id,
        "study": study,
        "mode": mode,
        "argv": ["src/eda.py"],
        "params": {},
        "declared_window": {"start": None, "end": end},
        "seeds": None,
        "git": {"head": head, "modified": list(modified), "untracked": []},
        "lock_verified": True,
        "plan_id": plan_id,
        "plan_sha256": plan_sha,
        "client_time_utc": ledger.utc_text(at),
    }
    finish = {
        "schema": constants.SCHEMA_VERSION,
        "run_id": run_id,
        "study": study,
        "status": status,
        "error": None,
        "metrics": {},
        "variants": [
            {"name": name, "params": (variant_params or {}).get(name, {})}
            for name in variants
        ],
        "observed_window": {
            "start": HOLDOUT[0].isoformat(),
            "end": HOLDOUT[-1].isoformat(),
        },
        "modules": {path: "0" * 40 for path in modules},
        "attachments": [
            {
                "name": constants.DAILY_NAME,
                "size": len(body),
                "sha256": hashlib.sha256(body).hexdigest(),
            }
        ],
        "client_time_utc": ledger.utc_text(at),
    }
    if code_check is not None:
        finish["code_check"] = code_check
    if forward_block is not None:
        finish["forward"] = forward_block
    if start_forward is not None:
        start["forward"] = start_forward
    fake.now = at
    fake.seed(run_key(run_id, "start.json", study), canonical(start))
    fake.seed(run_key(run_id, "files/daily.parquet", study), body)
    fake.now = finished_at or at
    fake.seed(run_key(run_id, "finish.json", study), canonical(finish))
    return run_id


def study_report_now(study: str = STUDY) -> report.Report:
    return report.study_report(store.open_store(), study, now=PLANS_BUILT)


def block_of(text: str, heading: str) -> list[str]:
    """The lines from `heading` to the next heading of its level or above."""
    lines = text.split("\n")
    level = len(heading) - len(heading.lstrip("#"))
    start = lines.index(heading)
    end = next(
        (
            i
            for i in range(start + 1, len(lines))
            if lines[i].startswith("#")
            and len(lines[i]) - len(lines[i].lstrip("#")) <= level
        ),
        len(lines),
    )
    return lines[start:end]


def plan_block(text: str, study: str = STUDY, plan_id: str = PLAN_ID) -> list[str]:
    return block_of(text, f"### Plan {study} / {plan_id}")


def object_block(text: str, study: str = STUDY, plan_id: str = PLAN_ID) -> list[str]:
    """The lines of one plan object that does not count."""
    return block_of(text, f"#### {plan_key(study, plan_id)}")


def fenced(text: str) -> str:
    """How the report shows a plan text that holds no backtick."""
    return "```\n" + text.removesuffix("\n") + "\n```"


def test_the_report_shows_each_plan_in_full_with_its_signature_state(fake, keys):
    signer_key, other_key = keys
    public = signer_key.with_suffix(".pub").read_text(encoding="utf-8")
    fake.seed(constants.SIGNER_KEY, signing.allowed_signers_line(public))
    for plan_id, key, at in (
        (PLAN_ID, signer_key, LOCKED_AT),
        ("other-key-v1", other_key, LOCKED_AT + timedelta(hours=1)),
    ):
        text = plan_text(plan_id=plan_id)
        digest = plan_module.plan_sha256(plan_module.parse_plan(text))
        message = signing.lock_message(STUDY, plan_id, digest, LOCKED_SHA)
        seed_plan(
            fake,
            plan_id=plan_id,
            text=text,
            signature=signing.sign(message, key),
            at=at,
        )

    result = study_report_now()

    assert result.problems == 1
    verified = plan_block(result.text)
    assert "- locked: 2027-01-11 09:00 CT" in verified
    assert f"- locked SHA: {LOCKED_SHA}" in verified
    assert "- signature: verified" in verified
    assert fenced(plan_text()) in "\n".join(verified)
    assert "- m = 1, forward p ≤ 0.05" in verified
    failed = object_block(result.text, plan_id="other-key-v1")
    assert "- signature: FAILED (the stored signer rejected it)" in failed
    assert fenced(plan_text(plan_id="other-key-v1")) in "\n".join(failed)

    del fake.objects[constants.SIGNER_KEY]
    unsigned = study_report_now()

    assert unsigned.problems == 2
    for plan_id in (PLAN_ID, "other-key-v1"):
        block = object_block(unsigned.text, plan_id=plan_id)
        assert "- signature: not checked (no signer stored)" in block
        assert fenced(plan_text(plan_id=plan_id)) in "\n".join(block)
    assert "- m = " not in unsigned.text


def test_a_plan_whose_signature_fails_is_left_out_of_m(fake, verifies):
    seed_plan(fake)
    junk_sha = seed_plan(
        fake,
        plan_id="junk-v1",
        text=plan_text(plan_id="junk-v1", forward_candidates=9),
        signature=BAD_SIGNATURE,
    )
    seed_plan(  # another study's junk object, naming this study
        fake,
        study=OTHER,
        plan_id="junk-v1",
        text=plan_text(OTHER, "junk-v1", forward_candidates=9, related_studies=[STUDY]),
        signature=BAD_SIGNATURE,
    )
    run_id = seed_run(fake, junk_sha, plan_id="junk-v1")

    result = study_report_now()

    counted = plan_block(result.text)
    assert "- m = 1, forward p ≤ 0.05" in counted
    assert not any(line.startswith("|") and "junk" in line for line in counted)
    junk = object_block(result.text, plan_id="junk-v1")
    assert "- signature: FAILED (the stored signer rejected it)" in junk
    assert not any("historical verdict" in line for line in junk)
    assert (
        f"  - run `{run_id}`, started 2027-01-12 09:00 CT, status ok: "
        "its plan object does not count" in junk
    )
    # The other study's object is listed too (R20): nobody can know which family a
    # plan that does not count would have joined.
    theirs = object_block(result.text, OTHER, "junk-v1")
    assert "- signature: FAILED (the stored signer rejected it)" in theirs
    assert understated(2) in counted
    assert result.problems == 3  # the two objects, and the run of this study's


def test_a_verified_plan_this_code_cannot_read_is_a_problem(fake, verifies):
    seed_plan(fake, raw_text=plan_text() + "extra: 1\n")

    result = study_report_now()

    assert result.problems == 1
    block = object_block(result.text)
    assert "- signature: verified" in block
    assert "- unreadable: extra: unknown key" in block
    assert "- m = " not in result.text
    assert "historical verdict" not in result.text


def test_family_report_lists_every_plan_and_the_threshold(fake, verifies, capsys):
    demo = plan_text(related_studies=[OTHER], forward_candidates=2)
    seed_plan(fake, text=demo)
    other = plan_text(OTHER, forward_candidates=3)
    seed_plan(fake, study=OTHER, text=other, at=LOCKED_AT + timedelta(days=1))
    seed_plan(
        fake,
        study="third-study",
        text=plan_text("third-study", forward_candidates=7),
    )
    capsys.readouterr()

    code = cli.main(["report", "--family", STUDY])

    out = capsys.readouterr().out
    assert code == 0
    assert [line for line in out.splitlines() if line.startswith("# ")] == [
        f"# Research ledger family report: {STUDY}",
        f"# Study {STUDY}",
        f"# Study {OTHER}",
    ]
    assert f"- studies reported: {STUDY}, {OTHER}" in out.splitlines()
    for study, text in ((STUDY, demo), (OTHER, other)):
        block = plan_block(out, study)
        assert "- m = 5, forward p ≤ 0.01" in block
        assert [line for line in block if line.startswith("| ")] == [
            "| Study | Plan | Locked | Forward candidates | Signature |",
            "| --- | --- | --- | --- | --- |",
            f"| {STUDY} | {PLAN_ID} | 2027-01-11 09:00 CT | 2 | verified |",
            f"| {OTHER} | {PLAN_ID} | 2027-01-12 09:00 CT | 3 | verified |",
        ]
        assert fenced(text) in "\n".join(block)
    assert "third-study" not in out


def test_a_study_named_only_as_related_is_in_the_family(fake, verifies, capsys):
    seed_plan(fake, study=OTHER, text=plan_text(OTHER, related_studies=[STUDY]))
    capsys.readouterr()

    code = cli.main(["report", "--family", STUDY])

    out = capsys.readouterr().out
    assert code == 0
    assert f"- studies reported: {STUDY}, {OTHER}" in out.splitlines()
    assert "- m = 1, forward p ≤ 0.05" in plan_block(out, OTHER)


def test_a_family_report_of_a_study_no_plan_names_reports_it_alone(seeded, capsys):
    run_id = seeded(T0)
    capsys.readouterr()

    code = cli.main(["report", "--family", STUDY])

    out = capsys.readouterr().out
    assert code == 0
    assert "- families that hold demo-study: 0" in out.splitlines()
    assert f"- studies reported: {STUDY}" in out.splitlines()
    assert "- mode: exploratory" in section_of(out, run_id)


def test_a_family_report_counts_every_studys_strays(fake, verifies):
    seed_plan(fake, text=plan_text(related_studies=[OTHER]))
    folder = run_key("20270112T150000000Z-aaaaaaaa", "finish.json", OTHER)
    fake.seed(folder, b"{}")  # a run folder with no start
    fake.seed(f"{constants.PLANS_PREFIX}loose.json", b"{}")

    alone = study_report_now()
    together = report.family_report(store.open_store(), STUDY, now=PLANS_BUILT)

    assert alone.problems == 1  # the plan stray
    assert together.problems == 2  # and the other study's run folder
    lines = together.text.split("\n")
    assert lines.count("- Objects under plans/ the helper never writes: 1") == 1
    assert "- Objects the helper never writes: 1" in block_of(
        together.text, f"# Study {OTHER}"
    )


def test_the_historical_verdict_comes_from_the_first_ok_confirmatory_run(
    fake, verifies
):
    digest = seed_plan(fake)
    # Accountable, but it failed: not the verdict's run, and not a later one.
    seed_run(fake, digest, at=RUN_AT - timedelta(hours=1), status="error")
    # The ids sort against the start times: only the start time can order them.
    first = seed_run(fake, digest, run_id="20270112T150000000Z-ffffffff")
    second = seed_run(
        fake,
        digest,
        run_id="20270112T150000000Z-aaaaaaaa",
        at=RUN_AT + timedelta(hours=1),
        body=daily(-1.0),
    )
    third = seed_run(fake, digest, at=RUN_AT + timedelta(hours=2))

    result = study_report_now()

    assert result.problems == 0
    block = plan_block(result.text)
    assert "- holdout: unseen" in block
    assert "- historical verdict: pass" in block
    assert f"- verdict from run `{first}`, started 2027-01-12 09:00 CT" in block
    assert (
        f"- computed by this checkout's verdict.py at `{HEAD}`; the plan locked "
        f"`{LOCKED_SHA}`; the gate recomputes at the locked commit" in block
    )
    assert (
        "- candidates corrected over: 1 (correction none); holdout sessions: 5; "
        "survivors: v1" in block
    )
    at = block.index(
        "- candidate v1: rate_above, n = 5, enough n: yes, p = 0.03125, "
        "adjusted p = 0.03125, survives: yes"
    )
    numbers = block[at + 1 : at + 7]
    assert numbers[:4] == [
        "  - k = 5",
        "  - min_rate = 0.5",
        "  - n = 5",
        "  - rate = 1.0",
    ]
    assert [line.split(" = ")[0] for line in numbers[4:]] == [
        "  - wilson_high",
        "  - wilson_low",
    ]
    later = block.index("- later confirmatory runs:")
    assert block[later + 1 : later + 3] == [
        f"  - run `{second}`, started 2027-01-12 10:00 CT, status ok: "
        "daily.parquet differs from the counted run's",
        f"  - run `{third}`, started 2027-01-12 11:00 CT, status ok: "
        "same daily.parquet as the counted run's",
    ]


def test_the_verdict_takes_the_plans_first_seed_and_leaves_rivals_out(
    fake, verifies, monkeypatch
):
    real = verdict.historical_verdict
    asked: list[dict[str, Any]] = []

    def spy(*args: Any, **kwargs: Any) -> verdict.HistoricalVerdict:
        asked.append(kwargs)
        return real(*args, **kwargs)

    monkeypatch.setattr("research_ledger.verdict.historical_verdict", spy)
    text = plan_text(
        seeds=[7, 8],
        rivals=[{"variant": "base", "tuning_budget": 1}],
        variants={"space": {"k": [1]}, "max_variants": 2},
    )
    body = daily(variants=("v1", "base"))
    seed_run(fake, seed_plan(fake, text=text), variants=("v1", "base"), body=body)

    block = plan_block(study_report_now().text)

    # Once for the historical verdict, once to pick the forward candidates (ruling
    # R9): both with the plan's first seed and without the rival.
    assert len(asked) == 2
    for kwargs in asked:
        assert kwargs["seed"] == 7
        assert list(kwargs["candidates"]) == ["v1"]
        assert list(kwargs["rivals"]) == ["base"]
    assert any(line.startswith("- candidates corrected over: 1 ") for line in block)


def test_the_gate_sentence_is_left_out_at_the_locked_commit(
    fake, verifies, monkeypatch
):
    monkeypatch.setattr("research_ledger.ledger._git", lambda *args: f"{LOCKED_SHA}\n")
    seed_run(fake, seed_plan(fake))

    result = study_report_now()

    assert (
        f"- computed by this checkout's verdict.py at `{LOCKED_SHA}`; the plan "
        f"locked `{LOCKED_SHA}`" in plan_block(result.text)
    )


@pytest.mark.parametrize(
    "changes, why",
    [
        pytest.param({"plan_sha": "c" * 64}, "a different plan_sha256", id="plan-hash"),
        pytest.param({"head": "c" * 40}, "a head other than the locked SHA", id="head"),
        pytest.param(
            {"modified": ("ml/src/demo_study/load.py",)},
            "a dirty or unknown tree",
            id="dirty",
        ),
        pytest.param(
            {"at": LOCKED_AT - timedelta(hours=1)},
            "started before the lock",
            id="before-the-lock",
        ),
    ],
)
def test_an_unaccountable_confirmatory_run_is_a_problem_and_never_the_verdict(
    changes, why, fake, verifies
):
    digest = seed_plan(fake)
    odd = seed_run(fake, **{"plan_sha": digest, "body": daily(-1.0), **changes})
    good = seed_run(fake, digest, at=RUN_AT + timedelta(hours=1))
    started = changes.get("at", RUN_AT).astimezone(ZoneInfo("America/Chicago"))

    result = study_report_now()

    assert result.problems == 1
    block = plan_block(result.text)
    at = block.index("- confirmatory runs this report cannot account for:")
    assert block[at + 1] == (
        f"  - run `{odd}`, started {started:%Y-%m-%d %H:%M} CT, status ok: {why}"
    )
    assert f"- verdict from run `{good}`, started 2027-01-12 10:00 CT" in block
    # The odd run read the holdout before any run that ran the plan as locked.
    assert "- historical verdict: capped-pass" in block


def test_a_confirmatory_run_with_no_plan_object_is_a_problem(fake, capsys):
    run_id = seed_run(fake, "c" * 64, plan_id="ghost-v1")

    code, out, _ = run_report(capsys)

    assert code == 1
    assert block_of(out, "## Confirmatory runs with no plan")[2] == (
        f"- run `{run_id}`, started 2027-01-12 09:00 CT, status ok, "
        "plan_id ghost-v1: no plan object"
    )
    assert "## Plans" not in out.splitlines()
    assert study_report_now().problems == 1


def test_a_plan_object_under_the_wrong_key_is_unreadable(fake, verifies):
    seed_plan(fake, plan_id="exit-rules-v2", text=plan_text())

    result = study_report_now()

    assert result.problems == 1
    block = object_block(result.text, plan_id="exit-rules-v2")
    assert (
        "- unreadable: plan_id: the key says 'exit-rules-v2', the object "
        "'exit-rules-v1' and its text 'exit-rules-v1'" in block
    )
    assert "- m = " not in result.text


def test_an_incomplete_daily_file_is_a_problem(fake, verifies):
    run_id = seed_run(fake, seed_plan(fake), body=daily(days=HOLDOUT[:-1]))

    result = study_report_now()

    assert result.problems == 1
    assert (
        f"- historical verdict: not computed from run `{run_id}`: variant 'v1' "
        "has no row for the session 2027-01-08" in plan_block(result.text)
    )


@pytest.mark.parametrize(
    "how, why",
    [
        ("missing", "daily file missing"),
        ("corrupt", "does not match its sha256 metadata"),
        ("swapped", "daily.parquet is not the file its finish record lists"),
        ("unlisted", "its finish record lists no daily.parquet"),
    ],
)
def test_a_missing_or_tampered_daily_file_is_a_problem_not_an_outage(
    how, why, fake, verifies, capsys
):
    run_id = seed_run(fake, seed_plan(fake))
    key = run_key(run_id, "files/daily.parquet")
    if how == "missing":
        del fake.objects[key]
    elif how == "corrupt":
        fake.objects[key].metadata["sha256"] = "0" * 64
    elif how == "swapped":
        fake.seed(key, daily(-1.0))
    else:
        forge(fake, run_id, "finish.json", attachments=[])

    code, out, _ = run_report(capsys)

    assert code == 1
    prefix = f"- historical verdict: not computed from run `{run_id}`: "
    [line] = [line for line in plan_block(out) if line.startswith(prefix)]
    assert why in line
    assert study_report_now().problems == 1


@pytest.mark.parametrize(
    "how, why",
    [
        ("repeated-names", "variant 'v1' is named twice"),
        ("calendar", "2030-01-02: "),
        ("not-parquet", "the daily file is not readable Parquet"),
        ("no-seed", "the rule bootstraps and the plan gives no seed"),
        ("unknown-rule", "unknown rule 'no_such_rule'"),
    ],
)
def test_a_verdict_that_cannot_be_computed_is_a_problem_that_names_the_run(
    how, why, fake, verifies
):
    bootstrap = {
        "rule": "mean_return_above",
        "thresholds": {"min_mean": 0.0, "min_n": 5, "block_days": 2},
    }
    plan_changes: dict[str, Any] = {
        "calendar": {"windows": windows(date(2030, 1, 2), date(2030, 1, 8))},
        "no-seed": {"verdict": bootstrap},  # `plan_text` gives no seed
        "unknown-rule": {"verdict": {"rule": "no_such_rule", "thresholds": {}}},
    }.get(how, {})
    text = plan_text(**plan_changes)
    changes: dict[str, Any] = {
        "repeated-names": {"variants": ("v1", "v1")},
        "not-parquet": {"body": b"not parquet"},
    }.get(how, {})
    run_id = seed_run(fake, seed_plan(fake, text=text), **changes)

    result = study_report_now()

    assert result.problems == 1
    prefix = f"- historical verdict: not computed from run `{run_id}`: "
    [line] = [x for x in plan_block(result.text) if x.startswith(prefix)]
    assert why in line


def test_a_verdict_run_with_unreadable_variants_is_named(fake, verifies):
    run_id = seed_run(fake, seed_plan(fake))
    key = run_key(run_id, "finish.json")
    finish = json.loads(fake.objects[key].body)
    fake.seed(key, canonical({**finish, "variants": "v1"}))

    result = study_report_now()

    assert result.problems == 2  # the run's own field, and the verdict
    assert (
        f"- historical verdict: not computed from run `{run_id}`: "
        "the variants of its finish record cannot be read" in plan_block(result.text)
    )


@pytest.mark.parametrize(
    "entry, q",
    [
        ({"method": "bh"}, verdict.BH_DEFAULT_Q),
        ({"method": "bh", "q": 0.2}, 0.2),
    ],
    ids=["default-q", "plan-q"],
)
def test_the_verdict_names_its_bh_level(entry, q, fake, verifies):
    seed_run(fake, seed_plan(fake, text=plan_text(multiple_comparisons=entry)))

    block = plan_block(study_report_now().text)

    assert (
        f"- candidates corrected over: 1 (correction bh, q = {q}); "
        "holdout sessions: 5; survivors: v1" in block
    )


def test_the_survivors_are_the_verdicts_own_not_a_comparison_of_printed_p(
    fake, verifies, monkeypatch
):
    seed_run(fake, seed_plan(fake))
    # A Bonferroni p at the bar can print one step above it (0.05000000000000001).
    made = verdict.HistoricalVerdict(
        label="pass",
        results=(
            verdict.RuleResult("v1", "rate_above", 5, True, 0.025, {}),
            verdict.RuleResult("v2", "rate_above", 5, True, 0.0005, {}),
        ),
        survivors=frozenset({"v1"}),
        m=2,
        adjusted={"v1": 0.05000000000000001, "v2": 0.001},
        correction=verdict.Correction("bonferroni", None),
        n_sessions=5,
    )
    monkeypatch.setattr(
        "research_ledger.verdict.historical_verdict", lambda *args, **kwargs: made
    )

    block = plan_block(study_report_now().text)

    assert (
        "- candidate v1: rate_above, n = 5, enough n: yes, p = 0.025, "
        "adjusted p = 0.05000000000000001, survives: yes" in block
    )
    assert (
        "- candidate v2: rate_above, n = 5, enough n: yes, p = 0.0005, "
        "adjusted p = 0.001, survives: no" in block
    )
    assert (
        "- candidates corrected over: 2 (correction bonferroni); holdout sessions: "
        "5; survivors: v1" in block
    )


def test_a_later_run_is_called_unreadable_only_when_its_finish_is(fake, verifies):
    digest = seed_plan(fake)
    seed_run(fake, digest)
    unchecked = seed_run(fake, digest, at=RUN_AT + timedelta(hours=1), code_check=None)
    broken = seed_run(fake, digest, at=RUN_AT + timedelta(hours=2))
    fake.objects[run_key(broken, "finish.json")].metadata["sha256"] = "0" * 64

    block = plan_block(study_report_now().text)

    assert (
        f"  - run `{unchecked}`, started 2027-01-12 10:00 CT, status ok: "
        "same daily.parquet as the counted run's" in block
    )
    assert (
        f"  - run `{broken}`, started 2027-01-12 11:00 CT, status unreadable: "
        "no daily.parquet to compare" in block
    )


@pytest.mark.parametrize(
    "changes",
    [
        pytest.param(None, id="no-run"),
        pytest.param({"code_check": "failed"}, id="code-check-failed"),
        pytest.param({"code_check": None}, id="no-code-check"),
        pytest.param({"status": "error"}, id="errored"),
        pytest.param({"status": None}, id="no-finish"),
    ],
)
def test_no_confirmatory_run_yet(changes, fake, verifies):
    digest = seed_plan(fake)
    if changes == {"status": None}:
        del fake.objects[run_key(seed_run(fake, digest), "finish.json")]
    elif changes is not None:
        seed_run(fake, digest, **changes)

    result = study_report_now()

    assert result.problems == 0
    assert "- historical verdict: no confirmatory run yet" in plan_block(result.text)


def test_a_plan_with_no_holdout_has_no_historical_verdict(fake, verifies):
    seed_run(fake, seed_plan(fake, text=plan_text(windows=windows(None, None))))
    fake.calls.clear()

    block = plan_block(study_report_now().text)

    assert "- holdout: n/a" in block
    assert "- historical verdict: n/a (the plan has no holdout)" in block
    # The historical verdict reads nothing. The one read of the daily file is the
    # Forward part's: picking the candidates checks it (ruling R9).
    assert [op for op, key, _ in fake.calls if key.endswith("daily.parquet")] == [
        "head_object",
        "get_object",
    ]


def test_a_run_without_a_readable_finish_is_a_holdout_look(seeded, fake, verifies):
    seed_plan(fake)
    run_id = seeded(RUN_AT)
    fake.objects[run_key(run_id, "finish.json")].metadata["sha256"] = "0" * 64

    block = plan_block(study_report_now().text)

    assert "- holdout: seen" in block
    # Once: the study's own runs are not read a second time for the register.
    assert [line for line in block if run_id in line] == [
        f"  - run `{run_id}` (`{STUDY}`, `exploratory`) read `all history..2027-01-12`"
    ]


def test_a_family_report_does_not_count_a_plans_own_run_as_a_look(fake, verifies):
    run_id = seed_run(fake, seed_plan(fake))

    result = report.family_report(store.open_store(), STUDY, now=PLANS_BUILT)

    block = plan_block(result.text)
    assert result.problems == 0
    assert "- holdout: unseen" in block
    assert f"- verdict from run `{run_id}`, started 2027-01-12 09:00 CT" in block


def test_a_related_study_that_is_no_slug_is_not_reported(fake, verifies):
    # A stored plan is never held to today's policy, so any text can be there.
    seed_plan(fake, text=plan_text(related_studies=["Not a slug", OTHER]))

    result = report.family_report(store.open_store(), STUDY, now=PLANS_BUILT)

    lines = result.text.split("\n")
    assert f"- studies reported: {STUDY}, {OTHER}" in lines
    assert "# Study Not a slug" not in lines


@pytest.mark.parametrize(
    "other", [OTHER, "demo"], ids=["another-name", "a-name-inside-this-one"]
)
def test_a_look_by_another_study_that_loaded_the_code_is_a_holdout_reason(
    other, fake, verifies
):
    seed_plan(fake)
    run_id = seed_run(
        fake,
        "c" * 64,
        study=other,
        plan_id=None,
        mode="exploratory",
        modules=("ml/src/demo_study/load.py",),
    )

    block = plan_block(study_report_now().text)

    # That study has no plan, so its start is not read (Ruling R10).
    assert (
        f"  - run `{run_id}` (`{other}`, `mode not read`) read "
        "`2027-01-04..2027-01-08`" in block
    )


@pytest.mark.parametrize(
    "changes, reason",
    [
        pytest.param(
            {"plan_sha256": None},
            "plan_sha256: cannot be signed, got None",
            id="no-plan-hash",
        ),
        pytest.param(
            {"locked_sha": "xyz"},
            "locked_sha: cannot be signed, got 'xyz'",
            id="bad-locked-sha",
        ),
        pytest.param({"signature": 5}, "signature is not text", id="not-text"),
        pytest.param(
            {"signature": BAD_SIGNATURE},
            "the stored signer rejected it",
            id="rejected",
        ),
        pytest.param(
            {"signature": BAD_SIGNATURE, "raw_text": 5},
            "the stored signer rejected it",
            id="no-raw-text",
        ),
    ],
)
def test_scan_plans_says_why_a_signature_failed(changes, reason, fake, verifies):
    seed_plan(fake, **changes)

    [view] = records.scan_plans(store.open_store()).plans

    assert (view.signature, view.signature_reason) == ("FAILED", reason)
    assert (view.locked, view.unreadable_reason) == (None, None)
    assert view.raw_text == (None if "raw_text" in changes else plan_text())
    assert view.last_modified == LOCKED_AT


@pytest.mark.parametrize(
    "how, why",
    [
        ("not-json", "not JSON (JSONDecodeError)"),
        ("too-deep", "not JSON (RecursionError)"),
        ("not-an-object", "not a JSON object"),
        ("checksum", "does not match its sha256 metadata"),
    ],
)
def test_an_unreadable_plan_body_says_why_and_never_counts(how, why, fake, verifies):
    seed_plan(fake)
    bodies = {"not-json": b"nope", "too-deep": b"[" * 100_000, "not-an-object": b"[1]"}
    if how == "checksum":
        fake.objects[plan_key()].metadata["sha256"] = "0" * 64
    else:
        fake.seed(plan_key(), bodies[how])

    [view] = records.scan_plans(store.open_store()).plans

    assert view.signature == "FAILED"
    assert f"{view.signature_reason}".startswith("body unreadable: ")
    assert why in f"{view.signature_reason}" and why in f"{view.unreadable_reason}"
    assert (view.raw_text, view.locked) == (None, None)
    result = study_report_now()
    assert result.problems == 1  # one object, however much is wrong with it
    assert "- plan text: none" in object_block(result.text)


def test_scan_plans_lists_plans_in_lock_order_not_key_order(fake, verifies):
    seed_plan(fake, plan_id="z-first-v1")
    seed_plan(fake, plan_id="a-second-v1", at=LOCKED_AT + timedelta(hours=1))

    plans = records.scan_plans(store.open_store()).plans

    assert [view.plan_id for view in plans] == ["z-first-v1", "a-second-v1"]


def test_an_unreadable_stored_signer_fails_every_plan(fake, verifies):
    seed_plan(fake)
    seed_plan(fake, plan_id="exit-rules-v2")
    fake.objects[constants.SIGNER_KEY].metadata["sha256"] = "0" * 64

    views = records.scan_plans(store.open_store()).plans

    assert [view.signature for view in views] == ["FAILED", "FAILED"]
    assert all(
        f"{view.signature_reason}".startswith("stored signer unreadable: ")
        and view.locked is None
        for view in views
    )
    assert study_report_now().problems == 2


def test_with_no_signer_stored_nothing_is_verified(fake, monkeypatch):
    def never(*args: Any) -> bool:
        raise AssertionError("there is no signer to verify with")

    monkeypatch.setattr("research_ledger.signing.verify", never)
    seed_plan(fake)
    fake.seed(plan_key(plan_id="exit-rules-v2"), b"nope")

    first, second = records.scan_plans(store.open_store()).plans

    assert (first.signature, first.signature_reason) == (
        "not checked",
        "no signer stored",
    )
    assert (first.locked, first.unreadable_reason) == (None, None)
    assert first.raw_text == plan_text()
    assert second.unreadable_reason == "not JSON (JSONDecodeError)"
    assert study_report_now().problems == 2


def test_a_missing_ssh_keygen_ends_the_report(fake, signer, capsys, monkeypatch):
    seed_plan(fake)
    monkeypatch.setattr("research_ledger.signing.shutil.which", lambda name: None)

    code, out, err = run_report(capsys)

    # Not a FAILED plan: dropping a real plan would loosen every other's bar.
    assert (code, out) == (1, "")
    assert "ssh-keygen" in err


@pytest.mark.parametrize(
    "operation, key",
    [
        ("head_object", constants.SIGNER_KEY),
        ("get_object", constants.SIGNER_KEY),
        ("get_object", plan_key()),
        ("head_object", "*/files/daily.parquet"),
        ("get_object", "*/files/daily.parquet"),
    ],
    ids=["signer-head", "signer-get", "plan", "daily-head", "daily-get"],
)
def test_an_outage_while_reading_plans_or_a_daily_file_exits_2(
    operation, key, fake, verifies, capsys
):
    seed_run(fake, seed_plan(fake))
    fake.fail_next(operation, client_error(500, "InternalError", operation), key=key)

    code, out, err = run_report(capsys)

    assert (code, out) == (2, "")
    assert "InternalError" in err


def test_a_plan_stray_is_a_problem(fake, capsys):
    for name in (
        "loose.json",
        f"{STUDY}/Bad_Id.json",
        f"{STUDY}/exit-rules-v1.yaml",
        f"{STUDY}/exit-rules-v9",  # no suffix: taken for a plan, its .json is missing
        f"{STUDY}/a/b.json",
        "Bad_Slug/x.json",
    ):
        fake.seed(constants.PLANS_PREFIX + name, b"{}")

    code, out, err = run_report(capsys)

    assert code == 1
    assert "- Objects under plans/ the helper never writes: 6" in summary_of(out)
    assert "## Plans" not in out.splitlines()
    assert "Bad_Id" not in out + err  # a key is never shown
    assert study_report_now().problems == 6


def test_a_junk_plan_text_cannot_forge_report_lines(fake, verifies):
    junk = "## Runs\n```\n\x1b[2Kforged\u202e\n"
    seed_plan(fake, plan_id="junk-v1", signature=BAD_SIGNATURE, raw_text=junk)

    text = study_report_now().text

    assert "````\n## Runs\n```\n\\x1b[2Kforged\\u202e\n````" in text
    assert "\x1b" not in text


def test_a_plan_saved_with_crlf_shows_as_lines(fake, verifies):
    seed_plan(fake, text=plan_text().replace("\n", "\r\n"))

    result = study_report_now()

    assert result.problems == 0
    assert fenced(plan_text()) in "\n".join(plan_block(result.text))
    assert "\\x0d" not in result.text


@pytest.mark.parametrize(
    "argv",
    [["report", "--family", "ghost-study"], ["report", "--family"]],
    ids=["unregistered", "no-study"],
)
def test_report_family_needs_a_registered_study(argv, fake, capsys):
    assert cli.main(argv) == 2
    assert fake.calls == []


# ── plan objects that do not count, in every report (R20) ───────────────────

# The two report forms, as arguments after `report <study>`.
BOTH_REPORTS = pytest.mark.parametrize(
    "argv", [(), ("--family",)], ids=["report", "family-report"]
)


def understated(count: int) -> str:
    """The warning under a Summary and under each m while `count` plan objects do
    not count."""
    return (
        "- m may be understated, a holdout shown `unseen` may have been seen, and a "
        f"historical `pass` may really be a `capped-pass`: {count} plan object(s) "
        'that do not count could belong to a family here (see "Plan objects that do '
        'not count")'
    )


@BOTH_REPORTS
def test_another_studys_unreadable_plan_is_listed_and_m_is_flagged(
    argv, fake, verifies, capsys
):
    seed_plan(fake, text=plan_text(forward_candidates=2))
    theirs = plan_text(OTHER, forward_candidates=3, related_studies=[STUDY])
    seed_plan(fake, study=OTHER, text=theirs, plan={})  # signed, and unreadable here

    code, out, err = run_report(capsys, *argv)

    assert code == 1
    assert "found 1 problem(s)" in err
    block = plan_block(out)
    at = block.index("- m = 2, forward p ≤ 0.025")
    assert block[at + 1] == understated(1)
    lines = out.split("\n")
    assert lines.count(understated(1)) == 2  # under Summary and under m
    assert lines.count(f"#### {plan_key(OTHER)}") == 1
    listed = object_block(out, OTHER)
    assert "- signature: verified" in listed
    assert "- unreadable: plan: does not match the plan's text" in listed
    assert fenced(theirs) in "\n".join(listed)


@BOTH_REPORTS
def test_an_unreadable_signer_lists_every_studys_plan(argv, fake, verifies, capsys):
    # This study is linked only by the other study's plan.
    seed_plan(fake, study=OTHER, text=plan_text(OTHER, related_studies=[STUDY]))
    fake.objects[constants.SIGNER_KEY].metadata["sha256"] = "0" * 64

    code, out, err = run_report(capsys, *argv)

    assert code == 1
    assert "found 1 problem(s)" in err
    lines = out.split("\n")
    assert lines.count(f"#### {plan_key(OTHER)}") == 1
    assert understated(1) in lines
    [state] = [x for x in object_block(out, OTHER) if x.startswith("- signature: ")]
    assert state.startswith("- signature: FAILED (stored signer unreadable: ")
    if argv:
        assert "- families that hold demo-study: 0" in lines


@BOTH_REPORTS
def test_another_studys_damaged_plan_is_listed_and_m_is_flagged(
    argv, fake, verifies, capsys
):
    seed_plan(fake)
    seed_plan(fake, study=OTHER, text=plan_text(OTHER, related_studies=[STUDY]))
    fake.objects[plan_key(OTHER)].metadata["sha256"] = "0" * 64

    code, out, err = run_report(capsys, *argv)

    assert code == 1
    assert "found 1 problem(s)" in err
    block = plan_block(out)
    at = block.index("- m = 1, forward p ≤ 0.05")
    assert block[at + 1] == understated(1)
    listed = object_block(out, OTHER)
    [state] = [x for x in listed if x.startswith("- signature: ")]
    assert state.startswith("- signature: FAILED (body unreadable: ")
    assert "- plan text: none" in listed


@BOTH_REPORTS
def test_a_damaged_plan_hides_a_related_studys_holdout_look_and_says_so(
    argv, fake, verifies, capsys
):
    digest = seed_plan(fake)
    seed_run(fake, digest)
    seed_plan(fake, study=OTHER, text=plan_text(OTHER, related_studies=[STUDY]))
    # Their run read the holdout first, and loaded none of this study's code, so
    # only their plan puts it in this study's family (R21).
    look: dict[str, Any] = {"study": OTHER, "plan_id": None, "mode": "exploratory"}
    seed_run(fake, "c" * 64, at=RUN_AT - timedelta(hours=1), **look)

    code, out, _ = run_report(capsys, *argv)

    block = plan_block(out)
    assert code == 0
    assert "- m = 2, forward p ≤ 0.025" in block
    assert "- holdout: seen" in block
    assert "- historical verdict: capped-pass" in block

    fake.objects[plan_key(OTHER)].metadata["sha256"] = "0" * 64
    code, out, err = run_report(capsys, *argv)

    block = plan_block(out)
    assert code == 1
    assert "found 1 problem(s)" in err
    assert "- m = 1, forward p ≤ 0.05" in block
    assert "- holdout: unseen" in block
    assert "- historical verdict: pass" in block
    assert block[block.index("- holdout: unseen") - 1] == understated(1)


@BOTH_REPORTS
def test_with_no_signer_stored_every_studys_plan_is_listed(argv, fake, capsys):
    # This study is linked only by the other studies' plans.
    for study in (OTHER, "third-study"):
        seed_plan(fake, study=study, text=plan_text(study, related_studies=[STUDY]))

    code, out, err = run_report(capsys, *argv)

    assert code == 1
    assert "found 2 problem(s)" in err
    lines = out.split("\n")
    assert understated(2) in lines
    for study in (OTHER, "third-study"):
        listed = object_block(out, study)
        assert "- signature: not checked (no signer stored)" in listed
    if argv:
        assert "- families that hold demo-study: 0" in lines


@BOTH_REPORTS
def test_another_studys_plan_stray_is_a_problem(argv, fake, verifies, capsys):
    seed_plan(fake)
    fake.seed(f"{constants.PLANS_PREFIX}{OTHER}/a/b.json", b"{}")

    code, out, err = run_report(capsys, *argv)

    assert code == 1
    assert "found 1 problem(s)" in err
    assert "- Objects under plans/ the helper never writes: 1" in out.split("\n")


def test_a_reported_studys_unreadable_plan_is_listed_once(fake, verifies, capsys):
    seed_plan(fake, text=plan_text(related_studies=[OTHER]))
    seed_plan(fake, study=OTHER, text=plan_text(OTHER), plan={})

    code, out, err = run_report(capsys, "--family")

    assert code == 1
    assert "found 1 problem(s)" in err
    lines = out.split("\n")
    assert f"# Study {OTHER}" in lines
    assert lines.count(f"#### {plan_key(OTHER)}") == 1


@pytest.mark.parametrize(
    "counts, shown",
    [((0,), []), ((5, -4), ["- m = 5, forward p ≤ 0.01"])],
    ids=["zero-alone", "five-beside-minus-four"],
)
def test_a_plan_with_no_forward_candidate_never_counts(counts, shown, fake, verifies):
    for number, count in enumerate(counts):
        plan_id = f"count-{number}"
        text = plan_text(plan_id=plan_id, forward_candidates=count)
        at = LOCKED_AT + timedelta(hours=number)
        seed_plan(fake, plan_id=plan_id, text=text, at=at)

    result = study_report_now()

    assert result.problems == 1
    listed = object_block(result.text, plan_id=f"count-{len(counts) - 1}")
    assert "- unreadable: forward_candidates: at least 1" in listed
    assert [x for x in result.text.split("\n") if x.startswith("- m = ")] == shown


# ── one read of each run ────────────────────────────────────────────────────


def test_a_family_report_reads_each_run_once(fake, verifies):
    digest = seed_plan(fake, text=plan_text(related_studies=[OTHER]))
    third = seed_plan(fake, study="third-study", text=plan_text("third-study"))
    run_id = seed_run(fake, digest)
    seed_run(fake, "c" * 64, study=OTHER, plan_id=None, mode="exploratory")
    seed_run(fake, third, study="third-study")
    seed_run(fake, "c" * 64, study="fourth-study", plan_id=None, mode="exploratory")
    fake.calls.clear()

    report.family_report(store.open_store(), STUDY, now=PLANS_BUILT)

    reads = Counter(
        key
        for op, key, _ in fake.calls
        if op == "get_object"
        and key.startswith(constants.RUNS_PREFIX)
        and key.endswith(".json")
    )
    assert sum(key.endswith("/finish.json") for key in reads) == 4
    # Picking a counted plan's forward candidates reads the counted run's finish a
    # second time (ruling R9). Only `STUDY` has such a plan among those reported.
    second = {key: count for key, count in reads.items() if count != 1}
    assert second == {run_key(run_id, "finish.json"): 2}


def test_a_family_report_takes_code_links_from_every_planned_studys_runs(
    fake, verifies
):
    seed_plan(fake)
    later = LOCKED_AT + timedelta(hours=1)
    theirs = seed_plan(fake, study=OTHER, text=plan_text(OTHER), at=later)
    # Their confirmatory run loaded this study's code: the two plans are one family.
    seed_run(fake, theirs, study=OTHER, modules=("ml/src/demo_study/load.py",))

    result = report.family_report(store.open_store(), STUDY, now=PLANS_BUILT)

    assert f"- studies reported: {STUDY}, {OTHER}" in result.text.split("\n")
    assert "- m = 2, forward p ≤ 0.025" in plan_block(result.text)


def test_a_family_report_lists_holdout_looks_oldest_first(fake, verifies):
    seed_plan(fake, text=plan_text(related_studies=[OTHER]))
    look: dict[str, Any] = {"plan_id": None, "mode": "exploratory"}
    newer = seed_run(fake, "c" * 64, **look)
    older = seed_run(
        fake, "c" * 64, study=OTHER, at=RUN_AT - timedelta(hours=1), **look
    )

    result = report.family_report(store.open_store(), STUDY, now=PLANS_BUILT)

    block = plan_block(result.text)
    named = [line.split("`")[1] for line in block if line.startswith("  - run `")]
    assert named == [older, newer]


# ── forward runs ────────────────────────────────────────────────────────────
#
# A forward plan here has one rival, `current`, and floors of a few sessions (a
# seeded plan is never held to the policy's floors). It is locked at 10:00 New
# York on 01-11, after that day's open, so the first eligible session is 01-12;
# 01-18 is a holiday. Its forward runs are record bodies seeded by hand, and one
# test in test_research_ledger_forward_run.py reports a run the ledger wrote.

# The sessions after the lock, as far as a test goes.
ELIGIBLE = tuple(
    date(2027, 1, day) for day in (12, 13, 14, 15, 19, 20, 21, 22, 25, 26, 27)
)
THROUGH = date(2027, 1, 20)  # six eligible sessions
FORWARD_AT = datetime(2027, 1, 21, 15, 0, tzinfo=UTC)  # after THROUGH's close
LATER_THROUGH = date(2027, 1, 27)  # eleven
LATER_AT = datetime(2027, 1, 28, 15, 0, tzinfo=UTC)
NO_TRADE = None


def sessions_to(end: date) -> tuple[date, ...]:
    return tuple(day for day in ELIGIBLE if day <= end)


def forward_daily(
    end: date = THROUGH,
    *,
    names: tuple[str, ...] = ("current", "v1"),
    changed: dict[tuple[str, date], float | None] | None = None,
    missing: tuple[tuple[str, date], ...] = (),
) -> bytes:
    """A daily file with one row for each of `names` on each eligible session to
    `end`: one trade returning 1 percent, unless `changed` gives that row another
    return, or NO_TRADE. A row in `missing` is left out."""
    changed = changed or {}
    tables = []
    for name in names:
        days = [day for day in sessions_to(end) if (name, day) not in missing]
        values = [changed.get((name, day), 1.0) for day in days]
        frame = {
            "date": days,
            "n_trades": [int(value is not NO_TRADE) for value in values],
            "sum_return_pct": [0.0 if value is NO_TRADE else value for value in values],
            "n_wins": [int(value is not None and value > 0) for value in values],
        }
        added = ledger._daily_table(name, frame, (None, None))
        assert added is not None
        tables.append(added[0])
    return ledger._daily_parquet(tables)


def forward_plan(
    study: str = STUDY,
    plan_id: str = PLAN_ID,
    *,
    candidates: tuple[str, ...] = ("v1",),
    n_sessions: int = 5,
    **changes: Any,
) -> str:
    """A plan whose forward set takes `n_sessions` sessions with trades, and as
    many trades, and starves after twice that many sessions."""
    terms = windows(HOLDOUT[0], HOLDOUT[-1])
    terms["forward"] |= {"n_sessions": n_sessions, "min_trades": n_sessions}
    data: dict[str, Any] = {
        "windows": terms,
        "variants": {"space": {"k": [1]}, "max_variants": len(candidates) + 1},
        "rivals": [{"variant": "current", "tuning_budget": 0}],
        "budget_asymmetry": "The rule in use is not tuned.",
        "forward_candidates": len(candidates),
    }
    if len(candidates) > 1:
        data["multiple_comparisons"] = {"method": "bonferroni"}
    return plan_text(study, plan_id, **(data | changes))


def counted_id(plan_id: str = PLAN_ID) -> str:
    """The run id of the confirmatory run `counted_plan` seeds for `plan_id`."""
    suffix = hashlib.sha256(plan_id.encode()).hexdigest()[:8]
    return f"20270112T150000000Z-{suffix}"


def counted_plan(
    fake: FakeS3,
    *,
    study: str = STUDY,
    plan_id: str = PLAN_ID,
    candidates: tuple[str, ...] = ("v1",),
    at: datetime = RUN_AT,
    finished_at: datetime | None = None,
    variant_params: dict[str, Any] | None = None,
    **changes: Any,
) -> tuple[str, str]:
    """A forward plan and its counted confirmatory run: (plan_sha256, run id)."""
    text = forward_plan(study, plan_id, candidates=candidates, **changes)
    digest = seed_plan(fake, study=study, plan_id=plan_id, text=text)
    names = ("current", *candidates)
    run_id = seed_run(
        fake,
        digest,
        run_id=counted_id(plan_id),
        at=at,
        finished_at=finished_at,
        study=study,
        plan_id=plan_id,
        variants=names,
        body=daily(variants=names),
        variant_params=variant_params,
    )
    return digest, run_id


def recorded_block(
    fake: FakeS3, key: str, body: bytes, end: date, names: tuple[str, ...]
) -> dict[str, Any] | None:
    """The `forward` block a run of `names` would record: each candidate's set to
    `end`, walked from the daily file `body` under the terms of the plan object at
    `key`. None when `body` is no daily file."""
    try:
        days = verdict.read_daily(body)
    except store.LedgerError:
        return None
    n_sessions = min_trades = 5
    if key in fake.objects:
        terms = json.loads(fake.objects[key].body)["plan"]["windows"]["forward"]
        n_sessions, min_trades = terms["n_sessions"], terms["min_trades"]
    candidates = []
    for name in names:
        if name == "current":  # the rival has no set of its own
            continue
        counts = [
            (day.date, day.n_trades)
            for day in days.get(name, ())
            if day.date in sessions_to(end)
        ]
        chosen = forward.select_set(
            counts, n_sessions=n_sessions, min_trades=min_trades
        )
        candidates.append(
            {
                "name": name,
                "state": chosen.state,
                "with_trades": chosen.with_trades,
                "trades": chosen.trades,
                "last_session": chosen.sessions[-1].isoformat()
                if chosen.sessions
                else None,
            }
        )
    return written_block(candidates=candidates, pending=[], stuck=[])


def seed_forward(
    fake: FakeS3,
    plan_sha: str,
    *,
    at: datetime = FORWARD_AT,
    end: date | None = THROUGH,
    names: tuple[str, ...] = ("current", "v1"),
    body: bytes | None = None,
    **changes: Any,
) -> str:
    """A forward run that ended `ok` with its code check passed, unless `changes`
    say not, with a daily file of `names` through `end`, the `forward` block the
    ledger would write from that file and, in its start, the run `counted_plan`
    seeds as the one its candidates came from."""
    if body is None:
        # A file needs a row, even for a run that declares an end before any session.
        body = forward_daily(max(end or THROUGH, ELIGIBLE[0]), names=names)
    key = plan_key(changes.get("study", STUDY), changes.get("plan_id", PLAN_ID))
    block = recorded_block(fake, key, body, end or THROUGH, names)
    changes.setdefault("forward_block", block)
    changes.setdefault(
        "start_forward",
        {"counted_run_id": counted_id(changes.get("plan_id", PLAN_ID))},
    )
    return seed_run(
        fake,
        plan_sha,
        at=at,
        mode="forward",
        declared_end=end,
        variants=names,
        body=body,
        **changes,
    )


def forward_part(text: str, study: str = STUDY, plan_id: str = PLAN_ID) -> list[str]:
    """The Forward part of a counted plan's section."""
    block = plan_block(text, study, plan_id)
    part = block[block.index("#### Forward") :]
    return part[: part.index("")] if "" in part else part


def listed(part: list[str], run_id: str) -> str:
    """The one line of a Forward part that lists the run."""
    [line] = [line for line in part if line.startswith(f"  - run `{run_id}`")]
    return line


def computed_line() -> str:
    return (
        f"- computed by this checkout's verdict.py at `{HEAD}`; the plan locked "
        f"`{LOCKED_SHA}`; the gate recomputes at the locked commit"
    )


def test_a_forward_run_and_incomplete_status_are_not_problems(fake, verifies):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(fake, digest, status="incomplete", forward_block=None)

    result = study_report_now()

    assert result.problems == 0
    summary = summary_of(result.text)
    assert summary[0] == (
        "- Runs: 2 (exploratory 0, scheduled 0, confirmatory 1, forward 1); ok 1, "
        "error 0, interrupted 0, running 0, abandoned 0, incomplete 1, unreadable 0"
    )
    # It needs no note, unlike an error.
    assert (
        "- Runs that need a note: 0 (error, interrupted or abandoned, and no note)"
        in summary
    )
    section = section_of(result.text, run_id)
    assert "- mode: forward" in section
    assert "- status: incomplete" in section
    assert not any(line.startswith("- forward") for line in section)  # no block
    part = forward_part(result.text)
    assert listed(part, run_id).endswith(", status incomplete")
    assert "- forward verdict: none yet: no forward run counts" in part


def written_block(**changes: Any) -> dict[str, Any]:
    """A finish record's `forward` block, as the ledger writes one."""
    block: dict[str, Any] = {
        "eligible_through": "2027-01-20",
        "fill_check": "lottery-eod-settled",
        "candidates": [
            {
                "name": "v1",
                "state": "complete",
                "with_trades": 5,
                "trades": 7,
                "last_session": "2027-01-19",
            }
        ],
        "pending": ["2027-01-13", "2027-01-14"],
        "stuck": ["2027-01-13"],
        "fill_error": None,
    }
    return block | changes


def test_a_run_section_shows_its_forward_block(fake, verifies):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(
        fake, digest, status="incomplete", forward_block=written_block()
    )

    section = section_of(study_report_now().text, run_id)

    at = section.index("- forward:")
    assert section[at + 1 : at + 5] == [
        "  - candidate v1: complete, 5 sessions with trades, 7 trades",
        "  - pending sessions: 2027-01-13, 2027-01-14",
        "  - stuck sessions: 2027-01-13",
        "  - fill error: none",
    ]


def test_forward_block_text_is_escaped(fake, verifies):
    digest, _ = counted_plan(fake)
    candidate = {
        "name": "v1\u202eevil",
        "state": "complete\n- status: ok",
        "with_trades": 0,
        "trades": 0,
        "last_session": None,
    }
    run_id = seed_forward(
        fake,
        digest,
        status="error",
        forward_block=written_block(
            candidates=[candidate],
            pending=["a\u2028b"],
            stuck=[],
            fill_error="Boom\x1b[2K",
        ),
    )

    result = study_report_now()

    section = section_of(result.text, run_id)
    assert (
        "  - candidate v1\\u202eevil: complete\\x0a- status: ok, "
        "0 sessions with trades, 0 trades" in section
    )
    assert "  - pending sessions: a\\u2028b" in section
    assert "  - stuck sessions: none" in section
    assert "  - fill error: Boom\\x1b[2K" in section
    for raw in ("\u202e", "\u2028", "\x1b"):
        assert raw not in result.text
    assert result.problems == 0  # escaped text is still text


@pytest.mark.parametrize(
    "block",
    [
        "a string",
        {},
        written_block(candidates="v1"),
        written_block(candidates=["v1"]),
        written_block(candidates=[{**written_block()["candidates"][0], "name": 1}]),
        written_block(candidates=[{**written_block()["candidates"][0], "state": 1}]),
        written_block(candidates=[{**written_block()["candidates"][0], "trades": "7"}]),
        written_block(
            candidates=[{**written_block()["candidates"][0], "with_trades": True}]
        ),
        written_block(pending="2027-01-13"),
        written_block(stuck=[1]),
        written_block(fill_error=7),
        {k: v for k, v in written_block().items() if k != "fill_error"},
    ],
    ids=[
        "not-a-mapping",
        "empty",
        "candidates-not-a-list",
        "candidate-not-a-mapping",
        "name-not-text",
        "state-not-text",
        "trades-not-a-number",
        "with-trades-a-bool",
        "pending-not-a-list",
        "stuck-not-text",
        "fill-error-not-text",
        "no-fill-error",
    ],
)
def test_a_forward_block_the_helper_never_writes_is_unreadable(block, fake, verifies):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(fake, digest, status="incomplete", forward_block=block)

    result = study_report_now()

    assert "- forward: unreadable" in section_of(result.text, run_id)
    assert result.problems == 1


def test_a_plan_with_no_forward_run_says_so(fake, verifies):
    _, counted = counted_plan(fake)

    result = study_report_now()

    assert result.problems == 0
    assert forward_part(result.text) == [
        "#### Forward",
        f"- forward candidates, from confirmatory run `{counted}`: v1",
        "- no forward run yet",
    ]


def test_forward_runs_with_no_counted_confirmatory_run_are_unaccountable(
    fake, verifies
):
    digest = seed_plan(fake, text=forward_plan())
    run_id = seed_forward(fake, digest)

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    assert (
        "- forward candidates: none yet: the plan has no counted confirmatory run"
        in part
    )
    assert listed(part, run_id).endswith(
        ": cannot be accounted for: the plan has no counted confirmatory run"
    )
    assert "- forward verdict: none yet: no forward run counts" in part


def test_the_forward_part_shows_each_candidates_verdict_at_the_family_threshold(
    fake, verifies
):
    # Two plans of one study are one family: m = 2, so alpha = 0.025. Five hits
    # in five give p = 0.03125, which passes at 0.05 and not at 0.025. Six in six
    # give 0.015625.
    five, five_counted = counted_plan(fake, plan_id="five-v1")
    six, _ = counted_plan(fake, plan_id="six-v1", n_sessions=6)
    five_run = seed_forward(fake, five, plan_id="five-v1")
    six_run = seed_forward(fake, six, plan_id="six-v1")

    result = study_report_now()

    assert result.problems == 0
    assert forward_part(result.text, plan_id="five-v1") == [
        "#### Forward",
        f"- forward candidates, from confirmatory run `{five_counted}`: v1",
        "- forward runs:",
        f"  - run `{five_run}`, started 2027-01-21 09:00 CT, status ok: "
        "the verdict's run",
        f"- forward verdict from run `{five_run}`, eligible sessions through "
        "2027-01-20",
        computed_line(),
        "- candidate v1: fail, set 2027-01-12 to 2027-01-19 (5 sessions, 5 with "
        "trades), n = 5, enough n: yes, p = 0.03125",
        "- 0 of 1 forward candidates passed at p ≤ 0.025",
    ]
    part = forward_part(result.text, plan_id="six-v1")
    assert listed(part, six_run).endswith(": the verdict's run")
    assert (
        "- candidate v1: pass, set 2027-01-12 to 2027-01-20 (6 sessions, 6 with "
        "trades), n = 6, enough n: yes, p = 0.015625" in part
    )
    assert "- 1 of 1 forward candidates passed at p ≤ 0.025" in part
    # The study's tally adds its two plans up.
    block = plan_block(result.text, plan_id="five-v1")
    assert "- 1 of 2 of this study's forward candidates passed" in block
    assert [line for line in block if "m = " in line] == ["- m = 2, forward p ≤ 0.025"]


def test_the_family_line_counts_this_studys_passed_candidates(fake, verifies):
    # Three candidates in the family, two of them this study's: alpha is 0.05 / 3.
    digest, _ = counted_plan(fake, candidates=("v1", "v2"), n_sessions=6)
    theirs = forward_plan(OTHER, related_studies=[STUDY])
    seed_plan(fake, study=OTHER, text=theirs, at=LOCKED_AT + timedelta(hours=1))
    names = ("current", "v1", "v2")
    losing: dict[tuple[str, date], float | None] = {("v2", date(2027, 1, 13)): -1.0}
    seed_forward(
        fake, digest, names=names, body=forward_daily(names=names, changed=losing)
    )

    result = study_report_now()

    assert result.problems == 0
    block = plan_block(result.text)
    at = block.index("- m = 3, forward p ≤ 0.0166667")
    assert block[at - 1] == "- 1 of 2 of this study's forward candidates passed"
    assert "- 1 of 2 forward candidates passed at p ≤ 0.0166667" in block
    assert any(line.startswith("- candidate v1: pass, ") for line in block)
    assert any(line.startswith("- candidate v2: fail, ") for line in block)
    # A family report counts each study's passes under its own plans.
    together = report.family_report(store.open_store(), STUDY, now=PLANS_BUILT)
    assert "- 0 of 1 of this study's forward candidates passed" in plan_block(
        together.text, OTHER
    )


def test_the_family_line_adds_up_the_passes_of_this_studys_plans(fake, verifies):
    # Two plans, m = 2, alpha 0.025: six hits in six pass under each.
    for plan_id in ("one-v1", "two-v1"):
        digest, _ = counted_plan(fake, plan_id=plan_id, n_sessions=6)
        seed_forward(fake, digest, plan_id=plan_id)

    result = study_report_now()

    assert result.problems == 0
    assert "- 2 of 2 of this study's forward candidates passed" in plan_block(
        result.text, plan_id="one-v1"
    )


def test_a_study_with_no_verdict_yet_counts_no_passed_candidate(fake, verifies):
    counted_plan(fake)

    block = plan_block(study_report_now().text)

    assert "- 0 of 1 of this study's forward candidates passed" in block


def test_a_starved_set_is_inconclusive_and_counts_its_sessions_with_trades(
    fake, verifies
):
    digest, _ = counted_plan(fake)
    quiet: dict[tuple[str, date], float | None] = {
        ("v1", day): NO_TRADE for day in ELIGIBLE[2:]
    }
    seed_forward(
        fake,
        digest,
        at=LATER_AT,
        end=LATER_THROUGH,
        body=forward_daily(LATER_THROUGH, changed=quiet),
    )

    result = study_report_now()

    assert result.problems == 0
    part = forward_part(result.text)
    # Ten sessions of twice five, two of them with trades. No rule runs.
    assert (
        "- candidate v1: inconclusive, set 2027-01-12 to 2027-01-26 (10 sessions, "
        "2 with trades), starved: no rule run" in part
    )
    assert "- 0 of 1 forward candidates passed at p ≤ 0.05" in part


@pytest.mark.parametrize(
    "changes, why",
    [
        (
            {"at": RUN_AT - timedelta(hours=1), "end": date(2027, 1, 11)},
            "started before the plan's counted confirmatory run finished",
        ),
        (
            {"at": datetime(2027, 1, 20, 15, 0, tzinfo=UTC)},
            "its declared end had not closed when it started",
        ),
        ({"end": None}, "its declared end had not closed when it started"),
        ({"head": "d" * 40}, "a head other than the locked SHA"),
        ({"modified": ("ml/src/demo_study/load.py",)}, "a dirty or unknown tree"),
    ],
    ids=["before-counted", "end-not-closed", "no-end", "another-head", "dirty"],
)
def test_an_unaccountable_forward_run_is_a_problem_with_its_reason(
    changes, why, fake, verifies
):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(fake, digest, **changes)

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    assert listed(part, run_id).endswith(f": cannot be accounted for: {why}")
    # Never the verdict's run.
    assert "- forward verdict: none yet: no forward run counts" in part


EXTRA = "it records variants that are not candidates or rivals: "
LACKING = "it does not record these candidates or rivals: "


def no_verdict(part: list[str], run_id: str, why: str) -> None:
    """The Forward part gives no verdict from the run that counts, and says why."""
    line = f"- forward verdict: not computed: run `{run_id}` {why}"
    assert line in part, part
    assert not any(line.startswith("- candidate ") for line in part)
    assert not any("forward candidates passed" in line for line in part)


@pytest.mark.parametrize(
    "names, note",
    [
        (("current", "v1", "x"), f"{EXTRA}x"),
        (("v1",), f"{LACKING}current"),
        (("current",), f"{LACKING}v1"),
    ],
    ids=["another-variant", "no-rival", "no-candidate"],
)
def test_a_forward_run_recording_another_variant_is_a_problem(
    names, note, fake, verifies
):
    digest, _ = counted_plan(fake)
    # The file has every row, so only the record's variants stop the verdict.
    run_id = seed_forward(fake, digest, names=names, body=forward_daily())

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    assert listed(part, run_id).endswith(f": {note}; the verdict's run")
    no_verdict(part, run_id, note.removeprefix("it "))
    assert "- 0 of 1 of this study's forward candidates passed" in plan_block(
        result.text
    )


@pytest.mark.parametrize(
    "recorded, forward, name",
    [
        ({"v1": {"k": 2}}, {"v1": {"k": 999}}, "v1"),
        ({"v1": {"k": 2}}, {"v1": {"k": 2.0}}, "v1"),
        ({"v1": {"k": 2}}, {}, "v1"),
        ({}, {"current": {"stop": 1}}, "current"),
    ],
    ids=["another-value", "a-float", "no-params", "the-rival"],
)
def test_a_forward_run_with_other_params_gets_no_verdict(
    recorded, forward, name, fake, verifies
):
    digest, _ = counted_plan(fake, variant_params=recorded)
    run_id = seed_forward(fake, digest, variant_params=forward)

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    why = f"records other params for {name}"
    assert listed(part, run_id).endswith(f": it {why}; the verdict's run")
    no_verdict(part, run_id, why)


def test_params_in_another_key_order_are_the_same_params(fake, verifies):
    params = {"v1": {"a": 1, "b": 2}}
    digest, _ = counted_plan(fake, variant_params=params)
    run_id = seed_forward(fake, digest, variant_params=params)
    key = run_key(run_id, "finish.json")
    finish = json.loads(fake.objects[key].body)
    next(one for one in finish["variants"] if one["name"] == "v1")["params"] = {
        "b": 2,
        "a": 1,
    }
    fake.seed(key, json.dumps(finish).encode("utf-8"))  # the keys as written
    assert b'{"b": 2, "a": 1}' in fake.objects[key].body

    result = study_report_now()

    assert result.problems == 0
    part = forward_part(result.text)
    assert listed(part, run_id).endswith(", status ok: the verdict's run")
    assert any(line.startswith("- candidate v1: ") for line in part)


def test_a_later_forward_run_with_other_params_leaves_the_verdict(fake, verifies):
    digest, _ = counted_plan(fake)
    seed_forward(fake, digest)
    later = seed_forward(
        fake,
        digest,
        at=LATER_AT,
        end=LATER_THROUGH,
        status="error",
        variant_params={"v1": {"k": 1}},
    )

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    assert listed(part, later).endswith(
        ", status error: it records other params for v1"
    )
    assert any(line.startswith("- candidate v1: ") for line in part)


def test_a_forged_name_in_the_no_verdict_line_is_escaped(fake, verifies):
    digest, _ = counted_plan(fake)
    names = ("current", "v1", "x\u202e\n- status: ok")
    run_id = seed_forward(fake, digest, names=names, body=forward_daily())

    result = study_report_now()

    no_verdict(
        forward_part(result.text),
        run_id,
        f"{EXTRA.removeprefix('it ')}x\\u202e\\x0a- status: ok",
    )
    assert "\u202e" not in result.text


def test_a_forward_verdict_run_with_unreadable_variants_gets_no_verdict(fake, verifies):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(fake, digest)
    key = run_key(run_id, "finish.json")
    finish = json.loads(fake.objects[key].body)
    fake.seed(key, canonical({**finish, "variants": "v1"}))

    result = study_report_now()

    assert result.problems == 2  # the run's own field, and the verdict
    part = forward_part(result.text)
    assert (
        f"- forward verdict: not computed from run `{run_id}`: "
        "the variants of its finish record cannot be read" in part
    )
    assert not any(line.startswith("- candidate ") for line in part)


def test_a_counted_run_that_lists_no_rival_gives_no_candidates(fake, verifies):
    digest, counted = counted_plan(fake)
    key = run_key(counted, "finish.json")
    finish = json.loads(fake.objects[key].body)
    listed_variants = [one for one in finish["variants"] if one["name"] != "current"]
    fake.seed(key, canonical({**finish, "variants": listed_variants}))
    seed_forward(fake, digest)

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    assert (
        f"- forward candidates: not known from confirmatory run `{counted}`: "
        "variant 'current' has no readable params in the counted confirmatory run's "
        "finish record" in part
    )
    assert "- forward verdict: not computed: the candidates are not known" in part


@pytest.mark.parametrize(
    "status, names, problems, ending",
    [
        # A run that died part-way declared only what it had got to.
        ("error", (), 0, ""),
        ("interrupted", (), 0, ""),
        ("error", ("current",), 0, ""),
        ("error", ("x",), 1, f": {EXTRA}x"),
        ("ok", ("current",), 1, f": {LACKING}v1; the verdict's run"),
        ("incomplete", ("current",), 1, f": {LACKING}v1"),
        ("ok", ("x",), 1, f": {EXTRA}x; {LACKING}current, v1; the verdict's run"),
    ],
    ids=[
        "error-none",
        "interrupted-none",
        "error-some",
        "error-extra",
        "ok-lacking",
        "incomplete-lacking",
        "ok-both",
    ],
)
def test_a_missing_variant_is_a_problem_only_on_a_run_that_finished(
    status, names, problems, ending, fake, verifies
):
    digest, _ = counted_plan(fake)
    # The file has every row, whatever the record lists.
    run_id = seed_forward(
        fake, digest, status=status, names=names, body=forward_daily()
    )

    result = study_report_now()

    assert result.problems == problems
    line = listed(forward_part(result.text), run_id)
    assert line.endswith(f", status {status}{ending}")


def test_a_forward_run_with_no_finish_records_no_variant_to_judge(fake, verifies):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(fake, digest)
    del fake.objects[run_key(run_id, "finish.json")]

    result = study_report_now()

    assert result.problems == 0
    assert listed(forward_part(result.text), run_id).endswith(", status running")


@pytest.mark.parametrize(
    "rows, same",
    [
        ({}, True),
        ({"changed": {("v1", date(2027, 1, 20)): -1.0}}, True),
        ({"changed": {("current", date(2027, 1, 22)): -1.0}}, True),
        ({"changed": {("v1", date(2027, 1, 14)): -1.0}}, False),
        ({"changed": {("v1", date(2027, 1, 12)): NO_TRADE}}, False),
        ({"changed": {("current", date(2027, 1, 19)): 2.0}}, False),
        ({"missing": (("v1", date(2027, 1, 14)),)}, False),
    ],
    ids=[
        "more-sessions",
        "candidate-past-the-set",
        "rival-past-the-set",
        "candidate-on-the-set",
        "a-trade-gone",
        "rival-on-the-set",
        "a-row-gone",
    ],
)
def test_a_later_ok_forward_run_is_flagged_only_when_rows_under_the_verdict_differ(
    rows, same, fake, verifies
):
    digest, _ = counted_plan(fake)
    first = seed_forward(fake, digest)  # the set is 01-12 to 01-19
    later = seed_forward(
        fake,
        digest,
        at=LATER_AT,
        end=LATER_THROUGH,
        body=forward_daily(LATER_THROUGH, **rows),
    )

    result = study_report_now()

    assert result.problems == 0  # a flag is a fact, not a broken record
    part = forward_part(result.text)
    assert listed(part, first).endswith(": the verdict's run")
    flag = (
        "same rows under the verdict"
        if same
        else "rows under the verdict differ from the verdict's run"
    )
    assert listed(part, later).endswith(f": {flag}")
    assert f"- forward verdict from run `{first}`, eligible sessions through " in (
        "\n".join(part)
    )


def test_an_ok_run_before_the_verdicts_run_is_not_compared(fake, verifies):
    digest, _ = counted_plan(fake)
    # `ok` with a failed code check: not the verdict's run, and not a later one.
    failed = seed_forward(
        fake, digest, at=FORWARD_AT - timedelta(hours=1), code_check="failed"
    )
    first = seed_forward(fake, digest)

    part = forward_part(study_report_now().text)

    assert listed(part, failed).endswith(", status ok: code check not passed")
    assert listed(part, first).endswith(": the verdict's run")


def test_a_later_forward_run_that_did_not_end_ok_is_not_compared(fake, verifies):
    digest, _ = counted_plan(fake)
    seed_forward(fake, digest)
    later = seed_forward(
        fake, digest, at=LATER_AT, end=LATER_THROUGH, status="incomplete"
    )

    part = forward_part(study_report_now().text)

    assert listed(part, later).endswith(", status incomplete")


@pytest.mark.parametrize(
    "broken, why",
    [
        ("body", "daily.parquet is not the file its finish record lists"),
        ("gone", "daily file missing"),
        ("format", "the daily file is not readable Parquet (ArrowInvalid)"),
    ],
)
def test_a_later_forward_run_whose_daily_file_fails_is_a_problem(
    broken, why, fake, verifies
):
    digest, _ = counted_plan(fake)
    seed_forward(fake, digest)
    # With "format" the finish lists this file's own sha256.
    body = b"not parquet" if broken == "format" else None
    later = seed_forward(fake, digest, at=LATER_AT, end=LATER_THROUGH, body=body)
    key = run_key(later, "files/daily.parquet")
    if broken == "gone":
        del fake.objects[key]
    elif broken == "body":
        fake.seed(key, forward_daily())

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    assert listed(part, later).endswith(f": rows not compared: {why}")
    assert any(line.startswith("- candidate v1: ") for line in part)


@pytest.mark.parametrize(
    "changes, why",
    [
        ({"end": date(2027, 1, 15)}, "the forward set is not complete"),
        (
            {"body": forward_daily(missing=(("v1", date(2027, 1, 14)),))},
            "variant 'v1' has no row for the session 2027-01-14",
        ),
        ({"end": date(2029, 1, 2)}, "2029-01-02: "),
        (
            {"body": b"not parquet"},
            "the daily file is not readable Parquet (ArrowInvalid)",
        ),
    ],
    ids=["growing-set", "missing-row", "calendar-past-it", "not-parquet"],
)
def test_a_forward_verdict_that_cannot_be_computed_is_a_problem(
    changes, why, fake, verifies
):
    digest, _ = counted_plan(fake)
    # Started late enough that every end above had closed.
    at = datetime(2029, 1, 4, 15, 0, tzinfo=UTC)
    run_id = seed_forward(fake, digest, at=at, **changes)

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    failed = f"- forward verdict: not computed from run `{run_id}`: {why}"
    assert any(line.startswith(failed) for line in part), part
    assert not any("forward candidates passed" in line for line in part)
    block = plan_block(result.text)
    assert "- 0 of 1 of this study's forward candidates passed" in block


def test_a_declared_end_with_no_session_after_the_lock_gets_no_verdict(fake, verifies):
    # The confirmatory run recorded the rival alone, so there is no candidate
    # whose missing rows would stop the verdict first. The lock day opened
    # before the lock, so it is not eligible.
    digest = seed_plan(fake, text=forward_plan(windows=windows(None, None)))
    rival = ("current",)
    seed_run(
        fake,
        digest,
        run_id=counted_id(),
        variants=rival,
        body=daily(variants=rival),
    )
    run_id = seed_forward(fake, digest, names=rival, end=date(2027, 1, 11))

    result = study_report_now()

    assert result.problems == 1
    assert (
        f"- forward verdict: not computed from run `{run_id}`: no session after the "
        "lock by its declared end" in forward_part(result.text)
    )


def v1_block(**changes: Any) -> dict[str, Any]:
    """The block the run of `counted_plan` records, its v1 entry or a field of
    the block changed. The set is complete: five trades, 01-12 to 01-19."""
    entry = {
        "name": "v1",
        "state": "complete",
        "with_trades": 5,
        "trades": 5,
        "last_session": "2027-01-19",
    }
    entry |= {key: changes.pop(key) for key in tuple(changes) if key in entry}
    return written_block(candidates=[entry], pending=[], stuck=[]) | changes


OTHER_SET = "recorded another set for v1 than this report computes"
PENDING_SET = "recorded as pending a session of the set this report computes for v1"


@pytest.mark.parametrize(
    "block, why",
    [
        pytest.param(v1_block(state="starved"), OTHER_SET, id="state"),
        pytest.param(v1_block(with_trades=4), OTHER_SET, id="with-trades"),
        pytest.param(v1_block(trades=6), OTHER_SET, id="trades"),
        pytest.param(v1_block(last_session="2027-01-15"), OTHER_SET, id="last-session"),
        pytest.param(v1_block(candidates=[]), OTHER_SET, id="no-set-for-it"),
        pytest.param(
            v1_block(
                candidates=v1_block()["candidates"]
                + [{**v1_block()["candidates"][0], "name": "v2"}]
            ),
            "recorded another set for v2 than this report computes",
            id="a-set-for-another",
        ),
        pytest.param(
            v1_block(pending=["2027-01-19"]), PENDING_SET, id="pending-last-session"
        ),
        pytest.param(
            v1_block(trades=6, pending=["2027-01-12"]),
            f"{OTHER_SET}; {PENDING_SET}",
            id="both",
        ),
        pytest.param(None, "has no readable forward block", id="no-block"),
        pytest.param(
            v1_block(candidates=v1_block()["candidates"] * 2),
            "has no readable forward block",
            id="a-name-twice",
        ),
        pytest.param(
            v1_block(last_session=19),
            "has no readable forward block",
            id="last-session-not-text",
        ),
    ],
)
def test_a_verdicts_run_whose_sets_are_not_the_reports_gets_no_verdict(
    block, why, fake, verifies
):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(fake, digest, forward_block=block)

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    no_verdict(part, run_id, why)
    assert listed(part, run_id).endswith(
        f": {'; '.join(f'it {one}' for one in why.split('; '))}; the verdict's run"
    )
    assert "- 0 of 1 of this study's forward candidates passed" in plan_block(
        result.text
    )


def test_a_garbled_forward_block_is_a_field_and_a_verdict_problem(fake, verifies):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(fake, digest, forward_block="complete")

    result = study_report_now()

    assert result.problems == 2  # the run's own field, and the verdict
    no_verdict(forward_part(result.text), run_id, "has no readable forward block")
    assert "- forward: unreadable" in section_of(result.text, run_id)


@pytest.mark.parametrize(
    "block",
    [
        pytest.param(v1_block(), id="the-same"),
        # Past the end of the set, so it is not part of the verdict.
        pytest.param(v1_block(pending=["2027-01-20"]), id="pending-past-the-set"),
    ],
)
def test_a_verdicts_run_whose_sets_are_the_reports_gets_the_verdict(
    block, fake, verifies
):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(fake, digest, forward_block=block)

    result = study_report_now()

    assert result.problems == 0
    part = forward_part(result.text)
    assert (
        f"- forward verdict from run `{run_id}`, eligible sessions through "
        "2027-01-20" in part
    )
    assert any(
        line.startswith("- candidate v1: pass, set 2027-01-12 to 2027-01-19 (")
        for line in part
    )
    assert listed(part, run_id).endswith(": the verdict's run")


def test_a_forged_candidate_in_a_forward_block_is_escaped(fake, verifies):
    digest, _ = counted_plan(fake)
    forged = {**v1_block()["candidates"][0], "name": "x\u202e\n- status: ok"}
    block = v1_block(candidates=[*v1_block()["candidates"], forged])
    run_id = seed_forward(fake, digest, forward_block=block)

    result = study_report_now()

    no_verdict(
        forward_part(result.text),
        run_id,
        "recorded another set for x\\u202e\\x0a- status: ok than this report computes",
    )
    assert "\u202e" not in result.text


def test_a_tampered_forward_daily_file_is_a_problem(fake, verifies):
    digest, _ = counted_plan(fake)
    run_id = seed_forward(fake, digest)
    fake.seed(run_key(run_id, "files/daily.parquet"), forward_daily(LATER_THROUGH))

    result = study_report_now()

    assert result.problems == 1
    assert (
        f"- forward verdict: not computed from run `{run_id}`: daily.parquet is not "
        "the file its finish record lists" in forward_part(result.text)
    )


def test_candidates_that_cannot_be_picked_are_a_problem(fake, verifies):
    # No holdout, so no historical verdict: only the Forward part reads the file.
    text = forward_plan(windows=windows(None, None))
    digest = seed_plan(fake, text=text)
    names = ("current", "v1")
    counted = seed_run(
        fake,
        digest,
        run_id=counted_id(),
        variants=names,
        body=daily(variants=names),
    )
    fake.seed(run_key(counted, "files/daily.parquet"), daily(-1.0, variants=names))
    run_id = seed_forward(fake, digest)

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    assert (
        f"- forward candidates: not known from confirmatory run `{counted}`: "
        "daily.parquet is not the file its finish record lists" in part
    )
    assert listed(part, run_id).endswith(", status ok: the verdict's run")
    assert "- forward verdict: not computed: the candidates are not known" in part


def test_candidates_that_fail_with_the_historical_verdict_are_one_problem(
    fake, verifies
):
    _, counted = counted_plan(fake)
    fake.seed(run_key(counted, "files/daily.parquet"), daily(-1.0))

    result = study_report_now()

    assert result.problems == 1  # one broken file, shown in both places
    assert any(
        line.startswith("- forward candidates: not known from confirmatory run")
        for line in forward_part(result.text)
    )


def test_a_forward_run_under_a_plan_that_does_not_count_is_a_problem(fake, verifies):
    digest = seed_plan(fake, text=forward_plan(), signature=BAD_SIGNATURE)
    run_id = seed_forward(fake, digest)

    result = study_report_now()

    assert result.problems == 2  # the plan object and the run
    block = object_block(result.text)
    at = block.index("- forward runs this report cannot account for:")
    assert block[at + 1] == (
        f"  - run `{run_id}`, started 2027-01-21 09:00 CT, status ok: "
        "its plan object does not count"
    )


def test_a_forward_run_with_no_plan_object_is_a_problem(fake, capsys):
    run_id = seed_forward(fake, "c" * 64, plan_id="gone-v1")

    code, out, _ = run_report(capsys)

    assert code == 1
    at = out.split("\n").index("## Forward runs with no plan")
    assert out.split("\n")[at + 2] == (
        f"- run `{run_id}`, started 2027-01-21 09:00 CT, status ok, "
        "plan_id gone-v1: no plan object"
    )


@pytest.mark.parametrize("which", ["the-verdicts-run", "a-later-run"])
def test_an_outage_while_reading_a_forward_daily_file_exits_2(
    which, fake, verifies, capsys
):
    digest, _ = counted_plan(fake)
    first = seed_forward(fake, digest)
    later = seed_forward(fake, digest, at=LATER_AT, end=LATER_THROUGH)
    run_id = first if which == "the-verdicts-run" else later
    key = run_key(run_id, "files/daily.parquet")
    error = client_error(500, "InternalError", "get_object")
    fake.fail_next("get_object", error, key=key)

    code, out, err = run_report(capsys)

    assert (code, out) == (2, "")
    assert "InternalError" in err


def test_an_outage_while_picking_candidates_exits_2(
    fake, verifies, capsys, monkeypatch
):
    counted_plan(fake)

    def down(*args: Any, **kwargs: Any) -> None:
        raise store.LedgerUnavailable("R2 is down")

    monkeypatch.setattr("research_ledger.family.forward_candidates", down)

    code, out, err = run_report(capsys)

    assert (code, out) == (2, "")
    assert "R2 is down" in err


# ── the run that counts: the first to finish ────────────────────────────────


def test_the_historical_verdict_comes_from_the_ok_run_that_finished_first(
    fake, verifies
):
    digest = seed_plan(fake)
    # It starts first and finishes last, so it does not replace the quicker run.
    slower = seed_run(
        fake, digest, finished_at=RUN_AT + timedelta(hours=1), body=daily(-1.0)
    )
    quicker = seed_run(
        fake,
        digest,
        at=RUN_AT + timedelta(minutes=5),
        finished_at=RUN_AT + timedelta(minutes=10),
    )

    result = study_report_now()

    assert result.problems == 0
    block = plan_block(result.text)
    assert "- historical verdict: pass" in block
    assert f"- verdict from run `{quicker}`, started 2027-01-12 09:05 CT" in block
    later = block.index("- later confirmatory runs:")
    assert block[later + 1] == (
        f"  - run `{slower}`, started 2027-01-12 09:00 CT, status ok: "
        "daily.parquet differs from the counted run's"
    )


def test_the_forward_verdict_comes_from_the_forward_run_that_finished_first(
    fake, verifies
):
    digest, _ = counted_plan(fake)
    loses = forward_daily(changed={("v1", day): -1.0 for day in ELIGIBLE})
    slower = seed_forward(fake, digest, finished_at=LATER_AT, body=loses)
    quicker = seed_forward(
        fake,
        digest,
        at=FORWARD_AT + timedelta(minutes=5),
        finished_at=FORWARD_AT + timedelta(minutes=10),
    )

    result = study_report_now()

    assert result.problems == 0
    part = forward_part(result.text)
    assert listed(part, quicker).endswith(": the verdict's run")
    assert listed(part, slower).endswith(
        ": rows under the verdict differ from the verdict's run"
    )
    assert f"- forward verdict from run `{quicker}`, eligible sessions through " in (
        "\n".join(part)
    )


def test_a_forward_run_that_started_before_the_counted_run_finished_is_unaccountable(
    fake, verifies
):
    digest, _ = counted_plan(fake, finished_at=FORWARD_AT + timedelta(hours=1))
    run_id = seed_forward(fake, digest)

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    assert listed(part, run_id).endswith(
        ": cannot be accounted for: started before the plan's counted confirmatory "
        "run finished"
    )
    assert "- forward verdict: none yet: no forward run counts" in part


@pytest.mark.parametrize(
    ("start_forward", "why"),
    [
        pytest.param(
            {"counted_run_id": "20270112T150000000Z-0000abcd"},
            "took its candidates from run 20270112T150000000Z-0000abcd, not the "
            "counted run `{counted}`",
            id="another-run",
        ),
        pytest.param(
            {"counted_run_id": "a\nb"},
            "took its candidates from run a\\x0ab, not the counted run `{counted}`",
            id="forged",
        ),
        pytest.param(
            {},
            "does not say which run its candidates came from, not the counted run "
            "`{counted}`",
            id="no-id",
        ),
        pytest.param(
            {"counted_run_id": 7},
            "does not say which run its candidates came from, not the counted run "
            "`{counted}`",
            id="id-not-text",
        ),
        pytest.param(
            "complete",
            "does not say which run its candidates came from, not the counted run "
            "`{counted}`",
            id="block-not-an-object",
        ),
    ],
)
def test_a_forward_run_that_took_its_candidates_elsewhere_gets_no_verdict(
    start_forward, why, fake, verifies
):
    digest, counted = counted_plan(fake)
    run_id = seed_forward(fake, digest, start_forward=start_forward)
    why = why.format(counted=counted)

    result = study_report_now()

    assert result.problems == 1
    part = forward_part(result.text)
    assert f"- forward verdict: not computed: run `{run_id}` {why}" in part
    assert listed(part, run_id).endswith(f": it {why}; the verdict's run")
    assert not any(line.startswith("- candidate ") for line in part)


def test_the_report_lists_a_studys_runs_once(fake, verifies):
    digest, _ = counted_plan(fake)
    seed_forward(fake, digest)
    before = len(fake.calls)

    result = study_report_now()

    assert "- forward verdict from run " in "\n".join(forward_part(result.text))
    prefixes = [
        key
        for operation, key, _ in fake.calls[before:]
        if operation == "list_objects_v2"
    ]
    assert prefixes.count(records.runs_prefix(STUDY)) == 1
