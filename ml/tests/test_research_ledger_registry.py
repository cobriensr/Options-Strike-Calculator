"""The study registry: the slugs `research_run` accepts, and the checks each entry passes.

Each check below is a plain function over one `Study` (or over the mapping), proven
on a good entry and on a bad one built here, and then run on every real entry in
`registry.STUDIES`, so each later entry is held to every check from the commit that
adds it.

Every slug, path and Makefile line here is made up. The one real file read is
`ml/Makefile`, for the real entries.
"""

from __future__ import annotations

import ast
import os
import posixpath
import re
from collections.abc import Mapping
from datetime import date
from pathlib import Path, PureWindowsPath

import pytest
from study_paths import module_files, src_dotted_form

from research_ledger import constants, registry
from research_ledger.registry import Study
from research_ledger.store import LedgerError

REGISTRY_MESSAGE = (
    "study {slug} is not in research_ledger.registry.STUDIES; "
    "register it in the commit that wires it"
)
MODULE_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*")


# ── the checks every entry passes ───────────────────────────────────────────


def slug_problems(key: str, study: Study) -> list[str]:
    """The slug matches `STUDY_SLUG_RE` and equals its key in `STUDIES`."""
    problems = []
    if not constants.STUDY_SLUG_RE.fullmatch(study.slug):
        problems.append(f"{key}: slug {study.slug!r} does not match the slug pattern")
    if study.slug != key:
        problems.append(f"{key}: slug {study.slug!r} is not its key")
    return problems


def entry_file_problems(study: Study, repo_root: Path) -> list[str]:
    """Each entry file is a repo-relative posix path to a file that exists."""
    problems = []
    for file in study.entry_files:
        windows = PureWindowsPath(file)
        shaped = not (
            "\\" in file
            or windows.drive
            or windows.root
            or posixpath.normpath(file) != file
            or file.split("/")[0] == ".."
        )
        if not shaped:
            problems.append(
                f"{study.slug}: entry file {file!r} is not a repo-relative posix path"
            )
        elif not (repo_root / file).is_file():
            problems.append(f"{study.slug}: entry file {file} does not exist")
    return problems


def shared_entry_file_problems(studies: Mapping[str, Study]) -> list[str]:
    """No entry file belongs to two studies."""
    owners: dict[str, list[str]] = {}
    for key, study in studies.items():
        for file in set(study.entry_files):  # a study may repeat its own file
            owners.setdefault(file, []).append(key)
    return [
        f"entry file {file} belongs to {', '.join(keys)}"
        for file, keys in owners.items()
        if len(keys) > 1
    ]


def module_problems(study: Study) -> list[str]:
    """Each module name maps to one of the study's own entry files."""
    problems = []
    for name in study.modules:
        if not MODULE_RE.fullmatch(name):
            problems.append(f"{study.slug}: module {name!r} is not a dotted name")
        elif not set(module_files(name)) & set(study.entry_files):
            problems.append(
                f"{study.slug}: module {name} maps to none of its entry files"
            )
    return problems


def make_recipes(text: str) -> dict[str, str]:
    """Each target of a Makefile, with its tab-indented recipe lines joined."""
    recipes: dict[str, str] = {}
    target = None
    for line in text.splitlines():
        if line.startswith("\t"):
            if target is not None:
                recipes[target] += line + "\n"
            continue
        found = re.match(r"([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?!=)", line)
        if found:
            target = found.group(1)
            recipes[target] = ""
        elif line.strip() and not line.startswith("#"):
            target = None
    return recipes


def recipe_names(recipe: str, file: str) -> bool:
    """The recipe runs `file`, written as `ml/Makefile` writes it: relative to ml/."""
    written = re.escape(posixpath.relpath(file, "ml"))
    return re.search(rf"(?<![\w./-]){written}(?![\w./-])", recipe) is not None


def make_target_problems(study: Study, makefile_text: str) -> list[str]:
    """Each make target exists, and its recipe names one of the entry files."""
    recipes = make_recipes(makefile_text)
    problems = []
    for target in study.make_targets:
        if target not in recipes:
            problems.append(f"{study.slug}: make target {target} is not in ml/Makefile")
        elif not any(recipe_names(recipes[target], f) for f in study.entry_files):
            problems.append(
                f"{study.slug}: the recipe of make target {target} names none of "
                "its entry files"
            )
    return problems


# ── a made-up repo to run them on ───────────────────────────────────────────

GOOD = Study(
    slug="demo-study",
    entry_files=("ml/src/demo/report.py", "ml/src/demo/__main__.py"),
    modules=("src.demo.report", "demo.report", "demo"),
    make_targets=("demo",),
)
MAKEFILE = "\n".join(
    [
        "PYTHON ?= python",
        "VENV_BIN := Scripts",
        "",
        ".PHONY: demo other prep",
        "",
        "all: demo other ## everything",
        "",
        "demo: prep ## the demo",
        "\t$(PYTHON) src/demo/report.py --plot",
        "",
        "other:",
        "\t-$(PYTHON) src/other.py",
        "\t@echo done",
        "# a comment between targets",
        "prep:",
        "\t$(PYTHON) src/prep.py",
        "",
    ]
)


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    for file in (*GOOD.entry_files, "ml/src/other.py", "ml/src/prep.py"):
        (tmp_path / file).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / file).write_text("print('made up')\n", encoding="utf-8")
    return tmp_path


def another(**changes: object) -> Study:
    fields = {
        "slug": GOOD.slug,
        "entry_files": GOOD.entry_files,
        "modules": GOOD.modules,
        "make_targets": GOOD.make_targets,
    }
    fields.update(changes)
    return Study(**fields)  # type: ignore[arg-type]


# ── require_registered ──────────────────────────────────────────────────────


def test_a_registered_slug_gives_its_study(monkeypatch):
    monkeypatch.setitem(registry.STUDIES, "demo-study", GOOD)

    assert registry.require_registered("demo-study") is GOOD


def test_an_unregistered_slug_is_refused_with_the_registry_message(monkeypatch):
    monkeypatch.setitem(registry.STUDIES, "demo-study", GOOD)

    with pytest.raises(LedgerError) as raised:
        registry.require_registered("other-study")

    assert str(raised.value) == REGISTRY_MESSAGE.format(slug="other-study")


# ── study_for_entry ─────────────────────────────────────────────────────────


@pytest.fixture
def registered(monkeypatch, repo):
    monkeypatch.setitem(registry.STUDIES, "demo-study", GOOD)
    monkeypatch.setattr("research_ledger.constants.REPO_ROOT", repo.resolve())
    return repo.resolve()


@pytest.mark.parametrize(
    "path",
    [
        pytest.param("ml/src/demo/report.py", id="posix"),
        pytest.param("ml\\src\\demo\\report.py", id="backslashes"),
        pytest.param("./ml/src/demo/report.py", id="dot slash"),
        pytest.param("ml/src/other/../demo/report.py", id="dot dot inside"),
        pytest.param("ml//src/demo/report.py", id="doubled slash"),
    ],
)
def test_an_entry_file_is_found_however_the_relative_path_is_written(registered, path):
    assert registry.study_for_entry(path) is GOOD
    assert registry.study_for_entry(Path(path)) is GOOD


def test_an_absolute_path_inside_the_repo_is_found(registered):
    assert registry.study_for_entry(str(registered / "ml/src/demo/report.py")) is GOOD
    assert (
        registry.study_for_entry(registered / "ml" / "src" / "demo" / "__main__.py")
        is GOOD
    )


@pytest.mark.skipif(os.name != "nt", reason="drive letters are a Windows matter")
def test_an_absolute_path_matches_a_root_whose_drive_letter_has_the_other_case(
    registered, monkeypatch
):
    # The root is taken as it is; only the path is resolved, which would set its
    # own drive letter right.
    text = str(registered)
    swapped = text[0].swapcase() + text[1:]
    monkeypatch.setattr("research_ledger.constants.REPO_ROOT", Path(swapped))

    assert swapped != text
    entry = registered / "ml" / "src" / "demo" / "report.py"
    assert registry.study_for_entry(entry) is GOOD


@pytest.mark.parametrize(
    "path",
    [
        pytest.param("ml/src/other.py", id="a file no study lists"),
        pytest.param("ml/src/demo/report.pyc", id="a longer name"),
        pytest.param("src/demo/report.py", id="relative to ml, not the repo"),
        pytest.param("../ml/src/demo/report.py", id="escapes the repo"),
        pytest.param("..", id="the parent"),
        pytest.param("", id="empty"),
        pytest.param(".", id="the repo root itself"),
    ],
)
def test_a_path_no_study_lists_has_no_study(registered, path):
    assert registry.study_for_entry(path) is None


def test_an_absolute_path_outside_the_repo_has_no_study(registered, tmp_path_factory):
    elsewhere = (
        tmp_path_factory.mktemp("elsewhere") / "ml" / "src" / "demo" / "report.py"
    )

    assert registry.study_for_entry(str(elsewhere)) is None
    assert registry.study_for_entry(str(registered)) is None  # the root itself


def test_study_for_entry_reads_the_repo_root_through_its_module(
    monkeypatch, repo, tmp_path
):
    monkeypatch.setitem(registry.STUDIES, "demo-study", GOOD)
    monkeypatch.setattr("research_ledger.constants.REPO_ROOT", repo.resolve())
    inside = str(repo.resolve() / "ml/src/demo/report.py")
    monkeypatch.setattr(
        "research_ledger.constants.REPO_ROOT", (tmp_path / "x").resolve()
    )

    assert registry.study_for_entry(inside) is None


# ── check: the slug ─────────────────────────────────────────────────────────


def test_a_slug_that_matches_the_pattern_and_its_key_passes():
    assert slug_problems("demo-study", GOOD) == []


@pytest.mark.parametrize("slug", ["Demo", "demo_study", "-demo", "", "demo study"])
def test_a_slug_off_the_pattern_fails(slug):
    problems = slug_problems(slug, another(slug=slug))

    assert len(problems) == 1
    assert "does not match the slug pattern" in problems[0]


def test_a_slug_that_is_not_its_key_fails():
    problems = slug_problems("other-study", GOOD)

    assert problems == ["other-study: slug 'demo-study' is not its key"]


# ── check: each entry file exists ───────────────────────────────────────────


def test_entry_files_that_exist_pass(repo):
    assert entry_file_problems(GOOD, repo) == []


def test_an_entry_file_that_does_not_exist_fails(repo):
    problems = entry_file_problems(
        another(entry_files=("ml/src/demo/report.py", "ml/src/demo/gone.py")), repo
    )

    assert problems == ["demo-study: entry file ml/src/demo/gone.py does not exist"]


def test_an_entry_file_that_is_a_folder_fails(repo):
    problems = entry_file_problems(another(entry_files=("ml/src/demo",)), repo)

    assert problems == ["demo-study: entry file ml/src/demo does not exist"]


@pytest.mark.parametrize(
    "file",
    [
        pytest.param("ml\\src\\demo\\report.py", id="backslashes"),
        pytest.param("./ml/src/demo/report.py", id="dot slash"),
        pytest.param("ml/src/other/../demo/report.py", id="dot dot inside"),
        pytest.param("../ml/src/demo/report.py", id="dot dot first"),
        pytest.param("/ml/src/demo/report.py", id="absolute"),
        pytest.param("C:/ml/src/demo/report.py", id="a drive"),
        pytest.param("C:ml/src/demo/report.py", id="a drive, relative"),
    ],
)
def test_an_entry_file_that_is_not_a_repo_relative_posix_path_fails(repo, file):
    problems = entry_file_problems(another(entry_files=(file,)), repo)

    assert problems == [
        f"demo-study: entry file {file!r} is not a repo-relative posix path"
    ]


# ── check: no entry file is shared ──────────────────────────────────────────


def test_studies_with_their_own_entry_files_pass():
    studies = {
        "demo-study": GOOD,
        "other-study": another(slug="other-study", entry_files=("ml/src/other.py",)),
    }

    assert shared_entry_file_problems(studies) == []


def test_an_entry_file_two_studies_list_fails():
    studies = {
        "demo-study": GOOD,
        "other-study": another(
            slug="other-study", entry_files=("ml/src/other.py", "ml/src/demo/report.py")
        ),
    }

    assert shared_entry_file_problems(studies) == [
        "entry file ml/src/demo/report.py belongs to demo-study, other-study"
    ]


def test_a_study_that_lists_its_own_file_twice_is_not_a_shared_file():
    twice = another(entry_files=("ml/src/demo/report.py", "ml/src/demo/report.py"))

    assert shared_entry_file_problems({"demo-study": twice}) == []


# ── check: each module maps to one of the study's entry files ───────────────


@pytest.mark.parametrize(
    ("name", "file"),
    [
        pytest.param("src.demo.report", "ml/src/demo/report.py", id="src, a module"),
        pytest.param("demo.report", "ml/src/demo/report.py", id="no src, a module"),
        pytest.param("src.demo", "ml/src/demo/__init__.py", id="src, a package"),
        pytest.param("demo", "ml/src/demo/__init__.py", id="no src, a package"),
        pytest.param("src.demo", "ml/src/demo/__main__.py", id="src, a __main__"),
        pytest.param("demo", "ml/src/demo/__main__.py", id="no src, a __main__"),
    ],
)
def test_a_module_that_maps_to_one_of_the_entry_files_passes(name, file):
    study = another(entry_files=(file,), modules=(name,))

    assert module_problems(study) == []


def test_the_good_entry_passes_the_module_check():
    assert module_problems(GOOD) == []


def test_a_module_that_maps_to_a_file_of_another_study_fails():
    study = another(entry_files=("ml/src/demo/report.py",), modules=("demo.other",))

    assert module_problems(study) == [
        "demo-study: module demo.other maps to none of its entry files"
    ]


def test_a_module_of_a_script_folder_file_fails():
    study = another(entry_files=("scripts/demo.py",), modules=("scripts.demo",))

    assert module_problems(study) == [
        "demo-study: module scripts.demo maps to none of its entry files"
    ]


@pytest.mark.parametrize(
    "name", ["demo/report", "demo..report", ".demo", "demo.", "", "a b"]
)
def test_a_module_name_that_is_not_dotted_fails(name):
    problems = module_problems(another(modules=(name,)))

    assert problems == [f"demo-study: module {name!r} is not a dotted name"]


def test_a_bare_src_maps_to_no_file():
    assert module_files("src") == []
    assert module_problems(another(modules=("src",))) == [
        "demo-study: module src maps to none of its entry files"
    ]


# ── the table both the registry and the entry-point tests read ─────────────


def test_a_name_with_and_without_src_runs_the_same_files():
    assert (
        module_files("src.demo.report")
        == module_files("demo.report")
        == [
            "ml/src/demo/report.py",
            "ml/src/demo/report/__init__.py",
            "ml/src/demo/report/__main__.py",
        ]
    )


@pytest.mark.parametrize(
    ("entry", "name"),
    [
        ("ml/src/demo/report.py", "src.demo.report"),
        ("ml/src/demo/pkg/__main__.py", "src.demo.pkg.__main__"),
        ("ml/src/demo/pkg/__init__.py", "src.demo.pkg.__init__"),
    ],
)
def test_a_file_is_one_of_the_files_its_own_src_name_runs(entry, name):
    assert src_dotted_form(entry) == name
    assert entry in module_files(name)


@pytest.mark.parametrize(
    "entry",
    ["ml/tests/demo.py", "scripts/demo.py", "ml/src/demo/run.sh", "ml/src.py", "x.py"],
)
def test_a_file_that_python_m_cannot_run_has_no_src_name(entry):
    assert src_dotted_form(entry) is None


# ── check: each make target exists and runs an entry file ───────────────────


def test_a_make_target_that_runs_an_entry_file_passes():
    assert make_target_problems(GOOD, MAKEFILE) == []


def test_a_make_target_missing_from_the_makefile_fails():
    problems = make_target_problems(another(make_targets=("demo", "nowhere")), MAKEFILE)

    assert problems == ["demo-study: make target nowhere is not in ml/Makefile"]


def test_a_recipe_that_runs_another_file_fails():
    problems = make_target_problems(another(make_targets=("other",)), MAKEFILE)

    assert problems == [
        "demo-study: the recipe of make target other names none of its entry files"
    ]


def test_a_target_with_no_recipe_names_nothing():
    problems = make_target_problems(another(make_targets=("all",)), MAKEFILE)

    assert problems == [
        "demo-study: the recipe of make target all names none of its entry files"
    ]


def test_a_recipe_that_names_a_longer_file_does_not_name_the_entry_file():
    longer = MAKEFILE.replace("src/demo/report.py --plot", "src/demo/report.py.bak")

    assert make_target_problems(GOOD, longer) == [
        "demo-study: the recipe of make target demo names none of its entry files"
    ]


def test_a_script_folder_entry_file_is_named_relative_to_ml():
    makefile = "scripted:\n\t$(PYTHON) ../scripts/demo.py\n"
    study = another(entry_files=("scripts/demo.py",), make_targets=("scripted",))

    assert make_target_problems(study, makefile) == []


def test_a_variable_assignment_and_a_phony_line_are_not_targets():
    recipes = make_recipes(MAKEFILE)

    assert list(recipes) == ["all", "demo", "other", "prep"]
    assert recipes["other"].count("\n") == 2


def research_run_slugs(source: str) -> list[str | None]:
    """The study slug each `research_run(...)` call in `source` passes first.

    The text of the first argument when it is a string literal, or a module-level
    name bound to one; None for anything else (a computed slug cannot be checked
    against the registry by reading the file).
    """
    tree = ast.parse(source)
    module_strings = {
        target.id: node.value.value
        for node in tree.body
        if isinstance(node, ast.Assign)
        and isinstance(node.value, ast.Constant)
        and isinstance(node.value.value, str)
        for target in node.targets
        if isinstance(target, ast.Name)
    }
    found: list[str | None] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not node.args:
            continue
        func = node.func
        name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")
        if name != "research_run":
            continue
        first = node.args[0]
        if isinstance(first, ast.Constant) and isinstance(first.value, str):
            found.append(first.value)
        elif isinstance(first, ast.Name):
            found.append(module_strings.get(first.id))
        else:
            found.append(None)
    return found


def slug_call_problems(study: Study, read: Mapping[str, str]) -> list[str]:
    """Each entry file calls `research_run` and passes its own study's slug."""
    problems = []
    for file in study.entry_files:
        slugs = research_run_slugs(read[file])
        if not slugs:
            problems.append(f"{file}: no research_run call")
        problems.extend(
            f"{file}: research_run is given {slug!r}, not {study.slug!r}"
            for slug in slugs
            if slug != study.slug
        )
    return problems


GOOD_ENTRY = Study(slug="demo", entry_files=("a.py",), modules=(), make_targets=())


@pytest.mark.parametrize(
    "source",
    [
        'with research_run("demo", params={}) as run: pass',
        'STUDY = "demo"\nwith research_run(STUDY, params={}) as run: pass',
        'import research_ledger\nwith research_ledger.research_run("demo") as run: pass',
    ],
    ids=["a literal", "a module constant", "through the module"],
)
def test_an_entry_file_that_passes_its_own_slug_has_no_problem(source):
    assert slug_call_problems(GOOD_ENTRY, {"a.py": source}) == []


@pytest.mark.parametrize(
    ("source", "problem"),
    [
        pytest.param(
            'with research_run("other"): pass',
            "a.py: research_run is given 'other', not 'demo'",
            id="another study's slug",
        ),
        pytest.param(
            'STUDY = "other"\nwith research_run(STUDY): pass',
            "a.py: research_run is given 'other', not 'demo'",
            id="a constant that holds another slug",
        ),
        pytest.param(
            "with research_run(slug_of(name)): pass",
            "a.py: research_run is given None, not 'demo'",
            id="a computed slug",
        ),
        pytest.param(
            "with research_run(STUDY): pass",
            "a.py: research_run is given None, not 'demo'",
            id="a name that is no module constant",
        ),
        pytest.param("print('no run')", "a.py: no research_run call", id="no call"),
        pytest.param(
            "run = research_run()",  # no argument: nothing to check
            "a.py: no research_run call",
            id="a call with no slug",
        ),
    ],
)
def test_an_entry_file_that_passes_another_slug_or_none_is_a_problem(source, problem):
    assert slug_call_problems(GOOD_ENTRY, {"a.py": source}) == [problem]


# ── every real entry ────────────────────────────────────────────────────────

REAL_MAKEFILE = constants.REPO_ROOT / "ml" / "Makefile"


@pytest.mark.parametrize("slug", list(registry.STUDIES))
def test_each_registered_slug_matches_the_pattern_and_its_key(slug):
    assert slug_problems(slug, registry.STUDIES[slug]) == []


@pytest.mark.parametrize("slug", list(registry.STUDIES))
def test_each_registered_entry_file_exists(slug):
    assert entry_file_problems(registry.STUDIES[slug], constants.REPO_ROOT) == []


def test_no_registered_entry_file_belongs_to_two_studies():
    assert shared_entry_file_problems(registry.STUDIES) == []


@pytest.mark.parametrize("slug", list(registry.STUDIES))
def test_each_registered_module_maps_to_one_of_its_entry_files(slug):
    assert module_problems(registry.STUDIES[slug]) == []


@pytest.mark.parametrize("slug", list(registry.STUDIES))
def test_each_registered_entry_file_records_its_own_slug(slug):
    study = registry.STUDIES[slug]
    read = {
        file: (constants.REPO_ROOT / file).read_text(encoding="utf-8")
        for file in study.entry_files
    }

    assert slug_call_problems(study, read) == []


@pytest.mark.parametrize("slug", list(registry.STUDIES))
def test_each_registered_make_target_exists_and_runs_an_entry_file(slug):
    text = REAL_MAKEFILE.read_text(encoding="utf-8")

    assert make_target_problems(registry.STUDIES[slug], text) == []


# ── the epoch, set once every study is wired ────────────────────────────────

# Typed out, not read from `STUDIES`: a set derived from the registry would hold
# whatever the registry holds, and a dropped entry would go unseen. A later wiring
# adds its entry to `STUDIES` without editing this set, so the check is a superset.
WIRED_STUDIES = frozenset(
    {
        "credit-spread-regime",
        "pin-analysis",
        "phase2-early",
        "eda",
        "clustering",
        "nope-eda",
        "visualize",
        "lottery-exit-study",
        "context-feature-lift",
        "interval-ba-cuts",
        "interval-ba-confluence",
        "calendar-context",
        "lottery-exit-policy-search",
        "lottery-feature-audit",
        "flow-inversion-timing",
        "lottery-outcome-mining",
        "lottery-score-lineage",
    }
)


def test_the_epoch_is_set_and_every_study_is_registered():
    assert type(constants.LEDGER_EPOCH) is date  # a day, not a datetime
    assert constants.LEDGER_EPOCH >= date(2026, 12, 22)
    assert len(WIRED_STUDIES) == 17
    assert set(registry.STUDIES) >= WIRED_STUDIES
