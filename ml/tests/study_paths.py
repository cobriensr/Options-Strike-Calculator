"""Which repo files a `python -m` name runs, shared by the registry and entry-point tests.

One table: a dotted name `a.b` runs `ml/src/a/b.py`, `ml/src/a/b/__init__.py` or
`ml/src/a/b/__main__.py`, and `src.a.b` names the same files, because a person
starts the one from `ml/src` and the other from `ml/`. The registry tests read the
table from a name to its files (does each module name reach one of the study's
entry files). The entry-point tests read it from a file to its `src.` name (which
file cases a module case covers).

A helper, not a test module: pytest collects only `test_*.py`. It imports nothing
outside the standard library, so the nightly job's venv can load it.
"""

from __future__ import annotations

from pathlib import PurePosixPath

SOURCE_FOLDER = ("ml", "src")
SOURCE_PACKAGE = "src"
SOURCE_SUFFIX = ".py"
# The files under `ml/src` that the name `a.b` can run, as suffixes of `ml/src/a/b`.
MODULE_FILE_SUFFIXES = (
    SOURCE_SUFFIX,
    f"/__init__{SOURCE_SUFFIX}",
    f"/__main__{SOURCE_SUFFIX}",
)


def module_files(name: str) -> list[str]:
    """The repo files a `python -m <name>` call could run; `src.` may lead the name."""
    parts = name.split(".")
    if parts[0] == SOURCE_PACKAGE:
        parts = parts[1:]
    if not parts:
        return []
    base = "/".join((*SOURCE_FOLDER, *parts))
    return [base + suffix for suffix in MODULE_FILE_SUFFIXES]


def src_dotted_form(entry: str) -> str | None:
    """The `src.` name of a repo-relative `.py` file under `ml/src`, else `None`.

    Its path under `ml/`, `/` turned into `.`, `.py` dropped: `ml/src/a/b.py` is
    `src.a.b`, and `ml/src/a/b/__main__.py` is `src.a.b.__main__`. A file outside
    `ml/src`, or one that is not Python, has no name a `python -m` call could use.
    """
    path = PurePosixPath(entry)
    if path.parts[:2] != SOURCE_FOLDER or path.suffix != SOURCE_SUFFIX:
        return None
    return ".".join((SOURCE_PACKAGE, *path.with_suffix("").parts[len(SOURCE_FOLDER) :]))
