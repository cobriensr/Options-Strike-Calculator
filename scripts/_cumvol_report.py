"""The volume-gate study's report: the pre-declared comparisons, the summary rows and the text of report.md.

Pure: frames and parsed JSON in, figures and markdown out, with no file, network or clock. The entry
script (lottery_cumvol_gate_study.py) refuses, records the run and writes the files.

Spec: docs/superpowers/specs/2026-12-27-lottery-cumvol-gate-study-design.md ("`report`: no new reads").
"""

from __future__ import annotations

import itertools
from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, NamedTuple
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from _cumvol_checks import (
    ENTRY_PRICE_TOLERANCE,
    FIDELITY_BAR,
    FIRE_KEY_TOLERANCE_MS,
    FIRST_FIRE_TOLERANCE_MIN,
    IDS_MATCH_MIN,
    SUB_MS_NOTE,
)
from _cumvol_engine import ALL_VERSIONS, INDEX_ROOTS, MIN_ALERT_ENTRY_PRICE, RULES, STREAMING
from _cumvol_stats import (
    ALPHA,
    BOOTSTRAP_SEED,
    MARGIN_PP,
    N_BOOT,
    POWER,
    UNPRICED_FLAG_PP,
    Comparison,
    cohorts,
    compare,
    first_fires,
    is_priced,
    unpriced_share,
)

BASELINE = 'window7'
COMPARED = ('uw-volume', 'day-sum', 'streaming')
DECISION_RULE = 'known_at'
LAG_SPLIT_S = 120  # added fires are split at 2 minutes after the trigger, or less and more
LISTED_GAPS = 5  # the days a low-fidelity report lists
GROUPS = ('main', 'index')
SUMMARY_COLUMNS = (
    'group', 'version', 'rule', 'first_fires', 'all_fires', 'priced', 'unpriced_share', 'mean_ret', 'median_ret',
    'stopped_share', 'stopped_on_entry_share', 'share_ge_50', 'peak_mean',
)  # fmt: skip

_CT = ZoneInfo('America/Chicago')
_INTERVAL = f'{100 * (1 - ALPHA):.2f}%'
_META_COUNTERS = ('rows_kept', 'dup_id_rows', 'bad_size_rows', 'off_date_rows', 'null_volume')
# The per-version table of report.md: the summary rows without the peak, which only section 9 shows.
_VERSION_HEADER = (
    'version', 'entry', 'first fires', 'all fires', 'priced', 'unpriced', 'mean', 'median', 'stopped',
    'stopped on entry', '+50% or more',
)  # fmt: skip


class Planned(NamedTuple):
    """One pre-declared test: a version's first fires against window7's, all of them (`feed`) or only those on
    contract-days window7 has no first fire on (`added`), with the seed key of its bootstrap."""

    name: str
    version: str
    cohort: str
    seed_key: int


PLANNED = tuple(
    Planned(f'test={version}-vs-{BASELINE}-{cohort}', version, cohort, key)
    for key, (version, cohort) in enumerate(itertools.product(COMPARED, ('feed', 'added')))
)

Tests = Mapping[tuple[str, str], Comparison]  # by (version, cohort)
# Each compared version's first fires split against window7's: (kept, added, dropped), as `cohorts` returns them.
Splits = Mapping[str, tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]]


@dataclass(frozen=True)
class ReportInputs:
    """What a report is built from. `port_parity` is None when port_parity.json is absent and {} when it cannot be
    read; `fidelity_written` is the verdict file's own write time, since the file records no run time."""

    window: tuple[str, str]
    run_id: str
    fires: pd.DataFrame
    metas: Sequence[Mapping[str, Any]]
    not_replayed: Sequence[str]
    no_tape: Sequence[str]
    fidelity: Mapping[str, Any]
    fidelity_written: str
    ws_check: Mapping[str, Any]
    port_parity: Mapping[str, Any] | None


# ── The figures ─────────────────────────────────────────────────────────────


def run_tests(fires: pd.DataFrame) -> dict[tuple[str, str], Comparison]:
    """Every test of PLANNED on `fires`: main-group first fires at the known-at entry, each under its own seed."""
    baseline = first_fires(fires, BASELINE)
    results = {}
    for planned in PLANNED:
        x = first_fires(fires, planned.version)
        if planned.cohort == 'added':
            x = cohorts(x, baseline)[1]
        results[planned.version, planned.cohort] = compare(x, baseline, DECISION_RULE, planned.seed_key)
    return results


def _true_share(flags: pd.Series) -> float:
    """The share of True in a nullable boolean column (NaN for no rows)."""
    return float(flags.fillna(False).astype(bool).mean())


def _summary_row(fires: pd.DataFrame, group: str, version: str, rule: str) -> dict[str, Any]:
    first = first_fires(fires, version, group)
    priced = first[is_priced(first, rule)]
    returns = priced[f'{rule}_ret_pct'].astype('float64')
    return {
        'group': group,
        'version': version,
        'rule': rule,
        'first_fires': len(first),
        'all_fires': int(((fires['version'] == version) & (fires['group'] == group)).sum()),
        'priced': len(priced),
        'unpriced_share': unpriced_share(first, rule),
        'mean_ret': returns.mean(),
        'median_ret': returns.median(),
        'stopped_share': _true_share(priced[f'{rule}_stopped']),
        'stopped_on_entry_share': _true_share(priced[f'{rule}_stopped_on_entry']),
        'share_ge_50': (returns >= 50).mean(),
        'peak_mean': priced[f'{rule}_peak_pct'].astype('float64').mean(),
    }


def summary_frame(fires: pd.DataFrame) -> pd.DataFrame:
    """One row per group, version and entry rule: counts, and the returns of the priced first fires."""
    rows = [
        _summary_row(fires, group, version, rule)
        for group in GROUPS
        for version in ALL_VERSIONS
        for rule in RULES[version]
    ]
    return pd.DataFrame(rows, columns=list(SUMMARY_COLUMNS))


def report_metrics(fidelity: Mapping[str, Any], tests: Tests) -> dict[str, Any]:
    """The headline figures the ledger records."""
    metrics = {'fidelity_jaccard': fidelity.get('contract_day_jaccard'), 'fidelity_passed': fidelity.get('passed')}
    for version in COMPARED:
        feed, added = tests[version, 'feed'], tests[version, 'added']
        metrics |= {
            f'{version}.feed_diff': feed.diff,
            f'{version}.feed_lo': feed.lo,
            f'{version}.feed_hi': feed.hi,
            f'{version}.feed_reading': feed.reading,
            f'{version}.feed_days': feed.n_days,
            f'{version}.added_diff': added.diff,
            f'{version}.added_days': added.n_days,
        }
    return metrics


# ── Formatting ──────────────────────────────────────────────────────────────


def _number(value: Any, spec: str = '.2f') -> str:
    return 'none' if value is None or pd.isna(value) else format(value, spec)


def _points(value: Any) -> str:
    return _number(value, '+.2f')


def _share(value: Any, digits: int = 1) -> str:
    return 'none' if value is None or pd.isna(value) else f'{100 * value:.{digits}f}%'


def past_limit(shown: str, limit: str, side: str) -> str:
    """A figure whose raw value was judged strictly `side` ('over' or 'under') a threshold, as it is to be printed:
    `shown`, with `side` before it when it prints as `limit`, the threshold itself."""
    return f'{side} {shown}' if shown == limit else shown


def shown_jaccard(value: Any) -> str:
    """The contract-day Jaccard as the report and the console print it beside the verdict."""
    shown = _number(value, '.4f')
    if value is not None and value < FIDELITY_BAR:
        return past_limit(shown, f'{FIDELITY_BAR:.4f}', 'under')
    return shown


def _listed(values: Sequence[str]) -> str:
    return ', '.join(values) if values else 'none'


def _table(header: Sequence[str], rows: Iterable[Sequence[str]]) -> list[str]:
    head = ['| ' + ' | '.join(header) + ' |', '|' + ' --- |' * len(header)]
    return [*head, *('| ' + ' | '.join(row) + ' |' for row in rows), '']


def _ct_hours(trigger_ms: pd.Series) -> np.ndarray:
    return pd.to_datetime(trigger_ms, unit='ms', utc=True).dt.tz_convert(_CT).dt.hour.to_numpy()


def _version_table(summary: pd.DataFrame, group: str) -> list[str]:
    rows = [
        [
            row.version,
            row.rule,
            str(row.first_fires),
            str(row.all_fires),
            str(row.priced),
            _share(row.unpriced_share),
            _points(row.mean_ret),
            _points(row.median_ret),
            _share(row.stopped_share),
            _share(row.stopped_on_entry_share),
            _share(row.share_ge_50),
        ]
        for row in summary[summary['group'] == group].itertuples()
    ]
    return _table(_VERSION_HEADER, rows)


# ── 1. Fidelity ─────────────────────────────────────────────────────────────


def _fidelity_section(inputs: ReportInputs) -> list[str]:
    figures = inputs.fidelity
    lags = figures.get('inserted_minus_scan_end_s') or {}
    verdict = 'passed' if figures.get('passed') is True else 'UNDER THE BAR'
    window = figures['window']
    return [
        '## 1. Fidelity',
        '',
        "The replay's `window7` against the fires live stored, over the main group.",
        '',
        f'Contract-day Jaccard {shown_jaccard(figures.get("contract_day_jaccard"))}, bar {FIDELITY_BAR}: '
        f'**{verdict}**.',
        '',
        f'- fire-key Jaccard (trigger times within {FIRE_KEY_TOLERANCE_MS} ms): '
        f'{_number(figures.get("fire_key_jaccard"), ".4f")}',
        "- live insert time minus the replay's scan end, seconds: "
        + ', '.join(f'{name} {_number(lags.get(name), ".1f")}' for name in ('p10', 'median', 'p90')),
        f"- first fire within {FIRST_FIRE_TOLERANCE_MIN} minute of live's: "
        f'{_share(figures.get("first_fire_within_1min_share"))}',
        f"- entry price within {ENTRY_PRICE_TOLERANCE} of live's: {_share(figures.get('entry_price_match_rate'))}",
        f'- window {window[0]} to {window[1]}: {len(figures.get("days") or [])} days compared; bad days left out: '
        f'{_listed(figures.get("bad_days") or [])}',
        f'- verdict file written {inputs.fidelity_written}',
        f'- `fidelity` run id: {figures.get("run_id") or "none"}',
        f'- `replay` run ids behind the verdict: {_listed(figures.get("replay_run_ids") or [])}',
        '- `replay` run ids of the days in this report: '
        + _listed(sorted({meta['run_id'] for meta in inputs.metas if meta.get('run_id')})),
        '',
    ]


def _low_fidelity(fidelity: Mapping[str, Any]) -> list[str]:
    gaps = sorted(
        (day for day in fidelity.get('per_day') or [] if day['jaccard'] < 1),
        key=lambda day: (day['jaccard'], day['date']),
    )
    rows = [
        [
            day['date'],
            past_limit(f'{day["jaccard"]:.4f}', f'{1:.4f}', 'under'),
            str(day['live']),
            str(day['replay']),
            str(day['both']),
        ]
        for day in gaps[:LISTED_GAPS]
    ]
    return [
        '## Low fidelity',
        '',
        'The replay does not reproduce the fires live stored closely enough. Every section below carries that '
        'doubt. The largest per-day gaps:',
        '',
        *_table(('date', 'Jaccard', 'live', 'replay', 'both'), rows),
    ]


# ── 2. Data ─────────────────────────────────────────────────────────────────


def _ws_lines(ws: Mapping[str, Any]) -> list[str]:
    present = ws.get('volume_present_share')
    ids_match = 'true' if ws.get('ids_match') else 'false'
    mismatch = ws.get('mismatch') or {}
    sub_ms = ws.get('sub_ms_share')
    sub_ms_shown = _share(sub_ms, 2)
    if (sub_ms or 0) > 0 and sub_ms_shown == _share(0, 2):
        sub_ms_shown = 'under 0.01%'  # some times do carry the digits, and the note below says so
    present_shown = _share(present, 2)
    if present_shown == _share(1, 2) and present < 1:
        present_shown = 'over 99.99%'  # some rows lack it, and the note below says so
    elif present_shown == _share(0, 2) and present > 0:
        present_shown = 'under 0.01%'  # some rows carry it, and the note below says so
    ids_shown, ids_bar = _share(ws.get('ids_match_share'), 2), _share(IDS_MATCH_MIN, 2)
    if not ws.get('ids_match'):
        ids_shown = past_limit(ids_shown, ids_bar, 'under')
    truncated, rounded = _share(ws.get('ms_trunc_share'), 2), _share(ws.get('ms_round_share'), 2)
    if ws.get('ms_mode') == 'round':  # picked only for a strictly larger share
        rounded = past_limit(rounded, truncated, 'over')
    lines = [
        '### ws-check',
        '',
        f'- session {ws.get("session")}: {ws.get("n_joined")} of {ws.get("n_ws_rows")} websocket rows joined to '
        f'the tape by {ws.get("join")}',
        f'- `ids_match` {ids_match}: ids matching {ids_shown}, bar {ids_bar}; millisecond mode '
        f'{ws.get("ms_mode")} (truncated {truncated}, rounded {rounded})',
        f'- `volume`: on {present_shown} of the websocket rows, equal to the tape\'s on '
        f'{_share(ws.get("volume_equal_share"), 2)} of the joined rows',
        '- mismatching shares of the joined rows: '
        + _listed([f'{field} {_share(share, 2)}' for field, share in mismatch.items()]),
        f'- websocket times with sub-millisecond digits: {sub_ms_shown}',
        f'- `ws-check` run id: {ws.get("run_id") or "unknown"}',
    ]
    if (sub_ms or 0) > 0:
        lines += ['', SUB_MS_NOTE]
    if present == 0:
        lines += ['', "The websocket lacks `volume`: a live fix could not read UW's counter."]
    elif present is not None and present < 1:
        lines += ['', 'The websocket does not send `volume` on every row, so a live counter would have holes.']
    return [*lines, '']


def _parity_code_line(parity: Mapping[str, Any], days_code_hash: str | None) -> str:
    """Which port-parity run the verdict is from, and whether that run had the replay code the days were
    replayed by. A label, never a refusal: port-parity checks the port, not this run's numbers."""
    run_id, checked = parity.get('run_id'), parity.get('code_hash')
    if not run_id or not checked:
        said = 'the replay code port-parity checked is unknown'
    elif checked == days_code_hash:
        said = 'port-parity checked the same replay code as the days'
    else:
        said = 'port-parity checked other replay code than the days: rerun port-parity'
    return f'Run {run_id or "unknown"}: {said}.'


def _port_parity_lines(parity: Mapping[str, Any] | None, days_code_hash: str | None) -> list[str]:
    head = ['### port-parity', '']
    if parity is None:
        return [*head, 'port-parity: not run', '']
    days = parity.get('days')
    if not isinstance(days, Mapping):
        return [*head, 'port-parity: port_parity.json could not be read', '']
    matched = sum(bool(result.get('ok')) for result in days.values())
    verdict = 'passed' if parity.get('ok') else 'FAILED'
    lines = [*head, f'port-parity: {verdict}, {matched} of {len(days)} days match', '']
    lines += [_parity_code_line(parity, days_code_hash), '']
    for day, result in days.items():
        if result.get('ok'):
            continue
        if 'error' in result:
            lines.append(f'- {day}: could not be read ({result["error"]})')
        else:
            lines.append(
                f'- {day}: port {result["port_fires"]} fires, reference {result["reference_fires"]}; '
                f'{len(result["mismatched_minutes"])} run minutes differ, {len(result["sample_misses"])} sampled '
                'fires missed'
            )
    return [*lines, ''] if matched < len(days) else lines


def _rows_per_day(metas: Sequence[Mapping[str, Any]]) -> list[str]:
    rows = [[meta['date'], *(str(meta.get(key, 'n/a')) for key in _META_COUNTERS)] for meta in metas]
    totals = [
        str(sum(meta[key] for meta in metas)) if all(key in meta for meta in metas) else 'n/a'
        for key in _META_COUNTERS
    ]
    header = ('day', 'rows kept', 'duplicate ids', 'bad sizes', 'off-date rows', 'null volumes (kept, filled forward)')
    return ['### Rows per day', '', *_table(header, [*rows, ['total', *totals]])]


def _limit_lines(meta: Mapping[str, Any]) -> list[str]:
    if meta.get('ids_match'):
        order = (
            f'the time {_rounding(meta)} to the millisecond, then the tape `id`, which equals `ws_trade_id`'
        )
    else:
        order = (
            f'the time {_rounding(meta)} to the millisecond, then, as the tape `id` does not equal `ws_trade_id`, '
            "the full time and UW's counter"
        )
    return [
        '### Limits of the replay',
        '',
        '- Zero ingest lag: a print counts at its execution time, while live sees it only once it is ingested '
        "(once up to 62 s late at the open). The difference is part of the fidelity gaps.",
        f"- Print order is the best available match, not live's: {order}. Live's insert order cannot be rebuilt.",
        '',
        "**This is not the feed's default view.** The app's feed, unless `showAll` is set, also hides fires below "
        'the `minTier` floor and Q1/Q2-suppressed tickers. The study counts every first fire in the stored '
        f'universe with an entry of {MIN_ALERT_ENTRY_PRICE:.2f} or more, one per contract-day; re-fires are '
        'counted and not priced. A tiered view needs score inputs (flow, macro) that are out of scope.',
        '',
    ]


def _rounding(meta: Mapping[str, Any]) -> str:
    return 'rounded' if meta.get('ms_mode') == 'round' else 'truncated'


def _data_section(inputs: ReportInputs) -> list[str]:
    sessions = [meta['date'] for meta in inputs.metas]
    return [
        '## 2. Data',
        '',
        f'- this `report` run: {inputs.run_id}; days asked for: {inputs.window[0]} to {inputs.window[1]}',
        f'- sessions read ({len(sessions)}): {_listed(sessions)}',
        f'- trading days not replayed ({len(inputs.not_replayed)}): {_listed(inputs.not_replayed)}',
        f'- trading days with no tape ({len(inputs.no_tape)}): {_listed(inputs.no_tape)}',
        '',
        *_ws_lines(inputs.ws_check),
        # The days share one stamp, which holds their code hash, so one meta speaks for all of them.
        *_port_parity_lines(inputs.port_parity, inputs.metas[0].get('code_hash')),
        *_rows_per_day(inputs.metas),
        *_limit_lines(inputs.metas[0]),
    ]


# ── 3. The decision ─────────────────────────────────────────────────────────


def _decision_line(version: str, c: Comparison) -> str:
    # One paired day resamples to itself: a spread of 0, which says nothing about what could be detected.
    detectable = _number(c.mde) if c.n_days >= 2 else 'none'
    lo, hi = _points(c.lo), _points(c.hi)
    # The bound the reading turned on is strictly past its threshold. The pooled bounds have no reading.
    if c.reading == 'better':
        lo = past_limit(lo, _points(0), 'over')
    elif c.reading == 'no worse':
        lo = past_limit(lo, _points(-MARGIN_PP), 'over')
    elif c.reading == 'worse':
        hi = past_limit(hi, _points(-MARGIN_PP), 'under')
    return (
        f'- **{version}**: {c.reading}, n_days {c.n_days}. Difference {_points(c.diff)} ({lo} to {hi}), smallest '
        f'detectable {detectable}. Pooled per trade {_points(c.pooled_diff)} ({_points(c.pooled_lo)} to '
        f'{_points(c.pooled_hi)}).'
    )


def _unpriced_lines(fires: pd.DataFrame) -> list[str]:
    firsts = {version: first_fires(fires, version) for version in ALL_VERSIONS}
    shares = {version: unpriced_share(first, DECISION_RULE) for version, first in firsts.items()}
    rows = [[version, str(len(firsts[version])), _share(shares[version])] for version in ALL_VERSIONS]
    # A version with no first fire has no share, so no pair with it can be said to agree.
    compared = [version for version in ALL_VERSIONS if len(firsts[version])]
    empty = [version for version in ALL_VERSIONS if version not in compared]
    notes = []
    unflagged = {}  # the gap, in points, of each pair the limit lets through
    for a, b in itertools.combinations(compared, 2):
        gap = abs(shares[a] - shares[b]) * 100
        # Rounded before the comparison, so that a gap of exactly the limit is not flagged by float noise.
        if round(gap, 9) > UNPRICED_FLAG_PP:
            shown = past_limit(f'{gap:.2f}', f'{UNPRICED_FLAG_PP:.2f}', 'over')
            notes.append(
                f'- FLAG: {a} ({_share(shares[a])}) and {b} ({_share(shares[b])}) differ by {shown} points, '
                f'more than {UNPRICED_FLAG_PP:g}.'
            )
        else:
            unflagged[a, b] = gap
    # One decimal can print two shares further apart than the limit when their gap is not over it: whichever
    # line says that they are not then gives the widest such gap.
    printed = {version: float(_share(shares[version]).rstrip('%')) for version in compared}
    reads_over = any(round(abs(printed[a] - printed[b]), 9) > UNPRICED_FLAG_PP for a, b in unflagged)
    widest = f'{max(unflagged.values(), default=0):.2f}'
    if notes and reads_over:
        notes.append(
            f'No other pair differs by more than {UNPRICED_FLAG_PP:g} points: the widest of them is {widest}.'
        )
    elif not notes and len(compared) > 1:
        others = 'of the other ' if empty else ''
        given = f': the widest gap is {widest}' if reads_over else ''
        notes = [f'No two {others}versions differ by more than {UNPRICED_FLAG_PP:g} points{given}.']
    return [
        '### Unpriced first fires (known-at entry)',
        '',
        *_table(('version', 'first fires', 'unpriced'), rows),
        *notes,
        '',
        *([f'Not compared, having no first fire: {_listed(empty)}.', ''] if empty else []),
    ]


def _decision_section(inputs: ReportInputs, tests: Tests) -> list[str]:
    # The three counts section 2 prints: together they are the window's trading days.
    read, lost, gone = len(inputs.metas), len(inputs.not_replayed), len(inputs.no_tape)
    return [
        '## 3. The decision',
        '',
        f'Each version minus `{BASELINE}`, in percentage points of known-at return on first fires, over {read} '
        f'sessions read of {read + lost + gone} trading days in the window ({lost} not replayed, {gone} no tape). '
        'A day counts only when both versions have a priced first fire on it (a paired day), and each such day '
        "weighs the same: the difference is the mean, over the paired days, of the version's mean known-at return "
        f"of that day's priced first fires minus `{BASELINE}`'s. n_days is the number of paired days. The pooled "
        "figure is over the same days' fires with each fire weighing the same, so a busy day counts for more.",
        '',
        f'Intervals are {_INTERVAL} (Bonferroni over three versions), from {N_BOOT:,} resamples of '
        f'the days, seed {BOOTSTRAP_SEED}. With a margin of {MARGIN_PP:g} point: **better** if the interval is above '
        f'0; **no worse** if its lower bound is above -{MARGIN_PP:g}; **worse** if its upper bound is below '
        f'-{MARGIN_PP:g}; else **inconclusive**. The smallest detectable difference is the one found at '
        f'{100 * POWER:.0f}% power. The owner decides.',
        '',
        *(_decision_line(version, tests[version, 'feed']) for version in COMPARED),
        '',
        *_unpriced_lines(inputs.fires),
    ]


# ── 4. Added fires ──────────────────────────────────────────────────────────


def _added_lines(version: str, added: pd.DataFrame, c: Comparison) -> list[str]:
    lag = added['lag_s']
    recheck = added['recheck']
    passed = int(recheck.eq(True).fillna(False).sum())
    failed = int(recheck.eq(False).fillna(False).sum())
    share = failed / len(added) if len(added) else None
    return [
        f'### {version}',
        '',
        f'- added first fires: {len(added)} ({int(is_priced(added, DECISION_RULE).sum())} priced)',
        f'- difference {_points(c.diff)} points, {_INTERVAL} interval {_points(c.lo)} to {_points(c.hi)}, '
        f'n_days {c.n_days}',
        f'- by lag: {int((lag <= LAG_SPLIT_S).sum())} at {LAG_SPLIT_S} s or less, '
        f'{int((lag > LAG_SPLIT_S).sum())} over',
        f'- full-window re-check: {passed} pass, {failed} fail, {int(recheck.isna().sum())} unknown; share failing '
        f'{_share(share)} of all added',
        '',
    ]


def _added_section(splits: Splits, tests: Tests) -> list[str]:
    lines = [
        '## 4. Added fires (descriptive)',
        '',
        f"Each version's first fires on contract-days `{BASELINE}` has none on, against `{BASELINE}`'s first "
        'fires, paired by day (the days on which both have a priced fire). No label is attached. Lag is from the '
        'trigger to the run that emitted the fire (for streaming, the first run at or after the trigger).',
        '',
    ]
    for version in COMPARED:
        lines += _added_lines(version, splits[version][1], tests[version, 'added'])
    return lines


# ── 5. Kept and dropped ─────────────────────────────────────────────────────


def _kept_lines(version: str, kept: pd.DataFrame, dropped: pd.DataFrame) -> list[str]:
    shift = (kept['trigger_ms_x'] - kept['trigger_ms_w']) / 60_000
    quartiles = np.quantile(shift, [0.25, 0.5, 0.75]) if len(shift) else [None] * 3
    priced = kept[f'{DECISION_RULE}_status_x'].eq('priced').fillna(False).astype(bool)
    priced &= kept[f'{DECISION_RULE}_status_w'].eq('priced').fillna(False).astype(bool)
    change = (kept[f'{DECISION_RULE}_ret_pct_x'] - kept[f'{DECISION_RULE}_ret_pct_w'])[priced]
    hours = sorted(Counter(_ct_hours(dropped['trigger_ms']).tolist()).items())
    return [
        f'### {version}',
        '',
        f'- kept contract-days: {len(kept)}',
        f'- trigger-time shift, minutes: median {_points(quartiles[1])}, interquartile range '
        f'{_points(quartiles[0])} to {_points(quartiles[2])}',
        f'- return difference on the kept fires priced under both ({len(change)}): mean {_points(change.mean())}, '
        f'median {_points(change.median())}',
        f"- dropped contract-days: {len(dropped)}; by CT hour of {BASELINE}'s trigger: "
        + _listed([f'{hour} h: {count}' for hour, count in hours]),
        '',
    ]


def _kept_section(splits: Splits) -> list[str]:
    lines = [
        '## 5. Kept and dropped',
        '',
        f'Kept: a first fire under both the version and `{BASELINE}`. Dropped: under `{BASELINE}` alone. The '
        f"shift is the version's trigger time minus `{BASELINE}`'s.",
        '',
    ]
    for version in COMPARED:
        kept, _, dropped = splits[version]
        lines += _kept_lines(version, kept, dropped)
    return lines


# ── 6. Per version ──────────────────────────────────────────────────────────


def _per_session_table(title: str, label: str, keys: np.ndarray, main: pd.DataFrame, sessions: int) -> list[str]:
    """First and all fires per session read, by the value of `keys` (one per row of `main`) and by version."""
    first = main['is_first'].eq(True).to_numpy()
    version = main['version'].to_numpy()
    rows = []
    for key in [*sorted(set(keys.tolist())), None]:
        at = np.ones(len(main), dtype=bool) if key is None else keys == key
        cells = [
            f'{(at & first & (version == v)).sum() / sessions:.2f} / {(at & (version == v)).sum() / sessions:.2f}'
            for v in ALL_VERSIONS
        ]
        rows.append(['all' if key is None else str(key), *cells])
    return [f'### {title}', '', *_table((label, *ALL_VERSIONS), rows)]


def _delay_lines(fires: pd.DataFrame) -> list[str]:
    rows = []
    for version in ALL_VERSIONS:
        first = first_fires(fires, version)
        priced = first[is_priced(first, DECISION_RULE)]
        delay = priced[f'{DECISION_RULE}_delay_ms'].astype('float64') / 1000
        late = first[f'{DECISION_RULE}_status'].eq('no_timely_entry').fillna(False).sum()
        figures = [delay.median(), delay.quantile(0.9), delay.max()]
        rows.append([version, str(len(priced)), *(_number(value, '.1f') for value in figures), str(int(late))])
    return [
        '### Known-at entry delay, seconds',
        '',
        'From the known-at time (the scan end, or the trigger for streaming, plus 5 s) to the entry print.',
        '',
        *_table(('version', 'priced fires', 'median', 'p90', 'max', 'no_timely_entry'), rows),
    ]


def _overlap_lines(fires: pd.DataFrame) -> list[str]:
    uw, day_sum = (
        set(zip(first['date'], first['option_chain_id'], strict=True))
        for first in (first_fires(fires, 'uw-volume'), first_fires(fires, 'day-sum'))
    )
    both, union = len(uw & day_sum), len(uw | day_sum)
    return [
        '### uw-volume against day-sum',
        '',
        f'Contract-days with a first fire, under both: {both}; under uw-volume alone: {len(uw - day_sum)}; under '
        f'day-sum alone: {len(day_sum - uw)}; Jaccard {_number(both / union if union else None, ".4f")}.',
        '',
    ]


def _version_section(inputs: ReportInputs, summary: pd.DataFrame) -> list[str]:
    main = inputs.fires[inputs.fires['group'] == 'main']
    sessions = len(inputs.metas)
    note = f'First fires / all fires per session read, the mean over {sessions} sessions.'
    return [
        '## 6. Per version',
        '',
        'Main group. Returns are percent of the entry price, over the priced first fires.',
        '',
        *_version_table(summary, 'main'),
        note,
        '',
        *_per_session_table('By ticker', 'ticker', main['root'].to_numpy(), main, sessions),
        *_per_session_table('By mode', 'mode', main['mode'].to_numpy(), main, sessions),
        *_per_session_table('By CT hour', 'hour of the trigger', _ct_hours(main['trigger_ms']), main, sessions),
        *_delay_lines(inputs.fires),
        *_overlap_lines(inputs.fires),
    ]


# ── 7. Streaming's entries ──────────────────────────────────────────────────


def _streaming_section(inputs: ReportInputs, summary: pd.DataFrame) -> list[str]:
    rows = summary[(summary['group'] == 'main') & (summary['version'] == STREAMING)]
    table = [
        [
            row.rule,
            str(row.priced),
            _share(row.unpriced_share),
            _points(row.mean_ret),
            _points(row.median_ret),
            _share(row.stopped_share),
            _share(row.share_ge_50),
        ]
        for row in rows.itertuples()
    ]
    first = first_fires(inputs.fires, STREAMING)
    paired = []
    for rule in ('cron', 'detector'):
        both = is_priced(first, DECISION_RULE) & is_priced(first, rule)
        change = (first[f'{DECISION_RULE}_ret_pct'] - first[f'{rule}_ret_pct'])[both]
        paired.append(
            f'- {DECISION_RULE} minus {rule}: mean {_points(change.mean())}, median {_points(change.median())} '
            f'(n {len(change)})'
        )
    return [
        "## 7. Streaming's entries",
        '',
        "`known_at` is streaming's own entry, 5 s after the trigger; `cron` is what today's cron would give the same "
        'fire; `detector` is the print after the trigger, at its ask.',
        '',
        *_table(('entry', 'priced', 'unpriced', 'mean', 'median', 'stopped', '+50% or more'), table),
        'On the fires priced both ways, per fire:',
        '',
        *paired,
        '',
    ]


# ── 8. The index group ──────────────────────────────────────────────────────


def _index_section(inputs: ReportInputs, summary: pd.DataFrame) -> list[str]:
    index = inputs.fires[inputs.fires['group'] == 'index']
    counts = []
    for root in sorted(INDEX_ROOTS, reverse=True):
        of_root = index[index['root'] == root]
        if of_root.empty:
            counts.append(f'- {root}: no fires')
            continue
        per_version = ', '.join(
            f'{version} {int((of_root["is_first"].eq(True) & (of_root["version"] == version)).sum())} / '
            f'{int((of_root["version"] == version).sum())}'
            for version in ALL_VERSIONS
        )
        counts.append(f'- {root}, first / all fires: {per_version}')
    return [
        '## 8. Index group (SPXW, NDXP), descriptive',
        '',
        "Their spot is the tape's own UW `underlying_price`. After the index spec's Phase 1, live takes Schwab SPX "
        'and NDX bars, with no fill in a minute that has no bar, so early-morning scans may fire here and not live. '
        'No test is run on this group.',
        '',
        *counts,
        '',
        *_version_table(summary, 'index'),
    ]


# ── 9. The diagnostic ───────────────────────────────────────────────────────


def _peak_section(summary: pd.DataFrame) -> list[str]:
    rows = [
        [row.group, row.version, row.rule, str(row.priced), _points(row.peak_mean)] for row in summary.itertuples()
    ]
    return [
        '## 9. PEAK CEILING (no stop)',
        '',
        "The mean of each priced fire's best return over its whole path, with the stop and the trail ignored. It is "
        'not a return anyone can trade, and not a win rate.',
        '',
        *_table(('group', 'version', 'entry', 'priced', 'mean'), rows),
    ]


# ── The report ──────────────────────────────────────────────────────────────


def _splits(fires: pd.DataFrame) -> Splits:
    """Each compared version's first fires split against window7's, once for the two sections that read it."""
    baseline = first_fires(fires, BASELINE)
    return {version: cohorts(first_fires(fires, version), baseline) for version in COMPARED}


def build_report(inputs: ReportInputs, tests: Tests, summary: pd.DataFrame) -> str:
    """The text of report.md: the nine sections in the spec's order. When the fidelity figure is under its bar,
    every section after the first runs under a "Low fidelity" heading, one level down."""
    lines = [
        f'# Lottery Finder volume-gate study, {inputs.window[0]} to {inputs.window[1]}',
        '',
        *_fidelity_section(inputs),
    ]
    splits = _splits(inputs.fires)
    body = [
        *_data_section(inputs),
        *_decision_section(inputs, tests),
        *_added_section(splits, tests),
        *_kept_section(splits),
        *_version_section(inputs, summary),
        *_streaming_section(inputs, summary),
        *_index_section(inputs, summary),
        *_peak_section(summary),
    ]
    if inputs.fidelity.get('passed') is not True:
        lines += _low_fidelity(inputs.fidelity)
        body = [f'#{line}' if line.startswith('#') else line for line in body]
    return '\n'.join([*lines, *body]).rstrip() + '\n'
