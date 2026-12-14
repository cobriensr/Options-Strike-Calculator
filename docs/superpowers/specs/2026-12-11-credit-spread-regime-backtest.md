# Credit-spread backtest by morning regime

**Status:** approved by the owner 2026-12-12, after adversarial review (rounds 1 and 2); in build
**Owner decisions (2026-12-11):** test the trade the owner makes: 10-delta short strikes, 10-point wings, entries at 9:00, 10:00 and 11:00 CT, out by 14:30 CT ("that's when it starts to get hard to exit positions, charm is really taking over"). Price it from the UW Full Tape. The afternoon pin trades (broken-wing and iron butterflies) get their own study later.

## Goal

Measure what 0DTE SPXW credit spreads and iron condors, sold at fixed morning times and closed at 14:30 CT, would have paid on each trading day of 2026, and whether the regime readings the owner's live panel shows separate the days that paid from the days that gave it back.

## Why

- **No study has priced this trade.** Every earlier study measured long outcomes: ATM puts and calls, lottery fires, flow alerts, or raw SPX moves.
  - The readiness check of 2026-12-11 searched `scripts/`, `ml/` and `docs/` and found no credit-spread or condor P&L study.
  - The closest is `ml/docs/PHASE-2-STRUCTURE-CLASSIFICATION.md`, a 34-day label study.
  - `ml/src/backtest.py` once simulated credit spreads but traded a hindsight grade, and was retired in commit 97ae7c17c.
- **The old regime findings came from a 106-day tape study** (`docs/tmp/crash-autopsy/`, 2026-01-02 to 06-05). It reported:
  - negative 0DTE gamma near the open went with bigger days. In `master_scorecard.csv`, 25.5% of the 47 negative-gamma days moved ≥ 1% open to close, against 3.4% of the 59 others; 68% against 27% had a ≥ 1% high-low range;
  - deeply negative gamma gave 23% big down days and 0% big up days (n=13);
  - a "mostly red" morning and a morning put-IV break both flag down days.

  If those hold, a credit seller should size down on negative-gamma days and drop the put side when the morning flags fire.
- **A verifier confirmed (2026-12-11) that the old study's readings aren't the live panel's rules.**
  - **Gamma used the whole session.** `scorecard.py` `analyze()` builds its gamma reading in the `gx` CTE from `avg(gamma)` over every trade of the session, so it was not knowable at the open. On a test day the whole-day reading differed materially from the open-window reading.
  - **"Mostly red" used 6 uneven blocks.** The `(mfo/30)::int` cast in DuckDB rounds a float, so the study's candles are 6 uneven blocks before 11:00, not 5 regular 30-minute candles.
  - **The IV-break buckets are shifted.** Its 15-minute buckets run 7.5 minutes off the quarter hour (break clocks 10:08, 10:23, …).
  - **The live panel differs on both.** `REGIME_0DTE`, `countCandles` and `ivBreak` in `api/_lib/regime-0dte.ts` use 5 regular candles and a per-minute nearest-ATM put IV.

  This study therefore measures the **live panel's** rules, rebuilt from the tape, and ports the old logic only to check that the extraction is right.

## Data

- **UW Full Tape in R2** (bucket named by `R2_BUCKET_FULLTAPE`, keys `fulltape/YYYY-MM-DD-fulltape.parquet`). 237 trading days, 2026-01-02 to 2026-12-10.
  - **Reading it:** use `fulltape_connection(threads=4, memory_limit='6GiB')` in `ml/src/utils/r2.py`, not `query_fulltape()`, which opens an uncapped connection.
  - **Columns used:** `executed_at`, `underlying_symbol`, `expiry`, `strike`, `option_type`, `price`, `size`, `nbbo_bid`, `nbbo_ask`, `delta`, `gamma`, `implied_volatility`, `open_interest`, `underlying_price`, `canceled`.
  - **Layouts** (R2 footer probes, 2026-12-11):
    - through 2026-05-01: 39 columns, decimal numerics, tz-naive `executed_at` holding UTC;
    - from 2026-05-04: 42 columns, doubles, `executed_at` adjusted to UTC;
    - by 2026-12-10: 52 columns.
  - **Time zone:** SPXW hour histograms on 03-09, 05-04, 05-28 and 12-10 all read as UTC. An older note about naive Chicago time described the retired Mac folder, not R2.
  - **Row groups:** no row-group statistics let a reader skip non-SPXW rows. One review probe read the needed columns in 4–16 s per day.
- **VIX1D daily open:** Cboe's public history file (`https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX1D_History.csv`; it answers with a 307 redirect, so follow redirects). 238 rows from 2026-01-02 to 12-11. Downloaded once.
- **Validation only:** `docs/tmp/crash-autopsy/master_scorecard.csv` (106 rows; untracked, on this machine; it lacks 2026-05-29).
- **Neon, optional and daytime only (05:00–18:00 CT, read-only):** `flow_regime_0dte_daily`, to compare the tape-built R and I with what the live panel recorded on the days both exist. And `outcomes.settlement`, to measure the gap between the tape's last print and the official settlement.

## Samples

- **In-sample (IS):** 2026-01-02 to 2026-06-05, 107 trading days, the window the regime findings came from. Results here are labeled "where the idea came from". Frozen cuts (percentiles, terciles) are computed on these 107 days with numpy's default (`linear`) percentile method.
- **Out-of-sample (OOS):** 2026-06-08 to 2026-12-10, 130 trading days. 129 after the exclusion below. No earlier regime study used them. **OOS is the headline.**
- **Excluded:**
  - 2026-11-27, which closes at 12:00 CT, before the 14:30 exit;
  - any day Phase 1 flags as malformed, listed in the report with its reason.

## Definitions (fixed before any result is seen)

All times are CT.

- **"At minute m"** means using trades with `executed_at` before m:00.
- **A per-minute value labeled m** (the I series) covers trades in [m:00, m+1:00), so it is **known at m+1:00**, not at m.
- **Spot** is `underlying_price` from rows where it is non-null and > 0. On at least one day, hundreds of SPXW rows in the 08:30 minute have it NULL.
- **Canceled trades** are excluded from every reading in this study. The old-study port keeps them, because `scorecard.py` did.

### Quotes

- A leg's quote at minute m is the `nbbo_bid` / `nbbo_ask` of the last non-canceled trade in that contract before m. Its age is the minutes since that trade.
- A leg's delta at minute m is the last **non-null** `delta` before m (about 900–1,200 0DTE rows a day have it NULL).
- A quote is **stale** when its age is over 5 minutes, and **unusable** when bid > ask or ask ≤ 0.
- Mid = (bid + ask) / 2.
- **Spot alignment (owner, 2026-12-13).** Each leg's quote comes from its own last trade, so a spread's two legs can be quoted minutes apart. On a deep in-the-money spread, the SPX move between those two trades lands in the debit almost point for point, so the old rule priced those closes too cheap. Every price used at minute m is therefore moved to one common spot, S_m:
  - S_m is the last spot print before m:00.
  - Take q, the trade the leg's quote comes from. Shift both its bid and its ask by d × (S_m − s_q), then floor each at 0.
  - s_q is q's own `underlying_price` when that is non-null and > 0. Otherwise it is the last spot print at or before q.
  - d is q's own `delta` when that is non-null. Otherwise it is the contract's last non-null delta at or before q.
  - With no S_m, no s_q or no d, the leg gets no shift, and the case is counted.
  - Stale and unusable are still judged on the raw quote, and strikes are still chosen by raw delta.
  - The shift applies everywhere a leg is priced: entry credits, the 14:30 exit, the per-minute marks, the stop fill and the H3 close. Settlement is intrinsic and needs none.
  - The amendment came after Phase 3's real-data check, which found the timing error, and it is the owner's decision. The unaligned prices stay in the output as a side column (see Fills and P&L), so the change can be audited.

### Structures

- **Put credit spread:** sell the put whose last-known `delta` (before the entry minute, quote not stale) is closest to −0.10 among strikes below spot. Ties go to the strike farther from spot. Buy the put 10 points lower.
- **Call credit spread:** the same with +0.10 above spot; buy the call 10 points higher.
- **Iron condor:** both spreads at the same entry. Max risk = 1,000 − total credit, in dollars per 1-lot.
- **Entries:** 9:00, 10:00 and 11:00. An entry is skipped when:
  - any leg is stale or unusable (for a condor, a bad leg on either side skips the condor, while each single spread is judged on its own two legs);
  - the wing strike has no quote;
  - the mid credit is ≤ 0;
  - or a management rule (H3) skips it.

  Every skip is counted by reason.

### Fills and P&L (dollars per 1-lot; 1 SPX point = $100)

- **Mid (primary; the owner fills near mid, 2026-12-12):** credit = mid(short) − mid(long). Debit to close = mid(short) − mid(long).
- **Natural (shown alongside, as the cost check):** credit = bid(short) − ask(long); debit to close = ask(short) − bid(long). Mid minus natural is the bid/ask cost: what the result would give back on a day when fills come at the far side.
- **Clipping, both pricings:** a debit to close is clipped to [0, 10 points]. A 10-wide spread is never worth more than 10, so a limit order at the width fills, and wide quotes on a deep in-the-money pair can't make the loss exceed max risk. Clipped closes are counted.
  - An iron condor's total debit is also clipped to [0, 10] (ruling, 2026-12-13): only one side can finish in the money, so a 10-wide condor is never worth more than 10. That keeps its loss within its max risk of 1,000 − total credit.
- **Unaligned side column (owner, 2026-12-13):** the mid credit, mid debit and net P&L are also computed without the spot alignment in Quotes, for the 14:30 exit, on the same traded rows. They are a sensitivity only. Skips, the hypotheses and every headline use the aligned prices.
- **Exit (primary):** buy back at 14:30, at mid. If a leg is stale at 14:30, use its latest quote, however old, and count it. Far-OTM legs often quote 0.00 / 0.05, which makes this a small cost, not a hole.
- **Fees:** F = $1.30 per contract each time it is opened or closed (owner, 2026-12-11), applied at entry and at the 14:30 exit (4 contracts each way for a condor). Every table shows gross and net.
- **Trade P&L** = (credit − debit) × 100 − fees. Also shown as % of max risk.
- **Day P&L** for a structure = the **sum** over the three scheduled entries, with a skipped entry counting $0. Every hypothesis and every variant uses this same day unit, so a rule that skips an entry is compared over the same entry set as the baseline. One day is one observation, so three entries on one day never count as three independent results.
- **Win** (definition 3 in `feedback_no_silent_methodology_changes`): trade net P&L ≥ 0 at the 14:30 mid exit. Peak-based measures are not used.
- **Marks for MAE and the stop:** each minute after entry, mark with mids. A minute where any leg's quote is stale is not marked, and counted.
- **MAE:** the worst marked P&L between entry and exit, per structure. For a condor that is the sum of both sides.

### Comparison exits (secondary, labeled as such)

- **Hold to settlement:** spread value = intrinsic at S, where S is the last SPXW `underlying_price` before 15:00. No exit fee.
- **Stop at 2× credit:** each spread independently, including each side of a condor. Close (mid) at the first marked minute where the mid debit is ≥ 2 × that spread's mid entry credit, i.e. a loss of about one credit; otherwise exit at 14:30.

### Regime readings (point-in-time, the live panel's rules)

**G, gamma at the open (known at 08:50; splits all three entries).**
- **Inputs:** SPXW 0DTE trades 08:30–08:49 with `open_interest` > 0 and `gamma` > 0.
- **Per contract:** the last trade's gamma and its OI.
- **Per strike:** net = Σ calls gamma×OI − Σ puts gamma×OI.
- **The band:** strikes within ±1% of S₀, the last `underlying_price` before 08:50. At least 5 strikes are needed, otherwise G is missing for the day.
- **Two forms:**
  - **G_raw** = band sum × S₀² × 0.01 / 1e9, the scale `scorecard.py` uses.
  - **G_norm** = band sum of net / band sum of |gamma×OI| over both types, which lies in [−1, 1]. G_norm doesn't drift when OI grows, which an absolute cut does (`GATE_DEEP_NEG` carries a drift guard for that reason, in `api/cron/capture-regime-0dte.ts`).

**G buckets (by G_norm).**
- **positive:** G_norm > 0.
- **deep negative:** G_norm ≤ the 12th percentile of the 107 IS days' G_norm, frozen. 12% is the percentile `GATE_DEEP_NEG` was set at.
- **mild negative:** in between.
- The report states how many OOS days fall in each bucket.

**R, mostly red (known at 11:00; drives H3, where a fire closes the open put spreads at 11:00 and skips the 11:00 put entry; no table of its own).**
- **Candles:** the five regular 30-minute candles 08:30–11:00 (floor-aligned, as `countCandles` takes `ctMin < 660`), from SPXW `underlying_price`. A candle's open is its first print and its close is its last.
- **Fires when:** at most 1 is green and at least 4 are red. As built (2026-12-12): R is missing when fewer than 5 candles hold a spot print (one built day: the tape has no spot for most of its first hour).

**I, put IV break (a break in minute m is known at m+1:00; drives H3, where a fire closes the open put spreads then and skips the put entries after it; no table of its own).**
- **The rule** (`ivBreak` with `IVBREAK_*` in `REGIME_0DTE`): the reference high is the largest per-minute value over minutes 08:30–10:00 inclusive. The break is the first minute in 10:00–12:30 whose value exceeds 1.02 × that.
- **The series** (approximates the live panel, which uses Schwab mid IV from `strike_iv_snapshots`): the value for minute m is the median `implied_volatility` of SPXW 0DTE put trades in [m:00, m+1:00) at strikes within ±5 points of spot, keeping 0 < IV < 3. A minute with no such trade carries the previous value forward for up to 5 minutes; beyond that, those minutes are missing and can't fire.
- **Missing for the day** when the reference window 08:30–10:00 has no value at all.

**V, VIX1D open (known at 08:30; splits all three entries).**
- The Cboe daily OPEN, cut into terciles on the IS days and frozen.

### Old-study port (validation only; never splits a result)

- the whole-day G with the `scorecard.py` formula;
- the 6 rounded blocks before 11:00 (`(mfo/30)::int` with DuckDB rounding);
- the rounded 15-minute IV buckets with the `iv > 0 AND iv < 3` filter, over all 0DTE put trades, with `iv_break_clock` as each bucket's first trade minute.

## Hypotheses (one-sided, tested on OOS)

| # | Claim | Test |
|---|---|---|
| H1a | Put spreads do worse on deep-negative G days than on other days | Mann-Whitney, put-spread day P&L |
| H1b | On deep-negative G days, put spreads do worse than call spreads | Wilcoxon signed-rank, paired by day |
| H2 | Condors do better on positive-G days than on negative-G (mild + deep) days | Mann-Whitney, condor day P&L |
| H3 | The management rule beats holding put spreads to 14:30 | Wilcoxon signed-rank on put-spread day P&L, paired by day, over days where R or I fires |

**The H3 management rule**, put side only, call side untouched:
- **The firing time** is when the flag becomes known: 11:00 for R; m+1:00 for an I break in minute m.
- **At the first firing time t,** every open put spread closes at mid on the quotes at t (the last trades before t). A stale leg at t follows the 14:30 rule: its latest quote, however old, counted.
- **Entries:** a put entry at or after t is skipped and counts $0. So R skips the 11:00 put entry, and so does an I break in minute 10:59 (known at 11:00).

**Statistics:**
- **Multiple tests:** Benjamini–Hochberg across H1a–H3 at q = 0.10.
- **Effect sizes:** a difference in mean day P&L ($/day) with a 90% interval, 10,000 seeded resamples:
  - **Unpaired (H1a, H2):** a stratified moving-block bootstrap. Within each group, resample 5-day blocks of that group's days in date order.
  - **Paired (H1b, H3):** form the per-day difference (put − call for H1b; managed − held for H3) and resample 5-day blocks of that one series in date order.
  - A group or paired series with fewer than 10 days gets no interval; it is marked "too few days".
  - As built (2026-12-13, author ruling): the blocks wrap around, as a circular block bootstrap. Without the wrap, a block starts only at days 1 to n−4, so a group's first and last days land in one block against five for a middle day. On the small deep-negative groups, that pulled an interval's centre far from the mean difference whenever a big day sat at either end. The verdict rule doesn't read the interval.
- **Sensitivity line** for each OOS comparison: the smallest difference in mean day P&L detectable at one-sided α = 0.05 and 80% power, labeled approximate.
  - **Unpaired:** a two-sample t approximation with the pooled SD of the two groups' day P&L.
  - **Paired:** a one-sample t approximation with the SD of the per-day differences. Under H3 the managed and held P&L share every trade up to the firing time, so this SD is far smaller than either series' own.
- **Verdict per hypothesis (fixed now):**
  - **Supported:** passes BH on OOS and has the same sign on IS.
  - **Suggestive:** same sign on both, but doesn't pass.
  - **Not supported:** anything else.

**Descriptive only (no test, labeled as such):**
- every structure × entry time × G bucket;
- the V terciles;
- 14:30 exit versus settlement, by G bucket;
- the stop variant;
- the mid-minus-natural cost (the headline at natural fills);
- MAE;
- skip counts by reason;
- the distribution of chosen short strikes' distance from spot (a check on UW's deltas);
- G buckets under a trailing 60-trading-day 12th percentile of G_raw (point-in-time), as a robustness check;
- the old-study port's deep-negative day list next to G_norm's, and the sign agreement between the open-window G and the whole-day G (the day list goes in the local companion file; see Phase 4).

## Phases

Each phase is committed with its tests and is useful on its own.

### Phase 1: extract SPXW from the tape

- **Create** `ml/src/spread_regime/__init__.py`, `ml/src/spread_regime/extract.py`, `ml/tests/test_spread_regime_extract.py`.
- For each day, read only the columns above for `underlying_symbol = 'SPXW'`, normalize types to double, and convert `executed_at` from UTC to CT wall-clock. Keep all expiries: the spot path uses every SPXW trade, as `scorecard.py` does. Keep rows from 08:30 to 15:05 CT. Keep canceled trades with their `canceled` flag (18–46 SPXW rows a day): readings filter them out when they read, and the old-study port keeps them, as `scorecard.py` did. Write `ml/data/spread_regime/spxw/YYYY-MM-DD.parquet` (`ml/data/` is gitignored).
- **Time-zone check,** before the time filter, on the converted times:
  - the day's first SPXW trade must fall within 08:30–08:35 CT;
  - its last busy 0DTE minute, the last minute holding at least 100 non-canceled SPXW 0DTE trades, must fall within 14:55–15:01 CT (close − 5 min to close + 1 min on an early close). As built (2026-12-12): the first full run flagged 12 good days on the plain "last trade" rule. Each had busy close minutes, then a few stray late prints a minute long after the close. A time-zone shift still fails the busy-minute rule, because it moves the busy minutes too.

  A day that fails is flagged malformed and skipped. Nothing reinterprets it.
- **Check the filter first.** On one day, confirm `'SPXW'` is the right `underlying_symbol` value and that `expiry` equals the trade date for 0DTE.
- **Running it:**
  - Write to a temporary file and rename it into place, so a killed run never leaves a truncated file. A day whose file exists is skipped.
  - One day at a time, as one process, through `fulltape_connection(threads=4, memory_limit='6GiB')` (owner CPU rule).
  - **The trading-hours guard** checks the clock (`zoneinfo` America/Chicago) **before each day**, not only at start. Between 08:00 and 15:30 CT on any weekday it stops cleanly after the current day, unless given `--force`, so a run started at 07:30 never runs into the owner's trading. It treats every weekday as a trading day, so it needs no holiday calendar; a holiday costs only some idle hours.
  - A log line per day: rows, 0DTE rows, time-check result, seconds.
  - **Reproducibility:** `ml/data/spread_regime/manifest.csv` records each day's R2 ETag and row count. Nightly re-lands any of the newest 5 days whose UW copy changed (`REWRITE_RECHECK_DAYS`, `nightly/README.md`), so a re-run compares ETags and re-extracts a day whose ETag moved.
- **Tests:**
  - the normalizer on two tiny synthetic frames (39-column decimal with naive UTC; 42-column double with UTC);
  - the time-zone check passing a good day and failing a day shifted by 5 hours at either end;
  - the temp-file-and-rename behavior;
  - the guard: a weekday at 07:59 and 08:00 CT, a Saturday inside the hours, and the same wall-clock test on both sides of a DST change (2026-03-09 and 2026-11-02);
  - the manifest re-extracting a day whose ETag changed.

### Phase 2: day readings and the validation against the old study

- **Create** `ml/src/spread_regime/features.py`, `ml/tests/test_spread_regime_features.py`.
- From the extracts, one row per day: S₀, G_raw, G_norm, the old-study port, R, the I fire minute, open/high/low/close, settlement S, the early-close flag, V (from the Cboe file, saved to `ml/data/spread_regime/vix1d.csv`). Write `ml/data/spread_regime/day_features.parquet`.
- **Validation gate on the 106 days in `master_scorecard.csv`.** The port uses the scorecard's own definitions, with `mfo` = minutes from 08:30, `spot > 0`, canceled trades kept (`scorecard.py` `analyze()`):
  - **open** = mean spot over `mfo` 0–5; **close** = mean over `mfo` 380–392; **hi / lo** = max / min over `mfo` 0–392. They must match within 0.1 point.
  - **`green_pre11` and `red_pre11`** (6 rounded blocks) must match exactly, with one allowed exception. The scorecard takes each block's open and close with `arg_min(spot, mfo)` / `arg_max(spot, mfo)` on the integer minute, so among the trades in a block's first or last minute DuckDB returns an arbitrary one. A count mismatch is accepted only when it traces to a block whose |close − open| is no bigger than the spread of spot within that block's first or last minute. Each such day is listed. As built (2026-12-12): the exception now accepts a block whose first- and last-minute prints allow more than one color. The |close − open| ≤ spread test was a proxy that rejected one scorecard day whose blocks allow any color. The port's half-to-even rounding reaches all 106 days; half-away reaches 104.
  - **`iv_break_up` and `iv_break_clock`** must match exactly.
  - **The whole-day G** must match `gex_pm1pct_b` within 0.001 after rounding to 3 decimals.

  Any other mismatch stops the work until it is explained. This proves the extraction.
- **Optional live comparison** (daytime, read-only Neon), on the days `flow_regime_0dte_daily` covers (from about 06-07):
  - R and I fires against its `mostly_red`, `iv_break` and `iv_break_at`, as agreement rates;
  - the tape's G bucket cross-tabulated against its recorded `gate`, and the Spearman correlation of G_raw with its `gex_open`. No mapping between the two is assumed: the live gate uses the first-minute `gex_strike_0dte` profile and the absolute `GATE_DEEP_NEG` cut, while the study uses trades from 08:30–08:49 and G_norm;
  - days from 07-23 to 09-04 flagged: during the UW outage `gex_strike_0dte` was rebuilt from end-of-day data only, so the live gate on those days isn't a point-in-time reading.
- **Tests:** each reading on a synthetic day built so the answer is known:
  - a band with known gamma×OI, for G_raw and G_norm;
  - a five-candle red sequence;
  - the six rounded blocks on the same path, and the tie-break exception on a near-flat block;
  - rows with NULL or zero spot ignored by R, S₀ and the port's OHLC;
  - a per-minute IV series that breaks at a known minute, known one minute later;
  - a gap longer than 5 minutes leaving those minutes missing, with no break firing in them;
  - an empty reference window making I missing for the day.

### Phase 3: spread simulation

- **Create** `ml/src/spread_regime/simulate.py`, `ml/tests/test_spread_regime_simulate.py`.
  As built (2026-12-13): Phase 3 shipped in four modules. `pricing.py` holds the shared constants, `Side`, `align` and the leg pricing. `manage.py` holds the per-minute marks, MAE, the 2× stop and the H3 rule. `simulate.py` holds strike choice, entries and the exits. `simulate_run.py` picks the days, writes `trades.parquet`, prints the run summary and holds the CLI (`python -m src.spread_regime.simulate_run run`). Imports run one way: simulate_run → simulate → manage → pricing. The tests are `test_spread_regime_simulate.py` and `test_spread_regime_manage.py`, with shared tape helpers in `ml/tests/spread_regime_fixtures.py`.
- For each day, entry time and structure: strike choice, entry fills, the 14:30 exit, settlement, the stop variant, the H3 rule, MAE, skip reasons. Write `ml/data/spread_regime/trades.parquet`, one row per (day, entry, structure, exit policy).
- **Tests:** synthetic quotes for:
  - mid versus natural credit;
  - a stale leg skipping the entry;
  - an unusable quote (ask ≤ 0, or bid > ask) skipping the entry;
  - a condor skipped for a stale leg on one side while the other side's single spread still trades;
  - a debit above the 10-point width clipped to 10 under both pricings, and counted;
  - a missing wing strike skipping it;
  - a zero-or-negative credit skipping;
  - the delta tie-break;
  - the 14:30 exit with a stale leg using its latest quote;
  - settlement intrinsic for an ITM, an OTM and a split spread;
  - a stop triggering on the mid mark, filling at mid, with stale minutes unmarked;
  - per-side stops on a condor;
  - the H3 rule when R fires at 11:00, when I fires between entries, and when I fires before the 11:00 entry (that put entry skipped at $0);
  - the H3 boundary: an I break in minute 10:59 is known at 11:00, skips the 11:00 put entry, and closes open put spreads on quotes from before 11:00:00, never on quotes from before 10:59;
  - an H3 close with a stale leg, using its latest quote;
  - day P&L summing with $0 skips;
  - fees on 4 legs each way for a condor.
- **Review:** although `ml/` scripts are in the None review tier, this phase gets a `code-reviewer` pass. A pricing error would corrupt every number in the report without failing anything.

### Phase 4: analysis and report

- **Create** `ml/src/spread_regime/report.py`, `ml/tests/test_spread_regime_report.py`.
  As built (2026-12-13): the report is split into modules along its sections: `report_rules.py` (constants and columns), `report_stats.py` (the tests, the bootstrap, BH and the verdict), `report_analysis.py`, `report_format.py`, `report_sections.py`, `report_tracked.py`, `report_companion.py` and `report_plots.py`. `report.py` keeps the inputs, the consistency checks and the CLI. The tests mirror the split, with shared fixtures in `ml/tests/spread_regime_report_fixtures.py`. The test covers the day aggregation, the stratified block bootstrap (including the "too few days" case) and BH on a small fixed input.
- Output the tests and tables above, in two files (the repo is public, and per-day values computed from UW data are closer to market data than to research; open question 8):
  - **The report,** aggregates only: `docs/tmp/credit-spread-regime-backtest-<run date>.md`, force-added so it is tracked.
  - **A local companion** with every per-day table (day readings, day lists, per-day P&L): `docs/tmp/credit-spread-regime-backtest-<run date>-days.md`, never force-added, so it stays gitignored.
- Plots go to `ml/plots/spread-regime/` (tracked, like the public ML carousel's aggregate plots; dark style through `save()` in `ml/src/visualize.py`):
  - cumulative day P&L by G bucket;
  - the day-P&L distribution per bucket;
  - 14:30 versus settlement.
- The report leads with plain language and one worked example (memory `feedback_explain_plainly_with_examples`). It names the win definition, the exit, the fills, the fee and both date ranges.
- Findings worth keeping go to memory through the research index.

## Thresholds and constants

| Name | Value | Source |
|---|---|---|
| Short-strike delta | 0.10 | owner, 2026-12-11 |
| Wing width | 10 points | owner, 2026-12-11 |
| Entries | 09:00, 10:00, 11:00 CT | owner, 2026-12-11 |
| Exit | 14:30 CT | owner, 2026-12-11 |
| Fills | mid (primary), natural (cost check) | owner, 2026-12-12: fills near mid |
| Stale quote | > 5 min | author |
| G window | 08:30–08:49 CT | author: closes before the 09:00 entry |
| G band | ±1% of S₀ | `scorecard.py`, `REGIME_0DTE.GATE_BAND_PCT` |
| G minimum strikes | 5 | `REGIME_0DTE.MIN_STRIKES` |
| Deep-negative cut | 12th percentile of IS G_norm (numpy `linear`) | how `GATE_DEEP_NEG` was set |
| Mostly red | ≤ 1 green, ≥ 4 red of the 5 candles before 11:00 | `REGIME_0DTE`, `countCandles` |
| IV break | > 1.02 × the 08:30–10:00 per-minute high, first minute in 10:00–12:30 | `REGIME_0DTE`, `ivBreak` |
| IV series strikes | within ±5 points of spot, 0 < IV < 3 | author (tape approximation) |
| Time-zone check | first SPXW trade 08:30–08:35; last busy 0DTE minute (≥ 100 non-canceled trades) 14:55–15:01 | author; busy-minute rule 2026-12-12 |
| Stop variant | mid debit ≥ 2 × entry credit, per spread | author |
| FDR | BH, q = 0.10 | author |
| Bootstrap | stratified circular moving blocks of 5 days, 10,000 resamples, 90% interval; < 10 days → no interval | author |
| Sensitivity | one-sided α = 0.05, 80% power; pooled SD (unpaired), SD of per-day differences (paired) | author |
| Debit to close | clipped to [0, 10 points], both pricings; a condor's total too | author; condor total 2026-12-13 |
| Leg spot alignment | bid and ask shifted by delta × (S_m − the quote trade's spot), floored at 0 | owner, 2026-12-13 |
| Extraction hours | not 08:00–15:30 CT on any weekday, checked before each day | author |

## Open questions

1. **(owner, answered 2026-12-11)** Fees: about $1.30 per contract, so F = $1.30 per contract each time one is opened or closed.
2. **(owner, answered 2026-12-11)** No stops on the morning spreads. The primary result has no stop; the 2× credit stop stays as a labeled secondary variant only.
3. **(owner, default taken 2026-12-12)** 2026-12-11 is not included: the OOS window closes at 12-10, so the run is reproducible.
4. **(author, settled)** Buckets use G_norm, not the old −0.15 or `GATE_DEEP_NEG`. Those absolute cuts are in OI-scaled units that drift. A trailing-percentile version of G_raw is reported as a robustness check.
5. **(author, settled)** R and I follow the live panel. The old study's 6-block and offset-bucket versions serve only the validation gate.
6. **(author, settled)** I is built from trade IVs near spot, not Schwab mid IVs. That is the closest series the tape holds. The optional Neon comparison reports how often it agrees with the live panel.
7. **(author, settled)** Settlement uses the tape's last SPX print before 15:00. SPXW PM settlement is the official close. The optional Neon check against `outcomes.settlement` measures the gap. It matters only for spreads that finish within a point of a short strike, which the report counts.
8. **(owner, default taken 2026-12-12)** The repo is public, so the tracked report carries only aggregates; per-day values from UW data stay in a local file, as Phase 4 describes. The plots follow the public ML carousel's precedent (aggregate tests and plots).
9. **(owner, answered 2026-12-12)** "I usually fill near mid." Mid is the headline; natural is shown alongside as the cost check. On the probe days natural entry credit ran about 20% below mid.

## Non-goals

- The afternoon pin trades (broken-wing and iron butterflies): a separate spec after this one.
- Tuning delta, width or entry times. Sweeping them would turn the study into a search for the best-looking combination.
- Directional buys, 7 DTE trades, and any live panel or alert. A result that holds up becomes its own spec.

## Risks

- **Small buckets.** Deep-negative days are about 12% of IS days; the OOS count may differ, and the report states it. The sensitivity lines say what that n can and cannot rule out. A "not supported" verdict on about 15 days means too little data, not proof of no effect.
- **Quotes come from trades, not a quote feed.** A leg's NBBO is only as fresh as its last trade. Review probes on two days found the 10-delta shorts and their wings freshly quoted at each entry, with the oldest leg a few minutes old at 14:30. The stale-quote counts in the report show where that fails.
- **The I series is an approximation.** Trade-level IVs near spot are noisier than Schwab mid IVs, which may make I fire more often than the live panel. The optional live comparison measures this. A large disagreement makes H3 a test of a tape rule, not of the panel; the report says which.
- **UW's greeks.** Strike choice trusts the tape's `delta`. A bad delta picks the wrong strike, not a wrong price; the short-strike distance distribution is the check.
- **One year, mostly one volatility regime.** The OOS window is about six months. Nothing here covers a 2022-style bear market.
