"""The pure checks of the volume-gate study: how the websocket rows the live cron reads line up with the Full
Tape (`measure_ws_check`), and how the replay's fires line up with the fires live stored (`compare_fidelity`).

Both take frames in and give plain figures out: no file, no network, no clock. The entry script
(lottery_cumvol_gate_study.py) reads the rows, calls them and writes what they return. The only state is the
constants below.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from typing import Any

import numpy as np
import pandas as pd
from _cumvol_engine import EPOCH, SCAN_OFFSET_MS, ms_time, side_from_tags


# ws-check: the websocket rows against the tape.
IDS_MATCH_MIN = 0.99  # the share of websocket ids found on the tape from which the ids are called matching
MISMATCH_TOLERANCE = 1e-4  # two numbers closer than this are the same
# Said beside a `sub_ms_share` above 0: `ms_mode` compares whole milliseconds, so it floors such a time.
SUB_MS_NOTE = 'websocket times carry sub-millisecond digits: the truncate/round reading does not describe them'

# fidelity: the replay's window7 against the fires live stored.
FIDELITY_BAR = 0.95  # the contract-day Jaccard from which the replay is called faithful
FIRE_KEY_TOLERANCE_MS = 1  # two fires of one contract are one fire when their trigger times are this close
FIRST_FIRE_TOLERANCE_MIN = 1  # a contract's first fire is found in the same minute, give or take this
ENTRY_PRICE_TOLERANCE = 0.005

_MS_MODES = ('truncate', 'round')  # how the websocket cut a microsecond time to the millisecond
_MISMATCH_COLUMNS = {  # field: (the websocket column, the tape column)
    'price': ('price', 'price'),
    'size': ('size', 'size'),
    'iv': ('implied_volatility', 'iv'),
    'delta': ('delta', 'delta'),
    'oi': ('open_interest', 'oi'),
    'spot': ('underlying_price', 'spot'),
}


def _epoch_us(stamps: pd.Series) -> np.ndarray:
    """A column of UTC timestamps as epoch microseconds."""
    return ((stamps - EPOCH) // pd.Timedelta(microseconds=1)).to_numpy(dtype='int64')


def _share(count: int, total: int) -> float:
    return count / total if total else 0.0


def _numbers(column: pd.Series) -> np.ndarray:
    """A column as floats, a missing or unreadable value as NaN."""
    return pd.to_numeric(column, errors='coerce').astype('float64').to_numpy()


def _differs(left: np.ndarray, right: np.ndarray) -> np.ndarray:
    """Where two columns of numbers differ: by more than MISMATCH_TOLERANCE, or by one of them being missing.
    A value missing on both sides is no difference."""
    missing_left, missing_right = np.isnan(left), np.isnan(right)
    far = np.abs(left - right) > MISMATCH_TOLERANCE  # False wherever one side is NaN
    return (missing_left ^ missing_right) | far


def _unique_matches(ws_keys: list[tuple], tape_keys: list[tuple]) -> list[tuple[int, int]]:
    """The (websocket row, tape row) pairs whose key is on one row of each side. A key held by two rows of
    either side tells nothing about which is which, so it pairs none."""
    on_ws = Counter(ws_keys)
    on_tape: defaultdict[tuple, list[int]] = defaultdict(list)
    for position, key in enumerate(tape_keys):
        on_tape[key].append(position)
    return [
        (row, on_tape[key][0]) for row, key in enumerate(ws_keys) if on_ws[key] == 1 and len(on_tape.get(key, ())) == 1
    ]


def _split(pairs: Sequence[tuple[int, int]]) -> tuple[np.ndarray, np.ndarray]:
    """The websocket rows and the tape rows of (websocket row, tape row) pairs, as two index arrays."""
    return (
        np.array([row for row, _ in pairs], dtype='int64'),
        np.array([position for _, position in pairs], dtype='int64'),
    )


def _fallback_keys(chain: Any, ms: np.ndarray, price: np.ndarray, size: np.ndarray) -> list[tuple]:
    """Each row's (chain, millisecond, price in hundredths of a cent, size)."""
    return list(zip(chain, ms.tolist(), np.rint(price * 1e4).astype('int64').tolist(), size.tolist(), strict=True))


def measure_ws_check(ws: pd.DataFrame, tape: pd.DataFrame) -> dict[str, Any]:
    """How the websocket rows the live cron reads line up with the Full Tape's prints of the same contracts.

    `ws` is the sample query's frame, `tape` the tape sample's (`read_tape_sample` in _cumvol_engine). The
    websocket rows kept are those the cron reads, `canceled = FALSE AND price > 0`. They are joined to the tape
    on the trade id (compared in lower case) when at least IDS_MATCH_MIN of them are on the tape. Else they
    are joined on (chain, millisecond, price, size), keeping only a key that is on exactly one row of each
    side, once with the websocket time taken as the tape's time truncated to the millisecond and once as
    rounded: the mode that pairs more rows is `ms_mode` (a tie is truncate). On the id join the shares of each
    mode are over the joined rows; on the fallback they are over the websocket rows. Mismatch shares are over
    the joined rows. `sub_ms_share` is the share of the websocket rows whose time carries digits under the
    millisecond (the live column holds milliseconds, so it should be 0)."""
    ws = ws[ws['canceled'].eq(False).fillna(False).astype(bool) & (ws['price'] > 0)].reset_index(drop=True)
    tape = tape.reset_index(drop=True)
    n_ws = len(ws)
    ws_us = _epoch_us(ws['executed_at'])  # NOT NULL in ws_option_trades, so every row has a time
    ws_ms = ws_us // 1000
    tape_us = tape['t_us'].to_numpy(dtype='int64')

    tape_position: dict[str, int] = {}
    for position, trade_id in enumerate(tape['id'].str.lower()):
        tape_position.setdefault(trade_id, position)  # a repeated id: the first print is the one
    ws_ids = list(ws['ws_trade_id'].str.lower())
    ids_match_share = _share(sum(trade_id in tape_position for trade_id in ws_ids), n_ws)
    ids_match = ids_match_share >= IDS_MATCH_MIN

    # The websocket rows and tape rows each time mode would join (as two index arrays), and how many of those
    # pairs hold the mode's millisecond.
    if ids_match:
        join = 'id'
        by_id = _split(
            [(row, tape_position[trade_id]) for row, trade_id in enumerate(ws_ids) if trade_id in tape_position]
        )
        sides = dict.fromkeys(_MS_MODES, by_id)
        matches = {mode: int((ws_ms[by_id[0]] == ms_time(tape_us[by_id[1]], mode)).sum()) for mode in _MS_MODES}
        denominator = len(by_id[0])
    else:
        join = 'fallback'
        ws_keys = _fallback_keys(ws['option_chain'], ws_ms, _numbers(ws['price']), _numbers(ws['size']))
        sides = {
            mode: _split(
                _unique_matches(
                    ws_keys,
                    _fallback_keys(
                        tape['chain'], ms_time(tape_us, mode), _numbers(tape['price']), _numbers(tape['size'])
                    ),
                )
            )
            for mode in _MS_MODES
        }
        matches = {mode: len(rows) for mode, (rows, _) in sides.items()}
        denominator = n_ws
    ms_mode = 'truncate' if matches['truncate'] >= matches['round'] else 'round'
    left, right = sides[ms_mode]
    n_joined = len(left)

    mismatch = {}
    for field, (ws_column, tape_column) in _MISMATCH_COLUMNS.items():
        differs = _differs(_numbers(ws[ws_column])[left], _numbers(tape[tape_column])[right])
        mismatch[field] = _share(int(differs.sum()), n_joined)
    ws_sides = list(ws['side'].iloc[left])
    tape_sides = [side_from_tags(tags if isinstance(tags, str) else None) for tags in tape['tags'].iloc[right]]
    mismatch['side'] = _share(sum(a != b for a, b in zip(ws_sides, tape_sides, strict=True)), n_joined)

    ws_volume = _numbers(ws['volume'])
    tape_volume = _numbers(tape['volume'])[right]
    equal_volume = ~np.isnan(ws_volume[left]) & ~np.isnan(tape_volume) & ~_differs(ws_volume[left], tape_volume)
    return {
        'n_ws_rows': n_ws,
        'n_joined': n_joined,
        'join': join,
        'ids_match_share': ids_match_share,
        'ids_match': ids_match,
        'volume_present_share': _share(int((~np.isnan(ws_volume)).sum()), n_ws),
        'volume_equal_share': _share(int(equal_volume.sum()), n_joined),
        'ms_trunc_share': _share(matches['truncate'], denominator),
        'ms_round_share': _share(matches['round'], denominator),
        'ms_mode': ms_mode,
        'sub_ms_share': _share(int((ws_us % 1000 != 0).sum()), n_ws),
        'mismatch': {field: mismatch[field] for field in (*_MISMATCH_COLUMNS, 'side')},
    }


def _match_keys(live_ms: Sequence[int], replay_ms: Sequence[int]) -> list[tuple[int, int]]:
    """Pair the fires of one contract on one day, by trigger time, one to one. Both lists are in time order.
    Each live fire in turn takes the nearest replay fire not yet taken within FIRE_KEY_TOLERANCE_MS (a tie
    goes to the earlier one). Returns (index into `live_ms`, index into `replay_ms`) pairs in live order."""
    free = set(range(len(replay_ms)))
    pairs: list[tuple[int, int]] = []
    for i, live in enumerate(live_ms):
        near = [j for j in free if abs(replay_ms[j] - live) <= FIRE_KEY_TOLERANCE_MS]
        if near:
            j = min(near, key=lambda k: (abs(replay_ms[k] - live), k))
            free.discard(j)
            pairs.append((i, j))
    return pairs


def _live_by_contract(frame: pd.DataFrame) -> dict[str, list[tuple[int, int, float]]]:
    """Live's stored fires of one day by contract: (trigger ms, inserted epoch us, entry price), in order."""
    by_contract: defaultdict[str, list[tuple[int, int, float]]] = defaultdict(list)
    if len(frame):
        triggers = (_epoch_us(frame['trigger_time_ct']) // 1000).tolist()
        inserted = _epoch_us(frame['inserted_at']).tolist()
        for chain, trigger, stamp, entry in zip(
            frame['option_chain_id'], triggers, inserted, frame['entry_price'].tolist(), strict=True
        ):
            by_contract[chain].append((trigger, stamp, entry))
    for fires in by_contract.values():
        fires.sort(key=lambda fire: fire[:2])
    return dict(by_contract)


def _replayed_by_contract(frame: pd.DataFrame) -> dict[str, list[tuple[int, int, float]]]:
    """The replay's fires of one day by contract: (trigger ms, scan-end ms, entry price), in order."""
    by_contract: defaultdict[str, list[tuple[int, int, float]]] = defaultdict(list)
    for chain, trigger, scan_end, entry in zip(
        frame['option_chain_id'],
        frame['trigger_ms'].tolist(),
        frame['scan_end_ms'].astype('int64').tolist(),
        frame['entry_price'].tolist(),
        strict=True,
    ):
        by_contract[chain].append((trigger, scan_end, entry))
    for fires in by_contract.values():
        fires.sort(key=lambda fire: fire[:2])
    return dict(by_contract)


def compare_fidelity(
    live_by_day: Mapping[str, pd.DataFrame], replay: pd.DataFrame, days: Sequence[str]
) -> dict[str, Any]:
    """Live's stored fires against the replay's window7 fires of the main group, over `days`.

    The contract-day Jaccard counts a contract once a day, and pools the days (their contracts, not the mean
    of the days' figures). The fires are then paired one to one by trigger time (`_match_keys`); of the
    paired fires `inserted_minus_scan_end_s` gives live's insert time against the replay's emitting scan, in
    seconds, and `entry_price_match_rate` how many entries are within ENTRY_PRICE_TOLERANCE. A contract both
    fired is also asked whether each side's earliest fire falls in the same minute, give or take
    FIRST_FIRE_TOLERANCE_MIN: live's minute is its insert time less the cron's scan offset, the replay's the
    scan's. A figure with nothing to count is None."""
    per_day: list[dict[str, Any]] = []
    both_total = union_total = live_fires = replay_fires = matched = 0
    lags: list[float] = []
    entry_ok: list[bool] = []
    first_within: list[bool] = []
    for day in days:
        live = _live_by_contract(live_by_day[day])
        replayed = _replayed_by_contract(replay[replay['date'] == day])
        both, union = live.keys() & replayed.keys(), live.keys() | replayed.keys()
        per_day.append(
            {
                'date': day,
                'jaccard': len(both) / len(union) if union else 1.0,
                'live': len(live),
                'replay': len(replayed),
                'both': len(both),
            }
        )
        both_total += len(both)
        union_total += len(union)
        live_fires += sum(map(len, live.values()))
        replay_fires += sum(map(len, replayed.values()))
        for chain in both:
            ours, theirs = live[chain], replayed[chain]
            for i, j in _match_keys([fire[0] for fire in ours], [fire[0] for fire in theirs]):
                matched += 1
                lags.append((ours[i][1] - theirs[j][1] * 1000) / 1e6)
                entry_ok.append(round(abs(ours[i][2] - theirs[j][2]), 6) <= ENTRY_PRICE_TOLERANCE)
            live_minute = (ours[0][1] // 1000 - SCAN_OFFSET_MS) // 60_000
            replay_minute = (theirs[0][1] - SCAN_OFFSET_MS) // 60_000
            first_within.append(abs(live_minute - replay_minute) <= FIRST_FIRE_TOLERANCE_MIN)
    jaccard = both_total / union_total if union_total else None
    fire_union = live_fires + replay_fires - matched
    quantiles = np.quantile(lags, [0.1, 0.5, 0.9]).tolist() if lags else [None, None, None]
    return {
        'per_day': per_day,
        'contract_day_jaccard': jaccard,
        'passed': jaccard is not None and jaccard >= FIDELITY_BAR,
        'fire_key_jaccard': matched / fire_union if fire_union else None,
        'inserted_minus_scan_end_s': dict(zip(('p10', 'median', 'p90'), quantiles, strict=True)),
        'first_fire_within_1min_share': sum(first_within) / len(first_within) if first_within else None,
        'entry_price_match_rate': sum(entry_ok) / len(entry_ok) if entry_ok else None,
    }
