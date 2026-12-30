"""`lock`'s import rule: a study file imports nothing inside a function, and opens
the run inside one.

The table gives the scan function made-up files. The last tests run it over every
plan under ml/plans/*/, on the files as they are on disk, so a violation fails CI
before the push and not at the owner's `lock`. There is no plan yet, so the run is
also proven on a made-up repository.
"""

from __future__ import annotations

import warnings
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

from research_ledger import cli, registry
from research_ledger import plan as plan_module

REPO = Path(__file__).resolve().parents[2]
TEMPLATE = REPO / "ml/plans/_template.yaml"
STUDY = "scan-demo"
LATE = b"def f():\n    import x\n"
FOUND = "2: imports x inside f"


def problems_of(source: str | bytes, path: str = "a.py") -> list[str]:
    if isinstance(source, str):
        source = source.encode("utf-8")
    return cli._import_problems({path: source})


# ── refused ─────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "source, expected",
    [
        pytest.param("def f():\n    import x\n", [FOUND], id="import"),
        pytest.param(
            "class C:\n    def m(self):\n        from x import y\n",
            ["3: imports x inside m"],
            id="from-in-a-method",
        ),
        pytest.param(
            "async def go():\n    import x\n",
            ["2: imports x inside go"],
            id="async-def",
        ),
        pytest.param(
            "def f():\n    importlib.import_module('x')\n",
            [FOUND],
            id="importlib-import-module",
        ),
        pytest.param(
            "def f():\n    import_module('x')\n", [FOUND], id="bare-import-module"
        ),
        pytest.param(
            "def f():\n    builtins.__import__('x')\n",
            [FOUND],
            id="builtins-import",
        ),
        pytest.param(
            "def outer():\n    def inner():\n        __import__('x')\n",
            ["3: imports x inside inner"],
            id="nested-function",
        ),
        pytest.param(
            "load = lambda: import_module('x')\n",
            ["1: imports x inside a lambda"],
            id="lambda-body",
        ),
        pytest.param(
            "def outer():\n    @__import__('x').wrap\n    def inner():\n        pass\n",
            ["2: imports x inside outer"],
            id="decorator-of-a-nested-def",
        ),
        pytest.param(
            "def outer():\n    def inner(m=import_module('x')):\n        pass\n",
            ["2: imports x inside outer"],
            id="default-of-a-nested-def",
        ),
        pytest.param(
            "def f():\n    g = lambda m=import_module('x'): m\n",
            [FOUND],
            id="default-of-a-nested-lambda",
        ),
        pytest.param(
            "def outer():\n    class C:\n        import x\n",
            ["3: imports x inside outer"],
            id="class-body-in-a-function",
        ),
        pytest.param(
            "def f():\n    import a.b, c\n",
            ["2: imports a.b inside f", "2: imports c inside f"],
            id="one-line-a-name",
        ),
        pytest.param(
            "def f():\n    from . import y\n    from ..utils import z, w\n",
            ["2: imports . inside f", "3: imports ..utils inside f"],
            id="relative",
        ),
        pytest.param(
            "def f(name):\n    import_module(name)\n",
            ["2: imports a module inside f"],
            id="variable-name",
        ),
        pytest.param(
            "def f():\n    importlib.import_module(name='x')\n",
            ["2: imports a module inside f"],
            id="keyword-name",
        ),
        pytest.param(
            "def f():\n    __import__()\n",
            ["2: imports a module inside f"],
            id="no-argument",
        ),
        pytest.param(
            "def f():\n    import_module(b'x')\n",
            ["2: imports a module inside f"],
            id="bytes-name",
        ),
        pytest.param(
            'if __name__ == "__main__":\n    with research_run("s"):\n        pass\n',
            ["2: opens research_run outside a function"],
            id="run-in-main-block",
        ),
        pytest.param(
            "with research_ledger.research_run('s'):\n    pass\n",
            ["1: opens research_run outside a function"],
            id="run-at-module-level",
        ),
        pytest.param(
            "class C:\n    run = research_run('s')\n",
            ["2: opens research_run outside a function"],
            id="run-in-a-class-body",
        ),
        # A recursive walk raises RecursionError on this, and ast.parse takes it (3.12
        # and 3.13 refuse one near 3000 terms; 3.14 takes far more).
        pytest.param(
            "def f():\n    x = 1" + "+1" * 1500 + "\n    import y\n",
            ["3: imports y inside f"],
            id="a-deep-tree",
        ),
        # Line 9 before line 10: by number, not by the text of the line.
        pytest.param(
            "def f():\n" + "\n" * 7 + "    import b\n    import a\n",
            ["9: imports b inside f", "10: imports a inside f"],
            id="sorted-by-line-number",
        ),
    ],
)
def test_a_late_import_or_an_early_run_is_a_problem(source, expected):
    assert problems_of(source) == [f"a.py:{line}" for line in expected]


@pytest.mark.parametrize(
    "source, expected",
    [
        pytest.param(
            "def café():\n    import x\n", "imports x inside caf\\xe9", id="name"
        ),
        pytest.param(
            "def f():\n    import_module('\\x1b[2K')\n",
            "imports \\x1b[2K inside f",
            id="constant",
        ),
        pytest.param(
            "def " + "f" * 100 + "():\n    import " + "m" * 100 + "\n",
            f"imports {'m' * 80} inside {'f' * 80}",
            id="capped-at-80",
        ),
    ],
)
def test_text_from_the_file_is_escaped_and_capped(source, expected):
    assert problems_of(source) == [f"a.py:2: {expected}"]


def test_the_path_is_escaped():
    assert problems_of(LATE, "a\x1b.py") == [f"a\\x1b.py:{FOUND}"]


def test_problems_of_two_files_are_sorted_by_path():
    found = cli._import_problems({"b.py": LATE, "a.py": LATE})

    assert found == [f"a.py:{FOUND}", f"b.py:{FOUND}"]


# ── passes ──────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "source",
    [
        pytest.param("", id="empty"),
        pytest.param("import x\nfrom y import z\n", id="top"),
        pytest.param(
            "try:\n    import x\nexcept ImportError:\n    x = None\n",
            id="try-except",
        ),
        pytest.param("if TYPE_CHECKING:\n    import x\n", id="type-checking"),
        pytest.param(
            'if __name__ == "__main__":\n    import x\n    import_module("y")\n',
            id="main-block",
        ),
        pytest.param(
            "with warnings.catch_warnings():\n    import x\n", id="with-block"
        ),
        pytest.param("class C:\n    import x\n    from y import z\n", id="class"),
        pytest.param(
            "@importlib.import_module('x').register\ndef f():\n    pass\n",
            id="decorator",
        ),
        pytest.param("def f(m=__import__('x')):\n    return m\n", id="default"),
        pytest.param("f = lambda m=import_module('x'): m\n", id="lambda-default"),
        pytest.param(
            "module = importlib.import_module(name)\nimport_module('x')\n",
            id="module-level-import-module",
        ),
        pytest.param(
            "from research_ledger import research_run\n"
            "def main():\n    with research_run('s') as run:\n        pass\n",
            id="run-in-a-function",
        ),
        pytest.param(
            "class C:\n    def m(self):\n        research_ledger.research_run('s')\n",
            id="run-in-a-method",
        ),
        pytest.param(
            "def f():\n    importlib.reload(x)\n    x.import_modules('y')\n",
            id="other-names",
        ),
        pytest.param(b"\xef\xbb\xbfimport x\n", id="bom"),
        pytest.param(
            "handlers['x']()\nfactory()()\n\n\ndef f():\n    factory()()\n",
            id="a-callee-with-no-name",
        ),
    ],
)
def test_load_time_imports_and_a_run_in_a_function_pass(source):
    assert problems_of(source) == []


# ── the bytes are read as Python reads them ─────────────────────────────────


@pytest.mark.parametrize(
    "source",
    [
        pytest.param(b"\xef\xbb\xbf" + LATE, id="bom"),
        pytest.param(
            b"# -*- coding: latin-1 -*-\ndef f():\n    import x  # \xe9\n",
            id="coding-cookie",
        ),
    ],
)
def test_a_bom_or_a_coding_cookie_is_read(source):
    [problem] = problems_of(source)

    assert problem.endswith("imports x inside f")


@pytest.mark.parametrize(
    "source, line",
    [
        pytest.param(b"def (:\n", "1", id="syntax"),
        pytest.param(b"a = 1\x00\n", "unknown", id="nul-byte"),
        pytest.param(b"# -*- coding: nope -*-\n", "unknown", id="line-zero"),
        # A parser stack overflow (MemoryError) and too deep a tree (RecursionError).
        pytest.param(
            b"a = " + b"-" * 200_000 + b"1\n", "unknown", id="parser-overflow"
        ),
        pytest.param(b"a = 1" + b"+1" * 200_000 + b"\n", "unknown", id="too-deep"),
    ],
)
def test_a_file_that_does_not_parse_is_a_problem(source, line):
    assert problems_of(source) == [f"a.py cannot be parsed (line {line})"]


def test_a_syntax_warning_is_neither_printed_nor_a_problem():
    # `\d` is an invalid escape. The parser's warning would print a character of the
    # file raw, and where warnings are errors the file would not parse.
    source = b'p = "\\d"\n'
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        assert problems_of(source) == []
    with warnings.catch_warnings(record=True) as printed:
        warnings.simplefilter("always")
        assert problems_of(source) == []
    assert printed == []


def test_a_value_error_from_the_parser_is_a_problem(monkeypatch):
    # No input gives one from 3.12 to 3.14, but older parsers did for a NUL byte.
    def fail(source, filename):
        raise ValueError("made up")

    # cli's own `ast` only: pytest parses with the real one to report a failure.
    monkeypatch.setattr(cli, "ast", SimpleNamespace(parse=fail))

    assert problems_of(LATE) == ["a.py cannot be parsed (line unknown)"]


# ── the plans in this repository ────────────────────────────────────────────


def plan_problems(root: Path) -> list[str]:
    """The scan over every plan under `root`/ml/plans/*/: its `code` files and its
    study's entry files, as they are on disk."""
    sources: dict[str, bytes] = {}
    for plan_file in root.glob("ml/plans/*/*.yaml"):
        plan = plan_module.parse_plan(plan_file.read_bytes().decode("utf-8"))
        entries = registry.require_registered(plan.study).entry_files
        for entry in (*plan.code, *entries):
            target = root / entry
            found = target.rglob("*.py") if entry.endswith("/") else [target]
            for path in found:
                if path.suffix == ".py" and path.is_file():
                    sources[path.relative_to(root).as_posix()] = path.read_bytes()
    return cli._import_problems(sources)


def test_the_run_over_plans_reads_code_and_entry_files_from_disk(tmp_path, monkeypatch):
    entry = "scripts/scan_demo.py"
    study = registry.Study(STUDY, (entry,), (), ())
    monkeypatch.setitem(registry.STUDIES, STUDY, study)
    data = yaml.safe_load(TEMPLATE.read_text("utf-8"))
    data.update(
        study=STUDY,
        plan_id="demo-v1",
        code=["ml/src/demo/", "ml/src/single.py", "ml/src/gone.py"],
    )
    for name, body in {
        "ml/plans/scan-demo/demo-v1.yaml": yaml.safe_dump(data).encode("utf-8"),
        # The template is no plan: a run over it would read the file it names.
        "ml/plans/_template.yaml": b"not a plan",
        "ml/src/demo/deep/inner.py": LATE,
        "ml/src/demo/data.ts": LATE,
        "ml/src/single.py": LATE,
        "ml/src/unlisted.py": LATE,
        entry: LATE,
    }.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)

    assert plan_problems(tmp_path) == [
        f"ml/src/demo/deep/inner.py:{FOUND}",
        f"ml/src/single.py:{FOUND}",
        f"{entry}:{FOUND}",
    ]


def test_no_plan_in_this_repository_breaks_the_rule():
    assert plan_problems(REPO) == []
