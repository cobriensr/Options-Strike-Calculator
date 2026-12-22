"""
SPXW 0DTE open-interest cache

Keeps, one file per day, every SPXW contract that expired on that day with the
open interest Unusual Whales reports for it, so the pin analysis can measure
open-interest predictors without asking UW again. A cached day is never
fetched twice, so a day is cached only once it is over (see `covered_days`).

    ml/data/pin_0dte/YYYY-MM-DD.json
    {"date": "YYYY-MM-DD", "fetched_at": <UTC ISO>, "contracts": [
        {"option_symbol", "strike", "side": "C" | "P", "open_interest", "prev_oi"}]}

An empty day (UW answered with no contracts) is `"contracts": []`, which tells
it apart from a day that failed and has no file. ml/data/ is gitignored: UW's
per-day data stays local.

Usage (from ml/):
    make pin-cache        # fill every covered day that has no file yet
    python src/pin_0dte_cache.py

Rules (spec: docs/superpowers/specs/2026-12-21-pin-max-pain-oi-0dte.md, P3):
  - one request at a time, never during 08:30-15:00 CT: the production crons
    share UW's 3-concurrent plan limit and a local script can't see their
    semaphore;
  - a day is written only once both sides finished all their pages, by a write
    to a temp file and an os.replace;
  - an HTTP error, a timeout or a 429 that keeps failing is never cached: the
    day is logged (date and status only, never the key or a header) and the
    next run retries it;
  - a 401 or 403 stops the whole fill, because every later call would fail the
    same way.

The Neon read of the covered days means a run belongs in 05:00-17:45 CT. The
first backfill (about 370 calls) belongs in 05:00-08:30 CT.
"""

import datetime
import json
import os
import re
import sys
import tempfile
import time
from collections.abc import Iterable
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import requests

from utils import ML_ROOT, load_data, load_env

CACHE_DIR = ML_ROOT / "data" / "pin_0dte"

_URL = "https://api.unusualwhales.com/api/stock/SPXW/option-contracts"
# UW's edge answers the default Python-urllib agent with 403 (see _USER_AGENT in
# scripts/backfill_net_flow_history.py); any explicit agent passes.
_USER_AGENT = "strike-calculator-pin-cache/1.0"
_TIMEOUT_S = 30
_PAGE_LIMIT = 500
# Pages 0 to 8. A tenth page (index 9) is an error: 0DTE SPXW holds about 600
# contracts a day, so nine full pages of one side mean `page` is being ignored.
_MAX_PAGES = 9
# The waits before each retry of a 429: three retries, four tries in all.
_RETRY_WAITS_S = (2.0, 8.0, 30.0)
_SIDES = ("call", "put")
_SIDE_LETTER = {"call": "C", "put": "P"}

_SESSION_OPEN_MIN = 8 * 60 + 30  # 08:30 CT
_SESSION_CLOSE_MIN = 15 * 60  # 15:00 CT, exclusive
_CT = ZoneInfo("America/Chicago")

# OCC symbol: root, YYMMDD expiry, C or P, the strike times 1000 in 8 digits.
_SYMBOL = re.compile(r"SPXW(\d{6})([CP])(\d{8})")

_COLUMNS = {
    "option_symbol": "str",
    "strike": "float64",
    "side": "str",
    "open_interest": "int64",
    "prev_oi": "int64",
}


class UWFetchError(RuntimeError):
    """A day could not be fetched. The text holds no key, header or payload."""


class UWAuthError(UWFetchError):
    """UW answered 401 or 403: the key or the agent is wrong."""


@dataclass
class FillResult:
    """What one fill did, in days."""

    fetched: int = 0  # written with contracts
    cached: int = 0  # skipped: a file was already there
    empty: int = 0  # written as empty
    too_recent: int = 0  # not before today in CT: left alone
    skipped_market_hours: bool = False
    auth_failed: bool = False
    failed_days: list[datetime.date] = field(default_factory=list)

    @property
    def failed(self) -> int:
        return len(self.failed_days)


# ── The clock ────────────────────────────────────────────────────────────


def _now_ct() -> datetime.datetime:
    return datetime.datetime.now(_CT)


def _in_market_hours(now: datetime.datetime) -> bool:
    minutes = now.hour * 60 + now.minute
    return _SESSION_OPEN_MIN <= minutes < _SESSION_CLOSE_MIN


# ── Fetching ─────────────────────────────────────────────────────────────


def _get_page(api_key: str, params: dict) -> list:
    """One page of UW's option-contracts route; a 429 is retried with a backoff.

    Raises UWAuthError on 401/403 and UWFetchError on anything else wrong. The
    key goes in the Authorization header only, and no message carries it.
    """
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Accept": "application/json",
        "User-Agent": _USER_AGENT,
    }
    tries = len(_RETRY_WAITS_S) + 1
    for attempt in range(tries):
        try:
            resp = requests.get(
                _URL, params=params, headers=headers, timeout=_TIMEOUT_S
            )
        except requests.RequestException as exc:
            # The type only: the text of a requests error can carry a URL.
            raise UWFetchError(f"request failed ({type(exc).__name__})") from None
        status = resp.status_code
        if status != 429:
            break
        if attempt < tries - 1:
            time.sleep(_RETRY_WAITS_S[attempt])
    if status in (401, 403):
        raise UWAuthError(f"HTTP {status}")
    if status != 200:  # a 429 on the last try ends here too
        raise UWFetchError(f"HTTP {status}")
    try:
        body = resp.json()
    except ValueError:
        raise UWFetchError("response is not JSON") from None
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, list):
        raise UWFetchError("response has no data list")
    return data


def _count(raw: dict, name: str) -> int:
    """An open-interest figure as an int; a number or a numeric string."""
    value = raw.get(name)
    if not isinstance(value, int | float | str):
        raise UWFetchError(f"a contract has no usable {name}")
    try:
        # True reads as the text "True", which is no number: it fails here.
        number = Decimal(str(value))
    except InvalidOperation:
        raise UWFetchError(f"a contract has no usable {name}") from None
    if not number.is_finite() or number < 0 or number != number.to_integral_value():
        raise UWFetchError(f"a contract has no usable {name}")
    return int(number)


def _parse_contract(raw: object, day: datetime.date, option_type: str) -> dict:
    """One UW row as a cache row; any row that doesn't parse fails the day."""
    if not isinstance(raw, dict):
        raise UWFetchError("a contract row is not an object")
    option_symbol = raw.get("option_symbol")
    match = _SYMBOL.fullmatch(option_symbol) if isinstance(option_symbol, str) else None
    if match is None:
        raise UWFetchError("a contract has an unreadable option symbol")
    expiry, letter, strike = match.groups()
    if expiry != f"{day:%y%m%d}":
        raise UWFetchError("a contract symbol expires on another day than asked")
    if letter != _SIDE_LETTER[option_type]:
        raise UWFetchError("a contract has the wrong side for its request")
    return {
        "option_symbol": option_symbol,
        "strike": int(strike) / 1000,
        "side": letter,
        "open_interest": _count(raw, "open_interest"),
        "prev_oi": _count(raw, "prev_oi"),
    }


def _fetch_side(api_key: str, day: datetime.date, option_type: str) -> list[dict]:
    """Every contract of one side, paged until a short or an empty page.

    Each side is requested alone, ordered by expiry, which with one expiry is
    the strike and so total. UW's default order is volume, and the many
    zero-volume 0DTE contracts tie: a page boundary inside a tie can repeat
    one contract and drop another, and de-duplicating would hide the drop.
    """
    seen: dict[str, dict] = {}
    for page in range(_MAX_PAGES):
        rows = _get_page(
            api_key,
            {
                "date": day.isoformat(),
                "expiry": day.isoformat(),
                "option_type": option_type,
                "order": "expiry",
                "direction": "asc",
                "limit": _PAGE_LIMIT,
                "page": page,
            },
        )
        if not rows:
            return list(seen.values())  # the normal end after a full page
        added = 0
        for raw in rows:
            contract = _parse_contract(raw, day, option_type)
            if contract["option_symbol"] not in seen:
                seen[contract["option_symbol"]] = contract
                added += 1
        if added == 0:
            raise UWFetchError(f"{option_type} page {page} has no new contracts")
        if len(rows) < _PAGE_LIMIT:
            return list(seen.values())
    raise UWFetchError(f"{option_type} side reached a tenth page")


def fetch_day(api_key: str, day: datetime.date) -> list[dict]:
    """Every SPXW contract expiring `day`, as UW reported it at date=`day`.

    Each dict: option_symbol, strike (float), side ("C" or "P"), open_interest
    and prev_oi (ints). Sorted by strike, then side. Raises UWFetchError (or
    its UWAuthError) on any failure: nothing partial is returned.
    """
    contracts = [
        contract
        for option_type in _SIDES
        for contract in _fetch_side(api_key, day, option_type)
    ]
    return sorted(contracts, key=lambda c: (c["strike"], c["side"]))


# ── The files ────────────────────────────────────────────────────────────


def _day_path(day: datetime.date, cache_dir: Path) -> Path:
    return cache_dir / f"{day.isoformat()}.json"


def _write_day(day: datetime.date, contracts: list[dict], cache_dir: Path) -> None:
    """Write a day whole: a temp file in the folder, then os.replace over it."""
    payload = {
        "date": day.isoformat(),
        "fetched_at": datetime.datetime.now(datetime.UTC).isoformat(),
        "contracts": contracts,
    }
    cache_dir.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(
        dir=cache_dir, prefix=f".{day.isoformat()}.", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, _day_path(day, cache_dir))
    except BaseException:
        Path(temp_name).unlink(missing_ok=True)
        raise


def load_day(day: datetime.date, cache_dir: Path = CACHE_DIR) -> pd.DataFrame | None:
    """A cached day as a frame, or None when the day has no file.

    A day recorded as empty gives an empty frame with the same columns.
    """
    try:
        text = _day_path(day, cache_dir).read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    contracts = json.loads(text)["contracts"]
    return pd.DataFrame(contracts, columns=list(_COLUMNS)).astype(_COLUMNS)


# ── Which days, and the fill ─────────────────────────────────────────────


def covered_days(today_ct: datetime.date) -> list[datetime.date]:
    """The days the pin analysis covers, before `today_ct`, oldest first.

    One Neon read. The query mirrors load_strike_data("0dte") in
    pin_analysis.py: SPX rows whose expiry is their own date, joined to the
    day's outcome. If that read's FROM or WHERE changes, change this one (a
    test compares them). Today is left out so a day is cached only after UW's
    after-close update.
    """
    frame = load_data(
        f"""
        SELECT DISTINCT se.date
        FROM strike_exposures se
        JOIN outcomes o ON o.date = se.date
        WHERE se.ticker = 'SPX' AND se.expiry = se.date
          AND se.date < DATE '{today_ct.isoformat()}'
        ORDER BY se.date
        """
    )
    return [stamp.date() for stamp in frame.index]


def fill(
    days: Iterable[datetime.date], api_key: str, cache_dir: Path = CACHE_DIR
) -> FillResult:
    """Fetch and write each day that has no file; one day, one request at a time.

    A day that is not before today in CT is left alone, and nothing is fetched
    in 08:30-15:00 CT (the clock is read again before each day). A failed day is
    logged and the fill goes on; a 401 or 403 stops it.
    """
    result = FillResult()
    today = _now_ct().date()
    wanted = set(days)
    due = sorted(day for day in wanted if day < today)
    result.too_recent = len(wanted) - len(due)
    missing = [day for day in due if not _day_path(day, cache_dir).exists()]
    result.cached = len(due) - len(missing)
    for position, day in enumerate(missing):
        if _in_market_hours(_now_ct()):
            print(
                "UW fill skipped: it never calls UW during 08:30-15:00 CT "
                f"({len(missing) - position} day(s) not fetched).",
                flush=True,
            )
            result.skipped_market_hours = True
            break
        try:
            contracts = fetch_day(api_key, day)
        except UWFetchError as exc:
            result.failed_days.append(day)
            print(f"  {day}: failed ({exc})", flush=True)
            if isinstance(exc, UWAuthError):
                result.auth_failed = True
                print("  Stopping the fill: UW refused the key or the agent.")
                break
            continue
        _write_day(day, contracts, cache_dir)
        if contracts:
            result.fetched += 1
        else:
            result.empty += 1
        print(f"  {day}: {len(contracts)} contracts", flush=True)
    return result


def main() -> int:
    """Fill every covered day that has no file. 1 only for a missing or
    refused key; days that failed are reported and the exit stays 0."""
    api_key = load_env().get("UW_API_KEY", "").strip()
    if not api_key:
        print("UW_API_KEY is not set: add it to the repo-root .env.")
        return 1
    result = fill(covered_days(_now_ct().date()), api_key)
    print(
        f"pin_0dte_cache: {result.fetched} fetched, {result.empty} empty, "
        f"{result.cached} cached"
    )
    if result.failed:
        word = "day" if result.failed == 1 else "days"
        listed = ", ".join(day.isoformat() for day in result.failed_days)
        print(f"{result.failed} {word} failed: {listed}")
    if result.auth_failed:
        print("UW refused the request: check UW_API_KEY in .env.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
