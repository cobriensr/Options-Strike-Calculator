"""Read the repo's `.env` and `.env.local` files into (name, value) pairs.

Stdlib only: `python-dotenv` is not in `ml/requirements.txt`. This is the one
place the ledger reads those files. It never prints, logs or raises with a
value: the redaction module and `store.open_store` take values from here and
name only variables.

A worktree has no env files (`.gitignore` ignores `.env*`), so a run from one
would find no R2 credentials, and redaction would know none of the secret
values the study itself loads. The main checkout's files are therefore read
first, then this checkout's, which win when `dict()` keeps the last pair.

A linked worktree whose main checkout cannot be found is an error
(`LedgerUnavailable`), never a quiet read of this checkout alone: the values
that matter most live in the main checkout's files, and a redaction that missed
them would say nothing.

A value is read as `python-dotenv` reads it: an unquoted value ends at the first
whitespace followed by `#` (a `#` with no whitespace before it stays), and a
quoted value is the text between its quotes, with an optional comment after the
closing quote.
"""

import os
import re
import subprocess
from collections.abc import Iterator
from pathlib import Path

from . import constants

_NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_INLINE_COMMENT_RE = re.compile(r"\s+#.*")
# What may follow a closing quote: nothing, or a comment.
_AFTER_QUOTE_RE = re.compile(r"\s*(?:#.*)?")
# In this order, so that `.env.local` overrides `.env` within a folder.
_FILE_NAMES = (".env", ".env.local")
_GIT_TIMEOUT_SECONDS = 10


def read_env_files() -> list[tuple[str, str]]:
    """Every `NAME=value` pair of up to four files, in precedence order.

    The main checkout's `.env` and `.env.local` come first, then this
    checkout's (`constants.REPO_ROOT`). A missing file adds nothing. Parsing
    is `KEY=VALUE` with an optional `export `; blank lines and `#` comments are
    skipped; one matching pair of surrounding quotes is stripped; an inline
    comment is cut (see `_value`); a multiline value is not supported.

    Raises `LedgerUnavailable` in a linked worktree whose main checkout cannot
    be found (`_main_checkout`).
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
    """The main checkout's folder when `root` is a linked worktree, else None.

    What `root / ".git"` is decides, and git runs only for the third:

    - a directory: `root` is the main checkout, so there is no other one;
    - absent: the nightly image or an export, which has no `.git`, no git binary
      and no env files to find elsewhere;
    - a file: a linked worktree. The main checkout is the parent of
      `git rev-parse --git-common-dir`, as `anchor_backfill_extract.
      resolve_env_file` finds it. A git that is missing, exits non-zero (a
      pruned worktree link, a "dubious ownership" refusal), times out or answers
      nothing raises `LedgerUnavailable`: reading this checkout alone would
      silently leave out the files that hold the secrets. The message names the
      failure's class, never a path, a git message or a value.
    """
    if not (root / ".git").is_file():
        return None
    # Imported here: `store` imports this module at load time.
    from .store import LedgerUnavailable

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
    except (OSError, subprocess.SubprocessError) as error:
        raise LedgerUnavailable(_unfindable(type(error).__name__)) from None
    if not common:
        raise LedgerUnavailable(_unfindable("an empty answer"))
    main = Path(common).parent
    return None if _same_folder(main, root) else main


def _unfindable(reason: str) -> str:
    return (
        f"cannot find the main checkout of this worktree (git: {reason}), "
        "so its env files cannot be read"
    )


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
        yield name, _value(value)


def _value(raw: str) -> str:
    """The text of one value, read as `python-dotenv` reads it.

    A value that opens with `"` or `'` and has its closing quote, followed only
    by optional whitespace and a `#` comment, is the text between the quotes
    (`"abc # def"` keeps its `#`). Short of that, one matching pair of
    surrounding quotes is still stripped. An unquoted value is cut at the first
    whitespace followed by `#`; `abc#def` and `#abc` stay whole.
    """
    value = raw.strip()
    if value[:1] in ("'", '"'):
        quote = value[0]
        close = value.find(quote, 1)
        if close != -1 and _AFTER_QUOTE_RE.fullmatch(value[close + 1 :]):
            return value[1:close]
        if len(value) >= 2 and value[-1] == quote:
            return value[1:-1]
    return _INLINE_COMMENT_RE.sub("", value)
