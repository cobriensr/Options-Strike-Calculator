"""Read the repo's `.env` and `.env.local` files into (name, value) pairs.

Stdlib only: `python-dotenv` is not in `ml/requirements.txt`. This is the one
place the ledger reads those files. It never prints, logs or raises with a
value: the redaction module and `store.open_store` take values from here and
name only variables.

A worktree has no env files (`.gitignore` ignores `.env*`), so a run from one
would find no R2 credentials, and redaction would know none of the secret
values the study itself loads. The main checkout's files are therefore read
first, then this checkout's, which win when `dict()` keeps the last pair.
"""

import os
import re
import subprocess
from collections.abc import Iterator
from pathlib import Path

from . import constants

_NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
# In this order, so that `.env.local` overrides `.env` within a folder.
_FILE_NAMES = (".env", ".env.local")
_GIT_TIMEOUT_SECONDS = 10


def read_env_files() -> list[tuple[str, str]]:
    """Every `NAME=value` pair of up to four files, in precedence order.

    The main checkout's `.env` and `.env.local` come first, then this
    checkout's (`constants.REPO_ROOT`). A missing file adds nothing. Parsing
    is `KEY=VALUE` with an optional `export `; blank lines and `#` comments are
    skipped; one matching pair of surrounding quotes is stripped; a multiline
    value is not supported.
    """
    root = constants.REPO_ROOT
    folders = [root]
    main = _main_checkout(root)
    if main is not None:
        folders.insert(0, main)
    pairs: list[tuple[str, str]] = []
    for folder in folders:
        for file_name in _FILE_NAMES:
            path = folder / file_name
            if path.is_file():
                text = path.read_text(encoding="utf-8-sig", errors="replace")
                pairs.extend(_parse(text))
    return pairs


def _main_checkout(root: Path) -> Path | None:
    """The folder holding the main checkout's `.git`, when it is not `root`.

    The parent of `git rev-parse --git-common-dir`, as
    `anchor_backfill_extract.resolve_env_file` finds it. None when git cannot
    answer (the nightly image has no git) or when `root` is the main checkout.
    """
    try:
        common = subprocess.run(
            ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            cwd=root,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            check=True,
            timeout=_GIT_TIMEOUT_SECONDS,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    if not common:
        return None
    main = Path(common).parent
    return None if _same_folder(main, root) else main


def _same_folder(first: Path, second: Path) -> bool:
    """Compare two folders by real path and case, as Windows drive letters differ."""
    return os.path.normcase(os.path.realpath(first)) == os.path.normcase(
        os.path.realpath(second)
    )


def _parse(text: str) -> Iterator[tuple[str, str]]:
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line.removeprefix("export ").lstrip()
        name, separator, value = line.partition("=")
        name = name.strip()
        if not separator or not _NAME_RE.fullmatch(name):
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        yield name, value
