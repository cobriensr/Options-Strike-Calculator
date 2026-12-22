"""The 0DTE open-interest cache: one file a day of SPXW contracts from UW.

pin_0dte_cache pages UW's option-contracts route once for calls and once for
puts, parses strike and side from each OCC symbol, and writes a day to
ml/data/pin_0dte/ only when both sides finished. Every request goes to the
FakeUW below, which stands in for requests.get at the module boundary (the
conftest guard would stop a real one). The contracts are made up. The module
reads its folder from the module-level CACHE_DIR when it is called, and an
autouse fixture points that at a folder under tmp_path for every test, so the
real one is never written (a second autouse fixture fails a test that did).
Inside a test load_env() never returns UW_API_KEY (the guard's loader wrap
drops it), so the tests that reach the key patch the module's own load_env.
Spec: docs/superpowers/specs/2026-12-21-pin-max-pain-oi-0dte.md, decision P3.
"""

import datetime
import json
import os
from dataclasses import dataclass
from itertools import zip_longest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from zoneinfo import ZoneInfo

import pandas as pd
import pytest
import requests

import pin_0dte_cache as cache
import pin_analysis

CT = ZoneInfo("America/Chicago")
API_KEY = "fake-key-0000-1111-2222"
LETTER = {"call": "C", "put": "P"}

# Made-up days. TODAY is the date the clock fixture starts on, so the days
# before it can be fetched.
TODAY = datetime.date(2026, 3, 5)
DAY = datetime.date(2026, 3, 4)
DAY2 = datetime.date(2026, 3, 3)
DAY3 = datetime.date(2026, 3, 2)

# The real function and folder, kept before the fixtures replace them.
REAL_NOW_CT = cache._now_ct
REAL_CACHE_DIR = cache.CACHE_DIR

MISSING = object()


# ── Fakes ─────────────────────────────────────────────────────────────────


class FakeResponse:
    """The two things pin_0dte_cache reads off a requests response."""

    def __init__(self, status_code=200, body=None, json_error=None):
        self.status_code = status_code
        self._body = body
        self._json_error = json_error

    def json(self):
        if self._json_error is not None:
            raise self._json_error
        return self._body


@dataclass
class Call:
    url: str
    params: dict
    headers: dict
    timeout: object


class FakeUW:
    """requests.get, answering from `route(call)` and recording every call.

    A route returns a FakeResponse, or an exception to raise.
    """

    def __init__(self, route):
        self.route = route
        self.calls: list[Call] = []

    def __call__(self, url, params=None, headers=None, timeout=None):
        call = Call(url, dict(params or {}), dict(headers or {}), timeout)
        self.calls.append(call)
        outcome = self.route(call)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    def pages(self, side: str) -> list[int]:
        return [c.params["page"] for c in self.calls if c.params["option_type"] == side]

    def days(self) -> set[str]:
        return {c.params["date"] for c in self.calls}


def symbol(day: datetime.date, letter: str, strike: float, root: str = "SPXW") -> str:
    return f"{root}{day:%y%m%d}{letter}{round(strike * 1000):08d}"


def raw_contract(day, letter, strike, oi=10, prev_oi=8, root="SPXW") -> dict:
    """One row as UW sends it, with fields the cache drops."""
    return {
        "option_symbol": symbol(day, letter, strike, root),
        "open_interest": oi,
        "prev_oi": prev_oi,
        "volume": 5,
        "nbbo_bid": "1.25",
    }


def chain(day, side: str, n: int, first: int = 1000, root="SPXW") -> list[dict]:
    """n contracts of one side at distinct strikes."""
    return [raw_contract(day, LETTER[side], first + i, root=root) for i in range(n)]


def serve(calls=(), puts=()):
    """A route that pages as UW does: `limit` rows a page, the rest later."""
    rows = {"call": list(calls), "put": list(puts)}

    def route(call):
        side = rows[call.params["option_type"]]
        page, limit = call.params["page"], call.params["limit"]
        return FakeResponse(body={"data": side[page * limit : (page + 1) * limit]})

    return route


# One contract as the cache file holds it (a made-up one on a made-up day).
CONTRACT_A = {
    "option_symbol": "SPXW260302C05000000",
    "strike": 5000.0,
    "side": "C",
    "open_interest": 3,
    "prev_oi": 2,
}


def basic_route(call):
    """Two calls and two puts for whatever date is asked, on page 0 only."""
    day = datetime.date.fromisoformat(call.params["date"])
    side = call.params["option_type"]
    strikes = (5000, 5005) if side == "call" else (4990, 4995)
    rows = [raw_contract(day, LETTER[side], s) for s in strikes]
    return FakeResponse(body={"data": rows if call.params["page"] == 0 else []})


def day_file(cache_dir: Path, day: datetime.date) -> Path:
    return cache_dir / f"{day.isoformat()}.json"


def listing(cache_dir: Path) -> list[str]:
    """The file names in the cache folder; none while the folder is not made."""
    if not cache_dir.exists():
        return []
    return sorted(p.name for p in cache_dir.iterdir())


def write_cached(cache_dir: Path, day: datetime.date, contracts=()) -> Path:
    """A day file as the module writes it, made by hand."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    path = day_file(cache_dir, day)
    path.write_text(
        json.dumps(
            {
                "date": day.isoformat(),
                "fetched_at": "2026-03-05T11:00:00+00:00",
                "contracts": list(contracts),
            }
        )
    )
    return path


def covered_frame(days) -> pd.DataFrame:
    """What utils.load_data returns for a one-column date query."""
    return pd.DataFrame(index=pd.DatetimeIndex(pd.to_datetime(list(days)), name="date"))


# ── Fixtures ──────────────────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def cache_dir(monkeypatch, tmp_path):
    """The module's cache folder, moved under tmp_path (and not made yet) for
    every test. The module reads CACHE_DIR when it is called, so this takes
    effect with no folder parameter."""
    folder = tmp_path / "pin_0dte"
    monkeypatch.setattr(cache, "CACHE_DIR", folder)
    return folder


@pytest.fixture(autouse=True)
def real_cache_untouched():
    """Fail a test that wrote to the real cache folder. It is gitignored, so
    nothing else would notice, and it will hold the owner's data."""

    def names():
        if not REAL_CACHE_DIR.exists():
            return None
        return sorted(p.name for p in REAL_CACHE_DIR.glob("*"))

    before = names()
    yield
    assert names() == before, "a test wrote to the real cache folder"


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    """The module's clock, at 06:00 CT on TODAY; a test moves it with .at()."""

    class Clock:
        now = datetime.datetime(2026, 3, 5, 6, 0, tzinfo=CT)

        def at(self, hour, minute=0):
            self.now = self.now.replace(hour=hour, minute=minute)

    fake = Clock()
    monkeypatch.setattr(cache, "_now_ct", lambda: fake.now)
    return fake


@pytest.fixture(autouse=True)
def sleeps(monkeypatch):
    """No test sleeps for real: the backoff's waits are recorded instead."""
    waited: list[float] = []
    monkeypatch.setattr(cache.time, "sleep", waited.append)
    return waited


@pytest.fixture
def uw(monkeypatch):
    """Install a route as requests.get; returns the FakeUW that records calls."""

    def install(route):
        fake = FakeUW(route)
        monkeypatch.setattr(cache.requests, "get", fake)
        return fake

    return install


@pytest.fixture
def main_run(monkeypatch):
    """main() with a fake key and a covered-days read that answers what run()
    is given. run(*days) returns main's exit code."""
    queries: list[str] = []
    monkeypatch.setattr(cache, "load_env", lambda: {"UW_API_KEY": API_KEY})

    def run(*covered):
        def load_data(query):
            queries.append(" ".join(query.split()))
            return covered_frame(covered)

        monkeypatch.setattr(cache, "load_data", load_data)
        return cache.main()

    return SimpleNamespace(run=run, queries=queries)


# ── Parsing ───────────────────────────────────────────────────────────────


def test_strike_and_side_come_from_the_symbol(uw):
    day = datetime.date(2026, 12, 21)
    uw(
        serve(
            calls=[
                {
                    "option_symbol": "SPXW261221C07240000",
                    "open_interest": 3,
                    "prev_oi": 2,
                },
                {
                    "option_symbol": "SPXW261221C07242500",
                    "open_interest": 1,
                    "prev_oi": 1,
                },
            ],
            puts=[
                {
                    "option_symbol": "SPXW261221P00005000",
                    "open_interest": 4,
                    "prev_oi": 5,
                }
            ],
        )
    )

    contracts = cache.fetch_day(API_KEY, day).contracts

    assert [(c["option_symbol"], c["side"], c["strike"]) for c in contracts] == [
        ("SPXW261221P00005000", "P", 5.0),
        ("SPXW261221C07240000", "C", 7240.0),
        ("SPXW261221C07242500", "C", 7242.5),
    ]


def test_fetch_day_returns_the_five_fields_sorted_by_strike_then_side(uw):
    uw(
        serve(
            calls=[
                raw_contract(DAY, "C", 5005, oi=7, prev_oi=6),
                raw_contract(DAY, "C", 5000, oi=9, prev_oi=2),
            ],
            puts=[
                raw_contract(DAY, "P", 5000, oi=1, prev_oi=0),
                raw_contract(DAY, "P", 4995, oi=4, prev_oi=3),
            ],
        )
    )

    contracts = cache.fetch_day(API_KEY, DAY).contracts

    assert contracts == [
        {
            "option_symbol": symbol(DAY, "P", 4995),
            "strike": 4995.0,
            "side": "P",
            "open_interest": 4,
            "prev_oi": 3,
        },
        {
            "option_symbol": symbol(DAY, "C", 5000),
            "strike": 5000.0,
            "side": "C",
            "open_interest": 9,
            "prev_oi": 2,
        },
        {
            "option_symbol": symbol(DAY, "P", 5000),
            "strike": 5000.0,
            "side": "P",
            "open_interest": 1,
            "prev_oi": 0,
        },
        {
            "option_symbol": symbol(DAY, "C", 5005),
            "strike": 5005.0,
            "side": "C",
            "open_interest": 7,
            "prev_oi": 6,
        },
    ]
    assert all(type(c["strike"]) is float for c in contracts)


@pytest.mark.parametrize(
    ("sent", "expected"),
    [(12, 12), ("34", 34), (56.0, 56), (" 78 ", 78), ("0", 0), ("1200.0", 1200)],
)
def test_open_interest_arrives_as_a_number_or_a_numeric_string(uw, sent, expected):
    row = raw_contract(DAY, "C", 5000)
    row["open_interest"] = sent
    row["prev_oi"] = sent
    uw(serve(calls=[row], puts=chain(DAY, "put", 1)))

    [contract] = [
        c for c in cache.fetch_day(API_KEY, DAY).contracts if c["side"] == "C"
    ]

    assert contract["open_interest"] == expected
    assert contract["prev_oi"] == expected
    assert type(contract["open_interest"]) is int
    assert type(contract["prev_oi"]) is int


UNUSABLE_COUNTS = ["", "abc", 1.5, "2.5", -3, True, float("nan"), float("inf")]


@pytest.mark.parametrize("field", ["open_interest", "prev_oi"])
@pytest.mark.parametrize("value", UNUSABLE_COUNTS)
def test_an_unusable_open_interest_fails_the_day(uw, field, value):
    # On the put side, so the calls have parsed fine before it fails.
    bad = raw_contract(DAY, "P", 4990)
    bad[field] = value
    uw(serve(calls=chain(DAY, "call", 2), puts=[bad]))

    with pytest.raises(cache.UWFetchError, match=f"no usable {field}"):
        cache.fetch_day(API_KEY, DAY)


@pytest.mark.parametrize("value", [MISSING, None])
def test_a_missing_or_null_open_interest_fails_the_day(uw, value):
    """open_interest stays required: it is the start-of-day figure the pin
    analysis measures. Only prev_oi may be null."""
    bad = raw_contract(DAY, "P", 4990)
    if value is MISSING:
        del bad["open_interest"]
    else:
        bad["open_interest"] = value
    uw(serve(calls=chain(DAY, "call", 2), puts=[bad]))

    with pytest.raises(cache.UWFetchError, match="no usable open_interest"):
        cache.fetch_day(API_KEY, DAY)


@pytest.mark.parametrize("value", [MISSING, None])
def test_a_null_or_missing_prev_oi_is_cached_as_null(uw, value):
    """A strike listed that day has no previous-day record: UW sends
    "prev": null for it, and that is a fact about the strike, not a fault."""
    bare = raw_contract(DAY, "P", 4990, oi=0)
    if value is MISSING:
        del bare["prev_oi"]
    else:
        bare["prev_oi"] = value
    uw(serve(calls=chain(DAY, "call", 2), puts=[bare, raw_contract(DAY, "P", 4995)]))

    fetched = cache.fetch_day(API_KEY, DAY)

    by_symbol = {c["option_symbol"]: c for c in fetched.contracts}
    assert by_symbol[symbol(DAY, "P", 4990)]["prev_oi"] is None
    assert by_symbol[symbol(DAY, "P", 4990)]["open_interest"] == 0
    assert by_symbol[symbol(DAY, "P", 4995)]["prev_oi"] == 8
    assert len(fetched.contracts) == 4


def test_a_null_prev_oi_is_written_as_json_null_and_loads_as_na(uw, cache_dir):
    bare = raw_contract(DAY, "P", 4990, oi=0, prev_oi=None)
    uw(serve(calls=chain(DAY, "call", 1), puts=[bare, raw_contract(DAY, "P", 4995)]))

    result = cache.fill([DAY], API_KEY)

    assert (result.fetched, result.failed) == (1, 0)
    text = day_file(cache_dir, DAY).read_text()
    stored = {c["option_symbol"]: c for c in json.loads(text)["contracts"]}
    assert stored[symbol(DAY, "P", 4990)]["prev_oi"] is None
    assert '"prev_oi": null' in text
    frame = cache.load_day(DAY)
    assert frame["prev_oi"].dtype == "Int64"
    assert frame["open_interest"].dtype == "int64"
    by_symbol = frame.set_index("option_symbol")["prev_oi"]
    assert by_symbol[symbol(DAY, "P", 4990)] is pd.NA
    assert by_symbol[symbol(DAY, "P", 4995)] == 8
    assert int(frame["prev_oi"].isna().sum()) == 1


@pytest.mark.parametrize(
    "bad_symbol",
    [
        "garbage",
        "SPXW261221X07240000",  # side is neither C nor P
        "SPXW26122C07240000",  # date is one digit short
        "SPXW261221C0724000",  # strike is one digit short
        "SPXW261221C072400000",  # strike is one digit long
        "SPX261221C072400000",  # an SPX symbol with its strike one digit long
        "SPXQ261221C07240000",  # a root that is neither SPXW nor SPX
        "SPXWW261221C07240000",  # one letter too many in the root
        "XSP261221C07240000",  # another index's root
        "SPXW261222C07240000",  # expires a day other than the one asked for
        "",
        None,
        MISSING,
    ],
)
def test_a_symbol_that_will_not_parse_fails_the_day(uw, bad_symbol):
    day = datetime.date(2026, 12, 21)
    bad = raw_contract(day, "C", 7240)
    if bad_symbol is MISSING:
        del bad["option_symbol"]
    else:
        bad["option_symbol"] = bad_symbol
    uw(serve(calls=[bad], puts=chain(day, "put", 2)))

    with pytest.raises(cache.UWFetchError, match="symbol"):
        cache.fetch_day(API_KEY, day)


def test_a_contract_on_the_wrong_side_fails_the_day(uw):
    """A put in the call request means UW ignored option_type."""
    uw(serve(calls=[raw_contract(DAY, "P", 5000)]))

    with pytest.raises(cache.UWFetchError, match="side"):
        cache.fetch_day(API_KEY, DAY)


# ── SPX-root symbols (a third Friday) ─────────────────────────────────────


def mixed(day, side, spxw, spx, first=1000):
    """One side's rows as UW sends them on a third Friday: `spxw` SPXW and
    `spx` AM-settled SPX contracts, interleaved."""
    wide = chain(day, side, spxw, first=first)
    am = chain(day, side, spx, first=first + 3000, root="SPX")
    return [row for pair in zip_longest(wide, am) for row in pair if row is not None]


def test_spx_root_symbols_are_skipped_and_counted_across_both_sides(uw):
    uw(
        serve(
            calls=mixed(DAY, "call", 2, 3),
            puts=mixed(DAY, "put", 2, 4),
        )
    )

    fetched = cache.fetch_day(API_KEY, DAY)

    assert len(fetched.contracts) == 4
    assert all(c["option_symbol"].startswith("SPXW") for c in fetched.contracts)
    assert fetched.skipped_spx_root == 7  # 3 on the call side, 4 on the put side


def test_a_normal_day_skips_no_spx_symbol(uw):
    uw(basic_route)

    assert cache.fetch_day(API_KEY, DAY).skipped_spx_root == 0


def test_an_spx_row_with_the_wrong_expiry_fails_the_day(uw):
    other = raw_contract(DAY + datetime.timedelta(days=1), "C", 5000, root="SPX")
    uw(serve(calls=[*chain(DAY, "call", 2), other], puts=chain(DAY, "put", 2)))

    with pytest.raises(cache.UWFetchError, match="another day"):
        cache.fetch_day(API_KEY, DAY)


def test_an_spx_row_on_the_wrong_side_fails_the_day(uw):
    wrong = raw_contract(DAY, "P", 5000, root="SPX")
    uw(serve(calls=[*chain(DAY, "call", 2), wrong], puts=chain(DAY, "put", 2)))

    with pytest.raises(cache.UWFetchError, match="side"):
        cache.fetch_day(API_KEY, DAY)


def test_an_unreadable_root_among_spx_rows_fails_the_day_and_writes_nothing(
    uw, cache_dir
):
    odd = raw_contract(DAY, "C", 5000, root="SPXQ")
    uw(serve(calls=[*mixed(DAY, "call", 2, 2), odd], puts=chain(DAY, "put", 2)))

    result = cache.fill([DAY], API_KEY)

    assert result.failed_days == [DAY]
    assert listing(cache_dir) == []


def test_a_full_page_that_is_mostly_spx_is_followed_to_the_next_page(uw):
    """The short-page rule counts the rows UW returned, not the SPXW ones: 500
    rows with 400 of them SPX is a full page, and the side goes on."""
    page_0 = mixed(DAY, "call", 100, 400)
    assert len(page_0) == 500
    page_1 = chain(DAY, "call", 30, first=2000)
    fake = uw(serve(calls=page_0 + page_1, puts=chain(DAY, "put", 2)))

    fetched = cache.fetch_day(API_KEY, DAY)

    assert fake.pages("call") == [0, 1]
    assert len([c for c in fetched.contracts if c["side"] == "C"]) == 130
    assert fetched.skipped_spx_root == 400


def test_a_page_of_only_new_spx_symbols_is_not_an_error(uw):
    """A skipped symbol counts as seen: the page brought something new."""
    page_1 = chain(DAY, "call", 3, first=6000, root="SPX")
    fake = uw(serve(calls=chain(DAY, "call", 500) + page_1, puts=chain(DAY, "put", 2)))

    fetched = cache.fetch_day(API_KEY, DAY)

    assert fake.pages("call") == [0, 1]
    assert len(fetched.contracts) == 502
    assert fetched.skipped_spx_root == 3


@pytest.mark.parametrize("put_rows", [chain(DAY, "put", 2, root="SPX"), []])
def test_a_day_with_only_spx_root_contracts_fails_and_writes_nothing(
    uw, cache_dir, put_rows
):
    """A third Friday always has SPXW rows: SPX rows and no SPXW on either side
    is a read that went wrong, and an empty day written from it would never be
    fetched again."""
    uw(serve(calls=chain(DAY, "call", 3, root="SPX"), puts=put_rows))

    with pytest.raises(cache.UWFetchError, match="the day has only SPX-root"):
        cache.fetch_day(API_KEY, DAY)

    result = cache.fill([DAY], API_KEY)
    assert result.failed_days == [DAY]
    assert (result.fetched, result.empty) == (0, 0)
    assert listing(cache_dir) == []


def test_a_repeated_page_made_only_of_spx_symbols_is_an_error(uw):
    fake = uw(repeat_route(chain(DAY, "call", 500, root="SPX")))

    with pytest.raises(cache.UWFetchError, match="no new"):
        cache.fetch_day(API_KEY, DAY)

    assert fake.pages("call") == [0, 1]


def test_an_spx_symbol_repeated_on_a_later_page_is_counted_once(uw):
    """A tie at the page edge repeats one contract: it is counted once."""
    page_0 = [*chain(DAY, "call", 499), raw_contract(DAY, "C", 6000, root="SPX")]
    page_1 = [page_0[-1], *chain(DAY, "call", 2, first=6001, root="SPX")]
    fake = uw(serve(calls=page_0 + page_1, puts=chain(DAY, "put", 2)))

    fetched = cache.fetch_day(API_KEY, DAY)

    assert fake.pages("call") == [0, 1]
    assert len(fetched.contracts) == 501  # 499 calls and 2 puts
    assert fetched.skipped_spx_root == 3  # 6000 once, then 6001 and 6002


# ── The request ───────────────────────────────────────────────────────────


def test_both_sides_are_requested_by_expiry_order_with_the_day_as_date_and_expiry(
    uw,
):
    fake = uw(basic_route)

    cache.fetch_day(API_KEY, DAY)

    assert [c.params["option_type"] for c in fake.calls] == ["call", "put"]
    for call in fake.calls:
        assert call.url == (
            "https://api.unusualwhales.com/api/stock/SPXW/option-contracts"
        )
        assert call.params == {
            "date": "2026-03-04",
            "expiry": "2026-03-04",
            "option_type": call.params["option_type"],
            "order": "expiry",
            "direction": "asc",
            "limit": 500,
            "page": 0,
        }


def test_the_first_request_of_each_side_carries_page_zero(uw):
    fake = uw(basic_route)

    cache.fetch_day(API_KEY, DAY)

    assert fake.pages("call") == [0]
    assert fake.pages("put") == [0]


def test_the_key_goes_in_the_authorization_header_and_nowhere_else(uw):
    fake = uw(basic_route)

    cache.fetch_day(API_KEY, DAY)

    for call in fake.calls:
        assert call.headers["Authorization"] == f"Bearer {API_KEY}"
        assert API_KEY not in call.url
        assert API_KEY not in json.dumps(call.params)
        others = {k: v for k, v in call.headers.items() if k != "Authorization"}
        assert API_KEY not in json.dumps(others)


def test_every_request_names_its_user_agent_and_has_a_timeout(uw):
    """UW's edge answers the default Python-urllib agent with 403."""
    fake = uw(basic_route)

    cache.fetch_day(API_KEY, DAY)

    for call in fake.calls:
        agent = call.headers["User-Agent"]
        assert agent.startswith("strike-calculator-pin-cache/")
        assert "python" not in agent.lower()
        assert isinstance(call.timeout, int | float)
        assert 0 < call.timeout <= 120


# ── Paging ────────────────────────────────────────────────────────────────


def test_paging_stops_on_a_short_page(uw):
    fake = uw(serve(calls=chain(DAY, "call", 503), puts=chain(DAY, "put", 3)))

    contracts = cache.fetch_day(API_KEY, DAY).contracts

    assert fake.pages("call") == [0, 1]  # 500, then 3: no page 2
    assert fake.pages("put") == [0]  # 3: no page 1
    assert len(contracts) == 506


def test_a_side_of_exactly_500_ends_on_the_empty_page(uw):
    fake = uw(serve(calls=chain(DAY, "call", 500), puts=chain(DAY, "put", 2)))

    contracts = cache.fetch_day(API_KEY, DAY).contracts

    assert fake.pages("call") == [0, 1]  # 500, then 0: the normal end
    assert len(contracts) == 502


def test_page_zero_empty_on_both_sides_is_an_empty_day(uw):
    fake = uw(serve())

    assert cache.fetch_day(API_KEY, DAY).contracts == []
    assert len(fake.calls) == 2


@pytest.mark.parametrize(("empty", "full"), [("call", "put"), ("put", "call")])
def test_a_day_with_one_empty_side_is_an_error_and_leaves_no_file(
    uw, cache_dir, empty, full
):
    """SPXW 0DTE always has both sides: one side answering with nothing is a
    half-read day, and caching it would be permanent."""
    rows = {"calls": [], "puts": []}
    rows[f"{full}s"] = chain(DAY, full, 2)
    fake = uw(serve(**rows))

    with pytest.raises(cache.UWFetchError, match=f"{empty} side has no contracts"):
        cache.fetch_day(API_KEY, DAY)
    assert fake.pages("call") == [0]  # both sides were asked before it decided
    assert fake.pages("put") == [0]

    result = cache.fill([DAY], API_KEY)
    assert result.failed_days == [DAY]
    assert (result.fetched, result.empty) == (0, 0)
    assert listing(cache_dir) == []


def test_pages_are_deduplicated_by_option_symbol(uw):
    calls = chain(DAY, "call", 500)
    # Page 1 repeats the last contract of page 0 and adds two.
    second_page = [calls[-1], *chain(DAY, "call", 2, first=5000)]
    puts = chain(DAY, "put", 2)

    def route(call):
        page = call.params["page"]
        if call.params["option_type"] == "put":
            return FakeResponse(body={"data": puts if page == 0 else []})
        return FakeResponse(body={"data": calls if page == 0 else second_page})

    fake = uw(route)

    contracts = cache.fetch_day(API_KEY, DAY).contracts

    symbols = [c["option_symbol"] for c in contracts]
    assert len(symbols) == 504
    assert len(set(symbols)) == 504
    assert fake.pages("call") == [0, 1]


def repeat_route(first_page):
    """Page 0 is `first_page`; page 1 is three of its rows again."""

    def route(call):
        if call.params["option_type"] == "put":
            return FakeResponse(body={"data": []})
        page = call.params["page"]
        return FakeResponse(body={"data": first_page if page == 0 else first_page[:3]})

    return route


def test_a_page_with_no_new_contracts_is_an_error(uw):
    # Page 1 is short and non-empty, but every row was on page 0.
    fake = uw(repeat_route(chain(DAY, "call", 500)))

    with pytest.raises(cache.UWFetchError, match="no new"):
        cache.fetch_day(API_KEY, DAY)

    assert fake.pages("call") == [0, 1]


def test_a_page_parameter_the_server_ignores_is_an_error(uw):
    """Every page the same 500 rows: page 1 adds nothing, so stop there."""
    first = chain(DAY, "call", 500)
    fake = uw(
        lambda call: FakeResponse(
            body={"data": first if call.params["option_type"] == "call" else []}
        )
    )

    with pytest.raises(cache.UWFetchError, match="no new"):
        cache.fetch_day(API_KEY, DAY)

    assert fake.pages("call") == [0, 1]


def test_a_tenth_page_is_an_error(uw):
    """Nine full pages of new contracts: the tenth (index 9) is never taken."""

    def route(call):
        page = call.params["page"]
        return FakeResponse(
            body={"data": chain(DAY, "call", 500, first=1000 + page * 500)}
        )

    fake = uw(route)

    with pytest.raises(cache.UWFetchError, match="tenth page"):
        cache.fetch_day(API_KEY, DAY)

    assert fake.pages("call") == list(range(9))


def test_a_failed_paging_rule_leaves_no_file(uw, cache_dir):
    uw(repeat_route(chain(DAY, "call", 500)))

    result = cache.fill([DAY], API_KEY)

    assert result.failed_days == [DAY]
    assert listing(cache_dir) == []


# ── Failures ──────────────────────────────────────────────────────────────


def test_a_429_is_retried_with_a_growing_backoff(uw, sleeps):
    answers = [FakeResponse(429), FakeResponse(429)]

    def route(call):
        return answers.pop(0) if answers else basic_route(call)

    fake = uw(route)

    contracts = cache.fetch_day(API_KEY, DAY).contracts

    assert len(contracts) == 4
    assert len(sleeps) == 2
    assert 0 < sleeps[0] < sleeps[1]
    # The two 429s repeated the call side's page 0; nothing was skipped.
    assert fake.pages("call") == [0, 0, 0]


def test_a_429_that_keeps_failing_fails_the_day(uw, sleeps, cache_dir):
    fake = uw(lambda call: FakeResponse(429))

    with pytest.raises(cache.UWFetchError, match="429"):
        cache.fetch_day(API_KEY, DAY)

    assert 3 <= len(fake.calls) <= 6  # a few attempts
    assert len(sleeps) == len(fake.calls) - 1
    assert sleeps == sorted(sleeps)

    result = cache.fill([DAY], API_KEY)
    assert result.failed_days == [DAY]
    assert listing(cache_dir) == []


FAILURES = {
    # A body that would read as an empty day, so only the status gives it away.
    "http 500": lambda call: FakeResponse(500, {"data": []}),
    "http 502": lambda call: FakeResponse(502, None),
    "http 404": lambda call: FakeResponse(404, {"data": []}),
    "http 422": lambda call: FakeResponse(422, {"error": "bad param"}),
    "timeout": lambda call: requests.Timeout("slow"),
    "connection": lambda call: requests.ConnectionError("down"),
    "not json": lambda call: FakeResponse(200, json_error=ValueError("no json")),
    "no data key": lambda call: FakeResponse(200, {"error": "x"}),
    "data not a list": lambda call: FakeResponse(200, {"data": "x"}),
    "body not an object": lambda call: FakeResponse(200, [1, 2]),
    "row not an object": lambda call: FakeResponse(200, {"data": ["x"]}),
    "429 forever": lambda call: FakeResponse(429),
}


@pytest.mark.parametrize("failure", list(FAILURES))
def test_a_failed_day_is_not_cached_and_the_fill_moves_on(
    uw, cache_dir, capsys, failure
):
    def route(call):
        if call.params["date"] == DAY2.isoformat():
            return FAILURES[failure](call)
        return basic_route(call)

    uw(route)

    result = cache.fill([DAY3, DAY2, DAY], API_KEY)

    assert result.failed_days == [DAY2]
    assert result.failed == 1
    assert result.fetched == 2
    assert not result.auth_failed
    assert listing(cache_dir) == [
        "2026-03-02.json",
        "2026-03-04.json",
    ]
    out = capsys.readouterr().out
    assert "2026-03-03" in out  # the failed day is named
    assert API_KEY not in out


def test_a_failure_on_the_put_side_writes_nothing_for_the_day(uw, cache_dir):
    def route(call):
        if call.params["option_type"] == "put":
            return FakeResponse(500, {})
        return basic_route(call)

    uw(route)

    result = cache.fill([DAY], API_KEY)

    assert result.failed_days == [DAY]
    assert listing(cache_dir) == []


def test_a_failure_is_logged_with_the_date_and_status_only(uw, cache_dir, capsys):
    uw(lambda call: FakeResponse(503, {"detail": f"token {API_KEY} rejected"}))

    cache.fill([DAY], API_KEY)

    out = capsys.readouterr()
    assert "2026-03-04" in out.out
    assert "503" in out.out
    assert API_KEY not in out.out + out.err
    assert "rejected" not in out.out + out.err


def test_an_exception_message_is_never_printed(uw, cache_dir, capsys):
    """Only the exception's type is logged: its text can carry a URL or key."""
    uw(lambda call: requests.ConnectionError(f"leaked {API_KEY} in the message"))

    cache.fill([DAY], API_KEY)

    out = capsys.readouterr()
    assert "ConnectionError" in out.out
    assert "leaked" not in out.out + out.err
    assert API_KEY not in out.out + out.err


@pytest.mark.parametrize("status", [401, 403])
def test_fetch_day_raises_the_auth_error_for_401_and_403(uw, status):
    uw(lambda call: FakeResponse(status, {"reason": "unrecognized_token"}))

    with pytest.raises(cache.UWAuthError, match=str(status)):
        cache.fetch_day(API_KEY, DAY)

    assert issubclass(cache.UWAuthError, cache.UWFetchError)


@pytest.mark.parametrize("status", [401, 403])
def test_a_401_or_403_stops_the_whole_fill(uw, cache_dir, status):
    def route(call):
        if call.params["date"] == DAY2.isoformat():
            return FakeResponse(status, {"reason": "unrecognized_token"})
        return basic_route(call)

    fake = uw(route)

    result = cache.fill([DAY3, DAY2, DAY], API_KEY)

    assert result.auth_failed
    assert result.fetched == 1
    assert result.failed_days == [DAY2]
    # DAY3 was fetched (2 calls), DAY2 got the refusal on its first call, and
    # DAY was never tried.
    assert len(fake.calls) == 3
    assert fake.days() == {"2026-03-02", "2026-03-03"}
    assert listing(cache_dir) == ["2026-03-02.json"]


# ── The files ─────────────────────────────────────────────────────────────


def test_fill_writes_one_json_file_a_day_in_the_documented_format(uw, cache_dir):
    uw(basic_route)

    before = datetime.datetime.now(datetime.UTC)
    result = cache.fill([DAY], API_KEY)
    after = datetime.datetime.now(datetime.UTC)

    assert result.fetched == 1
    payload = json.loads(day_file(cache_dir, DAY).read_text())
    assert list(payload) == ["date", "fetched_at", "contracts", "skipped_spx_root"]
    assert payload["date"] == "2026-03-04"
    fetched_at = datetime.datetime.fromisoformat(payload["fetched_at"])
    assert fetched_at.utcoffset() == datetime.timedelta(0)
    assert before <= fetched_at <= after
    assert len(payload["contracts"]) == 4
    assert payload["skipped_spx_root"] == 0
    assert type(payload["skipped_spx_root"]) is int
    assert set(payload["contracts"][0]) == {
        "option_symbol",
        "strike",
        "side",
        "open_interest",
        "prev_oi",
    }


def test_a_third_friday_is_written_with_only_spxw_and_the_skipped_count(
    uw, cache_dir, capsys
):
    uw(
        serve(
            calls=mixed(DAY, "call", 2, 276),
            puts=mixed(DAY, "put", 2, 276),
        )
    )

    result = cache.fill([DAY], API_KEY)

    assert (result.fetched, result.failed) == (1, 0)
    payload = json.loads(day_file(cache_dir, DAY).read_text())
    assert list(payload) == ["date", "fetched_at", "contracts", "skipped_spx_root"]
    assert payload["skipped_spx_root"] == 552
    assert len(payload["contracts"]) == 4
    assert all(c["option_symbol"].startswith("SPXW") for c in payload["contracts"])
    assert capsys.readouterr().out.splitlines() == [
        "  2026-03-04: 4 contracts (552 SPX-root skipped)"
    ]


def test_a_day_with_no_spx_symbol_prints_no_skipped_count(uw, cache_dir, capsys):
    uw(basic_route)

    cache.fill([DAY], API_KEY)

    assert capsys.readouterr().out.splitlines() == ["  2026-03-04: 4 contracts"]


def test_a_day_file_without_the_skipped_count_still_loads_and_counts_as_cached(
    uw, cache_dir
):
    """The three files written at 05:33 on 2026-12-22 have three keys."""
    fake = uw(basic_route)
    path = write_cached(cache_dir, DAY, [CONTRACT_A])
    assert "skipped_spx_root" not in json.loads(path.read_text())

    frame = cache.load_day(DAY)
    result = cache.fill([DAY], API_KEY)

    assert len(frame) == 1
    assert frame["prev_oi"].dtype == "Int64"
    assert frame["prev_oi"].tolist() == [2]
    assert (result.cached, result.fetched) == (1, 0)
    assert fake.calls == []


def test_the_cache_folder_is_made_when_it_is_missing(uw, cache_dir, monkeypatch):
    """ml/data/ does not exist on a fresh clone, so every level is made."""
    uw(basic_route)
    folder = cache_dir / "nested" / "pin_0dte"
    monkeypatch.setattr(cache, "CACHE_DIR", folder)
    assert not cache_dir.exists()

    cache.fill([DAY], API_KEY)

    assert listing(folder) == ["2026-03-04.json"]


def test_the_write_goes_through_a_temp_file_in_the_same_folder_then_replace(
    uw, cache_dir, monkeypatch
):
    uw(basic_route)
    seen = []
    real_replace = os.replace

    def spy(src, dst):
        src, dst = Path(src), Path(dst)
        seen.append((src, dst, dst.exists(), json.loads(src.read_text())))
        real_replace(src, dst)

    monkeypatch.setattr(cache.os, "replace", spy)

    cache.fill([DAY], API_KEY)

    [(src, dst, final_existed, content)] = seen
    assert src.parent == dst.parent == cache_dir
    assert src != dst
    assert dst == day_file(cache_dir, DAY)
    assert not final_existed  # the day is not there until it is whole
    assert content["date"] == "2026-03-04"
    assert len(content["contracts"]) == 4  # the temp file was complete
    assert listing(cache_dir) == ["2026-03-04.json"]


def test_a_write_that_fails_leaves_no_file_and_no_temp_file(uw, cache_dir, monkeypatch):
    uw(basic_route)

    def broken(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(cache.os, "replace", broken)

    with pytest.raises(OSError, match="disk full"):
        cache.fill([DAY], API_KEY)

    assert listing(cache_dir) == []


def test_an_empty_day_is_recorded_as_empty(uw, cache_dir):
    uw(serve())

    result = cache.fill([DAY], API_KEY)

    assert (result.fetched, result.empty, result.failed) == (0, 1, 0)
    payload = json.loads(day_file(cache_dir, DAY).read_text())
    assert payload["contracts"] == []
    assert payload["date"] == "2026-03-04"


def test_an_empty_day_is_not_fetched_again(uw, cache_dir):
    fake = uw(serve())
    cache.fill([DAY], API_KEY)
    calls_after_first_fill = len(fake.calls)

    result = cache.fill([DAY], API_KEY)

    assert result.cached == 1
    assert len(fake.calls) == calls_after_first_fill


# What a day file can hold that is not a day this module wrote: a zero-byte or
# truncated file (a crash, a full disk, a copy cut short), a hand edit, or
# something else's JSON.
BAD_FILES = {
    "zero bytes": b"",
    "truncated json": b'{"date": "2026-03-04", "fetched_at": "2026-03-05T11:0',
    "invalid utf-8": b"\xff\xfe\x00{",
    "not json": b"kept",
    "a list": b"[]",
    "null": b"null",
    "no contracts key": b'{"date": "2026-03-04"}',
    "contracts null": b'{"contracts": null}',
    "contracts an object": b'{"contracts": {}}',
    "contracts a string": b'{"contracts": "none"}',
}
unreadable_file = pytest.mark.parametrize(
    "content", list(BAD_FILES.values()), ids=list(BAD_FILES)
)


@unreadable_file
def test_an_unreadable_cache_file_is_fetched_again_and_replaced(
    uw, cache_dir, capsys, content
):
    fake = uw(basic_route)
    cache_dir.mkdir()
    day_file(cache_dir, DAY).write_bytes(content)

    result = cache.fill([DAY], API_KEY)

    assert (result.fetched, result.cached, result.failed) == (1, 0, 0)
    assert fake.days() == {"2026-03-04"}
    assert listing(cache_dir) == ["2026-03-04.json"]  # no temp file left
    assert len(json.loads(day_file(cache_dir, DAY).read_text())["contracts"]) == 4
    # Said once, by date; the parser's own text (positions, bytes) is not shown.
    assert capsys.readouterr().out.splitlines() == [
        "  2026-03-04: cache file is unreadable, fetching it again",
        "  2026-03-04: 4 contracts",
    ]


def test_an_unreadable_file_stays_as_it_was_when_the_refetch_fails(uw, cache_dir):
    uw(lambda call: FakeResponse(500, {}))
    cache_dir.mkdir()
    day_file(cache_dir, DAY).write_bytes(b"")

    result = cache.fill([DAY], API_KEY)

    assert result.failed_days == [DAY]
    assert result.cached == 0
    assert day_file(cache_dir, DAY).read_bytes() == b""


def test_a_readable_day_is_cached_whatever_else_the_file_holds(uw, cache_dir):
    """The test is a dict with a contracts list: an empty list is a real day."""
    fake = uw(basic_route)
    write_cached(cache_dir, DAY)  # recorded empty
    write_cached(cache_dir, DAY2, [CONTRACT_A])

    result = cache.fill([DAY, DAY2], API_KEY)

    assert (result.cached, result.fetched) == (2, 0)
    assert fake.calls == []


def test_a_resume_skips_the_cached_days(uw, cache_dir):
    fake = uw(basic_route)
    first = cache.fill([DAY3, DAY2], API_KEY)
    assert (first.fetched, first.cached) == (2, 0)
    assert len(fake.calls) == 4
    kept = day_file(cache_dir, DAY3).read_text()

    second = cache.fill([DAY3, DAY2, DAY], API_KEY)

    assert (second.fetched, second.cached) == (1, 2)
    assert len(fake.calls) == 6  # only DAY, two more calls
    assert {c.params["date"] for c in fake.calls[4:]} == {"2026-03-04"}
    assert day_file(cache_dir, DAY3).read_text() == kept  # not rewritten


def test_fill_takes_the_days_in_date_order_and_each_once(uw, cache_dir):
    fake = uw(basic_route)

    result = cache.fill(iter([DAY, DAY3, DAY, DAY2]), API_KEY)

    assert result.fetched == 3
    order = []
    for call in fake.calls:
        if call.params["date"] not in order:
            order.append(call.params["date"])
    assert order == ["2026-03-02", "2026-03-03", "2026-03-04"]


# ── Today, and the market-hours rule ──────────────────────────────────────


def test_today_and_later_days_are_never_fetched(uw, cache_dir):
    fake = uw(basic_route)
    tomorrow = TODAY + datetime.timedelta(days=1)

    result = cache.fill([DAY, TODAY, tomorrow], API_KEY)

    assert result.fetched == 1
    assert result.too_recent == 2
    assert fake.days() == {"2026-03-04"}
    assert listing(cache_dir) == ["2026-03-04.json"]


@pytest.mark.parametrize(
    ("utc_now", "today_ct"),
    [
        # 21:00 CT on 12-21: the day in UTC has already turned over.
        (datetime.datetime(2026, 12, 22, 3, 0, tzinfo=datetime.UTC), "2026-12-21"),
        # The same in daylight time (UTC-5), on a date no run is ever on.
        (datetime.datetime(2027, 6, 2, 3, 0, tzinfo=datetime.UTC), "2027-06-01"),
    ],
)
def test_after_the_close_in_chicago_the_day_in_utc_is_not_today(
    uw, clock, main_run, utc_now, today_ct
):
    fake = uw(basic_route)
    clock.now = utc_now.astimezone(CT)
    today = datetime.date.fromisoformat(today_ct)
    assert clock.now.date() == today
    yesterday = today - datetime.timedelta(days=1)

    code = main_run.run(yesterday, today)

    assert code == 0
    assert fake.days() == {yesterday.isoformat()}
    assert f"DATE '{today_ct}'" in main_run.queries[0]


def test_now_ct_is_the_current_time_in_chicago():
    now = REAL_NOW_CT()

    assert now.tzinfo is not None
    assert now.tzinfo.key == "America/Chicago"
    assert abs(now - datetime.datetime.now(datetime.UTC)) < datetime.timedelta(
        seconds=5
    )


def test_the_fill_skips_during_market_hours_and_says_so(uw, cache_dir, clock, capsys):
    fake = uw(basic_route)
    clock.at(10, 0)

    result = cache.fill([DAY], API_KEY)

    assert fake.calls == []
    assert result.skipped_market_hours
    assert result.fetched == 0
    assert listing(cache_dir) == []
    out = capsys.readouterr().out
    assert "skipp" in out
    assert "08:30" in out


@pytest.mark.parametrize(
    ("hour", "minute", "fetches"),
    [
        (5, 0, True),
        (8, 29, True),
        (8, 30, False),
        (10, 0, False),
        (14, 59, False),
        (15, 0, True),
        (17, 45, True),
    ],
)
def test_the_market_hours_boundaries(uw, cache_dir, clock, hour, minute, fetches):
    fake = uw(basic_route)
    clock.at(hour, minute)

    result = cache.fill([DAY], API_KEY)

    assert bool(fake.calls) is fetches
    assert result.skipped_market_hours is (not fetches)
    assert day_file(cache_dir, DAY).exists() is fetches


def test_cached_days_are_counted_even_during_market_hours(uw, cache_dir, clock):
    uw(basic_route)
    cache.fill([DAY2], API_KEY)
    clock.at(9, 0)

    result = cache.fill([DAY2, DAY], API_KEY)

    assert result.cached == 1
    assert result.skipped_market_hours


def test_the_clock_is_read_again_before_each_day(uw, cache_dir, clock):
    """A run that starts at 08:29 must not carry on into the session."""

    def route(call):
        answer = basic_route(call)
        if call.params["date"] == "2026-03-02" and call.params["option_type"] == "put":
            clock.at(8, 30)  # the first day's last request
        return answer

    fake = uw(route)

    result = cache.fill([DAY3, DAY2, DAY], API_KEY)

    assert result.fetched == 1
    assert result.skipped_market_hours
    assert fake.days() == {"2026-03-02"}
    assert listing(cache_dir) == ["2026-03-02.json"]


def test_a_429_wait_that_ends_at_0830_stops_before_the_retry(
    uw, cache_dir, clock, monkeypatch, capsys
):
    """The day started at 08:29. Its backoff wait carries the clock to 08:30,
    and the retry after the wait must not go out."""
    clock.at(8, 29)
    fake = uw(lambda call: FakeResponse(429))
    waits = []

    def sleep(seconds):
        waits.append(seconds)
        clock.at(8, 30)

    monkeypatch.setattr(cache.time, "sleep", sleep)

    result = cache.fill([DAY, DAY2], API_KEY)

    assert len(waits) == 1
    assert len(fake.calls) == 1  # the 08:29 request; no retry, no later day
    assert result.skipped_market_hours
    assert result.failed_days == []  # skipped, not failed
    assert (result.fetched, result.empty, result.cached) == (0, 0, 0)
    assert listing(cache_dir) == []
    out = capsys.readouterr().out
    assert "skipp" in out
    assert "2 day(s) not fetched" in out  # the day it stopped in is counted
    assert "failed" not in out


@pytest.mark.parametrize(
    ("call_rows", "next_request"),
    [(500, "the next page of the same side"), (2, "the first page of the put side")],
)
def test_the_clock_reaching_0830_mid_day_stops_before_the_next_request(
    uw, cache_dir, clock, capsys, call_rows, next_request
):
    """The 08:30 rule holds for every request, not only for each day's first."""
    clock.at(8, 29)
    answers = serve(calls=chain(DAY2, "call", call_rows), puts=chain(DAY2, "put", 2))

    def route(call):
        clock.at(8, 30)  # the answer comes back just after 08:30
        return answers(call)

    fake = uw(route)

    result = cache.fill([DAY, DAY2], API_KEY)

    assert len(fake.calls) == 1, next_request  # that page was the only request
    assert result.skipped_market_hours
    assert result.failed_days == []
    assert (result.fetched, result.empty) == (0, 0)
    assert listing(cache_dir) == []  # the half-read day was not written
    assert "2 day(s) not fetched" in capsys.readouterr().out


def test_fetch_day_makes_no_request_in_market_hours(uw, clock):
    fake = uw(basic_route)
    clock.at(9, 0)

    with pytest.raises(cache.MarketHoursError):
        cache.fetch_day(API_KEY, DAY)

    assert fake.calls == []
    # Not a UWFetchError: a caller that treats those as a failed day must not
    # take a refusal to call UW for one.
    assert not issubclass(cache.MarketHoursError, cache.UWFetchError)


# ── load_day ──────────────────────────────────────────────────────────────


def test_load_day_is_none_when_the_day_has_no_file(cache_dir):
    assert cache.load_day(DAY) is None


@unreadable_file
def test_load_day_on_an_unreadable_file_raises_an_error_naming_the_day(
    cache_dir, content
):
    cache_dir.mkdir()
    day_file(cache_dir, DAY).write_bytes(content)

    with pytest.raises(ValueError, match="2026-03-04 is unreadable"):
        cache.load_day(DAY)


def test_load_day_reads_a_cached_day_as_a_typed_frame(uw, cache_dir):
    uw(basic_route)
    cache.fill([DAY], API_KEY)

    frame = cache.load_day(DAY)

    assert list(frame.columns) == [
        "option_symbol",
        "strike",
        "side",
        "open_interest",
        "prev_oi",
    ]
    assert len(frame) == 4
    assert frame["strike"].dtype == "float64"
    assert frame["open_interest"].dtype == "int64"
    assert frame["prev_oi"].dtype == "Int64"  # nullable: a new strike has none
    assert sorted(frame["side"]) == ["C", "C", "P", "P"]
    assert sorted(frame["strike"]) == [4990.0, 4995.0, 5000.0, 5005.0]


def test_load_day_gives_na_when_every_prev_oi_in_a_file_is_null(cache_dir):
    """A column of nothing but nulls still comes back as Int64, not object."""
    only_null = {**CONTRACT_A, "prev_oi": None}
    write_cached(cache_dir, DAY, [only_null])

    frame = cache.load_day(DAY)

    assert frame["prev_oi"].dtype == "Int64"
    assert frame["prev_oi"].isna().tolist() == [True]
    assert frame["open_interest"].tolist() == [3]


def test_load_day_gives_an_empty_frame_for_a_day_recorded_empty(uw, cache_dir):
    uw(serve())
    cache.fill([DAY], API_KEY)
    uw(basic_route)
    cache.fill([DAY2], API_KEY)

    empty = cache.load_day(DAY)
    full = cache.load_day(DAY2)

    assert empty is not None
    assert len(empty) == 0
    assert list(empty.columns) == list(full.columns)
    assert empty.dtypes.to_dict() == full.dtypes.to_dict()


def test_the_cache_folder_is_ml_data_pin_0dte():
    ml_root = Path(__file__).resolve().parents[1]

    assert REAL_CACHE_DIR == ml_root / "data" / "pin_0dte"


# ── covered_days ──────────────────────────────────────────────────────────


def test_covered_days_reads_the_spx_0dte_days_joined_to_outcomes_before_today(
    monkeypatch,
):
    queries = []

    def load_data(query):
        queries.append(" ".join(query.split()))
        return covered_frame(["2026-03-02", "2026-03-03"])

    monkeypatch.setattr(cache, "load_data", load_data)

    days = cache.covered_days(datetime.date(2026, 12, 21))

    assert days == [datetime.date(2026, 3, 2), datetime.date(2026, 3, 3)]
    assert all(type(d) is datetime.date for d in days)
    [sql] = queries
    assert sql.startswith("SELECT DISTINCT se.date FROM strike_exposures se")
    assert "JOIN outcomes o ON o.date = se.date" in sql
    where = sql.split(" WHERE ", 1)[1].split(" ORDER BY ", 1)[0].split(" AND ")
    assert "se.ticker = 'SPX'" in where
    assert "se.expiry = se.date" in where
    assert "se.date < DATE '2026-12-21'" in where
    assert sql.endswith("ORDER BY se.date")


def test_covered_days_mirrors_the_where_of_load_strike_data(monkeypatch):
    """If load_strike_data's 0dte read changes, this one has to change too."""
    sqls = []

    def read(sql, con, **kwargs):
        sqls.append(" ".join(str(sql).split()))
        return iter([])

    with (
        patch.object(pin_analysis, "load_env", return_value={"DATABASE_URL": "x"}),
        patch.object(pin_analysis, "make_engine", return_value=MagicMock()),
        patch.object(pin_analysis.pd, "read_sql_query", read),
    ):
        pin_analysis.load_strike_data("0dte")
    [strike_sql] = sqls
    strike_where = strike_sql.split(" WHERE ", 1)[1].split(" ORDER BY ", 1)[0]
    strike_from = strike_sql.split(" FROM ", 1)[1].split(" WHERE ", 1)[0]

    mine = []
    monkeypatch.setattr(
        cache,
        "load_data",
        lambda query: mine.append(" ".join(query.split())) or covered_frame([]),
    )
    cache.covered_days(datetime.date(2026, 12, 21))

    [my_sql] = mine
    assert f" FROM {strike_from} WHERE {strike_where} AND " in my_sql


def test_covered_days_is_empty_when_no_day_is_covered(monkeypatch):
    monkeypatch.setattr(cache, "load_data", lambda query: covered_frame([]))

    assert cache.covered_days(datetime.date(2026, 12, 21)) == []


# ── main ──────────────────────────────────────────────────────────────────


def test_main_fills_every_covered_day_missing_from_the_cache(
    uw, main_run, cache_dir, capsys
):
    fake = uw(basic_route)
    kept = write_cached(cache_dir, DAY3, [CONTRACT_A]).read_text()

    code = main_run.run(DAY3, DAY2, DAY)

    assert code == 0
    assert fake.days() == {"2026-03-03", "2026-03-04"}
    assert day_file(cache_dir, DAY3).read_text() == kept
    assert day_file(cache_dir, DAY2).exists()
    assert day_file(cache_dir, DAY).exists()
    out = capsys.readouterr().out
    assert "2 fetched" in out
    assert "1 cached" in out
    assert "failed" not in out


def test_main_exits_0_and_names_the_days_that_failed(uw, main_run, cache_dir, capsys):
    def route(call):
        if call.params["date"] == "2026-03-03":
            return FakeResponse(500, {})
        return basic_route(call)

    uw(route)

    code = main_run.run(DAY2, DAY)

    assert code == 0
    out = capsys.readouterr().out
    assert "1 day failed" in out
    assert "2026-03-03" in out
    assert day_file(cache_dir, DAY).exists()
    assert not day_file(cache_dir, DAY2).exists()


def test_main_says_how_many_days_failed(uw, main_run, capsys):
    uw(lambda call: FakeResponse(500, {}))

    code = main_run.run(DAY2, DAY)

    assert code == 0
    out = capsys.readouterr().out
    assert "2 days failed" in out
    assert "2026-03-03" in out
    assert "2026-03-04" in out


@pytest.mark.parametrize("status", [401, 403])
def test_main_returns_1_when_uw_refuses_the_key(uw, main_run, capsys, status):
    fake = uw(lambda call: FakeResponse(status, {"reason": "unrecognized_token"}))

    code = main_run.run(DAY2, DAY)

    assert code == 1
    assert len(fake.calls) == 1  # the fill stopped at the first refusal
    out = capsys.readouterr()
    assert str(status) in out.out + out.err
    assert "UW_API_KEY" in out.out + out.err
    assert API_KEY not in out.out + out.err


def test_main_returns_1_without_a_key_and_reads_nothing(
    uw, main_run, monkeypatch, capsys
):
    fake = uw(basic_route)
    monkeypatch.setattr(cache, "load_env", lambda: {"UW_API_KEY": "  "})

    code = main_run.run(DAY)

    assert code == 1
    out = capsys.readouterr()
    assert "UW_API_KEY" in out.out + out.err
    assert fake.calls == []
    assert main_run.queries == []  # no Neon read either


def test_main_returns_1_when_the_key_is_not_in_the_environment_at_all(
    uw, main_run, monkeypatch, capsys
):
    monkeypatch.setattr(cache, "load_env", dict)

    assert main_run.run(DAY) == 1
    assert "UW_API_KEY" in capsys.readouterr().out


def test_main_exits_0_when_the_fill_skips_for_market_hours(uw, main_run, clock, capsys):
    fake = uw(basic_route)
    clock.at(9, 15)

    code = main_run.run(DAY)

    assert code == 0
    assert fake.calls == []
    assert "skipp" in capsys.readouterr().out


def test_main_stops_when_the_covered_days_read_fails(uw, main_run, monkeypatch):
    """utils.load_data exits 1 on a failed query: main lets that through."""
    fake = uw(basic_route)

    def broken(query):
        raise SystemExit(1)

    monkeypatch.setattr(cache, "load_data", broken)

    with pytest.raises(SystemExit) as stopped:
        cache.main()

    assert stopped.value.code == 1
    assert fake.calls == []


def test_the_key_appears_in_no_output_whatever_fails(uw, main_run, capsys):
    """Run main past every failure the fill survives; the key is never shown."""
    routes = [
        lambda call: FakeResponse(500, {"detail": API_KEY}),
        lambda call: FakeResponse(429, {"detail": API_KEY}),
        lambda call: requests.ConnectionError(API_KEY),
        lambda call: requests.Timeout(f"Bearer {API_KEY}"),
        lambda call: FakeResponse(200, {"data": [{"option_symbol": API_KEY}]}),
        lambda call: FakeResponse(401, {"detail": API_KEY}),
    ]
    for route in routes:
        uw(route)
        main_run.run(DAY)
    seen = capsys.readouterr()

    assert seen.out.count("2026-03-04") >= len(routes)  # each run did report
    assert API_KEY not in seen.out + seen.err
