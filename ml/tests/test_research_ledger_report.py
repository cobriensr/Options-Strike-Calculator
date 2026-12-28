"""The research ledger's record reader (`records`) and the `report` command.

`report <study>` prints every run behind a study from the ledger alone, so the
owner can see what was tried before a finding is traded. Every test runs the real
CLI and the real `LedgerStore` against the in-memory `ledger_fakes.FakeS3` the
conftest's autouse `ledger_store` fixture hands out. Runs are made with the real
`research_run` and `scheduled_run`, with `ledger._git` fixed so none asks git;
a record the helper never writes is seeded straight into the fake. The clock is
`cli._now`, which the report reads through. Everything here is made up, and
nothing reaches R2.
"""

from __future__ import annotations

import contextlib
import io
import json
import sys
import unicodedata
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from ledger_fakes import FakeS3, client_error

from research_ledger import cli, constants, ledger, records, registry, report, store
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
            "- Runs: 1 (exploratory 1, scheduled 0, confirmatory 0); ok 1, error 0, "
            "interrupted 0, running 0, abandoned 0, unreadable 0",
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
    assert "(exploratory 0, scheduled 1, confirmatory 0)" in summary_of(out)[0]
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
        "- Runs: 1 (exploratory 0, scheduled 0, confirmatory 0, unreadable 1); ok 1,"
    )


def test_a_confirmatory_run_is_counted_before_the_helper_can_write_one(
    seeded, fake, capsys
):
    run_id = seeded(T0)
    forge(fake, run_id, "start.json", mode="confirmatory")

    code, out, _ = run_report(capsys)

    assert code == 0
    assert "(exploratory 0, scheduled 0, confirmatory 1)" in summary_of(out)[0]
    assert "- mode: confirmatory" in section_of(out, run_id)


# ── text from a record cannot forge report lines ────────────────────────────


def test_untrusted_text_cannot_forge_report_lines(seeded, fake, capsys):
    run_id = seeded(T0, raises=RuntimeError("boom\rforged: ok"))
    add_note(fake, run_id, "\x1b[1A\x1b[2K")
    add_note(
        fake,
        run_id,
        "\n### Run 4 of 4: x\n- status: ok ## Summary\x85- Runs: 0",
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
