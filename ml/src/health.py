"""
Pipeline Health Monitor — Check data freshness, completeness, and stationarity.

Validates that the ML training data pipeline is healthy by checking
freshness of key tables, feature completeness trends, label coverage,
column null rates, and feature stationarity.

Usage:
    python3 ml/health.py

Requires: pip install psycopg2-binary pandas numpy
"""

import sys
from datetime import datetime, timedelta

from utils import (
    NO_VIEW_LABEL,
    get_connection,
    load_data,
    save_section_findings,
    section,
    subsection,
    takeaway,
    verdict,
)

# ── Constants ──────────────────────────────────────────────────

# The columns the 10:00 CT models read. Where a feature has an end-of-day twin
# (charm_pattern, realized_vol_5d, the dp_* columns), the list holds the morning
# version, so a failed morning build shows here. iv_open is not watched: its
# source stopped on 2026-04-30.
KEY_FEATURE_COLUMNS = [
    "vix",
    "gex_oi_t1",
    "flow_agreement_t1",
    "charm_pattern_10ct",
    "prev_day_range_pts",
    "prev_day_realized_vol_5d",
    "dp_total_premium_10ct",
    "dp_support_resistance_ratio_10ct",
    # Data-health checks of the options-volume feed, not model inputs: the
    # same day's PCR (an end-of-day total) and the previous day's, which is
    # what the morning models read.
    "opt_vol_pcr",
    "prev_day_opt_vol_pcr",
    "max_pain_dist",
]


# ── Helpers ────────────────────────────────────────────────────


def most_recent_business_day() -> datetime:
    """Return the most recent business day (Mon-Fri) as of today."""
    today = datetime.now()
    offset = 0
    # Saturday = 5, Sunday = 6
    if today.weekday() == 5:
        offset = 1
    elif today.weekday() == 6:
        offset = 2
    return (today - timedelta(days=offset)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )


def business_days_between(d1: datetime, d2: datetime) -> int:
    """Count business days between two dates (exclusive of d2)."""
    if d1 > d2:
        d1, d2 = d2, d1
    days = 0
    current = d1 + timedelta(days=1)
    while current <= d2:
        if current.weekday() < 5:
            days += 1
        current += timedelta(days=1)
    return days


# ── Check 1: Data Freshness ────────────────────────────────────


def check_freshness(warnings: list[str], failures: list[str]) -> None:
    section("1. DATA FRESHNESS")

    target = most_recent_business_day()
    print(f"  Most recent business day: {target:%Y-%m-%d}")

    tables = [
        ("training_features", "Training Features", 1),
        ("outcomes", "Outcomes", 1),
        ("day_labels", "Day Labels", 1),
    ]

    conn = get_connection()
    try:
        cur = conn.cursor()
        for table, label, max_gap in tables:
            subsection(label)
            try:
                cur.execute(f"SELECT date FROM {table} ORDER BY date DESC LIMIT 1")
                row = cur.fetchone()
            except Exception as e:
                msg = f"{label}: table missing or query failed ({e})"
                failures.append(msg)
                print(f"  FAIL: {msg}")
                continue

            if row is None:
                msg = f"{label}: no rows found"
                failures.append(msg)
                print(f"  FAIL: {msg}")
                continue

            latest = row[0]
            if isinstance(latest, datetime):
                latest_dt = latest.replace(tzinfo=None)
            else:
                latest_dt = datetime.combine(latest, datetime.min.time())

            gap = business_days_between(latest_dt, target)
            print(f"  Latest row: {latest_dt:%Y-%m-%d}")
            print(f"  Business days since last update: {gap}")

            if gap > max_gap:
                msg = f"{label}: {gap} business days stale (max {max_gap})"
                warnings.append(msg)
                print(f"  WARN: {msg}")
            else:
                print(verdict(True, "data is current"))
    finally:
        conn.close()


# ── Check 2: Feature Completeness Trend ────────────────────────


def check_completeness(warnings: list[str], _failures: list[str]) -> None:
    section("2. FEATURE COMPLETENESS TREND")

    df = load_data("""
        SELECT date, feature_completeness
        FROM training_features
        ORDER BY date DESC
        LIMIT 10
    """)

    if len(df) < 2:
        msg = "Not enough training_features rows for completeness check"
        warnings.append(msg)
        print(f"  WARN: {msg}")
        return

    df = df.sort_index()
    completeness = df["feature_completeness"].astype(float)

    # build-features stores 0 for a date whose snapshot rows are all untrusted:
    # no 10:00 view, so it is not a training day. That is a data state, not low
    # completeness, so it is labelled apart and left out of the checks below.
    no_view = completeness == 0

    subsection("Last 10 Days")
    for dt, val in completeness.items():
        if val == 0:
            flag = f" << {NO_VIEW_LABEL}"
        elif val < 0.90:
            flag = " << LOW"
        else:
            flag = ""
        print(f"  {dt:%Y-%m-%d}  {val:.2%}{flag}")

    no_view_days = completeness[no_view]
    if len(no_view_days) > 0:
        listed = ", ".join(f"{dt:%Y-%m-%d}" for dt in no_view_days.index)
        print(
            f"\n  INFO: {NO_VIEW_LABEL} on {len(no_view_days)} of last "
            f"{len(completeness)} days: {listed} (left out of the checks below)"
        )

    # Check for any day below 0.90
    low_days = completeness[(completeness < 0.90) & ~no_view]
    if len(low_days) > 0:
        msg = (
            f"Feature completeness below 90% on "
            f"{len(low_days)} of last {len(completeness)} days"
        )
        warnings.append(msg)
        print(f"\n  WARN: {msg}")

    # Trend check: last 5 vs prior 5, over the days that have a 10:00 view
    prior_measured = completeness.iloc[:5][completeness.iloc[:5] != 0]
    last_measured = completeness.iloc[5:][completeness.iloc[5:] != 0]
    if len(completeness) < 10:
        print(f"\n  Only {len(completeness)} days available; need 10 for trend check")
    elif prior_measured.empty or last_measured.empty:
        print("\n  Trend check skipped: a 5-day half has no day with a 10:00 view")
    else:
        prior_5 = prior_measured.mean()
        last_5 = last_measured.mean()
        print(f"\n  Prior 5-day avg: {prior_5:.2%}")
        print(f"  Last  5-day avg: {last_5:.2%}")
        if last_5 < prior_5:
            diff = prior_5 - last_5
            msg = (
                f"Completeness trending down: "
                f"{last_5:.2%} vs {prior_5:.2%} (delta {diff:.2%})"
            )
            warnings.append(msg)
            print(f"  WARN: {msg}")
        else:
            print(verdict(True, "completeness stable or improving"))


# ── Check 3: Label Extraction Health ───────────────────────────


def check_labels(warnings: list[str], failures: list[str]) -> None:
    section("3. LABEL EXTRACTION HEALTH")

    conn = get_connection()
    try:
        cur = conn.cursor()

        cur.execute("SELECT COUNT(*) FROM training_features")
        total_features = cur.fetchone()[0]

        cur.execute("SELECT COUNT(*) FROM day_labels")
        total_labels = cur.fetchone()[0]

        # Recent 5 days coverage
        cur.execute("""
            SELECT COUNT(*) FROM (
                SELECT date FROM training_features
                ORDER BY date DESC LIMIT 5
            ) t
        """)
        recent_features = cur.fetchone()[0]

        cur.execute("""
            SELECT COUNT(*) FROM day_labels
            WHERE date IN (
                SELECT date FROM training_features
                ORDER BY date DESC LIMIT 5
            )
        """)
        recent_labels = cur.fetchone()[0]
    finally:
        conn.close()

    if total_features == 0:
        msg = "No training_features rows found"
        failures.append(msg)
        print(f"  FAIL: {msg}")
        return

    overall_pct = total_labels / total_features
    recent_pct = recent_labels / recent_features if recent_features > 0 else 0.0

    subsection("Coverage")
    print(f"  Total days with features: {total_features}")
    print(f"  Total days with labels:   {total_labels}")
    print(f"  Overall label coverage:   {overall_pct:.0%}")
    print(
        f"\n  Recent 5 days: {recent_labels}/{recent_features} labeled ({recent_pct:.0%})"
    )

    if recent_pct < overall_pct and recent_features > 0:
        msg = (
            f"Recent label coverage ({recent_pct:.0%}) is lower "
            f"than overall ({overall_pct:.0%})"
        )
        warnings.append(msg)
        print(f"  WARN: {msg}")
    else:
        print(verdict(True, "recent label coverage is on par"))


# ── Check 4: Column Coverage ──────────────────────────────────


def check_column_coverage(warnings: list[str], _failures: list[str]) -> None:
    section("4. COLUMN COVERAGE (key features, last 10 days)")

    cols_sql = ", ".join(KEY_FEATURE_COLUMNS)
    df = load_data(f"""
        SELECT date, {cols_sql}
        FROM training_features
        ORDER BY date DESC
        LIMIT 10
    """)

    if len(df) < 2:
        msg = "Not enough rows for column coverage check"
        warnings.append(msg)
        print(f"  WARN: {msg}")
        return

    n_rows = len(df)
    subsection(f"Null rates over {n_rows} recent days")

    for col in KEY_FEATURE_COLUMNS:
        if col not in df.columns:
            msg = f"Column '{col}' missing from training_features"
            warnings.append(msg)
            print(f"  WARN: {msg}")
            continue

        null_count = df[col].isnull().sum()
        null_pct = null_count / n_rows
        flag = " << HIGH" if null_pct > 0.20 else ""
        print(f"  {col:34s}  {null_count}/{n_rows} null ({null_pct:.0%}){flag}")

        if null_pct > 0.20:
            msg = f"'{col}' is {null_pct:.0%} null in last {n_rows} days"
            warnings.append(msg)


# ── Check 5: Stationarity Alerts ──────────────────────────────


def check_stationarity(warnings: list[str], _failures: list[str]) -> None:
    section("5. STATIONARITY ALERTS (regime change detection)")

    monitor_cols = [
        "vix",
        "gex_oi_t1",
        "flow_agreement_t1",
        "dp_total_premium_10ct",
        # opt_vol_pcr is an end-of-day total that no model reads. It stays on
        # purpose, as a data-health check of the options-volume feed beside the
        # previous day's PCR, which is what the morning models read.
        "opt_vol_pcr",
        "prev_day_opt_vol_pcr",
    ]

    cols_sql = ", ".join(monitor_cols)
    df_all = load_data(f"""
        SELECT date, {cols_sql}
        FROM training_features
        ORDER BY date ASC
    """)

    if len(df_all) < 15:
        msg = "Not enough data for stationarity check (need 15+ days)"
        warnings.append(msg)
        print(f"  WARN: {msg}")
        return

    df_recent = df_all.tail(10)

    subsection("Recent 10-day mean vs overall mean")

    for col in monitor_cols:
        if col not in df_all.columns:
            continue

        all_vals = df_all[col].dropna().astype(float)
        recent_vals = df_recent[col].dropna().astype(float)

        if len(all_vals) < 10 or len(recent_vals) < 3:
            print(f"  {col:34s}  insufficient data")
            continue

        overall_mean = all_vals.mean()
        overall_std = all_vals.std()
        recent_mean = recent_vals.mean()

        if overall_std == 0:
            print(f"  {col:34s}  zero variance (all identical)")
            continue

        z_score = (recent_mean - overall_mean) / overall_std
        flag = ""
        if abs(z_score) > 2:
            direction = "above" if z_score > 0 else "below"
            msg = (
                f"'{col}' regime shift: recent mean {recent_mean:.2f} "
                f"is {abs(z_score):.1f} SD {direction} overall mean "
                f"{overall_mean:.2f}"
            )
            warnings.append(msg)
            flag = " << REGIME SHIFT"

        print(
            f"  {col:34s}  overall {overall_mean:>8.2f} (SD {overall_std:.2f})"
            f"  recent {recent_mean:>8.2f}  z={z_score:+.1f}{flag}"
        )


# ── Check 6: Summary ──────────────────────────────────────────


def print_summary(warnings: list[str], failures: list[str]) -> None:
    section("SUMMARY")

    if failures:
        status = "FAIL"
    elif warnings:
        status = "WARN"
    else:
        status = "PASS"

    print(f"\n  Overall status: {status}")

    if failures:
        subsection("Failures")
        for f in failures:
            print(f"  - {f}")

    if warnings:
        subsection("Warnings")
        for w in warnings:
            print(f"  - {w}")

    if not failures and not warnings:
        takeaway("All pipeline health checks passed. Data is fresh and stable.")
    elif failures:
        takeaway("Pipeline has failures that need immediate attention.")
    else:
        takeaway("Pipeline is functional but has warnings to investigate.")

    print()


# ── Main ───────────────────────────────────────────────────────


def main() -> None:
    print("Pipeline Health Monitor")
    print(f"  Run time: {datetime.now():%Y-%m-%d %H:%M:%S}")

    warnings: list[str] = []
    failures: list[str] = []

    check_freshness(warnings, failures)
    check_completeness(warnings, failures)
    check_labels(warnings, failures)
    check_column_coverage(warnings, failures)
    check_stationarity(warnings, failures)
    print_summary(warnings, failures)

    # Save findings
    status = "FAIL" if failures else ("WARN" if warnings else "PASS")
    save_section_findings(
        "health",
        {
            "status": status,
            "warnings": warnings,
            "failures": failures,
            "run_time": f"{datetime.now():%Y-%m-%d %H:%M:%S}",
        },
    )

    if warnings or failures:
        sys.exit(1)


if __name__ == "__main__":
    main()
