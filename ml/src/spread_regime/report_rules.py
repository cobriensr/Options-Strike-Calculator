"""The fixed rules of the spread-regime report (Phase 4): the samples, the
thresholds, the labels and the columns the report reads.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Samples", "Regime readings", "Hypotheses", "Phase 4"), with the Task 4 brief's
rulings folded in.

  Samples     IS 2026-01-02..06-05 ("where the idea came from") and OOS
              2026-06-08..12-10 (the headline). A day is in a sample only when it
              was simulated; a manifest day in a range with no trades is listed
              as excluded, with its reason.
  Day P&L     per (date, structure, exit_policy) the sum of `pnl_net_mid` over
              the three entries (`pnl_net_nat` for the cost check, `pnl_gross_mid`
              for gross, and `pnl_gross_nat` for the companion's natural gross);
              a skipped entry carries $0. Every hypothesis reads hold_1430 at
              mid, net; H3 pairs h3_managed against hold_1430. The hypothesis
              table's gross mean difference compares the same groups before
              fees and is not tested.
  % of risk   a trade's `pnl_pct_risk_mid` (net over its max risk), averaged
              over the traded entries; a skip is no trade.
  G bucket    positive: g_norm > 0; deep negative: g_norm <= the cut, the 12th
              percentile (numpy `linear`) of the IS days' non-null g_norm, frozen;
              mild negative: in between; missing: g_norm null, counted and kept out
              of the tests that read G (H1a, H1b, H2). H3 reads only whether R or
              I fired, so a missing-G day on which it fires counts in H3.
  V tercile   the 1/3 and 2/3 percentiles (`linear`) of IS `vix1d_open`, frozen:
              low <= c1 < middle <= c2 < high; missing with no VIX1D open.
  Tests       H1a Mann-Whitney, less: put-spread day P&L, deep negative against
              the other non-missing days. H1b Wilcoxon, less: put - call on deep
              days, paired by date. H2 Mann-Whitney, greater: condor, positive
              against mild + deep. H3 Wilcoxon, greater: managed - held put
              spread, paired, on the days H3 fired. Wilcoxon keeps scipy's
              zero_method="wilcox"; a difference within 1e-9 of 0 is a zero, and
              the zeros are counted. BH over the four OOS p at q = 0.10; IS has
              raw p only.
  Effect      the difference in mean day P&L, A - B (paired: the mean of the
              differences), with a 90% percentile interval from 10,000 resamples
              of 5-day circular blocks in date order (seed 20261211), each group
              on its own: ceil(n/5) blocks, each starting on any of the n days
              and wrapping from the last day to the first, joined and cut to n.
              Every day carries the same weight. Under 10 days in a group or a
              paired series: no interval.
  Typical day descriptive figures, not a test, shown where a mean and its rank
              test part ways: paired, the median per-day difference, the days A
              was worse than, better than and tied with B (a tie within 1e-9),
              and the mean difference without the 3 largest days by size (not
              shown when under 3 days are left); unpaired, each group's median
              day. No p-value: a sign test there would sit outside the BH family.
  Sensitivity the smallest mean difference detectable at one-sided alpha 0.05 and
              80% power: `tt_ind_solve_power` x the pooled SD (unpaired),
              `tt_solve_power` x the SD of the differences (paired). Approximate.
  Verdict     Supported: passes BH on OOS, and the OOS and IS mean differences
              both have the claimed sign. Suggestive: both have the claimed sign
              but no BH pass. Not supported: anything else.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from src.spread_regime import manage
from src.spread_regime.pricing import EXIT_CLOCK
from src.spread_regime.simulate import (
    HOLD_1430,
    SETTLEMENT,
)

# The three plots: report_plots.py writes them, the tracked notes name them.
CUMULATIVE_PLOT = "cumulative-day-pnl-by-g-bucket.png"
DISTRIBUTION_PLOT = "day-pnl-distribution-by-g-bucket.png"
SETTLEMENT_PLOT = "hold-1430-vs-settlement.png"
PLOT_FILES = (CUMULATIVE_PLOT, DISTRIBUTION_PLOT, SETTLEMENT_PLOT)

# ── Samples ─────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Sample:
    name: str
    start: str
    end: str
    label: str

    def holds(self, dates) -> np.ndarray:
        """Which of `dates` ("YYYY-MM-DD") fall in the sample, bounds included."""
        values = np.asarray(dates, dtype=str)
        return (values >= self.start) & (values <= self.end)


IS_SAMPLE = Sample("IS", "2026-01-02", "2026-06-05", "where the idea came from")
OOS_SAMPLE = Sample("OOS", "2026-06-08", "2026-12-10", "the headline")
SAMPLES = (OOS_SAMPLE, IS_SAMPLE)  # OOS first: it is the headline

# ── Rules (spec "Thresholds and constants" and the Task 4 brief) ────────────

PERCENTILE_METHOD = "linear"  # numpy's default, named so it cannot drift
DEEP_PERCENTILE = 12.0  # of IS g_norm: how GATE_DEEP_NEG was set
TERCILE_PERCENTILES = (100 / 3, 200 / 3)  # of IS vix1d_open
BH_Q = 0.10
SEED = 20261211
RESAMPLES = 10_000
BLOCK_DAYS = 5
MIN_DAYS = 10  # fewer days in a group or paired series: no interval
INTERVAL_PCT = 90.0
TAIL_PCT = (100.0 - INTERVAL_PCT) / 2
ALPHA = 0.05  # one-sided, for the sensitivity line
POWER = 0.80
ZERO_TOLERANCE = 1e-9  # dollars: a paired difference this close to 0 is a zero
# The typical-day descriptives beside a paired test give the mean difference
# without this many largest days (by size).
TOP_DAYS = 3
TRAILING_DAYS = 60  # the robustness check's window of prior simulated days
# The old study's deep-negative cut on its whole-day G (gex_pm1pct_b): the
# `gex_bin` cut in docs/tmp/crash-autopsy/validate_persist.py, 13 of its 106 days.
PORT_DEEP_NEG = -0.15
SETTLE_GAP_POINTS = 1.0  # spec open question 7: within a point of a short strike
ALIGN_MOVE_POINTS = 1.0  # alignment sensitivity: rows moving more than this
MIN_TRACKED_DAYS = 3  # the tracked report shows no values over fewer days
# The day partitions the tracked report prints P&L by: the G buckets (sections
# 1, 3 and 6 and the plots), the VIX1D terciles (section 2) and the trailing
# buckets (section 11). A day in a group of fewer than MIN_TRACKED_DAYS days of
# any of them is held out of every descriptive table, so no total less the
# groups shown gives a day's own P&L.
TRACKED_PARTITIONS = ("bucket", "v_tercile", "trailing_bucket")

# ── Labels ──────────────────────────────────────────────────────────────────

POSITIVE = "positive"
MILD = "mild_negative"
DEEP = "deep_negative"
MISSING = "missing"
LEFT_OUT = "left_out"
G_BUCKETS = (POSITIVE, MILD, DEEP)
BUCKET_LABELS = {
    POSITIVE: "positive",
    MILD: "mild negative",
    DEEP: "deep negative",
    MISSING: "missing",
    LEFT_OUT: "left out",
}
V_LOW = "low"
V_MIDDLE = "middle"
V_HIGH = "high"
V_TERCILES = (V_LOW, V_MIDDLE, V_HIGH)

STRUCTURE_LABELS = {
    "put_spread": "put spread",
    "call_spread": "call spread",
    "condor": "iron condor",
}
POLICY_LABELS = {
    HOLD_1430: f"{EXIT_CLOCK} exit",
    SETTLEMENT: "settlement",
    manage.STOP_2X: f"{manage.STOP_MULTIPLE:g}x stop",
    manage.H3_MANAGED: "H3 managed",
}
PATH_POLICIES = (HOLD_1430, manage.STOP_2X, manage.H3_MANAGED)

SUPPORTED = "Supported"
SUGGESTIVE = "Suggestive"
NOT_SUPPORTED = "Not supported"
TOO_FEW = "too few days"

# ── Columns read ────────────────────────────────────────────────────────────

TRADE_READ_COLUMNS = [
    "date",
    "entry",
    "structure",
    "exit_policy",
    "skipped",
    "skip_reason",
    "spot_entry",
    "put_short",
    "put_long",
    "call_short",
    "call_long",
    "credit_mid",
    "credit_nat",
    "debit_mid",
    "debit_nat",
    "fees",
    "pnl_gross_mid",
    "pnl_gross_nat",
    "pnl_net_mid",
    "pnl_net_nat",
    "pnl_pct_risk_mid",
    "pnl_pct_risk_nat",
    "pnl_net_mid_unaligned",
    "mae_mid",
    "clipped_mid",
    "clipped_nat",
    "clips_below_0_mid",
    "clips_above_10_mid",
    "clips_below_0_nat",
    "clips_above_10_nat",
    "put_stopped",
    "call_stopped",
    "h3_fire_time",
    "h3_fire_reason",
    # The data-quality counts (section 14).
    "exit_stale_legs",
    "entry_unshifted_legs",
    "exit_unshifted_legs",
    "entry_large_shift_legs",
    "exit_large_shift_legs",
    "marked_minutes",
    "unmarked_minutes",
    "mark_unshifted_legs",
    "put_old_delta_drops",
    "call_old_delta_drops",
]
DAY_READ_COLUMNS = [
    "date",
    "early_close",
    "close_ct",
    "s0",
    "g_raw",
    "g_norm",
    "vix1d_open",
    "port_g_whole_day",
    "settle_s",
    "r_fires",
    "i_known_at",
]


def col(structure: str, policy: str, pricing: str = "mid") -> str:
    """A day-frame column: one structure's day P&L under one policy, at "mid" or
    "nat" net, or before fees at mid ("gross") or natural ("gross_nat")."""
    return f"{pricing}:{structure}:{policy}"
