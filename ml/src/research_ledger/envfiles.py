r"""Read the repo's `.env` and `.env.local` files into (name, value) pairs.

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

A file is read one line at a time, as `python-dotenv` 1.2.4 reads it
(`dotenv/parser.py`). A key is what that parser takes: after an optional
`export` and horizontal whitespace (a tab counts), either `'quoted'` (any text
but a quote, so spaces and `=` are allowed) or a run with no `=`, `#` or
whitespace, so `FOO.BAR`, `FOO-BAR` and `1ST` are keys. No narrower test of a
name is made anywhere in this package: a variable this module skipped would be a
secret that redaction never knew. A key with no `=` has no value (`FOO`,
`FOO # note`) and gives no pair. A line that is blank, a comment, or `export` and
a comment, is skipped. Any other line that python-dotenv cannot read as a binding
(`just some words`, `'a'b=1`, `=x`, `export =x`) raises `LedgerUnavailable`
naming the file and the line number, never any of its text.

A value is read as follows:

- Unquoted: cut at the first whitespace followed by `#`. A `#` with no
  whitespace before it stays (`a#b`, `#abc`); after `=` and whitespace, a `#`
  starts a comment and the value is empty. No decoding.
- Double-quoted: the text up to the closing quote, where a backslash always
  escapes the character after it (so `\"` does not close the value). The
  escapes `\\ \' \" \a \b \f \n \r \t \v` decode to the character they name.
- Single-quoted: the same scan; only `\\` and `\'` decode.
- After the closing quote only whitespace and a `#` comment may follow.

A quoted value that decoding changes gives two pairs under its name: the text as
written between the quotes, then the decoded text. `dict()` of the pairs ends on
the decoded text, which is what `open_store` and python-dotenv hold, and
`redact.secret_values()` gets both, so neither copy of the value can reach a
record. When the two are the same text there is one pair.

A quoted value that does not close on its line, or has other text after its
closing quote, raises `LedgerUnavailable` naming the file and the line, never
the value or the variable. A multi-line value would otherwise read as its first
line only, and python-dotenv skips a line it cannot parse; neither can be
trusted to leave nothing out. Lines split at `\r\n`, `\n` and `\r` only, as
python-dotenv splits them.

Interpolation: by default (`dotenv_values`, `load_dotenv`) python-dotenv 1.2.4
replaces `${NAME}` and `${NAME:-default}` in every value it reads, from the
environment and from the lines before it (`dotenv/main.py` `resolve_variables`,
`dotenv/variables.py` `_posix_variable`). It makes no exception for a quote:
a single-quoted or double-quoted value is replaced as an unquoted one is (a
backslash before the `$` does not stop it, and a bare `$NAME` is not touched).
The text in the file is then not the value a study holds, and redaction could not
know the value. So a value, in either form, that holds a match of that pattern
raises `LedgerUnavailable` naming the file and the line, never any of its text.
The text of an inline comment is cut first and is not checked.

No message of this module holds a variable's name or any text of a line: a key
may be pasted text (`https://user:pw@host/?token`), and a message is shown and
logged.
"""

import codecs
import os
import re
import subprocess
from collections.abc import Iterator
from pathlib import Path

from . import constants

# Mirrors python-dotenv 1.2.4, `dotenv/parser.py`: `_export`, `_single_quoted_key`
# and `_unquoted_key`. A key is `'quoted'` (any text but a quote, so spaces and
# `=` are allowed) or a run with no `=`, `#` or whitespace (so `FOO.BAR`, `FOO-BAR`
# and `1ST` are keys), after an optional `export` and horizontal whitespace.
_EXPORT_RE = re.compile(r"(?:export[^\S\r\n]+)?")
_QUOTED_KEY_RE = re.compile(r"'([^']+)'")
_UNQUOTED_KEY_RE = re.compile(r"([^=\#\s]+)")
# Mirrors python-dotenv 1.2.4, `dotenv/variables.py`: `_posix_variable` (`${name}`
# or `${name:-default}`, which it replaces in every value it reads).
_INTERPOLATION_RE = re.compile(r"\$\{[^\}:]*(?::-[^\}]*)?\}")
# Why a line is refused: each completes "line N of FILE ..., so it cannot be read".
_NOT_A_BINDING = "is not blank, a comment or a binding that python-dotenv can read"
_UNCLOSED = (
    "has a quoted value that does not close on its line or has text after its "
    "closing quote"
)
_INTERPOLATED = "has a value that python-dotenv would interpolate (it holds `${...}`)"
_NEWLINE_RE = re.compile(r"\r\n|\n|\r")
_INLINE_COMMENT_RE = re.compile(r"\s+#.*")
# What may follow a closing quote: nothing, or a comment.
_AFTER_QUOTE_RE = re.compile(r"\s*(?:#.*)?")
# Mirrors python-dotenv 1.2.4, `dotenv/parser.py`: `_single_quoted_value` and
# `_single_quote_escapes`, `_double_quoted_value` and `_double_quote_escapes`.
# A backslash always escapes the character after it, so `\\` is not mistaken for
# the start of an escaped quote. Each value is the pair (the scan, the escapes).
# python-dotenv scans the whole text with DOTALL to allow a multi-line value;
# this reader scans one line, which holds no newline, so it needs no DOTALL.
_QUOTED_RES = {
    "'": (re.compile(r"'((?:\\.|[^'\\])*)'"), re.compile(r"\\[\\']")),
    '"': (re.compile(r'"((?:\\.|[^"\\])*)"'), re.compile(r"\\[\\'\"abfnrtv]")),
}
# In this order, so that `.env.local` overrides `.env` within a folder.
_FILE_NAMES = (".env", ".env.local")
_GIT_TIMEOUT_SECONDS = 10


def read_env_files() -> list[tuple[str, str]]:
    """Every `NAME=value` pair of up to four files, in precedence order.

    The main checkout's `.env` and `.env.local` come first, then this
    checkout's (`constants.REPO_ROOT`). A missing file adds nothing. A line
    is read as python-dotenv 1.2.4 reads it (the module docstring has the
    rules): its key may be quoted or hold any character but `=`, `#` and
    whitespace, after an optional `export`; blank lines and whole-line `#`
    comments are skipped; an inline comment is cut from a value; and a quoted
    value that decoding changes gives two pairs, as written and then decoded,
    which is why `redact.secret_values()` knows both.

    Raises `LedgerUnavailable` in a linked worktree whose main checkout cannot
    be found (`_main_checkout`), for a line python-dotenv cannot read as a
    binding or a comment, for a quoted value that does not close on its line or
    has text after its closing quote (a multi-line value is not supported), and
    for a value that python-dotenv would interpolate, one that holds `${...}`.
    A refusal of a line names the file and the line number only; the worktree
    refusal names git's failure class (`_unfindable`). Neither ever names a
    variable, a value or any text of a line.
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
                pairs.extend(_parse(text, file_name))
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
        raise _unavailable(_unfindable(type(error).__name__)) from None
    if not common:
        raise _unavailable(_unfindable("an empty answer"))
    main = Path(common).parent
    return None if _same_folder(main, root) else main


def _unfindable(reason: str) -> str:
    return (
        f"cannot find the main checkout of this worktree (git: {reason}), "
        "so its env files cannot be read"
    )


def _unavailable(message: str) -> Exception:
    """A `LedgerUnavailable`, looked up now: `store` imports this module at load."""
    from .store import LedgerUnavailable

    return LedgerUnavailable(message)


def _refused(number: int, file_name: str, reason: str) -> Exception:
    """The refusal for a line it cannot trust: its place and why, never its text.

    Not the variable either: a key may be pasted text, and a message is shown.
    """
    return _unavailable(f"line {number} of {file_name} {reason}, so it cannot be read")


def _same_folder(first: Path, second: Path) -> bool:
    """Compare two folders by real path and case, as Windows drive letters differ."""
    return os.path.normcase(os.path.realpath(first)) == os.path.normcase(
        os.path.realpath(second)
    )


def _parse(text: str, file_name: str) -> Iterator[tuple[str, str]]:
    """The pairs of one file's text; `file_name` only names a line it refuses."""
    for number, raw in enumerate(_NEWLINE_RE.split(text), start=1):
        # Only the left end is stripped: `export` and whitespace with nothing
        # after it is an unreadable line to python-dotenv, but `export` alone is a key.
        line = raw.lstrip()
        if not line:
            continue
        start = _EXPORT_RE.match(line).end()  # the group is optional: it always matches
        if line[start : start + 1] == "#":
            continue  # a comment, or `export` then a comment
        key_re = _QUOTED_KEY_RE if line[start : start + 1] == "'" else _UNQUOTED_KEY_RE
        key = key_re.match(line, start)
        if key is None:
            raise _refused(number, file_name, _NOT_A_BINDING)
        rest = line[key.end() :].lstrip()
        if rest[:1] != "=":
            if rest[:1] not in ("", "#"):
                raise _refused(number, file_name, _NOT_A_BINDING)
            continue  # a key with no value (`FOO`, `FOO # note`), as dotenv reads it
        forms = _value_forms(rest[1:])
        if forms is None:
            raise _refused(number, file_name, _UNCLOSED)
        if any(_INTERPOLATION_RE.search(form) for form in forms):
            raise _refused(number, file_name, _INTERPOLATED)
        for form in forms:
            yield key.group(1), form


def _decode(match: re.Match[str]) -> str:
    return codecs.decode(match.group(0), "unicode-escape")


def _value_forms(raw: str) -> list[str] | None:
    """The forms of one value, `raw` being the text after the `=`.

    One form, or two for a quoted value that decoding changes: the text as
    written between the quotes, then the decoded text. None when the value opens
    with a quote and is not a closed quote followed only by whitespace and an
    optional comment (the caller refuses it). The module docstring has the rules
    of python-dotenv 1.2.4 that this follows: an unquoted value is cut at
    whitespace plus `#` and is not decoded; `K= # note` is empty.

    It does not look for `${...}`. python-dotenv replaces that in every value it
    reads, single-quoted and unquoted ones too (`dotenv/main.py`
    `resolve_variables`), so the caller refuses any form that holds a match of
    `_INTERPOLATION_RE`: the form is then not the value python-dotenv holds.
    """
    value = raw.strip()
    if raw[:1].isspace() and value[:1] == "#":
        return [""]
    quoted = _QUOTED_RES.get(value[:1])
    if quoted is None:
        return [_INLINE_COMMENT_RE.sub("", value)]
    scan, escapes = quoted
    closed = scan.match(value)
    if closed is None or not _AFTER_QUOTE_RE.fullmatch(value[closed.end() :]):
        return None
    written = closed.group(1)
    decoded = escapes.sub(_decode, written)
    return [written] if decoded == written else [written, decoded]
