"""The history file and open.json: what is saved loads back, and anything else is refused."""

from __future__ import annotations

import copy
import gzip
import json
import math
from dataclasses import replace

import pytest

import stored_values_files as files
import stored_values_run as run
from stored_values_figures import PairDay
from stored_values_judge import Entry, Finding, Series, TableHistory
from tests._stored_values import col, day, empty_col, rows

KEY = ("made_up", "AAA", "price", "empty")


def history() -> TableHistory:
    return TableHistory(
        judged=day(40),
        tape_judged=day(39),
        seed_through=day(39),
        groups={
            "AAA": Series(
                recent=[Entry(day(40), rows(40), flagged=True)],
                healthy=[Entry(day(1), rows(1, first_min=None, last_min=None))],
            ),
            "*": Series(),
        },
        columns={
            ("AAA", "price"): Series(
                recent=[Entry(day(40), col(40), early_close=True)],
                healthy=[Entry(day(1), empty_col(1))],
            )
        },
    )


def a_state() -> run.State:
    finding = Finding("made_up", "AAA", "price", "empty", day(40), "all empty (usually 0% empty)")
    return run.State(
        tables={"made_up": history(), "made_up_new": TableHistory()},
        pairs=[PairDay(day(40), frozenset({"TSLA", "SPY"}), frozenset({"SPY"}), frozenset())],
        ratio_judged=day(40),
        ratio_seed_through=day(39),
        pairs_judged=day(38),
        restarting={'["made_up"]': history()},
        restarts_done={'["other"]'},
        open={KEY: run.OpenFinding(finding, day(38), day(40), mailed=True)},
    )


def test_a_saved_history_loads_back_equal(tmp_path):
    state, path = a_state(), tmp_path / "history.json.gz"

    files.save_history(state, path)

    assert files.load_history(path) == replace(state, open={})
    assert [p.name for p in tmp_path.iterdir()] == ["history.json.gz"]


def test_an_empty_state_loads_back_empty(tmp_path):
    path = tmp_path / "deep" / "history.json.gz"

    files.save_history(run.State(), path)

    assert files.load_history(path) == run.State()


def test_the_history_is_gzipped_strict_json_of_version_1(tmp_path):
    path = tmp_path / "history.json.gz"
    files.save_history(a_state(), path)

    def refuse(token):
        raise AssertionError(token)

    saved = json.loads(gzip.decompress(path.read_bytes()), parse_constant=refuse)

    assert saved["version"] == 1
    assert "open" not in saved


@pytest.mark.parametrize("value", [math.nan, math.inf, -math.inf])
def test_nan_cannot_reach_the_file_and_the_old_file_stays(tmp_path, value):
    path = tmp_path / "history.json.gz"
    files.save_history(a_state(), path)
    before = path.read_bytes()
    state = a_state()
    state.tables["made_up"].columns["AAA", "price"].recent = [Entry(day(40), col(40, size=value))]

    with pytest.raises(ValueError):
        files.save_history(state, path)

    assert path.read_bytes() == before


def test_a_write_that_dies_leaves_the_old_file(tmp_path, monkeypatch):
    path = tmp_path / "history.json.gz"
    files.save_history(a_state(), path)
    before = path.read_bytes()

    def killed(*_):
        raise OSError("killed")

    monkeypatch.setattr(files.os, "replace", killed)

    with pytest.raises(OSError):
        files.save_history(run.State(), path)

    assert path.read_bytes() == before


def test_a_missing_file_is_not_an_empty_history(tmp_path):
    with pytest.raises(FileNotFoundError):
        files.load_history(tmp_path / "history.json.gz")


def saved(tmp_path) -> tuple[dict, bytes]:
    path = tmp_path / "history.json.gz"
    files.save_history(a_state(), path)
    data = path.read_bytes()
    return json.loads(gzip.decompress(data)), data


def refused(tmp_path, data: bytes) -> None:
    path = tmp_path / "broken.json.gz"
    path.write_bytes(data)
    with pytest.raises(ValueError):
        files.load_history(path)


@pytest.mark.parametrize("keep", [0, 3, 20, -9, -1])
def test_a_truncated_file_is_refused(tmp_path, keep):
    _, data = saved(tmp_path)

    refused(tmp_path, data[:keep])


def test_a_file_that_is_not_gzip_or_is_damaged_is_refused(tmp_path):
    _, data = saved(tmp_path)
    middle = len(data) // 2
    damaged = data[:middle] + bytes([data[middle] ^ 0xFF]) + data[middle + 1 :]

    refused(tmp_path, b'{"version": 1}')
    refused(tmp_path, damaged)
    refused(tmp_path, gzip.compress(b"not json"))


def price(payload):
    return payload["tables"]["made_up"]["columns"][0][2]["recent"][0]


def group(payload):
    return payload["tables"]["made_up"]["groups"]["AAA"]["recent"][0]


BROKEN = {
    "version 2": lambda p: p.update(version=2),
    "version as text": lambda p: p.update(version="1"),
    "version true": lambda p: p.update(version=True),
    "no version": lambda p: p.pop("version"),
    "no tables": lambda p: p.pop("tables"),
    "tables as a list": lambda p: p.update(tables=[]),
    "an extra key": lambda p: p.update(extra=1),
    "judged not a date": lambda p: p["tables"]["made_up"].update(judged="yesterday"),
    "judged a number": lambda p: p["tables"]["made_up"].update(judged=20260101),
    "pairs_judged a number": lambda p: p.update(pairs_judged=1),
    "no healthy list": lambda p: p["tables"]["made_up"]["groups"]["AAA"].pop("healthy"),
    "flagged as a number": lambda p: price(p).update(flagged=1),
    "no session": lambda p: price(p).pop("session"),
    "rows as text": lambda p: price(p)["figures"].update(rows="390"),
    "rows true": lambda p: price(p)["figures"].update(rows=True),
    "rows a float": lambda p: group(p)["figures"].update(rows=390.5),
    "size as text": lambda p: price(p)["figures"].update(size="1"),
    "a figure missing": lambda p: price(p)["figures"].pop("zero"),
    "a figure too many": lambda p: group(p)["figures"].update(extra=1),
    "size NaN": lambda p: price(p)["figures"].update(size=math.nan),
    "low infinite": lambda p: price(p)["figures"].update(low=-math.inf),
    "a column row too short": lambda p: p["tables"]["made_up"]["columns"][0].pop(),
    "a column twice": lambda p: p["tables"]["made_up"]["columns"].append(
        copy.deepcopy(p["tables"]["made_up"]["columns"][0])
    ),
    "restarts_done as text": lambda p: p.update(restarts_done="x"),
    "a ticker that is a number": lambda p: p["pairs"][0].update(traded=[1]),
    "restarting without judged": lambda p: p["restarting"]['["made_up"]'].pop("judged"),
}


@pytest.mark.parametrize("break_it", BROKEN.values(), ids=BROKEN.keys())
def test_a_malformed_history_is_refused(tmp_path, break_it):
    payload, _ = saved(tmp_path)
    break_it(payload)

    refused(tmp_path, gzip.compress(json.dumps(payload).encode()))


def test_a_number_too_big_for_a_float_is_refused(tmp_path):
    payload, _ = saved(tmp_path)
    text = json.dumps(payload).replace('"size": 1.25', '"size": 1e999')
    assert "1e999" in text

    refused(tmp_path, gzip.compress(text.encode()))


# -- open.json ------------------------------------------------------------------------


def test_open_findings_round_trip_through_plain_json():
    state = a_state()

    text = json.dumps(files.open_to_json(state), allow_nan=False)

    assert files.open_from_json(json.loads(text)) == state.open


def test_no_open_finding_round_trips():
    assert files.open_from_json(files.open_to_json(run.State())) == {}


def row() -> dict:
    return files.open_to_json(a_state())["open"][0]


def listed(**changes) -> dict:
    return {"version": 1, "open": [row() | changes]}


@pytest.mark.parametrize(
    "obj",
    [
        None,
        [],
        {},
        {"open": []},
        {"version": 1},
        {"version": 2, "open": []},
        {"version": 1, "open": {}},
        {"version": 1, "open": [None]},
        {"version": 1, "open": [], "extra": 1},
        {"version": 1, "open": [{k: v for k, v in row().items() if k != "note"}]},
        {"version": 1, "open": [row(), row()]},
        listed(extra=1),
        listed(rule="made up rule"),
        listed(table=None),
        listed(note=3),
        listed(session="12-22"),
        listed(first=None),
        listed(last="2026-13-01"),
        listed(mailed="yes"),
    ],
)
def test_a_malformed_open_file_is_refused(obj):
    with pytest.raises(ValueError):
        files.open_from_json(obj)
