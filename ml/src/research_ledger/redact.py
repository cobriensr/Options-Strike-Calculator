"""Keep every secret value of the environment out of the ledger's records.

`secret_values()` collects the values of `os.environ` and of the env files, and
`redact` replaces each of them, wherever it occurs, with `[redacted:<NAME>]`. The
rule is "whatever the variable's name": a value of at least
`constants.REDACTION_MIN_LENGTH` characters is secret, so a secret kept under an
unexpected name is still caught. Three exceptions keep the rule from damaging
real records (owner decision 10, 2026-12-22; the spec,
`docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md`):

1. The name is non-secret: an OS or shell name in `ALLOWED_NAMES`, or a tool
   family (`ALLOWED_PREFIXES`) name with none of `SECRET_NAME_WORDS` in it. Without
   this, `GITHUB_SHA` would blank `git.head` in CI.
2. A non-secret name holds the same value. The hostname sits in `COMPUTERNAME`
   and in `USERDOMAIN_ROAMINGPROFILE`; `production` sits in
   `RAILWAY_ENVIRONMENT_NAME`. Another variable that happens to hold it is not
   a secret either.
3. The value is the path of an existing file or folder. A secret is never one,
   and every path-valued variable would otherwise mangle `argv` and module paths.

A value that the rule wrongly calls secret is refused by name, never silently
written: `SecretInAttachment` names the variable, so the owner can add its name
to `ALLOWED_NAMES`. Adding one is an owner read.

Nothing here prints, logs or raises with a value: a function returns or raises a
variable's name.
"""

from __future__ import annotations

import os
import re
from collections.abc import Mapping
from typing import Any

from . import constants, envfiles
from .store import LedgerError

JsonValue = None | bool | int | float | str | list["JsonValue"] | dict[str, "JsonValue"]

# OS and shell names only. Names are compared upper-cased.
ALLOWED_NAMES: frozenset[str] = frozenset(
    (
        "_ PATH PATHEXT PYTHONPATH VIRTUAL_ENV TZ LANG LANGUAGE LC_ALL HOME "
        "USERPROFILE USERNAME USER LOGNAME COMPUTERNAME HOSTNAME USERDOMAIN "
        "USERDOMAIN_ROAMINGPROFILE LOGONSERVER SESSIONNAME PWD OLDPWD SHELL SHLVL "
        "TERM TERM_PROGRAM COLORTERM OS OSTYPE HOSTTYPE MACHTYPE MSYSTEM COMSPEC "
        "SYSTEMROOT WINDIR SYSTEMDRIVE HOMEDRIVE HOMEPATH TEMP TMP TMPDIR APPDATA "
        "LOCALAPPDATA PROGRAMDATA ALLUSERSPROFILE PUBLIC PROGRAMFILES "
        "PROGRAMFILES(X86) PROGRAMW6432 COMMONPROGRAMFILES PSMODULEPATH "
        "PROCESSOR_ARCHITECTURE PROCESSOR_IDENTIFIER PROCESSOR_LEVEL "
        "PROCESSOR_REVISION NUMBER_OF_PROCESSORS CLAUDECODE NODE_ENV VERCEL_ENV "
        "PGAPPNAME PGOPTIONS MPLBACKEND POLARS_MAX_THREADS"
    ).split()
)
# Tool families: their variables hold ids, paths and settings.
ALLOWED_PREFIXES: tuple[str, ...] = (
    "VSCODE_",
    "CLAUDE_CODE_",
    "GITHUB_",
    "RUNNER_",
    "RAILWAY_",
)
# A family name holding one of these (as a substring) stays secret:
# `CLAUDE_CODE_OAUTH_TOKEN`, `GITHUB_TOKEN`, `RAILWAY_PRIVATE_DOMAIN`.
SECRET_NAME_WORDS: tuple[str, ...] = (
    "TOKEN",
    "KEY",
    "SECRET",
    "PASSWORD",
    "PASS",
    "AUTH",
    "CREDENTIAL",
    "COOKIE",
    "SESSION",
    "DSN",
    "PRIVATE",
)


class SecretInAttachment(LedgerError):
    """An attachment holds a secret value; the message names the variable."""


def _is_non_secret(name: str) -> bool:
    upper = name.upper()
    if upper in ALLOWED_NAMES:
        return True
    return upper.startswith(ALLOWED_PREFIXES) and not any(
        word in upper for word in SECRET_NAME_WORDS
    )


def secret_values() -> dict[str, str]:
    """Every secret value, mapped to the name of the variable that holds it.

    The union of `os.environ` and every pair `envfiles.read_env_files()`
    returns, so a value from either checkout's files counts even where the two
    disagree on a name. The module's docstring gives the three exceptions. When
    two secret names share a value, the alphabetically first one names it.

    A failure to read the env files propagates: with a secret unknown, a record
    could leak it.
    """
    pairs = [*os.environ.items(), *envfiles.read_env_files()]
    non_secret_values = {value for name, value in pairs if _is_non_secret(name)}
    named: dict[str, str] = {}
    for name, value in pairs:
        if len(value) < constants.REDACTION_MIN_LENGTH:
            continue
        if _is_non_secret(name) or value in non_secret_values:
            continue
        holder = named.get(value)
        if holder is None or name < holder:
            named[value] = name
    return {value: name for value, name in named.items() if not os.path.exists(value)}


def _longest_first(secrets: Mapping[str, str]) -> list[str]:
    return sorted(secrets, key=lambda value: (-len(value), value))


def redact(value: JsonValue, secrets: Mapping[str, str]) -> JsonValue:
    """`value` with every secret replaced by `[redacted:<NAME>]`.

    Recurses into dict keys and values and into lists; a tuple becomes a list.
    The input is not changed. In each string the longest secret is matched
    first, in one pass, so a secret inside a longer one leaves no part of it and
    a placeholder is never scanned for secrets again. Any other scalar passes
    through unchanged.
    """
    pattern = (
        re.compile("|".join(re.escape(secret) for secret in _longest_first(secrets)))
        if secrets
        else None
    )

    def replace(match: re.Match[str]) -> str:
        return f"[redacted:{secrets[match.group(0)]}]"

    def walk(item: Any) -> Any:
        if isinstance(item, str):
            return item if pattern is None else pattern.sub(replace, item)
        if isinstance(item, dict):
            return {walk(key): walk(entry) for key, entry in item.items()}
        if isinstance(item, (list, tuple)):
            return [walk(entry) for entry in item]
        return item

    return walk(value)


def find_secret(text: str, secrets: Mapping[str, str]) -> str | None:
    """The name of the first variable whose value occurs in `text`, else None.

    Values are checked longest first. It returns the variable's name, never its
    value.
    """
    for secret in _longest_first(secrets):
        if secret in text:
            return secrets[secret]
    return None
