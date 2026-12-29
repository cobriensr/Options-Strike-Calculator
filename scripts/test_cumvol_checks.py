"""Tests for _cumvol_checks: the websocket check against the tape (`measure_ws_check`) and the fidelity
comparison (`compare_fidelity`), both pure, and the made-up Full Tape, websocket and fire rows the entry script's own
tests (test_lottery_cumvol_gate_study.py) build their runs from.

Every id, chain, price and time is made up. Run:

    ml/.venv/Scripts/python -m pytest scripts/test_cumvol_checks.py -q
"""

from __future__ import annotations

import functools
import itertools
import sys
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import _cumvol_checks as checks  # noqa: E402
import _cumvol_engine as engine  # noqa: E402
from lottery_exit_study import frame_from_cursor  # noqa: E402

ET = ZoneInfo('America/New_York')
CT = ZoneInfo('America/Chicago')
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
DAY1 = '2026-12-01'  # a Tuesday


def _occ(root: str, expiry: date, cp: str, strike: float) -> str:
    """A made-up OCC contract id: root, YYMMDD, C or P, strike x 1000 in 8 digits."""
    return f'{root}{expiry:%y%m%d}{cp}{round(strike * 1000):08d}'


def _et(day: date, hour: int, minute: int = 0, second: int = 0) -> datetime:
    return datetime(day.year, day.month, day.day, hour, minute, second, tzinfo=ET)


def _us(moment: datetime) -> int:
    return (moment - EPOCH) // timedelta(microseconds=1)


def _ms(moment: datetime) -> int:
    return (moment - EPOCH) // timedelta(milliseconds=1)


def _no_fires() -> pd.DataFrame:
    """A replay's frame with no fire."""
    return pd.DataFrame({column: pd.Series(dtype=kind) for column, kind in engine.FRAME_DTYPES.items()})


def test_the_check_constants_are_the_briefs():
    assert checks.FIDELITY_BAR == 0.95
    assert checks.FIRE_KEY_TOLERANCE_MS == 1
    assert checks.FIRST_FIRE_TOLERANCE_MIN == 1
    assert checks.ENTRY_PRICE_TOLERANCE == 0.005
    assert checks.IDS_MATCH_MIN == 0.99
    assert checks.MISMATCH_TOLERANCE == 1e-4


# ── the made-up Full Tape and websocket rows ────────────────────────────────

TEXT, INT4, BOOL, DATE_TYPE, NUMERIC, TSTZ = 25, 23, 16, 1082, 1700, 1184
WS_COLUMNS = [
    ('ws_trade_id', TEXT),
    ('option_chain', TEXT),
    ('executed_at', TSTZ),
    ('price', NUMERIC),
    ('size', INT4),
    ('side', TEXT),
    ('implied_volatility', NUMERIC),
    ('delta', NUMERIC),
    ('open_interest', INT4),
    ('underlying_price', NUMERIC),
    ('canceled', BOOL),
    ('volume', TEXT),
]
FIRE_COLUMNS = [
    ('date', DATE_TYPE),
    ('option_chain_id', TEXT),
    ('trigger_time_ct', TSTZ),
    ('inserted_at', TSTZ),
    ('entry_price', NUMERIC),
]
SESSION = date(2026, 12, 29)  # a Tuesday: the tape and websocket day ws-check samples
MISMATCH_FIELDS = ('price', 'size', 'side', 'iv', 'delta', 'oi', 'spot')


SIDE_OF_TAGS = {'{ask_side,bullish}': 'ask', '{bid_side,bearish}': 'bid', '{mid_side}': 'mid', '{}': 'no_side'}
SPY_COUNTS = tuple(range(12, 0, -1))  # 12 SPY chains: 12 prints in the busiest, 1 in the last
QQQ_COUNTS = tuple(range(11, 0, -1))
N_WS_ROWS = sum(SPY_COUNTS[:10]) + sum(QQQ_COUNTS[:10])  # the ten busiest chains of each: 75 + 65


def _sample_chains(day: date) -> list[str]:
    """The chains ws-check should pick on `day`: the ten busiest SPY, then the ten busiest QQQ."""
    return [_occ('SPY', day, 'C', 600 + k) for k in range(10)] + [_occ('QQQ', day, 'C', 500 + k) for k in range(10)]


@functools.cache
def _sample_tape_rows(day: date) -> tuple[dict, ...]:
    """A made-up Full Tape for `day`, the session ws-check samples. Between 10:00 and 10:15 ET the
    busiest SPY and QQQ 0 DTE chains trade 12 and 11 times, down to once each. Prints ws-check must not
    count are mixed in: 30 canceled and 5 zero-priced prints in the window on the last SPY chain (which
    would put it in the top ten if counted), a 1 DTE SPY chain, a SPY chain trading after 10:30 and an
    IWM chain. Each print has its own millisecond, plus 0.7 ms, so that truncating and rounding to the
    millisecond give different times."""
    ids = (f'2222abcd-ef00-4000-8000-{n:012d}' for n in itertools.count(1))  # with letters: case matters
    ticks = itertools.count()
    start = _et(day, 10)

    def row(root, strike, expiry, *, at=None, price=None, canceled=False):
        n = next(ticks)
        when = start + timedelta(milliseconds=5_000 * n + 123, microseconds=700) if at is None else at
        px = round(1.0 + 0.01 * (n % 50), 2) if price is None else price
        return {
            'id': next(ids),
            'underlying_symbol': root,
            'option_chain_id': _occ(root, expiry, 'C', strike),
            'option_type': 'call',
            'strike': float(strike),
            'expiry': expiry,
            'executed_at': when,
            'price': px,
            'size': 1 + n % 7,
            'underlying_price': round(600 + 0.01 * n, 2),
            'tags': list(SIDE_OF_TAGS)[n % 4],
            'implied_volatility': round(0.2 + 0.001 * n, 4),
            'delta': round(0.3 + 0.001 * n, 4),
            'open_interest': 1000 + n,
            'volume': 100 + 10 * n,
            'nbbo_ask': round(px + 0.1, 2),
            'canceled': canceled,
        }

    rows = []
    for root, base, counts in (('SPY', 600, SPY_COUNTS), ('QQQ', 500, QQQ_COUNTS)):
        for k, count in enumerate(counts):
            rows += [row(root, base + k, day) for _ in range(count)]
    inside = start + timedelta(minutes=1, microseconds=900)
    last_spy = 600 + len(SPY_COUNTS) - 1
    rows += [row('SPY', last_spy, day, at=inside + timedelta(milliseconds=7 * i), canceled=True) for i in range(30)]
    rows += [row('SPY', last_spy, day, at=inside + timedelta(milliseconds=7 * i), price=0.0) for i in range(5)]
    rows += [row('SPY', 650, day + timedelta(days=1), at=inside + timedelta(milliseconds=7 * i)) for i in range(15)]
    rows += [row('SPY', 700, day, at=_et(day, 10, 30) + timedelta(milliseconds=7 * i)) for i in range(20)]
    rows += [row('IWM', 200, day, at=inside + timedelta(milliseconds=7 * i)) for i in range(40)]
    return tuple(rows)


def _sampled(day: date) -> list[dict]:
    """The tape rows the check should join: prints of the chosen chains in 10:00-10:15 ET that are not
    canceled and have a price."""
    start = _et(day, 10)
    chains = set(_sample_chains(day))
    return [
        r
        for r in _sample_tape_rows(day)
        if r['option_chain_id'] in chains
        and start <= r['executed_at'] < start + timedelta(minutes=15)
        and not r['canceled']
        and r['price'] > 0
    ]


def _ws_tuple(r: dict, *, mode: str = 'truncate', trade_id: str | None = None) -> tuple:
    """The `ws_option_trades` row the websocket would have stored for a tape row, in WS_COLUMNS order, with
    its time cut to the millisecond by `mode`."""
    us = _us(r['executed_at'])
    ms = us // 1000 if mode == 'truncate' else (us + 500) // 1000
    return (
        r['id'] if trade_id is None else trade_id,
        r['option_chain_id'],
        EPOCH + timedelta(milliseconds=ms),
        Decimal(str(r['price'])),
        r['size'],
        SIDE_OF_TAGS[r['tags']],
        Decimal(str(r['implied_volatility'])),
        Decimal(str(r['delta'])),
        r['open_interest'],
        Decimal(str(r['underlying_price'])),
        False,
        str(r['volume']),
    )


def _ws_rows(day: date, **how) -> list[tuple]:
    return [_ws_tuple(r, **how) for r in _sampled(day)]


def _ws_frame(rows: list[tuple]) -> pd.DataFrame:
    """The frame a cursor of the ws query gives."""
    return frame_from_cursor(SimpleNamespace(description=WS_COLUMNS, fetchall=lambda: rows))


def _tape_frame(rows: list[dict]) -> pd.DataFrame:
    """The frame the study reads from the tape sample."""
    return pd.DataFrame(
        {
            'id': [r['id'] for r in rows],
            'chain': [r['option_chain_id'] for r in rows],
            't_us': [_us(r['executed_at']) for r in rows],
            'price': [float(r['price']) for r in rows],
            'size': [float(r['size']) for r in rows],
            'tags': [r['tags'] for r in rows],
            'iv': [r['implied_volatility'] for r in rows],
            'delta': [r['delta'] for r in rows],
            'oi': [float(r['open_interest']) for r in rows],
            'spot': [r['underlying_price'] for r in rows],
            'volume': [float(r['volume']) for r in rows],
        }
    )


def _measure(ws_rows: list[tuple] | None = None, tape_rows: list[dict] | None = None) -> dict:
    ws_rows = _ws_rows(SESSION) if ws_rows is None else ws_rows
    tape_rows = _sampled(SESSION) if tape_rows is None else tape_rows
    return checks.measure_ws_check(_ws_frame(ws_rows), _tape_frame(tape_rows))


def _edit(rows: list[tuple], indices, column: str, change) -> list[tuple]:
    """`rows` with `change(old)` put in the named WS_COLUMNS column of each row at `indices`."""
    at = [name for name, _ in WS_COLUMNS].index(column)
    out = list(rows)
    for i in indices:
        out[i] = (*out[i][:at], change(out[i][at]), *out[i][at + 1 :])
    return out


# ── measuring the websocket against the tape ────────────────────────────────


def test_measure_joins_on_the_trade_id_and_finds_truncated_times():
    result = _measure()

    assert result == {
        'n_ws_rows': N_WS_ROWS,
        'n_joined': N_WS_ROWS,
        'join': 'id',
        'ids_match_share': 1.0,
        'ids_match': True,
        'volume_present_share': 1.0,
        'volume_equal_share': 1.0,
        'ms_trunc_share': 1.0,
        'ms_round_share': 0.0,
        'ms_mode': 'truncate',
        'sub_ms_share': 0.0,  # every websocket time is a whole millisecond
        'mismatch': dict.fromkeys(MISMATCH_FIELDS, 0.0),
    }


def test_measure_counts_the_websocket_times_that_carry_microseconds():
    # A guard: a live column holding microseconds would read as truncate-only. Of the rows the cron reads, three
    # carry microseconds; one more, canceled, does too and is not one of them. The share is over the websocket
    # rows, of which there are ten fewer than tape prints.
    rows = _ws_rows(SESSION)[10:]
    finer = _edit(rows, range(3), 'executed_at', lambda t: t + timedelta(microseconds=1))
    canceled = _edit([finer[0]], [0], 'canceled', lambda _: True)

    result = _measure([*finer, *canceled])

    assert result['n_ws_rows'] == N_WS_ROWS - 10
    assert result['sub_ms_share'] == pytest.approx(3 / (N_WS_ROWS - 10))


def test_measure_finds_rounded_times():
    result = _measure(_ws_rows(SESSION, mode='round'))

    assert (result['ms_trunc_share'], result['ms_round_share'], result['ms_mode']) == (0.0, 1.0, 'round')
    assert result['join'] == 'id'


def test_measure_calls_a_tie_between_the_modes_truncate():
    # A time that is neither: no row's millisecond is the truncated or the rounded one.
    shifted = _edit(_ws_rows(SESSION), range(N_WS_ROWS), 'executed_at', lambda t: t + timedelta(milliseconds=7))

    result = _measure(shifted)

    assert (result['ms_trunc_share'], result['ms_round_share']) == (0.0, 0.0)
    assert result['ms_mode'] == 'truncate'


def test_measure_counts_the_share_of_each_mode_over_the_joined_rows():
    rows = _ws_rows(SESSION)
    three_rounded = _edit(rows, range(3), 'executed_at', lambda t: t + timedelta(milliseconds=1))

    result = _measure(three_rounded)

    assert result['ms_trunc_share'] == pytest.approx(1 - 3 / N_WS_ROWS)
    assert result['ms_round_share'] == pytest.approx(3 / N_WS_ROWS)
    assert result['ms_mode'] == 'truncate'


def test_measure_drops_canceled_and_unpriced_websocket_rows_as_the_cron_does():
    rows = _ws_rows(SESSION)
    canceled = _edit(rows, [0, 1], 'canceled', lambda _: True)
    unpriced = _edit(canceled, [2], 'price', lambda _: Decimal('0'))
    unpriced = _edit(unpriced, [3], 'price', lambda _: Decimal('-1'))

    result = _measure(unpriced)

    assert result['n_ws_rows'] == N_WS_ROWS - 4
    assert result['n_joined'] == N_WS_ROWS - 4
    assert result['ids_match_share'] == 1.0


@pytest.mark.parametrize(
    ('unknown', 'join', 'ids_match'),
    [(0, 'id', True), (1, 'id', True), (2, 'fallback', False)],
    ids=['all ids known', 'one id of 100 unknown: 0.99 is a match', 'two of 100 unknown: 0.98 is not'],
)
def test_measure_takes_ids_as_matching_from_99_percent(unknown, join, ids_match):
    tape = _sampled(SESSION)[:100]
    ws = _edit(_ws_rows(SESSION)[:100], range(unknown), 'ws_trade_id', lambda _: 'ffffffff-0000-4000-8000-000000000000')

    result = _measure(ws, tape)

    assert result['ids_match_share'] == (100 - unknown) / 100
    assert result['join'] == join
    assert result['ids_match'] is ids_match
    assert result['n_ws_rows'] == 100
    # A websocket row the tape does not hold is left out of the shares over the joined rows, and counted in
    # those over the websocket rows: volume is there on every row, and equal on every joined one.
    assert (result['volume_present_share'], result['volume_equal_share'], result['ms_trunc_share']) == (1.0, 1.0, 1.0)


def test_measure_compares_ids_in_lower_case():
    shouted = _edit(_ws_rows(SESSION), range(N_WS_ROWS), 'ws_trade_id', str.upper)

    result = _measure(shouted)

    assert result['join'] == 'id'
    assert result['ids_match_share'] == 1.0


def test_measure_compares_a_tape_id_in_upper_case_too():
    shouted = [{**r, 'id': r['id'].upper()} for r in _sampled(SESSION)]

    result = _measure(tape_rows=shouted)

    assert (result['join'], result['ids_match_share'], result['n_joined']) == ('id', 1.0, N_WS_ROWS)


def test_measure_joins_a_repeated_tape_id_to_its_first_print():
    tape = _sampled(SESSION)
    repeat = {**tape[0], 'price': tape[0]['price'] + 5, 'executed_at': tape[0]['executed_at'] + timedelta(seconds=1)}

    result = _measure(tape_rows=[*tape, repeat])

    assert result['n_joined'] == N_WS_ROWS
    assert result['mismatch']['price'] == 0.0


@pytest.mark.parametrize('mode', ['truncate', 'round'])
def test_measure_falls_back_to_chain_time_price_and_size_when_ids_differ(mode):
    strangers = [
        _ws_tuple(r, mode=mode, trade_id=f'ffffffff-0000-4000-8000-{n:012d}') for n, r in enumerate(_sampled(SESSION))
    ]

    result = _measure(strangers)

    assert result['join'] == 'fallback'
    assert result['ids_match'] is False
    assert result['ids_match_share'] == 0.0
    assert result['n_joined'] == N_WS_ROWS
    assert result['ms_mode'] == mode
    # Under the fallback a mode's share is its unique matches over the websocket rows.
    assert (result['ms_trunc_share'], result['ms_round_share']) == ((1.0, 0.0) if mode == 'truncate' else (0.0, 1.0))
    assert result['mismatch'] == dict.fromkeys(MISMATCH_FIELDS, 0.0)


def _twinned_tape() -> list[dict]:
    """The sampled prints and a twin of the first: the same chain, price and size, 0.3 ms earlier. The first
    is at .7 ms and the twin at .4: truncated, both are in the same millisecond and neither can be told from
    the other; rounded, the first is in the next millisecond and each is the only print of its key."""
    tape = _sampled(SESSION)
    twin = {**tape[0], 'id': 'aaaaaaaa-0000-4000-8000-000000000001'}
    twin['executed_at'] = tape[0]['executed_at'] - timedelta(microseconds=300)
    return [*tape, twin]


@pytest.mark.parametrize('mode', ['truncate', 'round'])
def test_measure_fallback_keeps_unique_matches_only(mode):
    rows = _twinned_tape()
    strangers = [_ws_tuple(r, mode=mode, trade_id=f'ffffffff-0000-4000-8000-{n:012d}') for n, r in enumerate(rows)]

    result = _measure(strangers, rows)

    assert result['join'] == 'fallback'
    assert result['n_ws_rows'] == len(rows)
    if mode == 'truncate':
        # Cut to the millisecond, the first print and its twin share a key on both sides: neither is paired.
        assert (result['ms_trunc_share'], result['ms_round_share']) == ((len(rows) - 2) / len(rows), 0.0)
        assert result['n_joined'] == len(rows) - 2
    else:
        # Rounded, each is the one print of its key.
        assert (result['ms_trunc_share'], result['ms_round_share']) == (0.0, 1.0)
        assert result['n_joined'] == len(rows)
    assert result['ms_mode'] == mode


@pytest.mark.parametrize('repeated_on', ['the websocket', 'the tape'])
def test_measure_fallback_pairs_only_a_key_that_is_unique_on_both_sides(repeated_on):
    # An exact repeat of the first print (the same chain, time, price and size) under another id.
    tape = _sampled(SESSION)
    first = _ws_tuple(tape[0], trade_id='ffffffff-0000-4000-8000-0000000000aa')
    strangers = [_ws_tuple(r, trade_id=f'ffffffff-0000-4000-8000-{n:012d}') for n, r in enumerate(tape)]
    if repeated_on == 'the websocket':
        ws_rows, tape_rows = [*strangers, first], tape
    else:
        ws_rows, tape_rows = strangers, [*tape, {**tape[0], 'id': 'aaaaaaaa-0000-4000-8000-0000000000bb'}]

    result = _measure(ws_rows, tape_rows)

    assert result['join'] == 'fallback'
    assert result['n_joined'] == N_WS_ROWS - 1  # the repeated print is unpaired, and so is its repeat
    assert result['n_ws_rows'] == len(ws_rows)


def test_measure_counts_a_numeric_difference_over_one_ten_thousandth_as_a_mismatch():
    rows = _ws_rows(SESSION)
    edited = _edit(rows, [0, 1, 2], 'price', lambda p: p + Decimal('0.0002'))  # over the tolerance
    edited = _edit(edited, [3, 4], 'price', lambda p: p + Decimal('0.00005'))  # under it
    edited = _edit(edited, [5, 6, 7, 8], 'size', lambda s: s + 1)
    edited = _edit(edited, [9, 10], 'side', lambda s: 'bid' if s != 'bid' else 'ask')
    edited = _edit(edited, [11], 'implied_volatility', lambda v: v + Decimal('0.0002'))
    edited = _edit(edited, [12, 13, 14, 15, 16], 'delta', lambda _: None)  # a number on the tape, nothing here
    edited = _edit(edited, [17], 'open_interest', lambda _: None)
    edited = _edit(edited, range(18, 24), 'underlying_price', lambda s: s + Decimal('0.001'))

    mismatch = _measure(edited)['mismatch']

    assert mismatch == {
        'price': 3 / N_WS_ROWS,
        'size': 4 / N_WS_ROWS,
        'side': 2 / N_WS_ROWS,
        'iv': 1 / N_WS_ROWS,
        'delta': 5 / N_WS_ROWS,
        'oi': 1 / N_WS_ROWS,
        'spot': 6 / N_WS_ROWS,
    }


def test_measure_counts_a_missing_value_on_both_sides_as_equal_and_on_one_as_different():
    tape = _sampled(SESSION)
    tape_frame = _tape_frame(tape)
    tape_frame.loc[[0, 1], 'iv'] = float('nan')
    ws = _edit(_ws_rows(SESSION), [0, 2], 'implied_volatility', lambda _: None)  # row 0: both missing; 2: ws only

    result = checks.measure_ws_check(_ws_frame(ws), tape_frame)

    assert result['mismatch']['iv'] == 2 / N_WS_ROWS  # rows 1 (tape only) and 2 (ws only)


def test_measure_reads_the_websocket_side_from_the_tags_the_tape_has():
    # A tape side that is no_side, ask, bid or mid against live's own: only a different word is a mismatch.
    tape = [dict(r, tags='{mid_side,bearish}') for r in _sampled(SESSION)]

    mismatch = _measure(tape_rows=tape)['mismatch']

    assert mismatch['side'] == sum(SIDE_OF_TAGS[r['tags']] != 'mid' for r in _sampled(SESSION)) / N_WS_ROWS


def test_measure_reports_volume_absent_as_zero_shares():
    without = [(*row[:-1], None) for row in _ws_rows(SESSION)]

    result = _measure(without)

    assert result['volume_present_share'] == 0.0
    assert result['volume_equal_share'] == 0.0
    assert result['join'] == 'id'  # nothing else changes


def test_measure_counts_volume_present_over_websocket_rows_and_equal_over_joined_rows():
    rows = _ws_rows(SESSION)
    partial = _edit(rows, range(10), 'volume', lambda _: None)  # ten rows send no volume
    partial = _edit(partial, range(10, 14), 'volume', lambda v: str(int(v) + 1))  # four send another
    partial = _edit(partial, [14], 'volume', lambda v: str(int(v) + 0.00005))  # inside the tolerance

    result = _measure(partial)

    assert result['volume_present_share'] == (N_WS_ROWS - 10) / N_WS_ROWS
    assert result['volume_equal_share'] == (N_WS_ROWS - 14) / N_WS_ROWS


def test_measure_an_empty_sample_is_zero_rows_and_no_division():
    result = checks.measure_ws_check(_ws_frame([]), _tape_frame(_sampled(SESSION)))

    assert result['n_ws_rows'] == 0
    assert result['n_joined'] == 0
    assert result['ids_match_share'] == 0.0
    assert result['ms_mode'] == 'truncate'
    assert result['sub_ms_share'] == 0.0


# ── the fidelity comparison ─────────────────────────────────────────────────


def _at(day: str, hour: int, minute: int, second: int = 0, millisecond: int = 0) -> int:
    """Epoch milliseconds of an Eastern clock time on `day`."""
    return _ms(_et(date.fromisoformat(day), hour, minute, second)) + millisecond


def _instant(ms: int) -> datetime:
    return EPOCH + timedelta(milliseconds=ms)


def _c(tag: str) -> str:
    """A made-up contract id."""
    return f'T{tag}261201C00100000'


def _fire(chain: str, trigger_ms: int, scan_end_ms: int, entry: float = 1.25, **columns) -> dict:
    """One replayed fire, as `_replayed_day` takes it."""
    return {'option_chain_id': chain, 'trigger_ms': trigger_ms, 'scan_end_ms': scan_end_ms, 'entry_price': entry, **columns}


def _live(day: str, chain: str, trigger_ms: int, inserted_ms: int, entry: str = '1.2500') -> tuple:
    """One `lottery_finder_fires` row in FIRE_COLUMNS order, as psycopg2 returns it."""
    return (date.fromisoformat(day), chain, _instant(trigger_ms), _instant(inserted_ms), Decimal(entry))


def _matched(day: str, chain: str, minute: int = 0) -> tuple[dict, tuple]:
    """A fire both sides have: triggered at 10:`minute`:07 ET, emitted by the run whose scan stands at
    10:`minute`:16, and stored by live 5 s after that scan."""
    trigger, scan_end = _at(day, 10, minute, 7), _at(day, 10, minute, 16)
    return _fire(chain, trigger, scan_end), _live(day, chain, trigger, scan_end + 5_000)


@pytest.mark.parametrize(
    ('both', 'live_only', 'replay_only', 'passed'),
    [
        pytest.param(19, 1, 0, True, id='19 of 20: exactly 0.95'),
        pytest.param(19, 0, 1, True, id='19 of 20 the other way'),
        pytest.param(18, 1, 1, False, id='18 of 20: 0.9'),
        pytest.param(20, 0, 0, True, id='all'),
        pytest.param(0, 2, 2, False, id='none'),
    ],
)
def test_fidelity_passes_at_a_contract_day_jaccard_of_exactly_the_bar(both, live_only, replay_only, passed):
    tags = [f'{n:02d}' for n in range(both + live_only + replay_only)]
    live_rows = [_matched(DAY1, _c(tag))[1] for tag in tags[: both + live_only]]
    replay_rows = [{'date': DAY1, **_matched(DAY1, _c(tag))[0]} for tag in [*tags[:both], *tags[both + live_only :]]]
    live = frame_from_cursor(SimpleNamespace(description=FIRE_COLUMNS, fetchall=lambda: live_rows))

    figures = checks.compare_fidelity({DAY1: live}, pd.DataFrame(replay_rows), [DAY1])

    assert figures['contract_day_jaccard'] == both / (both + live_only + replay_only)
    assert figures['passed'] is passed


def test_fidelity_of_a_day_with_no_fire_on_either_side_agrees_but_gives_no_pooled_figure():
    live = frame_from_cursor(SimpleNamespace(description=FIRE_COLUMNS, fetchall=list))

    figures = checks.compare_fidelity({DAY1: live}, _no_fires(), [DAY1])

    assert figures['per_day'] == [{'date': DAY1, 'jaccard': 1.0, 'live': 0, 'replay': 0, 'both': 0}]
    # Nothing was compared, so the day does not pass by agreeing about nothing.
    assert figures['contract_day_jaccard'] is None
    assert figures['passed'] is False
    assert figures['fire_key_jaccard'] is None


def test_match_keys_pairs_one_to_one_nearest_first_within_the_tolerance():
    assert checks._match_keys([100], [100]) == [(0, 0)]
    assert checks._match_keys([100], [101]) == [(0, 0)]
    assert checks._match_keys([100], [99]) == [(0, 0)]
    assert checks._match_keys([100], [102]) == []
    assert checks._match_keys([100], [98]) == []
    assert checks._match_keys([], [100]) == []
    assert checks._match_keys([100], []) == []
    # A replay fire serves one live fire: the second has nothing left within 1 ms. The first live fire
    # (in time order) takes it, being the nearest-first walk's first step.
    assert checks._match_keys([100, 101], [101]) == [(0, 0)]
    # The nearest of two candidates wins; a tie goes to the earlier one.
    assert checks._match_keys([100], [99, 100]) == [(0, 1)]
    assert checks._match_keys([100], [99, 101]) == [(0, 0)]
    # Each live fire takes the nearest replay fire still free.
    assert checks._match_keys([100, 101], [100, 102]) == [(0, 0), (1, 1)]
