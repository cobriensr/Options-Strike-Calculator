"""Wiring rule 8: a wired study imports the ledger when a person starts it.

pytest puts `ml/src` on `sys.path` for every test (the conftest does), so a
test that imports a study never shows that the study, started the way a person
starts it, can find `research_ledger`. Each case here starts one entry file or one
`python -m` name in a fresh interpreter, in an empty folder with `PYTHONPATH`
removed, the way a person would: a file with its own folder first on `sys.path`, a
`src.` module from `ml/`, a module name without the `src.` prefix from `ml/src`
(from `ml/` it could never be found). It imports the entry's top level, under a
name other than `__main__` so `main()` never runs, and then asks whether
`research_ledger` was imported.

A file case is dropped only when the same study lists the file's `src.` name (its
path under `ml/`, `/` to `.`, `.py` dropped): the module case covers it. Listing
the bare name, or the package a `__main__.py` sits in, leaves the file case.

The parametrized test below collects one case per entry file or module name of every
study in `registry.STUDIES`, so each study wired later is probed from the commit that
adds it. The self-tests prove the probe and the case list on made-up input.

The last tests check `capture_pin_goldens.py`, which runs `pin_analysis.main()` on
an old commit outside pytest and so gets no conftest ledger fake. It is never run
here: its source is read, and the pattern it uses is run on a stand-in study.

This file is not one of the `test_research_ledger_*.py` files: CI's nightly job runs
those under nightly's venv, which lacks sklearn and the other imports a study needs.
"""

from __future__ import annotations

import ast
import os
import subprocess
import sys
import textwrap
from pathlib import Path
from typing import NamedTuple

import pytest
from study_paths import src_dotted_form

from research_ledger import constants, registry

ML_ROOT = Path(__file__).resolve().parents[1]
PROBE_TIMEOUT_SECONDS = 180

# Run as `python -c`, with the arguments `kind target folder`. `sys.path[0]` is
# set the way `python <file>` or `python -m <name>` would set it. The module runs
# as `ledger_import_check`, never `__main__`, so no `main()` starts. `alter_sys`
# registers it under that name, which a top-level `@dataclass` needs to find its
# module (`run_path` does so already).
PROBE = textwrap.dedent(
    """
    import runpy
    import sys

    kind, target, folder = sys.argv[1:4]
    sys.path[0] = folder
    if kind == "file":
        runpy.run_path(target, run_name="ledger_import_check")
    else:
        runpy.run_module(target, run_name="ledger_import_check", alter_sys=True)
    if "research_ledger" not in sys.modules:
        sys.exit("research_ledger was not imported")
    """
)

# What a wired study's first lines do (Wiring rule 8), for the stand-in scripts.
APPEND_ML_SRC = f"import sys\nsys.path.append({str(ML_ROOT / 'src')!r})\n"


class Case(NamedTuple):
    """One way a person starts a study: an entry file or a `python -m` name."""

    slug: str
    kind: str
    target: str


def file_path(target: str) -> Path:
    """An entry file on disk: the registry holds it relative to the repo.

    A made-up script given as an absolute path keeps it: `Path / absolute` is the
    absolute path.
    """
    return constants.REPO_ROOT / target


def start_folder(kind: str, target: str) -> Path:
    """What `sys.path[0]` is when a person starts the target the usual way.

    A file puts its own folder first. `python -m src.a.b` runs from `ml/`; a name
    without the `src.` prefix runs from `ml/src`.
    """
    if kind == "file":
        return file_path(target).parent
    return ML_ROOT if target.startswith("src.") else ML_ROOT / "src"


def cases() -> list[Case]:
    """Each entry file and each module of every study in the registry.

    A file whose `src.` name (its path under `ml/`, `/` to `.`, `.py` dropped) the
    same study lists as a module is only ever run with `-m`: it may import its
    sibling as `src.a.b`, which a file start cannot find. The module case covers
    it and the file case is dropped. A bare `a.b`, or the name of the package a
    `__main__.py` or `__init__.py` sits in, does not drop the file.
    """
    found: list[Case] = []
    for study in registry.STUDIES.values():
        for entry in study.entry_files:
            dotted = src_dotted_form(entry)
            if dotted is None or dotted not in study.modules:
                found.append(Case(study.slug, "file", entry))
        found.extend(Case(study.slug, "module", name) for name in study.modules)
    return found


def run_probe(
    kind: str, target: str, tmp_path: Path
) -> subprocess.CompletedProcess[str]:
    """Start the target in a fresh interpreter, in `tmp_path`, with no PYTHONPATH.

    The child runs from `tmp_path`, so a file is passed by its full path: a path
    relative to the repo would be looked up under that folder.
    """
    env = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
    argument = str(file_path(target)) if kind == "file" else target
    return subprocess.run(
        [sys.executable, "-c", PROBE, kind, argument, str(start_folder(kind, target))],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=PROBE_TIMEOUT_SECONDS,
        check=False,
    )


def check_case(case: Case, cwd: Path) -> None:
    """Start the case from `cwd`; fail unless it imported the ledger."""
    done = run_probe(case.kind, case.target, cwd)

    assert done.returncode == 0, f"{case.slug}: {case.target}\n{done.stderr}"


@pytest.mark.parametrize("case", cases(), ids=lambda case: ":".join(case))
def test_a_wired_study_imports_the_ledger_when_a_person_starts_it(case, tmp_path):
    check_case(case, tmp_path)


# ── the probe, on stand-in scripts ──────────────────────────────────────────


def write_script(tmp_path: Path, text: str) -> str:
    script = tmp_path / "standin.py"
    script.write_text(text, encoding="utf-8")
    return str(script)


def test_the_probe_fails_a_script_that_cannot_find_the_ledger(tmp_path):
    script = write_script(tmp_path, "import research_ledger\n")

    done = run_probe("file", script, tmp_path)

    assert done.returncode != 0
    assert "ModuleNotFoundError" in done.stderr


def test_the_probe_passes_a_script_that_appends_ml_src(tmp_path):
    script = write_script(tmp_path, APPEND_ML_SRC + "import research_ledger\n")

    done = run_probe("file", script, tmp_path)

    assert done.returncode == 0, done.stderr


def test_the_probe_fails_a_script_that_never_imports_the_ledger(tmp_path):
    script = write_script(tmp_path, APPEND_ML_SRC + "x = 1\n")

    done = run_probe("file", script, tmp_path)

    assert done.returncode != 0
    assert "research_ledger was not imported" in done.stderr


def test_the_probe_ignores_the_callers_pythonpath(tmp_path, monkeypatch):
    monkeypatch.setenv("PYTHONPATH", str(ML_ROOT / "src"))
    script = write_script(tmp_path, "import research_ledger\n")

    done = run_probe("file", script, tmp_path)

    assert done.returncode != 0
    assert "ModuleNotFoundError" in done.stderr


def test_the_probe_does_not_run_main(tmp_path):
    script = write_script(
        tmp_path,
        APPEND_ML_SRC
        + "import research_ledger\n"
        + 'if __name__ == "__main__":\n    raise SystemExit("main ran")\n',
    )

    done = run_probe("file", script, tmp_path)

    assert done.returncode == 0, done.stderr


def test_the_probe_runs_a_script_with_a_top_level_dataclass(tmp_path):
    script = write_script(
        tmp_path,
        "from __future__ import annotations\n"
        + APPEND_ML_SRC
        + "import research_ledger\n"
        + "from dataclasses import dataclass\n\n\n"
        + "@dataclass\nclass Row:\n    value: int\n",
    )

    done = run_probe("file", script, tmp_path)

    assert done.returncode == 0, done.stderr


def test_the_probe_starts_a_module_with_ml_first_on_the_path(tmp_path):
    # `src.research_ledger.registry` is found from `ml/`, and the package refuses
    # to load under that name: the failure is its own message, not a missing `src`.
    done = run_probe("module", "src.research_ledger.registry", tmp_path)

    assert done.returncode != 0
    assert "must be imported as research_ledger, not as src.research_ledger" in (
        done.stderr
    )
    assert "No module named 'src'" not in done.stderr


def test_the_probe_starts_a_bare_module_name_from_ml_src(tmp_path):
    done = run_probe("module", "research_ledger.registry", tmp_path)

    assert done.returncode == 0, done.stderr


# ── the cases, on made-up studies ───────────────────────────────────────────


def register(
    monkeypatch: pytest.MonkeyPatch,
    slug: str,
    entry_files: tuple[str, ...],
    modules: tuple[str, ...],
) -> None:
    study = registry.Study(
        slug=slug, entry_files=entry_files, modules=modules, make_targets=()
    )
    monkeypatch.setitem(registry.STUDIES, slug, study)


@pytest.fixture
def empty_registry(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(registry, "STUDIES", {})


@pytest.fixture
def made_up_repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A repo of its own, away from the folder the probe starts in."""
    repo = tmp_path / "repo"
    (repo / "ml" / "src" / "demo").mkdir(parents=True)
    (tmp_path / "empty").mkdir()
    monkeypatch.setattr(constants, "REPO_ROOT", repo)
    return repo


def test_a_repo_relative_entry_file_starts_from_a_folder_that_is_not_the_repo(
    empty_registry, made_up_repo, monkeypatch, tmp_path
):
    # What the registry holds: a path relative to the repo, never an absolute one.
    entry = "ml/src/demo/entry.py"
    (made_up_repo / entry).write_text(
        APPEND_ML_SRC + "import research_ledger\n", encoding="utf-8"
    )
    register(monkeypatch, "demo-a", (entry,), ())

    found = cases()

    assert found == [Case("demo-a", "file", entry)]
    for case in found:
        check_case(case, tmp_path / "empty")


def test_an_entry_file_that_never_imports_the_ledger_fails_its_case(
    empty_registry, made_up_repo, monkeypatch, tmp_path
):
    entry = "ml/src/demo/entry.py"
    (made_up_repo / entry).write_text(APPEND_ML_SRC + "x = 1\n", encoding="utf-8")
    register(monkeypatch, "demo-a", (entry,), ())

    [case] = cases()

    with pytest.raises(AssertionError, match="research_ledger was not imported"):
        check_case(case, tmp_path / "empty")


def test_no_study_means_no_cases(empty_registry):
    assert cases() == []


def test_every_entry_file_and_module_is_a_case(empty_registry, monkeypatch):
    register(monkeypatch, "demo-a", ("ml/src/demo/a.py", "ml/tests/helper.py"), ())
    register(monkeypatch, "demo-b", (), ("src.demo.b", "demo.c"))

    assert cases() == [
        Case("demo-a", "file", "ml/src/demo/a.py"),
        Case("demo-a", "file", "ml/tests/helper.py"),
        Case("demo-b", "module", "src.demo.b"),
        Case("demo-b", "module", "demo.c"),
    ]


@pytest.mark.parametrize(
    ("entry", "module"),
    [
        ("ml/src/demo/a.py", "src.demo.a"),
        ("ml/src/demo/pkg/__main__.py", "src.demo.pkg.__main__"),
        ("ml/src/demo/pkg/__init__.py", "src.demo.pkg.__init__"),
    ],
)
def test_a_file_whose_src_name_the_study_lists_is_checked_only_as_the_module(
    empty_registry, monkeypatch, entry, module
):
    register(monkeypatch, "demo-a", (entry,), (module,))

    assert cases() == [Case("demo-a", "module", module)]


@pytest.mark.parametrize(
    ("entry", "module"),
    [
        ("ml/src/demo/a.py", "demo.a"),
        ("ml/src/demo/pkg/__main__.py", "src.demo.pkg"),
        ("ml/src/demo/pkg/__main__.py", "demo.pkg"),
        ("ml/src/demo/pkg/__init__.py", "src.demo.pkg"),
        ("ml/src/demo/pkg/__main__.py", "demo.pkg.__main__"),
    ],
)
def test_a_file_the_study_lists_only_by_another_name_keeps_its_file_case(
    empty_registry, monkeypatch, entry, module
):
    register(monkeypatch, "demo-a", (entry,), (module,))

    assert cases() == [
        Case("demo-a", "file", entry),
        Case("demo-a", "module", module),
    ]


@pytest.mark.parametrize(
    ("entry", "module"),
    [("ml/tests/demo.py", "demo"), ("ml/src/demo/run.sh", "demo.run")],
)
def test_a_file_that_is_not_a_python_file_under_ml_src_is_never_dropped(
    empty_registry, monkeypatch, entry, module
):
    register(monkeypatch, "demo-a", (entry,), (module,))

    assert cases() == [
        Case("demo-a", "file", entry),
        Case("demo-a", "module", module),
    ]


def test_a_module_that_names_another_file_does_not_drop_the_file(
    empty_registry, monkeypatch
):
    register(
        monkeypatch,
        "demo-a",
        ("ml/src/demo/a.py", "ml/src/demo/b.py"),
        ("src.demo.b",),
    )

    assert cases() == [
        Case("demo-a", "file", "ml/src/demo/a.py"),
        Case("demo-a", "module", "src.demo.b"),
    ]


@pytest.mark.parametrize(
    ("kind", "target", "folder"),
    [
        ("file", "ml/src/demo/a.py", ML_ROOT / "src" / "demo"),
        ("file", "ml/tests/demo.py", ML_ROOT / "tests"),
        ("module", "src.demo.a", ML_ROOT),
        ("module", "demo.a", ML_ROOT / "src"),
    ],
)
def test_the_start_folder_is_where_a_person_would_start(kind, target, folder):
    assert start_folder(kind, target) == folder


# ── capture_pin_goldens.py ──────────────────────────────────────────────────

CAPTURE = ML_ROOT / "tests" / "capture_pin_goldens.py"
OFFLINE_CALL = "ledger_fakes.offline_ledger((Path(tempfile.gettempdir()),))"
SCENARIOS = "pin_fixtures.GOLDEN_SCENARIOS"


def test_capture_pin_goldens_runs_every_scenario_inside_the_offline_ledger():
    tree = ast.parse(CAPTURE.read_text(encoding="utf-8"))
    loops = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.For) and ast.unparse(node.iter) == SCENARIOS
    ]
    wrapped = [
        loop
        for node in ast.walk(tree)
        if isinstance(node, ast.With)
        and any(ast.unparse(item.context_expr) == OFFLINE_CALL for item in node.items)
        for loop in node.body
        if isinstance(loop, ast.For) and ast.unparse(loop.iter) == SCENARIOS
    ]

    assert len(loops) == 1
    assert wrapped == loops


def test_capture_pin_goldens_imports_the_fake_after_it_sets_the_path():
    tree = ast.parse(CAPTURE.read_text(encoding="utf-8"))
    path_line = next(
        node.lineno
        for node in ast.walk(tree)
        if isinstance(node, ast.Assign)
        and ast.unparse(node.targets[0]) == "sys.path[:0]"
    )
    import_line = next(
        node.lineno
        for node in ast.walk(tree)
        if isinstance(node, ast.Import)
        and [alias.name for alias in node.names] == ["ledger_fakes"]
    )

    assert import_line > path_line


STAND_IN = f"""
import sys
import tempfile
from pathlib import Path

sys.path[:0] = [{str(ML_ROOT / "src")!r}, {str(ML_ROOT / "tests")!r}]
import ledger_fakes
from research_ledger import redact, registry, research_run

# The real environment holds secrets; none may collide with this run's record.
redact.secret_values = lambda: {{}}
registry.STUDIES["demo-capture"] = registry.Study(
    slug="demo-capture", entry_files=(), modules=(), make_targets=()
)
with ledger_fakes.offline_ledger((Path(tempfile.gettempdir()),)):
    with tempfile.TemporaryDirectory() as plot_dir:
        plot = Path(plot_dir) / "plot.png"
        plot.write_bytes(b"not a real png")
        with research_run(
            "demo-capture", params={{}}, declared_window=(None, None), seed=None
        ) as run:
            run.attach(plot)
    [(start, finish)] = ledger_fakes.runs(
        ledger_fakes.HOLDER.current.client, "demo-capture"
    )
    assert [item["name"] for item in finish["attachments"]] == ["plot.png"]
print("attached")
"""


def test_the_offline_ledger_the_capture_script_uses_takes_a_plot_from_the_temp_folder(
    tmp_path,
):
    env = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}

    done = subprocess.run(
        [sys.executable, "-c", STAND_IN],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=PROBE_TIMEOUT_SECONDS,
        check=False,
    )

    assert done.returncode == 0, done.stderr
    assert "attached" in done.stdout
