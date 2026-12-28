"""The conftest's in-memory research ledger: what every test starts with.

The conftest (ml/conftest.py, and its twin in scripts/) patches
`research_ledger.store.open_store` and `research_ledger.envfiles.read_env_files`
for the whole session and gives each test a fresh store. These tests prove that
patching, the marker that undoes it, `ledger_fakes.offline_ledger` that does it,
`ledger_fakes.runs`, `the_run`, `spy_on_observe_dates` and the block's inert path.
Every slug and path here is made up; nothing reaches R2.
"""

from __future__ import annotations

import ast
import os
import shutil
import subprocess
import sys
import textwrap
import types
from datetime import date, timedelta
from pathlib import Path

import ledger_fakes
import pytest
from ledger_fakes import HOLDER, FakeS3, make_store, runs

from research_ledger import (
    constants,
    envfiles,
    ledger,
    registry,
    research_run,
    store,
)
from research_ledger.store import LedgerUnavailable

ML_ROOT = Path(__file__).resolve().parents[1]
SLUG = "demo-study"
MODULE_SLUG = "demo-module-study"
CHILD_VARIABLES = (constants.PARENT_RUN_ENV, constants.CHILD_SUMMARY_ENV)


def register(monkeypatch: pytest.MonkeyPatch, slug: str) -> None:
    study = registry.Study(slug=slug, entry_files=(), modules=(), make_targets=())
    monkeypatch.setitem(registry.STUDIES, slug, study)


@pytest.fixture(autouse=True)
def demo_study_is_registered(monkeypatch: pytest.MonkeyPatch) -> None:
    register(monkeypatch, SLUG)


def no_secrets(patches: pytest.MonkeyPatch) -> None:
    """The real environment holds secrets; none may collide with a run's record.

    A value of `REDACTION_MIN_LENGTH` characters or more that appears in the
    study slug, the argv, the host name or a git head would refuse the run.
    """
    patches.setattr("research_ledger.redact.secret_values", lambda: {})


@pytest.fixture(autouse=True)
def no_secrets_in_a_test(monkeypatch: pytest.MonkeyPatch) -> None:
    no_secrets(monkeypatch)


# ── what a test starts with ─────────────────────────────────────────────────


def test_a_test_may_write_anything_to_its_own_store(ledger_store):
    ledger_store.client.seed("research-ledger/runs/leftover/x.json", b"{}")

    assert HOLDER.current is ledger_store


@pytest.mark.real_ledger_store
def test_a_marked_test_gets_the_real_open_store_and_env_reader(ledger_store):
    assert ledger_store is None
    assert store.open_store is HOLDER.originals["open_store"]
    assert envfiles.read_env_files is HOLDER.originals["read_env_files"]
    # Both are the package's own functions, not the session's stand-ins.
    assert store.open_store.__module__ == "research_ledger.store"
    assert envfiles.read_env_files.__module__ == "research_ledger.envfiles"
    # Still inside a test run, so the real open_store refuses, before any file read.
    with pytest.raises(LedgerUnavailable, match="may not open the real ledger store"):
        store.open_store()


def test_each_test_starts_with_only_the_canaries(ledger_store):
    assert set(ledger_store.client.objects) == set(constants.CANARY_KEYS)
    assert len(ledger_store.client.objects) == 3
    assert isinstance(ledger_store.client, FakeS3)
    assert ledger_store.client.calls == []
    # The stand-ins are back after the marked test above, and hand out this store.
    assert store.open_store() is ledger_store
    assert HOLDER.current is ledger_store
    assert envfiles.read_env_files() == []
    assert store.open_store is not HOLDER.originals["open_store"]


def test_the_real_functions_are_kept_aside_for_the_marker():
    assert HOLDER.originals["open_store"].__module__ == "research_ledger.store"
    assert HOLDER.originals["read_env_files"].__module__ == "research_ledger.envfiles"


def test_no_test_module_imports_a_fixture_that_shadows_the_conftests():
    """An imported `ledger_store` overrides the autouse one in its whole module."""
    assert not hasattr(ledger_fakes, "ledger_store")
    importers = [
        path.name
        for path in sorted(Path(__file__).parent.glob("*.py"))
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
        if isinstance(node, ast.ImportFrom)
        and node.module == "ledger_fakes"
        and any(alias.name == "ledger_store" for alias in node.names)
    ]
    assert importers == []


def test_a_report_under_pytests_temp_folder_can_be_attached(ledger_store, tmp_path):
    report = tmp_path / "report.md"
    report.write_text("# a made-up report\n", encoding="utf-8")

    with research_run(SLUG, params={}, declared_window=(None, None), seed=None) as run:
        run.attach(report)

    [(_, finish)] = runs(ledger_store.client, SLUG)
    assert [item["name"] for item in finish["attachments"]] == ["report.md"]


# ── module-scoped fixtures ──────────────────────────────────────────────────


@pytest.fixture(scope="module")
def module_run_id() -> str:
    """A run opened by a module-scoped fixture, as `test_pin_golden.py` does.

    The file's function-scoped registration of `demo-study` runs too late for it,
    so it registers its own slug, and undoes that when it is done.
    """
    with pytest.MonkeyPatch.context() as patches:
        no_secrets(patches)
        study = registry.Study(
            slug=MODULE_SLUG, entry_files=(), modules=(), make_targets=()
        )
        patches.setitem(registry.STUDIES, MODULE_SLUG, study)
        with research_run(
            MODULE_SLUG, params={}, declared_window=(None, None), seed=None
        ) as run:
            run_id = run.run_id
    return run_id


def test_a_module_scoped_fixture_run_writes_to_the_fallback_store(
    module_run_id, ledger_store
):
    # No DatabaseAccessBlocked and no LedgerUnavailable reached here: the fixture
    # ran, before this test's own store existed.
    start_key = f"research-ledger/runs/{MODULE_SLUG}/{module_run_id}/start.json"

    assert start_key in HOLDER.fallback.client.objects
    assert HOLDER.fallback is not ledger_store
    assert start_key not in ledger_store.client.objects


@pytest.fixture(scope="module")
def own_ledger_run() -> tuple[object, str, object]:
    """A run opened by a module-scoped fixture inside `ledger_fakes.own_ledger`: the
    store that was current, the run's id and the store the block gave."""
    with pytest.MonkeyPatch.context() as patches:
        no_secrets(patches)
        study = registry.Study(
            slug=MODULE_SLUG, entry_files=(), modules=(), make_targets=()
        )
        patches.setitem(registry.STUDIES, MODULE_SLUG, study)
        before = HOLDER.current
        with ledger_fakes.own_ledger() as own:
            with research_run(
                MODULE_SLUG, params={}, declared_window=(None, None), seed=None
            ) as run:
                run_id = run.run_id
        assert HOLDER.current is before
    return before, run_id, own


def test_a_module_scoped_run_inside_own_ledger_lands_in_a_store_of_its_own(
    own_ledger_run, ledger_store
):
    before, run_id, own = own_ledger_run
    start_key = f"research-ledger/runs/{MODULE_SLUG}/{run_id}/start.json"

    assert start_key in own.client.objects
    assert own is not before
    assert own is not HOLDER.fallback
    assert start_key not in HOLDER.fallback.client.objects
    assert start_key not in ledger_store.client.objects
    assert len(runs(own.client, MODULE_SLUG)) == 1


@pytest.mark.parametrize("raising", [False, True], ids=["clean exit", "an error"])
def test_own_ledger_gives_the_current_store_back(raising):
    before = HOLDER.current

    def block() -> None:
        with ledger_fakes.own_ledger() as own:
            assert HOLDER.current is own
            assert store.open_store() is own
            assert set(own.client.objects) == set(constants.CANARY_KEYS)
            if raising:
                raise RuntimeError("the block failed")

    if raising:
        with pytest.raises(RuntimeError, match="the block failed"):
            block()
    else:
        block()

    assert HOLDER.current is before


# ── ledger_fakes.offline_ledger ─────────────────────────────────────────────


def stand_ins():
    return (
        store.open_store,
        envfiles.read_env_files,
        constants.ATTACHMENT_ROOTS,
        HOLDER.current,
        HOLDER.fallback,
        HOLDER.originals,
    )


@pytest.mark.parametrize("raising", [False, True], ids=["clean exit", "an error"])
def test_offline_ledger_patches_inside_and_restores_everything_on_exit(
    monkeypatch, tmp_path, raising
):
    for name in CHILD_VARIABLES:
        monkeypatch.setenv(name, f"set-by-this-test-{name}")
    before = stand_ins()
    extra = (tmp_path / "extra").resolve()

    def block() -> None:
        with ledger_fakes.offline_ledger((extra,)) as holder:
            assert holder is HOLDER
            assert holder.originals == {
                "open_store": before[0],
                "read_env_files": before[1],
            }
            assert constants.ATTACHMENT_ROOTS == (*before[2], extra)
            assert [name in os.environ for name in CHILD_VARIABLES] == [False, False]
            assert store.open_store() is holder.current
            assert holder.current is holder.fallback
            assert set(holder.current.client.objects) == set(constants.CANARY_KEYS)
            assert holder.current is not before[3]
            assert envfiles.read_env_files() == []
            if raising:
                raise RuntimeError("the block failed")

    if raising:
        with pytest.raises(RuntimeError, match="the block failed"):
            block()
    else:
        block()

    assert all(a is b for a, b in zip(stand_ins(), before, strict=True))
    assert [os.environ[name] for name in CHILD_VARIABLES] == [
        f"set-by-this-test-{name}" for name in CHILD_VARIABLES
    ]


def test_offline_ledger_adds_no_attachment_root_by_default():
    before = constants.ATTACHMENT_ROOTS

    with ledger_fakes.offline_ledger():
        assert constants.ATTACHMENT_ROOTS == before

    assert constants.ATTACHMENT_ROOTS == before


# ── ledger_fakes.remember_repo_modules and remember_git ─────────────────────


class Counted:
    """A stand-in for one of the ledger's scans that counts its calls."""

    def __init__(self, answer):
        self.answer = answer
        self.calls: list[tuple] = []

    def __call__(self, *args):
        self.calls.append(args)
        return self.answer() if callable(self.answer) else self.answer


MODULES = {"ml/src/study.py": "a" * 40}


def put_module(monkeypatch, name: str, file) -> types.ModuleType:
    module = types.ModuleType(name)
    module.__file__ = file
    monkeypatch.setitem(sys.modules, name, module)
    return module


def test_the_module_scan_runs_once_while_nothing_it_reads_has_changed():
    scan = Counted(MODULES)
    remembered = ledger_fakes.remember_repo_modules(scan)

    first, second = remembered(), remembered()

    assert first == second == MODULES
    assert len(scan.calls) == 1


def test_the_module_scan_is_copied_so_a_caller_cannot_change_the_next_answer():
    remembered = ledger_fakes.remember_repo_modules(Counted(MODULES))

    remembered()["ml/src/other.py"] = "b" * 40

    assert remembered() == MODULES
    assert MODULES == {"ml/src/study.py": "a" * 40}


def test_the_module_scan_runs_again_for_another_repo_root(monkeypatch, tmp_path):
    scan = Counted(MODULES)
    remembered = ledger_fakes.remember_repo_modules(scan)
    remembered()

    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    remembered()
    remembered()

    assert len(scan.calls) == 2


def test_the_module_scan_runs_again_when_a_module_arrives_or_changes_its_file(
    monkeypatch,
):
    scan = Counted(MODULES)
    remembered = ledger_fakes.remember_repo_modules(scan)
    remembered()

    module = put_module(monkeypatch, "demo_remembered", "elsewhere/one.py")
    remembered()
    remembered()
    assert len(scan.calls) == 2

    module.__file__ = "elsewhere/two.py"
    remembered()
    assert len(scan.calls) == 3

    monkeypatch.delitem(sys.modules, "demo_remembered")
    remembered()  # the modules it began with: still kept
    assert len(scan.calls) == 3


class NoFile(types.ModuleType):
    @property
    def __file__(self):
        raise RuntimeError("a lazy module that cannot say")


def test_the_module_scan_reads_a_module_with_no_file_or_a_file_it_cannot_read(
    monkeypatch,
):
    scan = Counted(MODULES)
    remembered = ledger_fakes.remember_repo_modules(scan)
    monkeypatch.setitem(sys.modules, "demo_no_file", types.ModuleType("demo_no_file"))
    monkeypatch.setitem(sys.modules, "demo_raises", NoFile("demo_raises"))
    monkeypatch.setitem(sys.modules, "demo_blocked", None)
    put_module(monkeypatch, "demo_none_file", None)

    assert remembered() == MODULES
    assert remembered() == MODULES
    assert len(scan.calls) == 1


def test_the_scans_kept_are_bounded_and_the_oldest_goes_first(monkeypatch, tmp_path):
    scan = Counted(MODULES)
    remembered = ledger_fakes.remember_repo_modules(scan)
    roots = [tmp_path / str(n) for n in range(ledger_fakes._ANSWERS_KEPT + 1)]
    for root in roots:
        monkeypatch.setattr(constants, "REPO_ROOT", root)
        remembered()
    assert len(scan.calls) == len(roots)

    monkeypatch.setattr(constants, "REPO_ROOT", roots[-1])
    remembered()  # the newest is still kept
    assert len(scan.calls) == len(roots)

    monkeypatch.setattr(constants, "REPO_ROOT", roots[0])
    remembered()  # the first was dropped for the ninth
    assert len(scan.calls) == len(roots) + 1


def test_git_is_asked_once_for_each_question_of_a_checkout():
    git = Counted(lambda: "a" * 40)
    remembered = ledger_fakes.remember_git(git)

    head = remembered("rev-parse", "HEAD"), remembered("rev-parse", "HEAD")
    status = remembered("status", "--porcelain=v1")

    assert head == ("a" * 40, "a" * 40)
    assert status == "a" * 40
    assert git.calls == [("rev-parse", "HEAD"), ("status", "--porcelain=v1")]


def test_a_git_that_failed_is_not_asked_again_either():
    git = Counted(None)
    remembered = ledger_fakes.remember_git(git)

    assert (remembered("rev-parse", "HEAD"), remembered("rev-parse", "HEAD")) == (
        None,
        None,
    )
    assert len(git.calls) == 1


def test_git_is_asked_again_for_another_repo_root_or_other_git_variables(
    monkeypatch, tmp_path
):
    git = Counted("x")
    remembered = ledger_fakes.remember_git(git)
    remembered("status")

    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    remembered("status")
    remembered("status")
    assert len(git.calls) == 2

    monkeypatch.setenv("GIT_DIR", str(tmp_path / ".git"))
    remembered("status")
    remembered("status")
    assert len(git.calls) == 3

    monkeypatch.setenv("GITHUB_SHA", "1" * 40)  # CI sets it; git does not read it
    remembered("status")
    assert len(git.calls) == 3


def test_git_is_asked_again_when_path_changes_or_goes(monkeypatch, tmp_path):
    """PATH decides which git runs, and the real `_git` hands git all of os.environ."""
    git = Counted("x")
    remembered = ledger_fakes.remember_git(git)
    remembered("status")

    monkeypatch.setenv("PATH", str(tmp_path))
    remembered("status")
    remembered("status")
    assert len(git.calls) == 2

    monkeypatch.delenv("PATH")
    remembered("status")
    remembered("status")
    assert len(git.calls) == 3

    monkeypatch.setenv("PATH", str(tmp_path))  # back to an answer it already holds
    remembered("status")
    assert len(git.calls) == 3


def test_a_patched_subprocess_run_gets_every_question_and_nothing_is_kept(
    monkeypatch,
):
    git = Counted("x")
    remembered = ledger_fakes.remember_git(git)
    remembered("status")
    with monkeypatch.context() as patches:
        patches.setattr(ledger.subprocess, "run", lambda *args, **kwargs: None)
        remembered("status")
        remembered("status")

    assert len(git.calls) == 3
    remembered("status")  # back to the genuine run: the first answer is still there
    assert len(git.calls) == 3


def test_offline_ledger_keeps_the_scans_and_puts_the_ledgers_own_back():
    scan, git = ledger._repo_modules, ledger._git

    with ledger_fakes.offline_ledger():
        assert ledger._repo_modules is not scan
        assert ledger._git is not git
        # The real functions stay reachable, for a test that must run them as they are
        assert ledger._repo_modules.__wrapped__ is scan
        assert ledger._git.__wrapped__ is git

    assert (ledger._repo_modules, ledger._git) == (scan, git)


def test_two_runs_of_an_offline_ledger_scan_the_modules_and_ask_git_once(monkeypatch):
    modules = Counted(MODULES)
    git = Counted(lambda: "c" * 40)
    monkeypatch.setattr(ledger, "_repo_modules", modules)
    monkeypatch.setattr(ledger, "_git", git)

    with ledger_fakes.offline_ledger() as holder:
        for _ in range(2):
            with research_run(SLUG, params={}, declared_window=(None, None), seed=None):
                pass
        found = runs(holder.current.client, SLUG)

    assert [finish["modules"] for _, finish in found] == [MODULES, MODULES]
    assert [start["git"]["head"] for start, _ in found] == ["c" * 40, "c" * 40]
    assert len(modules.calls) == 1
    assert [args[0] for args in git.calls] == ["rev-parse", "status"]


# ── ledger_fakes.runs ───────────────────────────────────────────────────────


def put_run(fake: FakeS3, study: str, run_id: str, *, finish: bool = True) -> None:
    prefix = f"research-ledger/runs/{study}/{run_id}/"
    body = b'{"run_id":"%s"}' % run_id.encode()
    fake.put_object(Key=prefix + "start.json", Body=body)
    if finish:
        fake.put_object(Key=prefix + "finish.json", Body=b'{"status":"ok"}')


def test_runs_gives_each_start_with_its_finish_in_last_modified_order(ledger_store):
    fake = ledger_store.client
    # Written in the order b, a, c: the run ids sort the other way round.
    put_run(fake, SLUG, "20261222T000000002Z-bbbbbbbb")
    put_run(fake, SLUG, "20261222T000000001Z-aaaaaaaa")
    put_run(fake, SLUG, "20261222T000000003Z-cccccccc", finish=False)

    found = runs(fake, SLUG)

    assert [start["run_id"] for start, _ in found] == [
        "20261222T000000002Z-bbbbbbbb",
        "20261222T000000001Z-aaaaaaaa",
        "20261222T000000003Z-cccccccc",
    ]
    assert [finish for _, finish in found] == [{"status": "ok"}, {"status": "ok"}, None]


def test_runs_follows_the_clock_not_the_key_order(ledger_store):
    fake = ledger_store.client
    put_run(fake, SLUG, "20261222T000000001Z-aaaaaaaa")
    fake.now += timedelta(days=-1)  # the next write is stamped earlier
    put_run(fake, SLUG, "20261222T000000002Z-bbbbbbbb")

    assert [start["run_id"] for start, _ in runs(fake, SLUG)] == [
        "20261222T000000002Z-bbbbbbbb",
        "20261222T000000001Z-aaaaaaaa",
    ]


def test_runs_ignores_other_studies_and_files_under_a_run(ledger_store):
    fake = ledger_store.client
    put_run(fake, SLUG, "20261222T000000001Z-aaaaaaaa")
    put_run(fake, "other-study", "20261222T000000002Z-bbbbbbbb")
    own = f"research-ledger/runs/{SLUG}/20261222T000000001Z-aaaaaaaa/"
    fake.put_object(Key=own + "files/start.json", Body=b'{"run_id":"a file"}')
    fake.put_object(Key=own + "notes/1-aa.json", Body=b'{"run_id":"a note"}')
    longer = f"research-ledger/runs/{SLUG}-2/20261222T000000003Z-cccccccc/start.json"
    fake.put_object(Key=longer, Body=b'{"run_id":"a longer slug"}')

    found = runs(fake, SLUG)

    assert [start["run_id"] for start, _ in found] == ["20261222T000000001Z-aaaaaaaa"]
    assert runs(fake, "never-ran") == []


def test_runs_reads_what_a_real_run_wrote(ledger_store):
    with research_run(SLUG, params={}, declared_window=(None, None), seed=None) as run:
        run_id = run.run_id

    [(start, finish)] = runs(ledger_store.client, SLUG)

    assert (start["run_id"], finish["run_id"]) == (run_id, run_id)
    assert (start["study"], finish["status"]) == (SLUG, "ok")


def test_the_run_gives_the_start_and_finish_of_the_one_run(ledger_store):
    with research_run(SLUG, params={}, declared_window=(None, None), seed=None) as run:
        run_id = run.run_id

    start, finish = ledger_fakes.the_run(ledger_store, SLUG)

    assert (start["run_id"], finish["run_id"]) == (run_id, run_id)
    assert (start["study"], finish["status"]) == (SLUG, "ok")


def test_the_run_refuses_no_run_two_runs_and_a_run_with_no_finish(ledger_store):
    fake = ledger_store.client
    with pytest.raises(ValueError):
        ledger_fakes.the_run(ledger_store, SLUG)

    put_run(fake, SLUG, "20261222T000000001Z-aaaaaaaa", finish=False)
    with pytest.raises(AssertionError):
        ledger_fakes.the_run(ledger_store, SLUG)

    put_run(fake, SLUG, "20261222T000000002Z-bbbbbbbb")
    with pytest.raises(ValueError):
        ledger_fakes.the_run(ledger_store, SLUG)


def test_spy_on_observe_dates_lists_what_each_call_was_given_and_the_real_method_still_runs(
    ledger_store, monkeypatch
):
    seen = ledger_fakes.spy_on_observe_dates(monkeypatch)

    with research_run(SLUG, params={}, declared_window=(None, None), seed=None) as run:
        # A one-shot iterator: whatever reads it first leaves nothing for the next reader.
        run.observe_dates(iter([date(2026, 1, 2), date(2026, 1, 5)]))
        run.observe_dates(["2026-01-09"])

    # The spy took the values out of the iterator, and the real method still got them: the
    # window holds the days of both calls.
    assert seen == [[date(2026, 1, 2), date(2026, 1, 5)], ["2026-01-09"]]
    [(_, finish)] = runs(ledger_store.client, SLUG)
    assert finish["observed_window"] == {"start": "2026-01-02", "end": "2026-01-09"}


def test_make_store_gives_each_caller_its_own_fake():
    first, second = make_store()[0], make_store()[0]

    first.client.seed("research-ledger/runs/x/y.json", b"{}")

    assert first.client is not second.client
    assert set(second.client.objects) == set(constants.CANARY_KEYS)


# ── the block is inert without the package ──────────────────────────────────


def test_the_ledger_block_is_inert_in_a_folder_without_the_package(tmp_path):
    """The guard's self-tests copy only the conftest into an empty folder."""
    shutil.copy(ML_ROOT / "conftest.py", tmp_path)
    (tmp_path / "test_probe.py").write_text(
        textwrap.dedent(
            """
            import sys

            import pytest

            def test_nothing_was_loaded_patched_or_added(ledger_store):
                assert ledger_store is None
                assert "ledger_fakes" not in sys.modules
                assert "research_ledger" not in sys.modules
                with pytest.raises(ImportError):
                    import research_ledger
            """
        ),
        encoding="utf-8",
    )
    env = {name: value for name, value in os.environ.items() if name != "PYTHONPATH"}

    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-p",
            "no:cacheprovider",
            "--rootdir",
            str(tmp_path),
            str(tmp_path),
        ],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=180,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert "1 passed" in result.stdout
