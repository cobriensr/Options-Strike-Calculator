"""Tests for _cumvol_report: the pre-declared comparisons, the per-version summary and the text of report.md.

The days are made up: hand-built `DayFrame`s replayed by the engine's own `replay_day`, so the frame's
schema cannot drift from the one `replay` writes. The entry script's tests
(test_lottery_cumvol_gate_study.py) write these same days to disk. Run:

    ml/.venv/Scripts/python -m pytest scripts/test_cumvol_report.py -q
"""

from __future__ import annotations

import functools
import math
import re
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import _cumvol_report as report  # noqa: E402
from _cumvol_engine import (  # noqa: E402
    ALL_VERSIONS,
    SCAN_OFFSET_MS,
    ChainDay,
    DayFrame,
    cron_scan_ends,
    replay_day,
)
from _cumvol_stats import Comparison, cohorts, compare, first_fires, reading  # noqa: E402

ET = ZoneInfo('America/New_York')
EPOCH = datetime(1970, 1, 1, tzinfo=ZoneInfo('UTC'))
REPORT_DAYS = ('2026-12-01', '2026-12-02', '2026-12-03')  # a Tuesday to a Thursday
STAMP = 's1'
CODE_HASH = 'code-a'  # of the replay code, in the made-up days and the port-parity verdict

# ── the made-up days ────────────────────────────────────────────────────────
#
# Open interest is 1,000 everywhere, so the cumulative gate is 100 contracts and the 5-minute window gate
# 50. A burst is five prints 30 s apart; the fifth is the trigger. The cron's run that sees it stands 16 s
# past the minute, and a known-at entry waits 5 s more.
#
#   W  SPY call, 25-lots at 10:00 ET: every version fires. A print 10 s after the trigger makes streaming's
#      own entry (trigger + 5 s) cheaper than the cron's.
#   M  QQQ call, 300 lots at 09:00 then 10-lots at 11:00: day-sum and streaming only (no UW counter).
#   U  IWM call, 10-lots at 12:00 with UW's counter far ahead: uw-volume only.
#   D  SPY put, 25-lots at 13:00 with no UW counter: every version but uw-volume.
#   S  SPY call, 300 lots at 09:00, 10-lots at 11:00, 25-lots at 11:20: window7 fires 20 minutes after the
#      others, which fire again then.
#   X  an SPXW call shaped like W: the index group. No NDXP contract trades.


def _ms(day: date, hour: int, minute: int = 0, second: int = 0) -> int:
    moment = datetime(day.year, day.month, day.day, hour, minute, second, tzinfo=ET)
    return (moment - EPOCH) // timedelta(milliseconds=1)


def _chain(
    day: date, root: str, strike: float, prints: list[tuple], *, cp: str = 'C', uw_ahead: int | None = 0
) -> ChainDay:
    """One contract's prints, each ((hour, minute, second) ET, size, price), every one an ask-side print whose
    ask is its price. UW's counter runs `uw_ahead` contracts ahead of the day's count; None is no counter."""
    size = np.array([n for _, n, _ in prints], dtype=np.int64)
    price = np.array([p for _, _, p in prints], dtype=np.float64)
    count = len(prints)
    day_cum = np.cumsum(size, dtype=np.int64)
    return ChainDay(
        chain=f'{root}{day:%y%m%d}{cp}{round(strike * 1000):08d}',
        root=root,
        option_type=cp,  # type: ignore[arg-type]
        strike=strike,
        expiry=day,
        dte=0,
        group='index' if root == 'SPXW' else 'main',
        t_ms=np.array([_ms(day, *when) for when, _, _ in prints], dtype=np.int64),
        price=price,
        size=size,
        spot=np.full(count, strike + 1.0),
        iv=np.full(count, 0.4),
        delta=np.full(count, 0.3),
        oi=np.full(count, 1000.0),
        side=np.full(count, 'ask', dtype=object),
        ask=price.copy(),
        day_cum=day_cum,
        uw_cum=np.zeros(count) if uw_ahead is None else day_cum + float(uw_ahead),
    )


def _burst(hour: int, minute: int, size: int, price: float = 1.0) -> list[tuple]:
    seconds = (0, 30, 60, 90, 120)
    return [((hour, minute + s // 60, s % 60), size, price) for s in seconds]


def _w(day: date, last: float, root: str = 'SPY', strike: float = 600.0) -> ChainDay:
    after = [((10, 2, 10), 1, 0.8), ((10, 3, 0), 1, 1.0), ((10, 10, 0), 1, 1.6), ((10, 20, 0), 1, last)]
    return _chain(day, root, strike, [*_burst(10, 0, 25), *after])


def _m(day: date, then: float, last: float) -> ChainDay:
    after = [((11, 3, 0), 1, 1.0), ((11, 10, 0), 1, then), ((11, 20, 0), 1, last)]
    return _chain(day, 'QQQ', 500.0, [((9, 0, 0), 300, 2.0), *_burst(11, 0, 10), *after], uw_ahead=None)


def _u(day: date) -> ChainDay:
    after = [((12, 3, 0), 1, 1.0), ((12, 10, 0), 1, 1.5)]
    return _chain(day, 'IWM', 200.0, [*_burst(12, 0, 10), *after], uw_ahead=500)


def _d(day: date, then: float) -> ChainDay:
    after = [((13, 3, 0), 1, 1.0), ((13, 10, 0), 1, then)]
    return _chain(day, 'SPY', 590.0, [*_burst(13, 0, 25), *after], cp='P', uw_ahead=None)


def _s(day: date) -> ChainDay:
    prints = [((9, 0, 0), 300, 2.0), *_burst(11, 0, 10), ((11, 3, 0), 1, 1.0), *_burst(11, 20, 25, 1.2)]
    return _chain(day, 'SPY', 601.0, [*prints, ((11, 23, 0), 1, 1.2), ((11, 30, 0), 1, 1.5)])


def _chains_of(day_text: str) -> list[ChainDay]:
    day = date.fromisoformat(day_text)
    if day_text == REPORT_DAYS[0]:
        return [_w(day, 1.4), _m(day, 0.6, 0.6), _u(day), _d(day, 0.65), _w(day, 1.4, 'SPXW', 6000.0)]
    if day_text == REPORT_DAYS[1]:
        return [_w(day, 1.3), _m(day, 1.1, 1.2), _s(day)]
    return [_w(day, 1.45), _d(day, 1.1)]


@functools.cache
def day_fires(day_text: str) -> pd.DataFrame:
    """The frame `replay` would write for the made-up `day_text`. Never change it in place."""
    day = date.fromisoformat(day_text)
    chains = _chains_of(day_text)
    rows = sum(len(chain.t_ms) for chain in chains)
    frame = DayFrame(
        day=day,
        chains={chain.chain: chain for chain in chains},
        rows_read=rows,
        rows_kept=rows,
        null_volume=0,
        off_date_rows=0,
        bad_size_rows=0,
        dup_id_rows=0,
    )
    return replay_day(frame, cron_scan_ends(day, SCAN_OFFSET_MS))


def report_fires() -> pd.DataFrame:
    """The fires of the three made-up days, a new frame each call."""
    return pd.concat([day_fires(day) for day in REPORT_DAYS], ignore_index=True)


def day_meta(day: str, *, run_id: str = 'replay-run-a', stamp: str = STAMP) -> dict:
    """A replayed day's meta, with made-up counters."""
    return {
        'date': day,
        'stamp': stamp,
        'code_hash': CODE_HASH,
        'run_id': run_id,
        'ms_mode': 'truncate',
        'ids_match': True,
        'rows_kept': 1000,
        'null_volume': 7,
        'off_date_rows': 3,
        'bad_size_rows': 1,
        'dup_id_rows': 2,
    }


def fidelity_result(**over) -> dict:
    """A made-up fidelity.json over the declared window, passed."""
    return {
        'window': ['2026-12-01', '2026-12-24'],
        'bad_days': ['2026-12-04'],
        'no_tape_days': [],
        'days': list(REPORT_DAYS),
        'stamp': STAMP,
        'replay_run_ids': ['replay-run-a'],
        'contract_day_jaccard': 0.9712,
        'passed': True,
        'per_day': [{'date': REPORT_DAYS[0], 'jaccard': 0.9, 'live': 10, 'replay': 9, 'both': 9}],
        'fire_key_jaccard': 0.9104,
        'inserted_minus_scan_end_s': {'p10': 4.2, 'median': 5.1, 'p90': 7.3},
        'first_fire_within_1min_share': 0.981,
        'entry_price_match_rate': 0.993,
        'run_id': 'fidelity-run',
        **over,
    }


def ws_check_result(**over) -> dict:
    return {
        'session': '2026-12-29',
        'chains': [],
        'n_ws_rows': 140,
        'n_joined': 139,
        'join': 'id',
        'ids_match_share': 1.0,
        'ids_match': True,
        'volume_present_share': 1.0,
        'volume_equal_share': 0.9928,
        'ms_trunc_share': 1.0,
        'ms_round_share': 0.0,
        'ms_mode': 'truncate',
        'sub_ms_share': 0.0,
        'mismatch': {'price': 0.0, 'side': 0.0072},
        'run_id': 'ws-run',
        **over,
    }


def port_parity_result() -> dict:
    day = {'port_fires': 2, 'reference_fires': 2, 'mismatched_minutes': [], 'sample_misses': [], 'ok': True}
    days = {'2026-10-26': day, '2026-10-27': day, '2026-10-28': day}
    return {'days': days, 'ok': True, 'run_id': 'parity-run', 'code_hash': CODE_HASH}


# ── building a report ───────────────────────────────────────────────────────


def _inputs(fires: pd.DataFrame | None = None, **over) -> report.ReportInputs:
    fields = {
        'window': ('2026-12-01', '2026-12-04'),
        'run_id': 'report-run',
        'fires': report_fires() if fires is None else fires,
        'metas': [day_meta(day) for day in REPORT_DAYS],
        'not_replayed': ['2026-12-04'],
        'no_tape': [],
        'fidelity': fidelity_result(),
        'fidelity_written': '2026-12-28 16:03 CT',
        'ws_check': ws_check_result(),
        'port_parity': port_parity_result(),
        **over,
    }
    return report.ReportInputs(**fields)


@functools.cache
def _unchanged_figures() -> tuple[report.Tests, pd.DataFrame]:
    """The comparisons and the summary of the made-up days as they are, computed once. A test that changes the
    fires, or patches what they are computed with, passes `fires` to `_build`, which computes its own."""
    fires = report_fires()
    return report.run_tests(fires), report.summary_frame(fires)


def _build(fires: pd.DataFrame | None = None, **over) -> str:
    inputs = _inputs(fires, **over)
    if fires is None:
        tests, summary = _unchanged_figures()
    else:
        tests, summary = report.run_tests(fires), report.summary_frame(fires)
    return report.build_report(inputs, tests, summary)


def _data(**over) -> str:
    """Section 2 alone: it needs no comparison, and a whole report would cost one."""
    return '\n'.join(report._data_section(_inputs(**over)))


@pytest.fixture(scope='module')
def text() -> str:
    """The report of the made-up days, built once."""
    return _build()


def _section(text: str, number: int) -> str:
    """The lines of section `number`, its heading included, up to the next section's."""
    lines = text.splitlines()
    start = next(i for i, line in enumerate(lines) if re.match(rf'#+ {number}\. ', line))
    end = next((i for i in range(start + 1, len(lines)) if re.match(r'#+ \d\. ', lines[i])), len(lines))
    return '\n'.join(lines[start:end])


def _line(text: str, start: str) -> str:
    """The one line of `text` that begins with `start`."""
    [line] = [line for line in text.splitlines() if line.startswith(start)]
    return line


def _rows(text: str, first_cell: str) -> list[list[str]]:
    """The cells of each table row of `text` whose first cell is `first_cell`."""
    lines = [line for line in text.splitlines() if line.startswith('|')]
    cells = [[cell.strip() for cell in line.strip('|').split('|')] for line in lines]
    return [row for row in cells if row[0] == first_cell]


def _sub(text: str, heading: str) -> str:
    """The lines under the `### heading` or deeper one, up to the next heading of any level."""
    lines = text.splitlines()
    start = next(i for i, line in enumerate(lines) if re.fullmatch(rf'#+ {re.escape(heading)}', line))
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith('#')), len(lines))
    return '\n'.join(lines[start:end])


def _edit(fires: pd.DataFrame, version: str, chain_start: str, day: str, **values) -> pd.DataFrame:
    """`fires` with `values` set on `version`'s first fire of the contract starting `chain_start` on `day`."""
    mask = (
        (fires['version'] == version)
        & fires['option_chain_id'].str.startswith(chain_start)
        & (fires['date'] == day)
        & fires['is_first']
    )
    assert mask.sum() == 1
    for column, value in values.items():
        fires.loc[mask, column] = value
    return fires


# ── the made-up days are what the figures below assume ──────────────────────


def test_the_made_up_days_fire_as_designed():
    fires = report_fires()
    main = fires[(fires['group'] == 'main') & fires['is_first']]

    def contracts(version: str) -> list[str]:
        return [f'{r.date[-2:]} {r.root} {r.strike:g}' for r in main[main['version'] == version].itertuples()]

    assert sorted(contracts('window7')) == [
        '01 SPY 590', '01 SPY 600', '02 SPY 600', '02 SPY 601', '03 SPY 590', '03 SPY 600',
    ]  # fmt: skip
    assert sorted(contracts('uw-volume')) == ['01 IWM 200', '01 SPY 600', '02 SPY 600', '02 SPY 601', '03 SPY 600']
    both = ['01 QQQ 500', '01 SPY 590', '01 SPY 600', '02 QQQ 500', '02 SPY 600', '02 SPY 601']
    assert sorted(contracts('day-sum')) == [*both, '03 SPY 590', '03 SPY 600']
    assert sorted(contracts('streaming')) == [*both, '03 SPY 590', '03 SPY 600']
    index = fires[fires['group'] == 'index']
    assert set(index['root']) == {'SPXW'}
    assert set(index['version']) == {'window7', 'uw-volume', 'day-sum', 'streaming'}


# ── the pre-declared tests ──────────────────────────────────────────────────


def test_the_six_tests_are_declared_in_order_with_their_seed_keys():
    assert [(p.name, p.seed_key) for p in report.PLANNED] == [
        ('test=uw-volume-vs-window7-feed', 0),
        ('test=uw-volume-vs-window7-added', 1),
        ('test=day-sum-vs-window7-feed', 2),
        ('test=day-sum-vs-window7-added', 3),
        ('test=streaming-vs-window7-feed', 4),
        ('test=streaming-vs-window7-added', 5),
    ]


def test_each_test_compares_main_first_fires_at_known_at_under_its_seed_key(monkeypatch):
    calls = []

    def spy(x, w, rule, seed_key):
        calls.append((len(x), len(w), rule, seed_key))
        return compare(x, w, rule, seed_key)

    monkeypatch.setattr(report, 'compare', spy)
    report.run_tests(report_fires())

    # The feed tests take every first fire, the added tests the version's own contract-days; window7 has six.
    assert calls == [
        (5, 6, 'known_at', 0),
        (1, 6, 'known_at', 1),
        (8, 6, 'known_at', 2),
        (2, 6, 'known_at', 3),
        (8, 6, 'known_at', 4),
        (2, 6, 'known_at', 5),
    ]


def test_report_decision_numbers_match_stats_compare(text):
    fires = report_fires()
    expected = compare(first_fires(fires, 'day-sum'), first_fires(fires, 'window7'), 'known_at', 2)
    # Hand-checked: the days' differences are -14.17, +5.83 and 0.00 points.
    assert expected.diff == pytest.approx(-2.7778, abs=1e-4)
    assert expected.n_days == 3

    line = _line(_section(text, 3), '- **day-sum**')

    assert f'{expected.reading}, n_days 3.' in line
    assert f'Difference {expected.diff:+.2f} ({expected.lo:+.2f} to {expected.hi:+.2f})' in line
    assert f'smallest detectable {expected.mde:.2f}' in line
    pooled = f'{expected.pooled_diff:+.2f} ({expected.pooled_lo:+.2f} to {expected.pooled_hi:+.2f})'
    assert f'Pooled per trade {pooled}' in line
    uw = _line(_section(text, 3), '- **uw-volume**')
    assert 'Difference +24.17' in uw


def test_the_decision_says_which_days_count_and_how_they_weigh(text):
    intro = _section(text, 3).split('- **uw-volume**')[0]

    assert 'A day counts only when both versions have a priced first fire on it' in intro
    assert 'each such day weighs the same' in intro
    # What one day's difference is: a difference of means, which day sums are not.
    said = (
        "the difference is the mean, over the paired days, of the version's mean known-at return of that day's "
        "priced first fires minus `window7`'s"
    )
    assert said in intro


def test_the_decision_and_data_sections_count_the_same_days():
    # A replayed day with no fire at all is read; days not replayed and days with no tape are not.
    inputs = _inputs(
        window=('2026-12-01', '2026-12-11'),
        metas=[day_meta(day) for day in (*REPORT_DAYS, '2026-12-04')],
        not_replayed=['2026-12-07', '2026-12-08'],
        no_tape=['2026-12-09', '2026-12-10', '2026-12-11'],
    )

    decision = '\n'.join(report._decision_section(inputs, _unchanged_figures()[0]))
    data = '\n'.join(report._data_section(inputs))

    assert 'over 4 sessions read of 9 trading days in the window (2 not replayed, 3 no tape)' in decision
    assert '- sessions read (4): 2026-12-01, 2026-12-02, 2026-12-03, 2026-12-04' in data
    assert '- trading days not replayed (2): 2026-12-07, 2026-12-08' in data
    assert '- trading days with no tape (3): 2026-12-09, 2026-12-10, 2026-12-11' in data


@pytest.mark.parametrize(('days', 'none_shown'), [(1, True), (2, False)])
def test_the_smallest_detectable_effect_needs_two_paired_days(days, none_shown):
    fires = report_fires()
    fires = fires[fires['date'].isin(REPORT_DAYS[:days])]
    comparison = compare(first_fires(fires, 'day-sum'), first_fires(fires, 'window7'), 'known_at', 2)
    assert comparison.n_days == days

    line = report._decision_line('day-sum', comparison)

    # One day resamples to itself, so its spread is 0 and says nothing about what could be detected.
    assert f'n_days {days}.' in line
    assert ('smallest detectable none.' in line) is none_shown


def test_every_line_that_reads_a_test_carries_its_n_days(text):
    readings = [line for line in text.splitlines() if re.search(r'\*\*: (better|no worse|worse|inconclusive)', line)]
    assert len(readings) == 3
    assert all('n_days ' in line for line in readings)


@pytest.mark.parametrize(
    ('lo', 'hi', 'bounds', 'word'),
    [
        (-0.997, 2.0, 'over -1.00 to +2.00', 'no worse'),  # two decimals would say the margin itself
        (-0.994, 2.0, '-0.99 to +2.00', 'no worse'),
        (-3.0, -1.003, '-3.00 to under -1.00', 'worse'),
        (-3.0, -1.006, '-3.00 to -1.01', 'worse'),
        (0.003, 2.0, 'over +0.00 to +2.00', 'better'),
        (0.006, 2.0, '+0.01 to +2.00', 'better'),
        (-1.003, -0.997, '-1.00 to -1.00', 'inconclusive'),  # neither bound is past the margin: -1.00 says so
        # Halfway as written, but not as a float: what the figure prints as decides, not a window on the raw bound.
        (-0.995, 2.0, '-0.99 to +2.00', 'no worse'),
        (-3.0, -1.005, '-3.00 to under -1.00', 'worse'),
        (0.005, 2.0, '+0.01 to +2.00', 'better'),
    ],
)
def test_a_decision_bound_prints_on_the_side_of_the_threshold_its_reading_reads(lo, hi, bounds, word):
    # The pooled bounds sit at the same edges, and have no reading to disagree with.
    c = Comparison(
        n_days=5, diff=0.1, lo=lo, hi=hi, se=0.2, mde=1.0, reading=reading(lo, hi),
        pooled_diff=0.1, pooled_lo=-0.997, pooled_hi=0.003,
    )  # fmt: skip

    assert report._decision_line('uw-volume', c) == (
        f'- **uw-volume**: {word}, n_days 5. Difference +0.10 ({bounds}), smallest detectable 1.00. Pooled per '
        'trade +0.10 (-1.00 to +0.00).'
    )


def test_report_gives_no_reading_for_added_fires(text):
    added = _section(text, 4)
    assert not re.search(r'better|worse|inconclusive|reading', added, re.IGNORECASE)
    # A windowed version's lag runs to the run that emitted its fire, which need not be the first to see it.
    assert (
        'Lag is from the trigger to the run that emitted the fire (for streaming, the first run at or after the '
        'trigger).'
    ) in added
    # The figures are there all the same: the two added day-sum fires, and the day count beside them.
    day_sum = _sub(added, 'day-sum')
    assert '- added first fires: 2 (2 priced)' in day_sum
    assert 'n_days 2' in day_sum
    assert 'difference -25.00' in day_sum
    assert '- added first fires: 1 (1 priced)' in _sub(added, 'uw-volume')


def test_added_fires_are_split_by_lag_and_by_the_re_check():
    fires = report_fires()
    _edit(fires, 'day-sum', 'QQQ', REPORT_DAYS[0], lag_s=300.0, recheck=False)
    _edit(fires, 'day-sum', 'QQQ', REPORT_DAYS[1], lag_s=120.0, recheck=pd.NA)

    cohort = cohorts(first_fires(fires, 'day-sum'), first_fires(fires, 'window7'))[1]
    # The lines take the comparison only for its own figures, which the edit leaves alone.
    added = '\n'.join(report._added_lines('day-sum', cohort, _unchanged_figures()[0]['day-sum', 'added']))

    assert '- by lag: 1 at 120 s or less, 1 over' in added
    assert '- full-window re-check: 0 pass, 1 fail, 1 unknown; share failing 50.0%' in added


def test_kept_and_dropped_fires(text):
    section = _section(text, 5)
    uw = _sub(section, 'uw-volume')
    # W on three days and S: S fires 20 minutes sooner than under window7, and W at the same time.
    assert '- kept contract-days: 4' in uw
    assert '- trigger-time shift, minutes: median +0.00, interquartile range -5.00 to +0.00' in uw
    assert '- return difference on the kept fires priced under both (4): mean +6.25, median +0.00' in uw
    assert "- dropped contract-days: 2; by CT hour of window7's trigger: 12 h: 2" in uw
    day_sum = _sub(section, 'day-sum')
    assert '- kept contract-days: 6' in day_sum
    assert '- dropped contract-days: 0; by CT hour of window7\'s trigger: none' in day_sum


# ── the sections ────────────────────────────────────────────────────────────


def test_report_sections_in_order_and_peak_label(text):
    headings = [line for line in text.splitlines() if re.match(r'## ', line)]
    assert headings == [
        '## 1. Fidelity',
        '## 2. Data',
        '## 3. The decision',
        '## 4. Added fires (descriptive)',
        '## 5. Kept and dropped',
        '## 6. Per version',
        "## 7. Streaming's entries",
        '## 8. Index group (SPXW, NDXP), descriptive',
        '## 9. PEAK CEILING (no stop)',
    ]
    # The peak figure appears under that label alone.
    assert 'peak' not in text.split('## 9. PEAK CEILING (no stop)')[0].lower()
    assert _rows(_section(text, 9), 'main')


def test_the_fidelity_figures_come_first_with_the_run_ids(text):
    section = _section(text, 1)
    assert 'Contract-day Jaccard 0.9712, bar 0.95: **passed**.' in section
    assert '- fire-key Jaccard (trigger times within 1 ms): 0.9104' in section
    assert '- live insert time minus the replay\'s scan end, seconds: p10 4.2, median 5.1, p90 7.3' in section
    assert "- first fire within 1 minute of live's: 98.1%" in section
    assert "- entry price within 0.005 of live's: 99.3%" in section
    assert '- window 2026-12-01 to 2026-12-24: 3 days compared; bad days left out: 2026-12-04' in section
    assert '- verdict file written 2026-12-28 16:03 CT' in section
    assert '- `fidelity` run id: fidelity-run' in section
    assert '- `replay` run ids behind the verdict: replay-run-a' in section
    assert '- `replay` run ids of the days in this report: replay-run-a' in section


@pytest.mark.parametrize(
    ('jaccard', 'shown', 'verdict'),
    [
        (1918 / 2019, 'under 0.9500', 'UNDER THE BAR'),  # four decimals would say 0.9500
        (18999 / 20000, '0.9499', 'UNDER THE BAR'),  # the nearest the edge that rounds below it by itself
        (0.95, '0.9500', 'passed'),  # at the bar: a figure that passes never rounds below it
        (None, 'none', 'UNDER THE BAR'),  # no contract-day on either side
    ],
)
def test_a_jaccard_prints_on_the_side_of_the_bar_its_verdict_reads(jaccard, shown, verdict):
    passed = jaccard is not None and jaccard >= report.FIDELITY_BAR
    figures = fidelity_result(contract_day_jaccard=jaccard, passed=passed)

    section = '\n'.join(report._fidelity_section(_inputs(fidelity=figures)))

    assert f'Contract-day Jaccard {shown}, bar 0.95: **{verdict}**.' in section.splitlines()


def test_the_replay_run_ids_of_the_report_days_are_listed_once_each():
    metas = [day_meta(REPORT_DAYS[0], run_id='run-b'), day_meta(REPORT_DAYS[1], run_id='run-a')]
    metas.append(day_meta(REPORT_DAYS[2], run_id='run-b'))

    lines = report._fidelity_section(_inputs(metas=metas))

    assert '- `replay` run ids of the days in this report: run-a, run-b' in lines


def test_report_low_fidelity_heading_when_failed():
    jaccards = {'01': 0.9, '02': 0.4, '03': 1.0, '04': 0.7, '07': 0.2, '08': 0.5, '09': 0.95, '10': 0.3}
    per_day = [
        {'date': f'2026-12-{day}', 'jaccard': jaccard, 'live': 10, 'replay': 9, 'both': 4}
        for day, jaccard in jaccards.items()
    ]
    failed = fidelity_result(passed=False, contract_day_jaccard=0.6, per_day=per_day)

    text = _build(fidelity=failed)

    headings = [line for line in text.splitlines() if re.match(r'## ', line)]
    assert headings == ['## 1. Fidelity', '## Low fidelity']
    # Every section after it runs under that heading, one level down, in the same order.
    assert [line for line in text.splitlines() if re.match(r'### \d\. ', line)] == [
        '### 2. Data',
        '### 3. The decision',
        '### 4. Added fires (descriptive)',
        '### 5. Kept and dropped',
        '### 6. Per version',
        "### 7. Streaming's entries",
        '### 8. Index group (SPXW, NDXP), descriptive',
        '### 9. PEAK CEILING (no stop)',
    ]
    assert 'UNDER THE BAR' in _section(text, 1)
    gaps = text.split('## Low fidelity')[1].split('### 2. Data')[0]
    # The five largest gaps, largest first.
    assert [row for row in re.findall(r'^\| (2026-12-\d\d) ', gaps, re.MULTILINE)] == [
        '2026-12-07', '2026-12-10', '2026-12-02', '2026-12-08', '2026-12-04',
    ]  # fmt: skip
    assert _rows(gaps, '2026-12-07') == [['2026-12-07', '0.2000', '10', '9', '4']]


def test_a_passed_report_has_no_low_fidelity_heading(text):
    assert 'Low fidelity' not in text


def test_the_data_section_lists_the_days_and_the_dropped_rows():
    section = _data(no_tape=['2026-12-07'])

    assert '- this `report` run: report-run; days asked for: 2026-12-01 to 2026-12-04' in section
    assert '- sessions read (3): 2026-12-01, 2026-12-02, 2026-12-03' in section
    assert '- trading days not replayed (1): 2026-12-04' in section
    assert '- trading days with no tape (1): 2026-12-07' in section
    rows = _sub(section, 'Rows per day')
    assert _rows(rows, '2026-12-01') == [['2026-12-01', '1000', '2', '1', '3', '7']]
    assert _rows(rows, 'total') == [['total', '3000', '6', '3', '9', '21']]
    assert 'null volumes (kept, filled forward)' in rows
    assert 'Zero ingest lag' in section
    assert 'Print order is the best available match' in section
    assert "This is not the feed's default view" in section
    assert 'an entry of 0.10 or more' in section


def test_a_meta_without_a_counter_is_shown_as_unknown_not_zero():
    metas = [day_meta(day) for day in REPORT_DAYS]
    del metas[1]['dup_id_rows']

    rows = _sub(_data(metas=metas), 'Rows per day')

    assert _rows(rows, '2026-12-02') == [['2026-12-02', '1000', 'n/a', '1', '3', '7']]
    assert _rows(rows, 'total') == [['total', '3000', 'n/a', '3', '9', '21']]


@pytest.mark.parametrize(
    ('ids_match', 'ms_mode', 'said'),
    [
        (True, 'truncate', 'the time truncated to the millisecond, then the tape `id`'),
        (False, 'round', "the time rounded to the millisecond, then, as the tape `id` does not equal `ws_trade_id`"),
    ],
)
def test_the_print_order_limit_says_what_the_replay_used(ids_match, ms_mode, said):
    metas = [{**day_meta(day), 'ids_match': ids_match, 'ms_mode': ms_mode} for day in REPORT_DAYS]

    assert said in _sub(_data(metas=metas), 'Limits of the replay')


def test_the_ws_check_figures_are_shown(text):
    ws = _sub(_section(text, 2), 'ws-check')
    assert '- session 2026-12-29: 139 of 140 websocket rows joined to the tape by id' in ws
    assert '- `ids_match` true: ids matching 100.00%, bar 99.00%; millisecond mode truncate' in ws
    assert "- `volume`: on 100.00% of the websocket rows, equal to the tape's on 99.28% of the joined rows" in ws
    assert '- mismatching shares of the joined rows: price 0.00%, side 0.72%' in ws
    assert 'could not read' not in ws
    assert '- `ws-check` run id: ws-run' in ws


def test_a_ws_check_file_from_before_its_run_id_and_sub_ms_share_says_what_it_lacks():
    older = ws_check_result()
    del older['run_id'], older['sub_ms_share']

    ws = _sub(_data(ws_check=older), 'ws-check')

    assert '- `ws-check` run id: unknown' in ws
    assert '- websocket times with sub-millisecond digits: none' in ws
    assert report.SUB_MS_NOTE not in ws


@pytest.mark.parametrize(
    ('share', 'shown', 'said'),
    [
        (0.0, '0.00%', False),
        (0.00001, 'under 0.01%', True),  # two decimals would say 0.00% right above the note that there are some
        (0.25, '25.00%', True),
    ],
)
def test_websocket_times_with_microseconds_are_reported_and_explained(share, shown, said):
    ws = _sub(_data(ws_check=ws_check_result(sub_ms_share=share)), 'ws-check')

    assert f'- websocket times with sub-millisecond digits: {shown}' in ws.splitlines()
    assert (report.SUB_MS_NOTE in ws.splitlines()) is said
    assert report.SUB_MS_NOTE == (
        'websocket times carry sub-millisecond digits: the truncate/round reading does not describe them'
    )


@pytest.mark.parametrize(('present', 'said'), [(0.0, True), (0.4, False)])  # 1.0 is the test above
def test_a_websocket_without_volume_means_a_live_fix_could_not_read_it(present, said):
    ws = _sub(_data(ws_check=ws_check_result(volume_present_share=present)), 'ws-check')

    assert ("a live fix could not read UW's counter" in ws) is said
    assert f'on {100 * present:.2f}% of the websocket rows' in ws


@pytest.mark.parametrize(
    ('present', 'shown', 'holes'),
    [
        (1 - 1 / 20_000, 'over 99.99%', True),  # two decimals would say 100.00% above the line on holes
        (1 - 1 / 10_000, '99.99%', True),
        (1.0, '100.00%', False),
        (1e-5, 'under 0.01%', True),  # two decimals would say 0.00%, as if the websocket lacked it
        (None, 'none', False),
    ],
)
def test_a_volume_share_under_one_is_never_printed_as_every_row(present, shown, holes):
    ws = _sub(_data(ws_check=ws_check_result(volume_present_share=present)), 'ws-check')

    assert _line(ws, '- `volume`:').startswith(f'- `volume`: on {shown} of the websocket rows, ')
    assert ('The websocket does not send `volume` on every row, so a live counter would have holes.' in ws) is holes


@pytest.mark.parametrize(
    ('share', 'matched', 'shown'),
    [
        (0.98996, False, 'under 99.00%'),  # two decimals would say the bar itself, beside false
        (0.98994, False, '98.99%'),
        (0.99, True, '99.00%'),  # at the bar: a share that passes never prints under it
    ],
)
def test_an_ids_share_prints_on_the_side_of_the_bar_its_verdict_reads(share, matched, shown):
    ws = _sub(_data(ws_check=ws_check_result(ids_match_share=share, ids_match=matched)), 'ws-check')

    start = f'- `ids_match` {str(matched).lower()}: ids matching {shown}, bar 99.00%; millisecond mode '
    assert _line(ws, '- `ids_match`').startswith(start)


@pytest.mark.parametrize(
    ('mode', 'truncated', 'rounded', 'shown'),
    [
        # Round is picked only for a strictly larger share, which two decimals can hide.
        ('round', 0.499999, 0.500001, '(truncated 50.00%, rounded over 50.00%)'),
        ('round', 0.25, 0.75, '(truncated 25.00%, rounded 75.00%)'),
        # A tie is truncate, so equal printed shares agree with it.
        ('truncate', 0.500001, 0.499999, '(truncated 50.00%, rounded 50.00%)'),
    ],
)
def test_the_rounded_share_never_prints_level_with_truncated_under_round_mode(mode, truncated, rounded, shown):
    result = ws_check_result(ms_mode=mode, ms_trunc_share=truncated, ms_round_share=rounded)

    line = _line(_sub(_data(ws_check=result), 'ws-check'), '- `ids_match`')

    assert line.endswith(f'millisecond mode {mode} {shown}')


@pytest.mark.parametrize(
    ('jaccard', 'shown'),
    [
        (1 - 1 / 30_000, 'under 1.0000'),  # listed as a gap: four decimals would say there is none
        (1 - 1 / 10_000, '0.9999'),
    ],
)
def test_a_listed_low_fidelity_gap_never_prints_as_a_full_match(jaccard, shown):
    day = {'date': REPORT_DAYS[0], 'jaccard': jaccard, 'live': 30_000, 'replay': 29_999, 'both': 29_999}

    gaps = '\n'.join(report._low_fidelity(fidelity_result(passed=False, per_day=[day])))

    assert _rows(gaps, REPORT_DAYS[0]) == [[REPORT_DAYS[0], shown, '30000', '29999', '29999']]


def test_report_says_port_parity_not_run_when_absent():
    assert 'port-parity: not run' in _data(port_parity=None)


def test_the_port_parity_result_is_shown(text):
    assert 'port-parity: passed, 3 of 3 days match' in text


@pytest.mark.parametrize(
    ('over', 'said'),
    [
        ({}, 'Run parity-run: port-parity checked the same replay code as the days.'),
        (
            {'code_hash': 'code-b'},
            'Run parity-run: port-parity checked other replay code than the days: rerun port-parity.',
        ),
        ({'code_hash': None}, 'Run parity-run: the replay code port-parity checked is unknown.'),
        ({'run_id': None}, 'Run unknown: the replay code port-parity checked is unknown.'),
    ],
    ids=['same code', 'other code', 'no code hash', 'no run id'],
)
def test_port_parity_says_whether_it_checked_the_days_code(over, said):
    # None stands for a key an older file does not have.
    parity = {key: value for key, value in {**port_parity_result(), **over}.items() if value is not None}

    section = _sub(_data(port_parity=parity), 'port-parity')

    assert said in section.splitlines()
    assert 'port-parity: passed, 3 of 3 days match' in section  # a label, never a refusal


def test_a_failed_port_parity_names_the_days():
    parity = port_parity_result()
    parity['ok'] = False
    parity['days']['2026-10-26'] = {
        'port_fires': 1, 'reference_fires': 2, 'mismatched_minutes': [{}], 'sample_misses': [{}, {}], 'ok': False,
    }  # fmt: skip
    parity['days']['2026-10-27'] = {'error': 'ValueError', 'ok': False}

    section = _sub(_data(port_parity=parity), 'port-parity')

    assert 'port-parity: FAILED, 1 of 3 days match' in section
    assert '- 2026-10-26: port 1 fires, reference 2; 1 run minutes differ, 2 sampled fires missed' in section
    assert '- 2026-10-27: could not be read (ValueError)' in section
    assert '2026-10-28' not in section


def test_a_port_parity_file_that_cannot_be_read_is_not_called_not_run():
    section = _sub(_data(port_parity={}), 'port-parity')

    assert 'port-parity: port_parity.json could not be read' in section
    assert 'not run' not in section


# ── unpriced fires ──────────────────────────────────────────────────────────


def test_unpriced_shares_more_than_two_points_apart_are_flagged():
    fires = report_fires()
    _edit(fires, 'uw-volume', 'IWM', REPORT_DAYS[0], known_at_status='no_ask', known_at_ret_pct=math.nan)

    unpriced = '\n'.join(report._unpriced_lines(fires))

    assert unpriced.startswith('### Unpriced first fires (known-at entry)\n')
    assert _rows(unpriced, 'uw-volume') == [['uw-volume', '5', '20.0%']]
    assert _rows(unpriced, 'window7') == [['window7', '6', '0.0%']]
    assert '- FLAG: window7 (0.0%) and uw-volume (20.0%) differ by 20.00 points, more than 2.' in unpriced
    # uw-volume against each of the three others, and no pair without it.
    assert unpriced.count('FLAG:') == 3
    assert 'No two versions' not in unpriced


@pytest.mark.parametrize(('share', 'flagged'), [(0.02, False), (0.0201, True)])
def test_the_unpriced_flag_is_strictly_over_two_points(monkeypatch, share, flagged):
    shares = {'window7': 0.05, 'uw-volume': 0.05 + share, 'day-sum': 0.05, 'streaming': 0.05}
    monkeypatch.setattr(report, 'unpriced_share', lambda first, rule: shares[first['version'].iloc[0]])

    # The block of section 3 that holds the flags, built alone: a whole report would cost its comparisons too.
    lines = report._unpriced_lines(report_fires())

    assert any(line.startswith('- FLAG:') for line in lines) is flagged


@pytest.mark.parametrize(
    ('share', 'gap'),
    [
        (0.1204, '2.04'),  # both shares print one decimal, 10.0% and 12.0%: exactly the limit apart
        (0.1201, '2.01'),
        (0.12001, 'over 2.00'),  # the gap itself would say 2.00, which is not more than 2
    ],
)
def test_an_unpriced_flag_gives_a_gap_that_reads_over_the_limit(monkeypatch, share, gap):
    shares = {'window7': 0.100, 'uw-volume': share, 'day-sum': 0.100, 'streaming': 0.100}
    monkeypatch.setattr(report, 'unpriced_share', lambda first, rule: shares[first['version'].iloc[0]])

    lines = report._unpriced_lines(report_fires())

    assert f'- FLAG: window7 (10.0%) and uw-volume (12.0%) differ by {gap} points, more than 2.' in lines


@pytest.mark.parametrize(
    ('low', 'high', 'shown', 'said'),
    [
        # 15 and 23 of 400 unpriced: exactly 2 points, so no flag, but one decimal prints them 2.1 apart.
        (1.0 - 385 / 400, 1.0 - 377 / 400, ('3.7%', '5.8%'), ': the widest gap is 2.00.'),
        (0.037, 0.057, ('3.7%', '5.7%'), '.'),
        (0.024, 0.044, ('2.4%', '4.4%'), '.'),  # 2 apart as printed, though 4.4 - 2.4 comes to 2.0000000000000004
    ],
)
def test_no_unpriced_flag_says_the_gap_when_the_table_reads_past_the_limit(monkeypatch, low, high, shown, said):
    shares = {'window7': low, 'uw-volume': high, 'day-sum': low, 'streaming': low}
    monkeypatch.setattr(report, 'unpriced_share', lambda first, rule: shares[first['version'].iloc[0]])

    block = '\n'.join(report._unpriced_lines(report_fires()))

    assert (_rows(block, 'window7')[0][2], _rows(block, 'uw-volume')[0][2]) == shown
    assert f'No two versions differ by more than 2 points{said}' in block.splitlines()


@pytest.mark.parametrize(
    ('unpriced', 'cells', 'flags', 'rest'),
    [
        # Unpriced first fires of 400, in the versions' order. day-sum is flagged against the other three; window7
        # and uw-volume are exactly 2 points apart, and one decimal prints them 2.1 apart.
        (
            (15, 23, 40, 15),
            ('3.7%', '5.8%'),
            3,
            ['No other pair differs by more than 2 points: the widest of them is 2.00.'],
        ),
        ((15, 22, 40, 15), ('3.7%', '5.5%'), 3, []),
        ((0, 40, 80, 120), ('0.0%', '10.0%'), 6, []),  # every pair is flagged, so there is no other
    ],
)
def test_beside_a_flag_an_unflagged_pair_that_reads_past_the_limit_is_explained(
    monkeypatch, unpriced, cells, flags, rest
):
    shares = {version: 1.0 - (400 - n) / 400 for version, n in zip(ALL_VERSIONS, unpriced, strict=True)}
    monkeypatch.setattr(report, 'unpriced_share', lambda first, rule: shares[first['version'].iloc[0]])

    block = '\n'.join(report._unpriced_lines(report_fires()))

    assert (_rows(block, 'window7')[0][2], _rows(block, 'uw-volume')[0][2]) == cells
    notes = [line for line in block.splitlines() if line.startswith(('- FLAG:', 'No '))]
    assert all(line.startswith('- FLAG:') for line in notes[:flags])
    assert notes[flags:] == rest  # after the flags, and nothing but this


def test_no_flag_when_every_first_fire_is_priced(text):
    assert 'No two versions differ by more than 2 points.' in _section(text, 3)
    assert 'Not compared' not in _section(text, 3)


@pytest.mark.parametrize(
    ('kept', 'empty', 'said'),
    [
        (ALL_VERSIONS[:3], 'streaming', 'No two of the other versions differ by more than 2 points.'),
        ((), 'window7, uw-volume, day-sum, streaming', None),
    ],
    ids=['one version', 'every version'],
)
def test_a_version_with_no_first_fire_is_said_not_to_be_compared(kept, empty, said):
    fires = report_fires()

    unpriced = '\n'.join(report._unpriced_lines(fires[fires['version'].isin(kept)]))

    assert f'Not compared, having no first fire: {empty}.' in unpriced
    assert 'No two versions differ' not in unpriced
    if said is None:
        assert 'No two' not in unpriced
    else:
        assert said in unpriced


# ── per version, streaming, the index group ─────────────────────────────────


def test_the_per_version_table_is_the_summary_rows_of_the_main_group(text):
    section = _section(text, 6)
    [day_sum] = [row for row in _rows(section, 'day-sum') if row[1] == 'known_at']
    assert day_sum == ['day-sum', 'known_at', '8', '9', '8', '0.0%', '+15.00', '+25.00', '25.0%', '0.0%', '12.5%']
    assert [row[1] for row in _rows(section, 'streaming')][:3] == ['known_at', 'cron', 'detector']


def test_fires_per_session_by_ticker_mode_and_hour(text):
    section = _section(text, 6)
    by_ticker = _sub(section, 'By ticker')
    header = ['ticker', 'window7', 'uw-volume', 'day-sum', 'streaming']
    assert _rows(by_ticker, 'ticker') == [header]
    # Three sessions: day-sum's SPY has 6 first fires and 7 in all, the second of S's counted once.
    assert _rows(by_ticker, 'SPY') == [['SPY', '2.00 / 2.00', '1.33 / 1.67', '2.00 / 2.33', '2.00 / 2.33']]
    assert _rows(by_ticker, 'QQQ') == [['QQQ', '0.00 / 0.00', '0.00 / 0.00', '0.67 / 0.67', '0.67 / 0.67']]
    assert _rows(by_ticker, 'all') == [['all', '2.00 / 2.00', '1.67 / 2.00', '2.67 / 3.00', '2.67 / 3.00']]
    assert _rows(_sub(section, 'By mode'), 'A_intraday_0DTE')
    by_hour = _sub(section, 'By CT hour')
    hours = [line.split('|')[1].strip() for line in by_hour.splitlines() if line.startswith('|')]
    assert hours[2:] == ['9', '10', '11', '12', 'all']  # after the header and its rule


def test_the_known_at_delays_are_of_priced_fires_beside_the_late_count():
    fires = report_fires()
    _edit(
        fires, 'streaming', 'QQQ', REPORT_DAYS[0],
        known_at_status='no_timely_entry', known_at_ret_pct=math.nan, known_at_delay_ms=pd.NA,
    )  # fmt: skip

    delays = '\n'.join(report._delay_lines(fires))

    assert _rows(delays, 'version') == [['version', 'priced fires', 'median', 'p90', 'max', 'no_timely_entry']]
    # Streaming waits from the trigger: three 5 s delays and four 55 s ones are left.
    assert _rows(delays, 'streaming') == [['streaming', '7', '55.0', '55.0', '55.0', '1']]
    assert _rows(delays, 'window7') == [['window7', '6', '39.0', '39.0', '39.0', '0']]


def test_uw_volume_against_day_sum(text):
    overlap = _sub(_section(text, 6), 'uw-volume against day-sum')

    assert 'under both: 4; under uw-volume alone: 1; under day-sum alone: 4; Jaccard 0.4444' in overlap


def test_streaming_entries_set_the_three_entries_side_by_side(text):
    section = _section(text, 7)
    assert _rows(section, 'known_at') == [['known_at', '8', '0.0%', '+27.97', '+35.00', '25.0%', '50.0%']]
    assert _rows(section, 'cron') == [['cron', '8', '0.0%', '+15.00', '+25.00', '25.0%', '12.5%']]
    assert _rows(section, 'detector')[0][3] == '+27.97'
    assert '- known_at minus cron: mean +12.97, median +0.00 (n 8)' in section
    assert '- known_at minus detector: mean +0.00, median +0.00 (n 8)' in section


def test_report_says_when_an_index_root_is_empty(text):
    section = _section(text, 8)
    assert '- NDXP: no fires' in section
    assert '- SPXW, first / all fires: window7 1 / 1, uw-volume 1 / 1, day-sum 1 / 1, streaming 1 / 1' in section
    assert "the tape's own UW `underlying_price`" in section
    assert 'Schwab' in section
    assert _rows(section, 'window7')[0][:5] == ['window7', 'known_at', '1', '1', '1']


def test_report_survives_a_version_with_no_fires():
    fires = report_fires()
    fires = fires[fires['version'] != 'streaming']

    text = _build(fires)

    line = _line(_section(text, 3), '- **streaming**')
    assert 'inconclusive, n_days 0.' in line
    assert 'Difference none (none to none)' in line
    assert '- added first fires: 0 (0 priced)' in _sub(_section(text, 4), 'streaming')
    assert '- kept contract-days: 0' in _sub(_section(text, 5), 'streaming')
    assert '- known_at minus cron: mean none, median none (n 0)' in _section(text, 7)


def test_report_survives_a_day_with_no_fire_at_all():
    text = _build(report_fires().iloc[0:0])

    assert 'inconclusive, n_days 0.' in _line(_section(text, 3), '- **day-sum**')
    assert '- NDXP: no fires' in _section(text, 8)


# ── summary.csv and the metrics ─────────────────────────────────────────────


def test_summary_rows_per_group_version_and_entry():
    summary = _unchanged_figures()[1]

    assert list(summary.columns) == list(report.SUMMARY_COLUMNS)
    assert list(summary.columns) == [
        'group', 'version', 'rule', 'first_fires', 'all_fires', 'priced', 'unpriced_share', 'mean_ret',
        'median_ret', 'stopped_share', 'stopped_on_entry_share', 'share_ge_50', 'peak_mean',
    ]  # fmt: skip
    assert [(r.group, r.version, r.rule) for r in summary.itertuples()] == [
        (group, version, rule)
        for group in ('main', 'index')
        for version, rules in (
            ('window7', ('known_at', 'detector')),
            ('uw-volume', ('known_at', 'detector')),
            ('day-sum', ('known_at', 'detector')),
            ('streaming', ('known_at', 'cron', 'detector')),
        )
        for rule in rules
    ]
    window7 = summary.iloc[0]
    assert (window7['first_fires'], window7['all_fires'], window7['priced']) == (6, 6, 6)
    assert window7['mean_ret'] == pytest.approx(115 / 6)
    assert window7['median_ret'] == pytest.approx(27.5)
    assert window7['stopped_share'] == pytest.approx(1 / 6)
    assert window7['stopped_on_entry_share'] == 0.0
    assert window7['share_ge_50'] == 0.0
    assert window7['unpriced_share'] == 0.0
    # W peaks at +60 on three days, S at +25; a stopped D never rose above its entry, the other at +10.
    assert window7['peak_mean'] == pytest.approx((60 * 3 + 25 + 0 + 10) / 6)


def test_the_return_figures_leave_the_unpriced_fires_out():
    # window7's stopped put of the first day has no ask; streaming's first fire of W has no cron entry.
    fires = report_fires()
    _edit(
        fires, 'window7', 'SPY261201P', REPORT_DAYS[0],
        known_at_status='no_ask', known_at_ret_pct=math.nan, known_at_stopped=pd.NA,
        known_at_stopped_on_entry=pd.NA, known_at_peak_pct=math.nan,
    )  # fmt: skip
    _edit(fires, 'streaming', 'SPY261201C', REPORT_DAYS[0], cron_status='no_timely_entry', cron_ret_pct=math.nan)

    summary = report.summary_frame(fires)
    window7 = summary.iloc[0]

    assert (window7['first_fires'], window7['priced']) == (6, 5)
    assert window7['unpriced_share'] == pytest.approx(1 / 6)
    assert window7['mean_ret'] == pytest.approx(30.0)
    assert window7['stopped_share'] == 0.0
    assert window7['peak_mean'] == pytest.approx(43.0)
    # day-sum keeps six contract-days, one of them unpriced under window7.
    kept = '\n'.join(report._kept_section(report._splits(fires)))
    assert '- return difference on the kept fires priced under both (5):' in _sub(kept, 'day-sum')
    streaming = '\n'.join(report._streaming_section(_inputs(fires), summary))
    assert re.search(r'- known_at minus cron: .*\(n 7\)', streaming)
    assert re.search(r'- known_at minus detector: .*\(n 8\)', streaming)


def test_summary_figures_of_a_version_with_no_fire_are_blank_not_zero():
    summary = report.summary_frame(report_fires().iloc[0:0])

    assert (summary['first_fires'] == 0).all()
    assert (summary['priced'] == 0).all()
    for column in ('unpriced_share', 'mean_ret', 'median_ret', 'stopped_share', 'share_ge_50', 'peak_mean'):
        assert summary[column].isna().all(), column


def test_the_metrics_are_the_fidelity_and_each_tests_figures():
    tests = _unchanged_figures()[0]

    metrics = report.report_metrics(fidelity_result(), tests)

    assert set(metrics) == {
        'fidelity_jaccard',
        'fidelity_passed',
        *(
            f'{version}.{name}'
            for version in ('uw-volume', 'day-sum', 'streaming')
            for name in ('feed_diff', 'feed_lo', 'feed_hi', 'feed_reading', 'feed_days', 'added_diff', 'added_days')
        ),
    }
    assert (metrics['fidelity_jaccard'], metrics['fidelity_passed']) == (0.9712, True)
    feed, added = tests['day-sum', 'feed'], tests['day-sum', 'added']
    assert (metrics['day-sum.feed_diff'], metrics['day-sum.feed_lo'], metrics['day-sum.feed_hi']) == (
        feed.diff, feed.lo, feed.hi,
    )  # fmt: skip
    assert (metrics['day-sum.feed_reading'], metrics['day-sum.feed_days']) == (feed.reading, 3)
    assert (metrics['day-sum.added_diff'], metrics['day-sum.added_days']) == (added.diff, 2)
