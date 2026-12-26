"""Keep every secret value of the environment out of the ledger's records.

`secret_values()` collects the values of `os.environ` and of the env files, and
`redact` replaces each of them, wherever it occurs, with `[redacted:<NAME>]`. The
rule is "whatever the variable's name": a value of at least
`constants.REDACTION_MIN_LENGTH` characters is secret, so a secret kept under an
unexpected name is still caught. Three exceptions keep the rule from damaging
real records (owner decision 10, 2026-12-22; the spec,
`docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md`):

1. The name is non-secret: an OS, shell or tool-setting name in `ALLOWED_NAMES`
   (or an app name there that the owner ruled public: `APP_URL` and `SENTRY_ORG`),
   or a tool family (`ALLOWED_PREFIXES`) name with none of `SECRET_NAME_WORDS` in
   it. Without this, `GITHUB_SHA` would blank `git.head` in CI. The ledger's own
   parent-run variable is non-secret too, while it holds a run id
   (`_is_non_secret`).
2. A non-secret name holds the same value. The hostname sits in `COMPUTERNAME`
   and in `USERDOMAIN_ROAMINGPROFILE`; `production` sits in
   `RAILWAY_ENVIRONMENT_NAME`. Another variable that happens to hold it is not
   a secret either.
3. The value is the path of an existing file or folder (`os.path.exists`). A
   secret is never one, and every path-valued variable would otherwise mangle
   `argv` and module paths. A relative value is looked up from the current
   folder, so whether it is left depends on the folder the process runs from.

The hosts of a URL-shaped secret are secret too (owner decision D4, 2026-12-25):
a driver's error text names the host, not the URL, and the database host must
never reach a record. `_hosts_of` says which names count.

A value that the rule wrongly calls secret is refused by name, never silently
written: `SecretInAttachment` names the variable, so the owner can add its name
to `ALLOWED_NAMES`. Adding one is an owner read.

Nothing here prints, logs or raises with a value: a function returns or raises a
variable's name. A name is shown (`_shown_name`) only when it looks like one: a
letter or underscore, then letters, digits, `_`, `.` and `-`, optionally followed
by more such runs separated by single spaces (`FOO.BAR`, `JETBRAINS RIDER`). The
key of an env file may be pasted text (`https://user:pw@host/?token`), and a
placeholder goes into a permanent record, so any other name (one with `:`, `@`,
`/` or `?`, a double, leading or trailing space) is shown as `UNNAMED`.
"""

from __future__ import annotations

import ipaddress
import os
import re
from collections.abc import Mapping, Sequence
from typing import Any
from urllib.parse import unquote

from . import constants, envfiles
from .store import LedgerError

JsonValue = None | bool | int | float | str | list["JsonValue"] | dict[str, "JsonValue"]

# OS, shell and tool-setting names, plus the app names the owner ruled public
# (`APP_URL` and `SENTRY_ORG`, owner read, 2026-12-23). Names are compared
# upper-cased.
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
        "PGAPPNAME PGOPTIONS MPLBACKEND POLARS_MAX_THREADS APP_URL SENTRY_ORG"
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


# A name that is safe to write into a record: word runs, separated by single
# spaces (`JETBRAINS RIDER` is a real one, and the owner needs it to decide whether
# to allow it). Anything else shows as UNNAMED. The risk lies in characters such as
# `:`, `@`, `/` and `?` (a pasted URL), not in a space.
_SHOWN_NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]*(?: [A-Za-z0-9_.-]+)*")


class SecretInAttachment(LedgerError):
    """An attachment holds a secret value; the message names the variable."""


def _shown_name(name: str) -> str:
    """`name` when it looks like a variable name, else `UNNAMED`.

    "Looks like" is `_SHOWN_NAME_RE`: word runs of letters, digits, `_`, `.` and
    `-`, separated by single spaces, the first run not starting with a digit.

    The one place a name becomes text of a record or a message: a placeholder,
    `find_secret`'s answer and the key-collision error all go through it.
    """
    return name if _SHOWN_NAME_RE.fullmatch(name) else "UNNAMED"


def _is_non_secret(name: str, value: str) -> bool:
    """Whether the variable `name`, holding `value`, is no secret by its name.

    The ledger's own variable for the parent's run id counts only while it holds a
    run id (`constants.RUN_ID_RE`): the nightly hands it to a child run, which writes
    it into its summary as `parent_id`, so a scan that took it for a secret would blank
    that field and the parent would refuse the summary. A secret set under the name is
    still a secret. It is not in `ALLOWED_NAMES`, the owner-approved set of outside
    names. The path of the summary file needs no exemption: the summary never holds it.
    """
    upper = name.upper()
    if upper in ALLOWED_NAMES:
        return True
    if upper == constants.PARENT_RUN_ENV:
        return constants.RUN_ID_RE.fullmatch(value) is not None
    return upper.startswith(ALLOWED_PREFIXES) and not any(
        word in upper for word in SECRET_NAME_WORDS
    )


_URL_START_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://")
# A `host=` parameter of the query, up to the next parameter: libpq reads a `#` in
# it as part of the name.
_QUERY_HOST_RE = re.compile(r"[?&]host=([^&]*)")
# Where a host list ends: at a `/`, `?` or `#`, as `urlsplit` ends an authority, and at
# a `/` or `?` only, as libpq and SQLAlchemy end it. Both cuts are read.
_HOST_LIST_ENDS = (re.compile(r"[/?#]"), re.compile(r"[/?]"))


def _hosts_of(value: str) -> list[str]:
    """The host names in a URL-shaped `value`, in order, without repeats.

    A host is shown by a driver's own error text (`could not translate host name
    "..."`), where the URL it came from is not, so it is redacted wherever it
    occurs. The readers of a URL disagree, so the set is the union of what each
    reads: redacting a name too many is harmless, and missing the one a driver
    connects to is not (probed with psycopg2's `parse_dsn`, SQLAlchemy's `make_url`
    and `urllib.parse.urlsplit`):

    - libpq ends the user information at the first `@` before the first `/`, and the
      host list at the next `/` or `?`. It does not end it at a `#`
      (`user@host#frag` gives the host `host#frag`). A `host=` parameter of the
      query replaces the host, runs to the next `&` and may hold a `#`, and `%XX`
      escapes in a host are decoded. A password may hold a `?` or a `#`; one that
      holds a `/` makes it read the text before it as the host and a port.
    - SQLAlchemy, which `make_engine` builds the engine with, ends the user
      information at the first `@` wherever it falls, so a password may hold a
      `/`, `?` or `#` and it still reads the host after it. It does not decode the
      host, and hands the query's `host=` to the driver. It too reads the host on
      past a `#`.
    - `urlsplit` reads the authority up to the first `/`, `?` or `#`.

    So the lists read are the start of the URL, the text after every `@` and each
    `host=` value of the query, each cut twice, at its first `/`, `?` or `#` (the
    `urlsplit` reading) and at its first `/` or `?` (the one libpq and SQLAlchemy
    share, which keeps a `#` in the name), and split at commas, each entry without
    its `:port`. An entry of the start of the URL that holds an `@` is user
    information, which the list after that `@` reads again. An entry of any other
    list that holds one is what a driver reads when a password holds an `@`
    (`pw@host`): part of a secret, so it is held whole, with no filter but the
    length. Any other name qualifies only if it is no IP address (a literal says
    nothing a record must hide, and an IPv6 literal in brackets is one), has a dot
    once `%XX` escapes are decoded, and is `constants.REDACTION_MIN_LENGTH`
    characters or more: `postgres` or `db` would blank every `postgresql` and `db`
    of a record. A name that has escapes comes back both as written and decoded,
    and a decoded list (`%2C` is the comma libpq splits at) part by part too. The
    value is read by hand, not with `urlsplit`: it raises on a bracket and quotes
    the URL in its message.

    Over the shapes `test_every_host_a_driver_reads_over_the_grid_is_held`
    generates (user information, host and ending shapes, each URL parsed by the real
    drivers), the set holds every host either driver reads that passes the filters,
    and the whole host a driver reads after a password's `@`. Two limits stay: a
    `pw@host` shorter than `REDACTION_MIN_LENGTH` is not held, so a short password
    fragment stays visible in a driver's error, and a keyword-form DSN
    (`host=... password=...`, no `://`) has only its whole value held, not its host.
    """
    start = _URL_START_RE.match(value)
    if start is None:
        return []
    rest = value[start.end() :]
    # (the text of a host list, whether it starts at the URL's own authority)
    lists = [
        (rest, True),
        *((rest[i + 1 :], False) for i, char in enumerate(rest) if char == "@"),
        *((host, False) for host in _QUERY_HOST_RE.findall(rest)),
    ]
    entries = (
        (entry, authority)
        for text, authority in lists
        for end in _HOST_LIST_ENDS
        for entry in end.split(text, maxsplit=1)[0].split(",")
    )
    hosts: dict[str, None] = {}
    for entry, authority in entries:
        if authority and "@" in entry:
            continue  # user information, which the list after its `@` reads again
        name = entry.partition(":")[0]
        decoded = unquote(name)
        if _is_worth_redacting(decoded):
            hosts[name] = None
            hosts[decoded] = None
            # libpq splits a list at a comma it has just decoded from a `%2C`.
            for part in decoded.split(","):
                if _is_worth_redacting(part):
                    hosts[part] = None
    return list(hosts)


def _is_worth_redacting(text: str) -> bool:
    """Whether a name that a driver reads as a host is worth redacting by itself.

    It must be `constants.REDACTION_MIN_LENGTH` characters or more. Then either it
    holds an `@`, which makes it part of a secret (the driver read `pw@host` because
    the password held an `@`), whatever else it looks like; or it has a dot (an IPv6
    literal in brackets has none in its first colon-part, `[2001`) and is no IP
    address."""
    return len(text) >= constants.REDACTION_MIN_LENGTH and (
        "@" in text or ("." in text and not _is_ip(text))
    )


def _is_ip(text: str) -> bool:
    try:
        ipaddress.ip_address(text)
    except ValueError:
        return False
    return True


def _secrets_of(pairs: Sequence[tuple[str, str]]) -> dict[str, str]:
    """The secret values among `(name, value)` pairs, each mapped to its variable's
    name; for each URL-shaped one, its hosts too (`_hosts_of`), under the same name.
    A host that a non-secret value holds, as `APP_URL` holds the app's, is left."""
    non_secret_values = {value for name, value in pairs if _is_non_secret(name, value)}
    named: dict[str, str] = {}

    def hold(text: str, name: str) -> None:
        holder = named.get(text)
        if holder is None or name < holder:
            named[text] = name

    for name, value in pairs:
        if len(value) < constants.REDACTION_MIN_LENGTH:
            continue
        if _is_non_secret(name, value) or value in non_secret_values:
            continue
        hold(value, name)
        for host in _hosts_of(value):
            if not any(host in public for public in non_secret_values):
                for spelling in {host, host.lower()}:
                    hold(spelling, name)
    return {value: name for value, name in named.items() if not os.path.exists(value)}


def secret_values() -> dict[str, str]:
    """Every secret value, mapped to the name of the variable that holds it.

    The union of `os.environ` and every pair `envfiles.read_env_files()`
    returns, so a value from either checkout's files counts even where the two
    disagree on a name. The module's docstring gives the three exceptions; the
    third, `os.path.exists`, resolves a relative value against the current
    folder, so the answer for one depends on where the process runs. When two
    secret names share a value, the alphabetically first one names it. The hosts
    of a URL-shaped value are secrets too, under the same name (`_hosts_of`).

    A failure to read the env files propagates: with a secret unknown, a record
    could leak it.
    """
    return _secrets_of([*os.environ.items(), *envfiles.read_env_files()])


def environ_secret_values(environ: Mapping[str, str]) -> dict[str, str]:
    """The secret values of `environ` alone, as `secret_values` finds them.

    For the environment of a child process, whose own variables (the direct
    database URL the nightly job builds for it) this process does not hold. It
    reads neither `os.environ` nor the env files.
    """
    return _secrets_of(list(environ.items()))


def _longest_first(secrets: Mapping[str, str]) -> list[str]:
    return sorted(secrets, key=lambda value: (-len(value), value))


def _starts_pattern(secrets: Mapping[str, str]) -> re.Pattern[str]:
    """A pattern that finds, at every position, the longest secret that starts there.

    It is a lookahead, so it consumes nothing and `finditer` reports a secret
    that starts inside another one, as well as the one that contains it. With no
    secrets it matches nowhere.
    """
    if not secrets:
        return re.compile(r"(?!)")
    alternatives = "|".join(re.escape(secret) for secret in _longest_first(secrets))
    return re.compile(f"(?=({alternatives}))")


def _replace_in_text(
    text: str, pattern: re.Pattern[str], secrets: Mapping[str, str]
) -> tuple[str, list[str]]:
    """`text` with each secret replaced, and the variable names used, in order.

    The occurrences come in start order. One that ends inside what a placeholder
    already covers adds nothing; any other writes its placeholder after the
    plain text before it (none, when it starts inside the covered text). So a
    secret that overlaps another leaves no fragment, a contained one adds no
    placeholder, and two that only touch keep one placeholder each. The text
    is built from pieces, so no backslash in a secret or a name is expanded, and
    a placeholder is never scanned again.
    """
    pieces: list[str] = []
    names: list[str] = []
    covered = 0  # text before this index is in `pieces` or under a placeholder
    for match in pattern.finditer(text):
        secret = match.group(1)
        start = match.start()
        end = start + len(secret)
        if end <= covered:
            continue
        name = _shown_name(secrets[secret])
        pieces.append(text[covered:start])
        pieces.append(f"[redacted:{name}]")
        names.append(name)
        covered = end
    pieces.append(text[covered:])
    return "".join(pieces), names


def _walk(item: Any, pattern: re.Pattern[str], secrets: Mapping[str, str]) -> Any:
    if isinstance(item, str):
        return _replace_in_text(item, pattern, secrets)[0]
    if isinstance(item, dict):
        walked: dict[Any, Any] = {}
        sources: dict[Any, Any] = {}
        for key, entry in item.items():
            new_key = _walk(key, pattern, secrets) if isinstance(key, str) else key
            if new_key in walked:
                raise LedgerError(
                    "two keys of one record redact to the same text; variables "
                    f"involved: {_names_in(sources[new_key], key, pattern, secrets)}"
                )
            walked[new_key] = _walk(entry, pattern, secrets)
            sources[new_key] = key
        return walked
    if isinstance(item, (list, tuple)):
        return [_walk(entry, pattern, secrets) for entry in item]
    return item


def _names_in(
    first: str, second: str, pattern: re.Pattern[str], secrets: Mapping[str, str]
) -> str:
    """The variable names replaced in two keys, sorted and joined: never a value."""
    names = {
        name
        for key in (first, second)
        for name in _replace_in_text(key, pattern, secrets)[1]
    }
    return ", ".join(sorted(names))


def redact(value: JsonValue, secrets: Mapping[str, str]) -> JsonValue:
    """`value` with every secret replaced by `[redacted:<NAME>]`.

    Callers convert values to JSON types first: str, int, float, bool, None,
    list, tuple and dict. Dict keys that are strings, dict values and list
    items are walked; a tuple becomes a list, and the input is not changed.
    Anything else is returned untouched, secrets in it and all: a Path, a
    datetime, bytes, a set, a mapping that is not a dict, and a dict key that is
    not a string.

    In each string every occurrence of a secret is found, longest first where
    several start at one place, and occurrences that overlap are merged: one
    that reaches past the text already replaced gets its own placeholder, one
    wholly inside it gets none, so no part of a secret is left. A placeholder is
    never scanned again.

    Raises `LedgerError` when two keys of one dict redact to the same text, since
    a record that drops a key is wrong; the message names the variables, never a
    value.
    """
    return _walk(value, _starts_pattern(secrets), secrets)


def find_secret(text: str, secrets: Mapping[str, str]) -> str | None:
    """The name of the first variable whose value occurs in `text`, else None.

    Values are checked longest first. It returns the variable's name (`UNNAMED`
    when the name is not plain text, see `_shown_name`), never its value.
    """
    for secret in _longest_first(secrets):
        if secret in text:
            return _shown_name(secrets[secret])
    return None
