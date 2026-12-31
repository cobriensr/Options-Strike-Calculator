"""Tests for streaming_parity_check: the fire-set comparison and the command on a made-up tape.

Every tape here is a few made-up lines, gzipped, in tmp_path. Run from the repo root:

    ml/.venv/Scripts/pytest scripts/test_streaming_parity_check.py -q
"""

from __future__ import annotations

import gzip
import json
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import streaming_parity_check as check  # noqa: E402

CT = ZoneInfo('America/Chicago')
TEN = int(datetime(2026, 11, 4, 10, 0, tzinfo=CT).timestamp()) * 1000


def _fire(chain: str = 'SPY261104C00600000', trigger_ms: int = TEN, **over) -> dict:
    fire = {
        'chain': chain,
        'triggerMs': trigger_ms,
        'entryMs': trigger_ms + 10_000,
        'entryPrice': 1.1,
        'oi': 1000,
        'volToOiDay': 0.125,
        'mode': 'A_intraday_0DTE',
    }
    fire.update(over)
    return fire


# ── compare_fire_sets ────────────────────────────────────────────────────────


def test_equal_sets_give_a_jaccard_of_1():
    fires = [_fire(), _fire(trigger_ms=TEN + 300_000)]
    result = check.compare_fire_sets(fires, list(reversed(fires)))
    assert (result['jaccard'], result['py'], result['ts'], result['both']) == (1.0, 2, 2, 2)
    assert (result['onlyPy'], result['onlyTs'], result['fieldDiffs']) == ([], [], [])


def test_a_missing_and_an_extra_fire_are_both_listed():
    shared, missing, extra = _fire(), _fire(trigger_ms=TEN + 300_000), _fire('QQQ261104C00500000')
    result = check.compare_fire_sets([shared, missing], [shared, extra])
    assert result['jaccard'] == pytest.approx(1 / 3)
    assert result['onlyPy'] == [missing]
    assert result['onlyTs'] == [extra]


def test_an_empty_pair_gives_1():
    assert check.compare_fire_sets([], [])['jaccard'] == 1.0


@pytest.mark.parametrize(
    ('field', 'value'),
    [
        ('entryMs', TEN + 11_000),
        ('entryPrice', 1.2),
        ('oi', 999),
        ('volToOiDay', 0.126),
        ('mode', 'B_multi_day_DTE1_3'),
    ],
)
def test_a_field_that_differs_on_a_shared_fire_is_listed(field, value):
    py = _fire()
    result = check.compare_fire_sets([py], [_fire(**{field: value})])
    assert result['jaccard'] == 1.0  # the fire keys are equal
    assert result['fieldDiffs'] == [
        {'chain': py['chain'], 'triggerMs': TEN, 'field': field, 'py': py[field], 'ts': value}
    ]


def test_a_day_count_off_by_float_noise_is_not_a_difference():
    result = check.compare_fire_sets([_fire()], [_fire(volToOiDay=0.125 + 1e-13)])
    assert result['fieldDiffs'] == []


@pytest.mark.parametrize('side', ['py', 'ts'])
def test_a_fire_listed_twice_raises(side):
    sets = {'py': [_fire()], 'ts': [_fire()]}
    sets[side].append(_fire())
    with pytest.raises(ValueError, match='twice'):
        check.compare_fire_sets(sets['py'], sets['ts'])


# ── the command ──────────────────────────────────────────────────────────────


def _line(chain: str, seconds: int, oi: int | None, price: float = 1.0) -> list:
    """A tape line `seconds` after 10:00 CT: a 25-lot ask print of an SPY 0DTE call."""
    return ['SPY', chain, 'C', 600, '2026-11-04', TEN + seconds * 1000, price, 25, 600.5, 'ask', 0.5, 0.3, 0.01, oi]


def _write_tape(tmp_path: Path, lines: list[list]) -> Path:
    tape = tmp_path / 'tape-2026-11-04.jsonl.gz'
    with gzip.open(tape, 'wt', encoding='utf-8') as fh:
        fh.writelines(json.dumps(line) + '\n' for line in lines)
    return tape


# One fire: five prints 10 s apart trigger at +40 s, and the sixth is the entry.
FIRING = 'SPY261104C00600000'
FIRING_LINES = [_line(FIRING, 10 * k, 1000, 1.1 if k == 5 else 1.0) for k in range(6)]
FIRED = _fire(trigger_ms=TEN + 40_000, entryMs=TEN + 50_000)


def _run(
    tmp_path: Path, lines: list[list], ts_fires: list[dict], date: str = '2026-11-04', counts: dict | None = None
) -> int:
    dumped = tmp_path / 'ts.json'
    kept = {'rowsKept': len(lines), 'badSizeRows': 0, 'offDateRows': 0, **(counts or {})}
    dumped.write_text(json.dumps({'date': date, **kept, 'fires': ts_fires}), encoding='utf-8')
    argv = ['--tape', str(_write_tape(tmp_path, lines)), '--ts', str(dumped), '--out-dir', str(tmp_path / 'out')]
    return check.main(argv)


def _report(tmp_path: Path) -> dict:
    return json.loads((tmp_path / 'out' / 'parity-2026-11-04.json').read_text(encoding='utf-8'))


def test_the_command_exits_0_on_equal_sets(tmp_path, capsys):
    assert _run(tmp_path, FIRING_LINES, [FIRED]) == 0
    report = _report(tmp_path)
    assert (report['jaccard'], report['py'], report['ts'], report['chains']) == (1.0, 1, 1, 1)
    assert report['varyingOiChains'] == []
    assert 'jaccard 1.000000' in capsys.readouterr().out


@pytest.mark.parametrize(
    ('counts', 'code'),
    [({}, 0), ({'rowsKept': len(FIRING_LINES) - 1}, 1), ({'badSizeRows': 1}, 1), ({'offDateRows': 1}, 1)],
)
def test_the_command_says_when_the_two_sides_kept_different_prints(tmp_path, capsys, counts, code):
    # The fires agree in every case. The two sides still have to have read the same prints.
    assert _run(tmp_path, FIRING_LINES, [FIRED], counts=counts) == code
    assert _report(tmp_path)['jaccard'] == 1.0
    assert ('DIFFERENT CUT' in capsys.readouterr().out) is (code == 1)


def test_the_command_exits_1_and_lists_each_difference(tmp_path, capsys):
    extra = _fire('QQQ261104C00500000')
    assert _run(tmp_path, FIRING_LINES, [extra]) == 1
    out = capsys.readouterr().out
    assert f'only python: {FIRING} {TEN + 40_000}' in out
    assert f'only ts: QQQ261104C00500000 {TEN}' in out
    report = _report(tmp_path)
    assert (report['onlyPy'], report['onlyTs']) == ([FIRED], [extra])


def test_the_command_exits_1_on_a_field_that_differs(tmp_path, capsys):
    assert _run(tmp_path, FIRING_LINES, [{**FIRED, 'entryPrice': 9.0}]) == 1
    assert f'{FIRING} {TEN + 40_000} entryPrice: python 1.1, ts 9.0' in capsys.readouterr().out


def test_the_command_names_the_chains_whose_oi_changes_or_starts_null(tmp_path, capsys):
    lines = [
        *FIRING_LINES,
        _line('SPY261104C00601000', 1, 100),
        _line('SPY261104C00601000', 2, 101),  # changes
        _line('SPY261104C00602000', 1, None),
        _line('SPY261104C00602000', 2, 100),  # starts null
        _line('SPY261104C00603000', 1, 100),
        _line('SPY261104C00603000', 2, None),  # a later null leaves the largest as it was
    ]
    _run(tmp_path, lines, [FIRED])
    report = _report(tmp_path)
    assert report['chains'] == 4
    assert report['varyingOiChains'] == ['SPY261104C00601000', 'SPY261104C00602000']
    assert '2 of 4 chains' in capsys.readouterr().out


def test_a_difference_on_a_chain_with_a_changing_oi_says_so(tmp_path, capsys):
    changing = 'SPY261104C00601000'
    lines = [*FIRING_LINES, _line(changing, 1, 100), _line(changing, 2, 101)]
    _run(tmp_path, lines, [FIRED, _fire(changing)])
    assert f'only ts: {changing} {TEN} (open interest varies)' in capsys.readouterr().out


def test_the_command_refuses_a_dump_of_another_day(tmp_path):
    with pytest.raises(ValueError, match='2026-11-05'):
        _run(tmp_path, FIRING_LINES, [FIRED], date='2026-11-05')


def test_the_command_refuses_a_tape_with_no_date_in_its_name(tmp_path):
    with pytest.raises(ValueError, match='no date'):
        check.tape_day(tmp_path / 'tape.jsonl.gz')
