# Market tide against price: a point-in-time study of every tide element

Raw market readings in this document are illustrative; aggregate statistics are real.

**Status:** draft, 2026-12-12, revised after three adversarial reviews (the most CLAUDE.md allows). Awaiting the owner.
**Owner request (2026-12-12):** "It feels like we haven't looked at the relationship of all of the elements of market tide vs price … I want to make sure we account for all of the individual data points with questions like does increasing NPP and NPP being greater than NCP even though volume is positive predict price falling or does the slope of (change in volume) better predict price movement than NPP vs NCP changes or does NCP being over X amount correlate with price increase, things like that … Like really wring every little drop of data out of market tide that we can."

## Goal

The study asks, point in time, whether any element of Unusual Whales Market Tide, alone or in combination, tells us anything about SPX that recent price action doesn't already tell us. The horizons run from the next 5 minutes to the close. The elements are:

- net call premium and net put premium;
- net volume;
- the OTM versions of all three;
- the 0DTE index flow behind the live P/C ratio alerts.

The study also grades those alerts on the same data.

## Why

**The owner reads tide live and trades on two alerts built from it, and nobody has graded those alerts.** `api/cron/monitor-flow-ratio.ts` raises two alerts from the 0DTE index flow ratio |NPP| / |NCP|:

- `ratio_roc` ("EARLY {dir}: Ratio accelerating"), whose text ends "Watch PCS stops." or "Watch CCS stops.";
- `ratio_surge`, whose text ends "Tighten PCS stops, CCS safe." or "Tighten CCS stops, PCS safe.".

No study has checked what happens after one fires.

**The ratio's level has been checked once, as an analyze-prompt input, and it failed** (`docs/tmp/prompt-check-pcr-2026-11-27.md`, section (b)):

- **Sample:** the same 0DTE index |NPP| / |NCP| ratio from `flow_ratio_monitor`, read at 9:05, 10:00 and 11:05 CT on 170–177 days between 2026-01-26 and 2026-11-25.
- **Result:** none of the study's 21 tests survived BH; the smallest q was 0.24. The one lean was contrarian at 11:05 (ρ +0.15 against the rest of the day), which is worth watching but not established.
- **Readings above 1.5:** NPP was negative in 8 to 10 of every 10 to 12. Negative NPP means puts sold, which is bullish, so a "bearish" label on a high ratio was mostly wrong.
- **Small denominator:** the ratio jumps when it is small. On 2026-11-24 it read 2.4 at 9:00, 28 at 9:30 (|NCP| about $0.15M) and 1.5 at 10:00.

That study graded the level at fixed times. This one grades the alert fires, and the sign-blind ratio against signed alternatives.

**Earlier flow studies tested other series, and found that flow moves with price rather than ahead of it.** Each result below comes from the memory file named in it.

- **The 2026-06-06 tape backtest** (`project_0dte_put_share_downday_signal`, 106 days).
  - It tested six series built from the tape: 0DTE put share, 0DTE index-put share, net acquired delta, ask-side put share, bearish-tag share and OTM put share.
  - Each correlated with the same day's full move (Spearman 0.13–0.27).
  - None predicted the rest of the day (all below 0.07).
- **The same study's bucket-vs-history engine** used 1- to 60-minute buckets, each scored as a percentile against the same time of day. It found no continuation edge, only a faint mean reversion too weak to trade.
- **The Lottery tag scorecard:** the tide ↑/↓ badges changed sign between train and test.
- **Futures order-flow imbalance** (`project_microstructure_signal_finding`): null point in time, with max |ρ| 0.070 over 26 configurations.

**What those studies left untested:**

- UW's own tide series, as the owner sees it on the dashboard.
- The owner's own configurations: premium against volume, slopes against levels, line crosses and dollar thresholds.
- The alert fires.
- Whether tide forecasts _range_, which is what a credit seller needs, rather than direction.

**For direction, we expect a null result.** The design makes a null a clear answer, so the owner learns which dashboard readings to stop trading on. It also caps how many variants get mined (the stop rule in Phase 6).

## Data

### What UW publishes (UW docs, read 2026-12-12)

**Market tide** (`GET /api/market/market-tide`, `PublicApi.MarketController.market_tide`):

- **Premiums.** Net call premium = call premium at the ask − call premium at the bid. Net put premium is the same for puts. "Transactions taking place at the mid are not accounted for."
- **Net volume** = (call ask volume − call bid volume) − (put ask volume − put bid volume).
- **Parameters.**
  - `otm_only` restricts to out-of-the-money transactions. The docs don't define OTM.
  - `date` takes the current date or a past one.
- **Interval.** The docs say 1-minute data is the default and `interval_5m=true` gives 5-minute intervals. The extracted schema shows the default as `true`, so always pass the parameter explicitly.
- **Response.** `timestamp`, `net_call_premium`, `net_put_premium` and `net_volume`. From 2026-11-29 the response also carries `spy_*` and `qqq_*` OHLC.
- **History.** "Data goes back to 2022-09-28", but the plan's lookback may be shorter (Phase 0 measures it).
- **Universe.** "market wide options activity", through a "proprietary formula" that "filters out 'noise'". UW doesn't say which tickers count or how multi-leg trades are handled. The docs also don't say whether the values are cumulative through the session or per interval (Phase 0 settles it).

**Net flow by expiry** (`GET /api/net-flow/expiry`):

- **Parameters:** `tide_type` ∈ {all, equity_only, etf_only, index_only}, `moneyness` ∈ {all, itm, otm, atm}, `expiration` ∈ {weekly, zero_dte}, plus `date`.
- **Response:** each point carries `net_call_premium`, `net_put_premium`, `net_volume` and `underlying_price`.
- **Net volume:** documented here as "call volume − put volume", which differs from the market-tide wording. Phase 3 settles what it holds.
- **The alerts' input:** they read it with `expiration=zero_dte&tide_type=index_only`. The comment on `RATIO_PREMIUM_MIN` in `api/_lib/alert-thresholds.ts` says "the index_only filter excludes SPY/SPXW flow", which would make the alerts blind to the 0DTE chain the owner trades. Phase 3 tests that claim.

**Websocket:**

- A `market_tide` channel carries both the all-options and the OTM tide. The docs give neither its cadence nor whether its values are cumulative.
- `net_flow:TICKER` carries cumulative session net premium and volume per ticker.
- Neither channel replays history, so history comes from REST or the tape.

### Which source each series comes from

| Series                                                                                                       | Source in every sample                                                                                    | Cross-check                                       |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| UW market tide, all and OTM (NCP, NPP, NV)                                                                   | REST `market-tide`, 1-minute                                                                              | the tape (Phase 3)                                |
| 0DTE index tide (the alerts' input)                                                                          | REST `net-flow/expiry`, `expiration=zero_dte&tide_type=index_only`                                        | the tape, with and without SPXW (Phase 3)         |
| Any universe REST doesn't publish: index, ETF and equity splits; SPX + SPXW; SPY; QQQ; trade size; multi-leg | the tape (2026 only)                                                                                      | none; labeled "tape tide" if Phase 3's gate fails |
| SPX price                                                                                                    | the tape's SPXW `underlying_price` (2026)                                                                 | Neon `spx_candles_1m`, daytime (Phase 3)          |
| SPY price                                                                                                    | the tape's SPY prints (2026). For H: REST `spy_close` where present, else REST `/stock/SPY/ohlc/1m?date=` | REST `spy_close` against the tape (Phase 3)       |

So every hypothesis about UW's own series runs on REST, the same numbers the owner sees. The tape is used only where REST has no answer, and to check REST.

### Where the inputs live

1. **UW REST history.** Covers sample H and 2026.
   - **Fetched per trading day the plan serves:**
     - the 1-minute market tide, plain and with `otm_only=true`;
     - the 5-minute plain market tide, for the consistency check;
     - `net-flow/expiry` as above;
     - for H days without `spy_*`, `/stock/SPY/ohlc/1m`.
   - **Stored:** one parquet per day in `ml/data/market_tide/rest/` (gitignored), with a manifest.
   - **Not what showed live:** these are UW's reconciled values (see Risks).
2. **UW Full Tape in R2.** Covers 2026: 237 days, 2026-01-02 to 2026-12-10.
   - **Access:** read through `fulltape_connection(threads=4, memory_limit='6GiB')` in `ml/src/utils/r2.py`, as the credit-spread backtest does (`ml/src/spread_regime/extract.py`).
   - **Columns:** `executed_at`, `created_at`, `underlying_symbol`, `option_type`, `expiry`, `strike`, `price`, `size`, `premium` (if every layout has it; else price × size × 100), `tags`, `underlying_price`, `delta` and `canceled`.
   - **Side and security type:** the tape's `tags` carry both. The side is `ask_side`, `bid_side`, mid or no side. The security type is `etf`, `index` or else equity, as `security_type_expr` in `.claude/skills/uw-options-data-lake/scripts/uw_options_data_lake.py` shows.
   - **Per-side volume columns:** memory `feedback_uw_fulltape_vols_cumulative` says these are running totals per contract. So the side comes from each print's `tags`, never from those columns.
3. **The credit-spread backtest's output**, `ml/data/spread_regime/trades.parquet` (that spec's Phase 3). It supplies T4 in Phase 7, which waits for it.
4. **VIX1D daily open:** `ml/data/spread_regime/vix1d.csv`, already downloaded by the backtest.
5. **Neon.** Read-only, used only 05:00–18:00 CT:
   - **required for Phase 7:** `market_alerts`, the fires the owner saw (Phase 0 measures its coverage);
   - **optional:** the live `flow_data` tide rows and `flow_data_revisions`, to measure live values against final ones;
   - **optional:** `flow_ratio_monitor`, to check the rebuild's inputs against what the cron read;
   - **optional:** `spx_candles_1m`, for the price clock check.

### What the repo already stores (inventory of 2026-12-12; code read, row counts not re-measured)

**`flow_data`** (migration #4; UNIQUE(date, timestamp, source); columns `ncp`, `npp`, `net_volume`, `created_at`):

- **`market_tide` and `market_tide_otm`.**
  - **Writer:** `api/cron/fetch-flow.ts` polls `/market/market-tide?interval_5m=true` (plus `&otm_only=true`) every 5 minutes. It keeps only `rows.at(-1)` and stores it with INSERT … DO NOTHING.
  - **What a live row holds:** the still-open 5-minute candle, captured 20–90 s into its window, under UW's window label. It never changes after that (memory `project_flow_data_live_bugs_2026_11_06`).
  - The OTM values sit in plain `ncp`/`npp`.
  - **Dates:** rows start 2026-02-09 (`docs/tmp/research-data-inventory-2026-05-29.md`; migration #149's text). Every `flow_data` source is dark from 2026-07-23 to 09-04 (`docs/superpowers/specs/summer-gap-rebuild-2026-10-29.md`). That rebuild may have refilled some of those days, and refilled rows are not live captures.
- **`spx_flow`, `spy_flow`, `qqq_flow`:** `api/cron/fetch-net-flow.ts` sums `/stock/{T}/net-prem-ticks` 1-minute ticks into cumulative values and keeps one per 5 minutes, labeled at the window start.
- **`spy_etf_tide`, `qqq_etf_tide`, `zero_dte_index`:** upserted through `api/_lib/closed-buckets.ts`, labeled at the window end since 2026-11-09. ETF tide was zero from 04-02 to 11-06 (memory, same file), and most `zero_dte_index` rows are NULL.

**`flow_data_revisions`** (migration #206): an append-only log of every value a closed-bucket `flow_data` row has had (`spy_etf_tide`, `qqq_etf_tide`, `zero_dte_index`, `zero_dte_greek_flow`), with `seen_at` and `is_first`. Its first-seen values are what the live readers saw. The migration's text says `market_tide` and `market_tide_otm` are first-write-wins and are not logged.

**`flow_ratio_monitor`** (#25): the alerts' 1-minute input, from `/net-flow/expiry?date=…&expiration=zero_dte&tide_type=index_only`.

- It stores **absolute** NPP and NCP, so the sign is lost.
- Its `timestamp` is the cron's wall clock, not the tick time.

**`ws_net_flow_per_ticker`** (#121): uw-stream's `net_flow:<TICKER>` handler (`uw-stream/src/handlers/net_flow.py`), for about 86 tickers from `_LOTTERY_TICKERS` in `uw-stream/src/config.py`.

- It holds SPXW (added 2026-05-07), SPY and QQQ, but not SPX and no market-wide series.
- It stores per-tick deltas from 2026-05-04.

**Nothing in uw-stream subscribes to the `market_tide` channel:** `uw-stream/src/channel_registry.py` lists `net_flow:` only.

**No code rebuilds tide from the Full Tape.** The nearest pieces:

- `ml/src/nq_flow_leadership/flow_features.py` computes per-minute ask-minus-bid premium for six index tickers, from a 15-day local parquet. It has never been compared with `flow_data`.
- `scripts/build-flow-regime-baseline.py` sets side from `tags` (`ask_side` +1, `bid_side` −1). It was checked against `ws_option_trades` (ρ 0.99, 2 days).

**The earlier tide checks are small:**

- `ml/findings.json` `flow_reliability` (2026-04-17, 22 days): market tide's NCP sign matched the day's direction on 11 of 22.
- Fire-level direction-gate audits (migration #151's text): counter-trend Lottery fires did better than trend-aligned ones.
- The ratio check in Why.

So the stored tide is 5-minute, captured live, gapped and short. The study takes its series from REST history and the tape. It uses Neon only to measure the live-to-final gap, to check the alert rebuild and to check the price clock.

## Samples

- **2026 in-sample (IS):** 2026-01-02 to 2026-06-05, 107 days, the window every earlier tape study used. Discovery only.
- **2026 out-of-sample (OOS):** 2026-06-08 to 2026-12-10, 129 days once the 11-27 half day is excluded. **OOS is the headline.**
  - The tape studies in Why didn't use these days.
  - The ratio check in Why did, for two series. Its monitor days run to 2026-11-25, so for the ratio R on the 0DTE index (F5 and the alerts), OOS isn't fresh. The same study also tested market tide B > 0 at its 10:00 CT reading against the rest of the day (49% against 51% up), so the same applies to the opening-tide readings (F10, H10). The report says so beside each such result.
  - Every other series is fresh on OOS.
- **History (H):** every full trading day before 2026-01-02 that the REST plan serves (Phase 0 measures it). Used only to replicate results on UW-native series, never for discovery.
- **Day list:**
  - **2026:** the tape manifest's days.
  - **H:** the dates in `ml/data/spread_regime/vix1d.csv` (Cboe's trading days) from 2022-09-28 on. The repo's `src/data/marketHours.ts` starts only in 2025-04, and no calendar library is installed.
  - **Half days:** a fixed list in `rest.py`, with a test: 2022-11-25, 2023-07-03, 2023-11-24, 2024-07-03, 2024-11-29, 2024-12-24, 2025-07-03, 2025-11-28, 2025-12-24 and 2026-11-27.
  - **Backstop:** a day the list gets wrong still shows up through its minute count (`gappy`).
- **Excluded:**
  - every half day (2026-11-27 in 2026; in H, days such as 2024-11-29 and 2025-12-24), whose 12:00 CT close leaves too few minutes for the 60-minute and to-close targets;
  - 2026-12-11, which is after the window;
  - any day Phase 1, 2 or 3 flags, listed with its reason.

## Definitions (fixed before any result is seen)

All times are CT, and the session runs 08:30–15:00.

**Known time.** A print is _known_ at the later of its `executed_at` and `created_at` (UW's ingest time). Phase 0 measures the lag between the two and checks that `created_at` is usable on every layout. If it isn't, known time falls back to `executed_at`, and the report says so.

**Minute label.** A per-minute value labeled m covers prints known in [m:00, m+1:00), so it is available at m+1:00. REST values carry UW's own labels; Phase 0 and Phase 3 check what those mean.

**Decision time τ.** A clock time on a whole minute. A feature at τ uses only minutes labeled ≤ τ − 1, so only prints known before τ.

**Price.** P(c) is SPX at clock time c.

- It is the `underlying_price` (> 0) on the last non-canceled SPXW print with `executed_at` before c.
- It is missing if that print is more than 2 minutes before c.
- SPY works the same way, from SPY prints.
- In H, P(c) is the REST SPY close of the minute ending at c.
- Price features in P use the same rule, but by known time.

**Targets and latency.**

- **Headline:** the forward return over h is P(τ + 1 + h) ÷ P(τ + 1) − 1. The extra minute is the owner reading the dashboard and acting.
- **Ceiling:** P(τ + h) ÷ P(τ) − 1, no latency, reported beside it.
- **Dropped:** a target whose window ends after 15:00, or that needs a missing price.

**Side.** A print is ask-side or bid-side by its `tags`. Mid and no-side prints count only toward gross activity. Canceled prints are dropped.

**Tide rebuilt from the tape**, cumulative from 08:30 within each universe:

- NCP = Σ premium(call, ask) − Σ premium(call, bid).
- NPP = Σ premium(put, ask) − Σ premium(put, bid).
- NV = (call ask contracts − call bid contracts) − (put ask contracts − put bid contracts).
- NV′ = call contracts − put contracts, all sides. It is kept until Phase 3 shows which of NV and NV′ matches UW's numbers.
- OTM versions use only prints whose strike was above `underlying_price` (calls) or below it (puts) at the print.

**REST tide** is used in its cumulative form. If Phase 0 finds the REST values are per interval, they are summed from 08:30.

**Universes:**

- market: REST, and the tape's all tickers;
- index only, ETF only and equity only;
- 0DTE index: REST `net-flow/expiry`, plus two tape variants (as REST is believed to be, and with SPXW added). No PM-settled variant is needed: AM-settled index options stop trading the day before they expire, so every 0DTE print is PM-settled;
- SPX + SPXW;
- SPY;
- QQQ.

The sweep (Phase 5) gives every universe every feature it can compute. Each registered hypothesis names its own universe and source.

**Gross premium** (ask + bid + mid premium, both sides) exists only on the tape. REST publishes net values only, so REST universes use **net activity** = |NCP| + |NPP| in its place.

**Sign convention, matching UW's chart.**

- A rising NPP line means puts bought at the ask, which reads bearish.
- "NPP greater than NCP" means the raw value NPP > NCP: the red line sits above the green.
- The bull spread is B = NCP − NPP.

Example from the owner's 12-11 screenshot at 14:59: NCP +35M and NPP −330M give B = +365M, which is bullish. NV was −150K, which is bearish, so premium and volume disagreed.

### Feature families (per universe; Phase 4's code fixes the full list before any target is read)

| Family                    | Features                                                                                                                                                                                                                | Owner question it serves                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| F1 levels                 | NCP, NPP, NV, B; OTM versions                                                                                                                                                                                           | Q3 "NCP over X"                                |
| F2 normalized levels      | percentile against the same minute of the prior 20 sessions; net tilt = B ÷ net activity (every universe); tilt = B ÷ gross premium so far (tape only); z-score against the trailing 20-session same-minute mean and SD | Q3, comparable across days and through the day |
| F3 slopes                 | ΔX over k ∈ {1, 5, 15, 30} min for X ∈ {NCP, NPP, NV, B}, raw and divided by the trailing same-minute SD of ΔX                                                                                                          | Q1 "increasing NPP", Q2 "slope of volume"      |
| F4 acceleration           | Δₖ(X) − Δₖ(X) one window earlier                                                                                                                                                                                        | "things like that"                             |
| F5 relations              | sign of B; ratio R = \|NPP\| ÷ \|NCP\| (the alerts' ratio); bounded put share S = \|NPP\| ÷ (\|NPP\| + \|NCP\|); OTM share of premium                                                                                   | Q1 "NPP > NCP"                                 |
| F6 divergences            | premium against volume (B and NV of opposite sign, as levels and as slopes); tide against price (Δₖ B against the k-minute SPX return; H6's high/low form)                                                              | Q1 "even though volume is positive"            |
| F7 events                 | B crosses zero (the NCP and NPP lines cross); NV crosses zero; B makes a new session high or low; the rebuilt `ratio_roc` and `ratio_surge` fires                                                                       | crosses seen on the dashboard                  |
| F8 trade size (tape only) | average premium per print per side; share of net premium from prints over $250k; multi-leg share                                                                                                                        | who is trading                                 |
| F9 breadth                | sign agreement of B across SPX + SPXW, SPY, QQQ and market; index B against equity B                                                                                                                                    | `feedback_hunt_flow_in_spy_qqq`                |
| F10 day-level             | B, NV and net tilt at 09:00 and 09:30                                                                                                                                                                                   | opening tide as a day forecast                 |

**Same-minute baselines** (F2, the SD-scaled slopes in F3, H6 and H12):

- **Window:** the prior 20 sessions in the sample's day list, with excluded days left out of the count.
- **Minimum:** with fewer than 10 prior sessions, the feature is missing.
- **Warm-up:** REST series warm up on H's late-2025 days. Tape series have no earlier days, so their baseline features are missing on 2026's first 10 sessions.

**Price baseline (P):**

- SPX returns over 1, 5, 15, 30 and 60 minutes, and since the open;
- realized volatility over the last 30 minutes;
- the range so far;
- the time of day, as indicators for the thirteen 30-minute blocks from 08:30–09:00 to 14:30–15:00;
- the VIX1D open.

**Why blocks, not a linear minute.** Intraday activity and range are U-shaped: busy at the open and the close, quiet at midday. A linear minute-of-day term can't absorb that shape, so any activity feature would "explain" the residual just by tracking the clock.

**Early in the day**, a lookback longer than the time since 08:30 uses the minutes since 08:30. At 09:00, for example, the 60-minute return is the return since the open, and realized volatility covers 30 minutes. The block indicators let the fit tell those cases apart.

**VIX1D before April 2023.** Cboe's file holds only a close on its first 222 rows: OPEN equals CLOSE and HIGH equals LOW through 2023-03-31. An "open" read from those rows would be the day's close, which is look-ahead. On those days, P uses the prior day's VIX1D close instead.

Tide counts only if it adds to P.

### Targets

- **T1:** the forward SPX return over h ∈ {5, 15, 30, 60} minutes, from every decision point. Also the return to 14:30 and to the 15:00 close, from the fixed decision times 09:00, 10:00 and 11:00 only, one point per day at each.
- **T2:** the sign of T1.
- **T3:** the forward range (high − low) ÷ price over the same windows, plus the largest up move and the largest down move separately.
- **T5:** the SPY versions of T1–T3. They run in H, and on 2026 too, so H results have a like-for-like 2026 comparison.

T4, the spread-breach target, lives in Phase 7.

## Statistics (fixed before any result is seen)

### Decision points

For a target over h minutes, a day's points are τ = 08:45, 08:45 + h, 08:45 + 2h, …, keeping each point with τ + 1 + h ≤ 15:00. For h = 5 the last is 14:50; for h = 60 it is 13:45. The points don't overlap, so no two share a forward return. The to-14:30 and to-close targets use only their fixed times: 09:00, 10:00 and 11:00, plus 09:30 for H10.

Event tests start earlier. The alerts can fire from the first session minutes: `isSessionTick` in `monitor-flow-ratio.ts` accepts readings from 08:30, so the first comparison is in minute 08:31. An event in minute m ≥ 08:31 counts at τ = m + 1, so the earliest event point is 08:32. See "Event and state tests".

### Correlations ("IC")

- **Primary statistic:** the pooled Spearman correlation over all (day, point) pairs in the sample.
- **Interval:** the 90% interval comes from a moving-block bootstrap over days. It uses blocks of 5 trading days and recomputes the pooled correlation on each resample. It runs only for the registered tests and for sweep cells that survive BH on IS, which bounds the compute (Phase 5).
- **p-value:** each day's mean of the product of globally standardized ranks, z(rank x) · z(rank y), forms a daily series. A Newey–West t-test with 5-day lags on that series gives the p-value. It allows for neighbouring days sharing a regime.
- **Robustness line:** the mean of per-day Spearman correlations, over days with ≥ 4 points.

### Incremental IC

- **Fit:** an OLS of the target on P, fit on IS once per target and h.
  - **Range targets (T3)** are fit as log range on P with log realized volatility in place of realized volatility. Range is right-skewed, and a linear fit would under-predict it on busy days, exactly when activity is high.
- **Residual:** that fit gives the residual of the target on both IS and OOS.
- **Incremental IC:** the pooled Spearman correlation of the feature with that residual.

### Event and state tests

These cover H1, H4–H6, H11–H13 and the alert fires.

- **Events:** an event in minute m ≥ 08:31 is counted at τ = m + 1. Further events of the same type within the next h minutes are skipped, so no two overlap.
- **States:** a state test (such as H1's condition) uses the non-overlapping decision points at which the state holds.
- **Matched control:** the mean forward return over every panel minute in the same 30-minute clock window, across that sample's days. The first window is 08:31–08:59, since the panel holds every minute from 08:31 (Phase 4).
- **Effect:**
  - the event's forward return minus its matched control;
  - averaged within each day, then across days, so a day counts once;
  - in percent of SPX and in points.
- **Interval and p-value:** both come from the day-block bootstrap: the percentile interval, and twice the share of resamples on the far side of zero.
- **Hit rate:** the share of events whose forward return has the predicted sign, against the matched controls' share.

### Multiple tests

- **Families:** Benjamini–Hochberg at q = 0.10 within each family: H1–H14 (every cell of every hypothesis, counted and printed by the code), the sweep, and the alerts.
- **Every test reports:**
  - n in days;
  - the effect in trade units with its interval;
  - the q-value;
  - its incremental IC over P.

### Verdicts

- **Run order:** each test runs on IS and then once on OOS, with no retuning in between.
- **The result:** the OOS verdict, against the practical gates in the thresholds table.

## Hypotheses (registered before any result)

Unless a hypothesis says otherwise, it runs on the **REST market tide** (all options, with the OTM series where named) against SPX in 2026, and replicates on H against SPY. A hypothesis that names a tape universe has no H replication.

**H1 (owner Q1): premium against volume.**

- **State:** ΔNPP over k > 0, NPP > NCP and NV > 0, in the REST market universe.
- **Claim:** the forward return over h falls below its matched control.
- **Mirror (H1′):** ΔNCP > 0, NCP > NPP and NV < 0 predicts a rise.
- **Grid:** k ∈ {5, 15, 30} × h ∈ {15, 30, 60}, 9 cells per direction and 18 in all.

**H2 (owner Q2): volume slope against premium slope.** For each h ∈ {15, 30, 60} and k ∈ {5, 15, 30}:

- compute the OOS pooled IC of ΔNV over k and of ΔB over k;
- test the difference in their strength with a day-block interval and a Newey–West p on the daily rank-product series' difference.

**Strength** is |IC| on OOS, provided the OOS sign matches the IS sign; a feature whose sign flips scores 0. So a steady contrarian signal (IC −0.04 on both samples) beats a weaker trend signal (+0.02). The answer says which slope is stronger, and whether either beats zero.

**H3 (owner Q3): an NCP threshold.**

- **Test:** put NCP's same-minute percentile (F2) into deciles, and check whether the forward 30-minute return rises across them.
- **Statistic:** the Spearman correlation of decile rank with return, under the IC statistics above.
- **The threshold X:** the decile edge with the largest IS effect. Only that one X is tested on OOS.
- **Dollar thresholds** ($100M, $250M, $500M) are reported as description only, because dollar levels drift as volume grows.

**H4: line crosses.** B crossing zero upward is followed by a positive 15- and 30-minute excess return, and crossing downward by a negative one.

**H5: net-volume zero crosses.** As H4, for NV.

**H6: tide against price.**

- **Setup:** SPX sets a new session high in minute τ − 1, while B sits at least 1 same-minute SD below its own session high. The SD is that of B at that minute over the prior 20 sessions.
- **Claim:** the next 30 minutes underperform.
- **Mirror:** at session lows.

**H7: acceleration beats slope.** For X ∈ {B, NV}, at matching k ∈ {5, 15, 30} and h ∈ {15, 30}, F4 is stronger than F3. Strength is measured as in H2.

**H8: OTM conviction.** The OTM bull spread B_OTM = NCP_OTM − NPP_OTM, divided by the all-options net activity, has a positive IC at h = 30.

**H9: tide forecasts range.** Two universes, each feature taken as its same-minute percentile (F2), so the clock can't drive it:

- REST market: |ΔB| and net activity, each over 15 minutes;
- the tape's SPX + SPXW: |ΔB| and gross premium, each over 15 minutes.

Each has a positive incremental IC with the forward 30- and 60-minute log range (T3), which makes 8 cells. The residual comes from P, which includes log realized volatility and the time-of-day blocks. The tape cells don't replicate on H.

**H10: opening tide.**

- **Inputs:** B and net tilt at 09:30 (F10).
- **Claim:** they correlate with the return from 09:31 to the close and with the log range from 09:31 to 14:30, across days. The 09:31 start is the one-minute latency.
- **Data:** one value per day.

**H11: persistence.** B rising in each of the last 3 non-overlapping 5-minute windows is followed by a positive 15-minute return. B falling in each is the mirror.

**H12: mean reversion at extremes.** When B sits above the 95th same-minute percentile (F2), the next 60 minutes underperform. Below the 5th, the mirror.

**H13: breadth.** When all four B signs agree, the forward 30-minute return takes that sign more often than when they disagree. The four are the tape's SPX + SPXW, SPY and QQQ, and the REST market. This is 2026 only: it needs the tape, so it doesn't replicate on H.

**H14: tide leads price.**

- **Claim:** in the lead-lag analysis (Phase 5), the correlation of 1-minute ΔB with SPX returns at lags +1 to +5 (tide first) is positive. It is also larger than at lags −1 to −5 (price first).
- **Cells:** REST market ΔB, and the tape's SPX + SPXW ΔB.
- **Condition:** the REST cell counts only if Phase 3's tide clock check finds a clear lag for the REST labels. A one-minute offset between tide and price would create or hide a lead on its own. The tape cell uses known time and executed time directly, so it needs only the price check.

## Phases

Each phase ships on its own and ends with its tests passing and a commit. All code lives under `ml/src/market_tide/`. No nightly watch path covers it: `nightly/README.md` lists specific files.

**Hours.** Two clock rules, each checked by the script itself:

- **UW REST and the tape:** every step that calls UW REST or reads the tape runs outside weekday 08:00–15:30 CT. The script checks the clock before each day's batch and stops inside that window.
- **Neon:** every Neon read (Phase 0's coverage probe, Phase 3's checks and `alerts.py pull-logged`) refuses to start between 18:00 and 05:00 CT, while Neon sleeps. Each gets a test.

**UW request cap.** REST calls are made one at a time.

- **The limit:** UW allows 3 in-flight requests per account (`api/_lib/uw-429-kind.ts`).
- **Who shares it:** the Vercel crons coordinate through the Redis semaphore `UW_CONCURRENCY_CAP` = 3 (`api/_lib/uw-concurrency.ts`). The nightly service and local scripts don't take part in it.
- **The worst case:** the crons hold all 3 slots and this script adds a fourth. UW enforces the limit softly (the `unusual-whales-api` skill's probe: 5 in flight drew no 429s), and an extra request outside trading hours is rare.
- **Backoff:** the script backs off on a concurrency 429, so the cost of a collision is a retry, not a lost day.

### Phase 0: probes (scratch only; results recorded in this doc as "As built")

**REST:**

- the earliest date the plan serves for 1-minute market tide, `otm_only`, `net-flow/expiry` and `/stock/SPY/ohlc/1m`;
- whether old days carry `spy_*`;
- the actual `interval_5m` default;
- whether the REST tide values are cumulative or per interval, from the 1-minute and 5-minute responses of five days spread across the served history;
- on the same five days, which 1-minute label lines up with a 5-minute label, and how far apart the two series sit there. UW's docs say a candle "starts at timestamp", so a cumulative 5-minute label L would match the 1-minute label L + 4. This sets Phase 1's alignment and tolerance;
- what a request before the plan's window returns (for example a 403 `historic_data_access_missing`), so Phase 1 can mark those days;
- `net-flow/expiry`'s cadence.

**Neon** (daytime, read-only): `market_alerts` rows of types `ratio_roc` and `ratio_surge`. Record the first date, the fire count by month, and which columns carry the fire time, type and direction. Phase 7 needs them.

**Tape**, on one day per layout:

- the `tags` values for side, security type and multi-leg, and how often each appears;
- whether every layout has `premium` and a usable `created_at`;
- the distribution of `created_at − executed_at`;
- the share of prints that are mid or no-side;
- the index roots seen in 0DTE prints, and that none is an AM-settled root (SPX, NDX or RUT on its expiry day).

**Cost:** the size of one day's market-wide read (bytes, seconds), to plan Phase 2's run.

### Phase 1: REST history

**Files:**

- **Create** `ml/src/market_tide/rest.py` and `ml/tests/test_market_tide_rest.py`.
- **Modify** `ml/conftest.py` and `scripts/conftest.py` together. Their guard sections must stay identical (`scripts/test_guard_twins.py` fails if they drift). Three changes:
  - add `UW_API_KEY` to `_STORE_ENV_NAMES`, so the guard drops it from what `load_env` reads out of the repo-root `.env` (as built 2026-12-21: it went into its own `_API_KEY_ENV_NAMES`, which the env scrub (`BLOCKED_ENV_NAMES`) and the loader wrap (`_LOADER_DROPPED_NAMES`) both use, in `ml/conftest.py` and `scripts/conftest.py`);
  - (done 2026-12-13, commit 52b62d285: `("src.utils", "load_env")` is in `_ENV_FILE_LOADERS`, so modules that import `from src.utils import load_env` get the wrapped loader too);
  - refuse any connection to `api.unusualwhales.com`, so a test can't reach UW even without the key.
- **Extend** `ml/tests/test_no_database_guard.py` with a case for each change.

**Per day and endpoint:**

- fetch each endpoint listed under Data;
- run the checks below;
- write one parquet per (day, endpoint) and a manifest row with its status, and resume from the manifest.

Statuses belong to a (day, endpoint), never to a whole day. So a day on which `net-flow/expiry` isn't served still counts for the market-tide hypotheses.

**Which statuses each use needs:**

- **Market-tide hypotheses:** `ok` for the plain market tide, and for the OTM tide where a hypothesis names it.
- **The alerts:** `ok` for `net-flow/expiry`.
- **Prices in H:** `spy_*` present, or `ok` for `/stock/SPY/ohlc/1m`.
- **Where H starts:** separately for each endpoint, at its earliest `ok` day.

**Statuses:**

- **`malformed`**, from `assertUsable` in `scripts/_lib/flow-data-backfill.mjs`. Nothing is written. It is retried on the next run, at most 3 runs, and is then marked `failed` and listed. Two cases:
  - rows came back, but none falls on the requested date (UW ignored `date=`);
  - 10 or more rows, and every premium is zero.
- **`error`:** a 5xx or a timeout after 3 attempts with backoff inside the run. Nothing is written, and it is retried under the same 3-run limit.
- **`not_served`:** the plan's window doesn't reach the date (the response Phase 0 found, such as a 403 `historic_data_access_missing`). Nothing is written, and it is never retried.
- **`gappy`:** written, never retried, and dropped from the samples for that endpoint. It means fewer than 380 of the 390 minutes in 08:30–15:00, and its gaps are listed.
- **`interval_mismatch`** (plain market tide only): written, never retried, and dropped. It means more than 2 of the day's 78 five-minute boundaries miss Phase 0's tolerance at Phase 0's alignment. Fewer misses leave the day `ok` with the misses recorded.
- **`ok`:** everything else.

**Key and client:**

- The key is read through `utils.load_env` (so the test guard can drop it) and never printed.
- Requests send a named `User-Agent` (memory `feedback_uw_blocks_python_urllib_ua`).
- Calls are made one at a time, and the clock check above runs before each day.

**Tests:**

- parsing a recorded response;
- each status on its case, including a half-day-length series (`gappy`, written, not retried), a `malformed` day turning `failed` on its third run, and a 5xx turning `error`;
- one endpoint `not_served` while another is `ok` on the same day, and both kept;
- the half-day list;
- the 5-minute alignment, on a recorded pair;
- a 429 backing off;
- the manifest resuming;
- the hours guard refusing to start inside the window;
- the key never reaching a log line.

### Phase 2: the tape flow cube

**Files:**

- **Create** `ml/src/market_tide/cube.py` and `ml/tests/test_market_tide_cube.py`.
- **Modify** `ml/src/spread_regime/extract.py` and `ml/tests/test_spread_regime_extract.py`.

**Reuse from `extract.py`:**

- **Why not `normalize` as written:** it keeps only `TAPE_COLUMNS` and raises when one is missing. That drops `tags`, `created_at` and `premium`, which the cube needs, and it requires columns the cube doesn't read (`nbbo_bid`, `gamma`, `implied_volatility`, `open_interest`).
- **What moves:** its `executed_at` handling (naive or tz-aware → tz-aware UTC) moves into a function of its own in `extract.py`. `normalize` calls it, and so does the cube's own normalizer in `cube.py`. Its existing tests stay green, and it gains one for the new function.
- **`check_time_zone`:** the cube runs it on the day's SPXW subset, with the `is_0dte` and `ct_ts` columns that function expects.
- **DuckDB:** the `TimeZone` is set to `'UTC'`, as `extract.py` does.

**Per day:** one pass over the tape builds a per-minute cube, by known-time minute. Its dimensions:

- side (ask, bid, mid or none);
- call or put;
- security type;
- expiry bucket (0DTE, 1–7 DTE, later);
- OTM or ITM;
- ticker group (SPX, SPXW, SPY, QQQ, other);
- multi-leg or not (by the tag Phase 0 finds);
- premium bucket (< $25k, $25k–$250k, > $250k).

Measures: premium, contracts, prints, and Σ size × delta × 100. Every tide in the Definitions is a sum over cube cells.

**Price:** also write SPX and SPY by `executed_at`: per minute, the last print, the high and the low of `underlying_price` (Phase 7 needs the high and low for strike touches). Flag the minutes where P is missing. For example, 2026-12-07 has no SPXW spot before about 09:20.

**Run:** one process, resumable per day with an ETag manifest, as `extract.py` does, under the hours rule above.

**Tests**, on synthetic prints:

- side from `tags`;
- canceled prints dropped;
- OTM judged at the print's `underlying_price`;
- security type and multi-leg;
- a late print (`created_at` 3 minutes after `executed_at`) lands in the cube at its known minute and in the price at its executed minute;
- minute bucketing in CT, with a print at m:59.999 landing in m;
- the 0DTE bucket;
- both tape layouts (39-column tz-naive UTC through 05-01, and the later ones);
- a flagged price gap;
- a tide rebuilt from the cube equals one computed print by print.

### Phase 3: validation

**Files:** **create** `ml/src/market_tide/validate.py` and `ml/tests/test_market_tide_validate.py`.

**Market tide**, on each 2026 day:

- Correlate the 1-minute increments of the tape-built tide (NCP, NPP, NV and NV′) with REST. Report the median per-day correlation and the level ratio (tape ÷ REST at 15:00).
- Try three universe definitions: all tickers; all minus index; all minus multi-leg. Keep the one that matches best.

**0DTE index**, the same against REST `net-flow/expiry`:

- Compare two tape variants: as REST is believed to be (index, 0DTE, no SPXW), and with SPXW.
- The better match settles the `RATIO_PREMIUM_MIN` comment's claim that SPXW is excluded.
- Daytime only, also compare against the alert readings stored in `flow_ratio_monitor`. That table stores absolute values under wall-clock stamps, so the match is on |NPP| and |NCP| at the nearest minute.

**Gate:** if the best median increment correlation is below 0.8, every tape universe is labeled "tape tide" in the report. Results on it are claims about the tape, not about UW's dashboard. UW-native hypotheses run on REST either way.

**Price clock check:**

- **SPY:** compare the tape's SPY P(c) with REST `spy_close` at lags −1, 0 and +1 minutes, on the 2026 days that carry `spy_*`. This sets how a REST SPY candle label maps to clock time, which H's prices rely on.
- **SPX (daytime):** compare the tape's SPX with Neon `spx_candles_1m` closes the same way.
- **What counts:** the best-matching lag sets the label mapping, and the Definitions use it.

**Tide clock check.** `spy_close` sits in the same REST row as the tide by construction, so it can't show when the tide's prints happened. The tape can:

- **Test:** run the market tide increment correlation above at lags −1, 0 and +1 minutes. Compare REST label L with the tape's minutes by executed time, and separately by known time.
- **Mapping:** the lag with the highest median per-day correlation sets which minute a REST label covers. The Definitions use it.
- **Ambiguous case:** if no lag beats the others by at least 0.1 in median correlation, the REST clock is ambiguous. H14's REST cell is then reported as not counted, and the lead-lag curve for REST is shown with that warning.

**Restatement check** (daytime, optional):

- **Rows:** use only live `flow_data` `market_tide` rows, those with 0 ≤ `created_at` − `timestamp` ≤ 5 minutes. Rows refilled later fall outside that, including any the summer-gap rebuild wrote.
- **Comparison:** each such row holds the open candle at its capture. Let m be its `created_at` minute. Compare the row with the REST cumulative values at minutes m − 1 and m, after converting both to the same form.
- **Reported:** the share of rows outside that bracket, and the median and 95th percentile of the distance.
- **0DTE index:** these rows can't be bracketed the same way.
  - **Why:** they are closed-bucket rows, stored under the bucket's end time T and holding the value of its last minute. Each is first written at least 90 s after the bucket closes (`FINAL_LAG_MS` in `api/cron/fetch-zero-dte-flow.ts`).
  - **Method:** compare each `flow_data_revisions` first-seen row with the REST `net-flow/expiry` value at minute T − 1.
  - **Rows:** only those from 2026-11-09 on, when window-end labels began. Before the 11-07 fix most rows are NULL (memory `project_flow_data_live_bugs_2026_11_06`), so this is about a month of rows.
- **What a large gap means:** every REST result overstates what showed live, and the report says so up front.
- **Why it's a first measurement:** `/market/market-tide` is on neither the `unusual-whales-api` skill's "restates" list nor its "stable" list.

**Tests:** the increment correlation on a fixed input, the lag finder (including the ambiguous case), the bracket check, and the live-row filter.

### Phase 4: features and targets

**Files:** **create** `ml/src/market_tide/features.py` and `ml/tests/test_market_tide_features.py`.

**The panel:** every minute from 08:31 to 14:58, with every feature and target, written to `ml/data/market_tide/panel.parquet`.

- UW-native features come from REST.
- Tape universes come from the cube.
- Features whose lookback reaches before 08:30 use the minutes since 08:30, as P's do.
- Phase 5 picks its points from the panel: from 08:45 for feature tests, from 08:31 for event tests, under the decision-point rule in Statistics.

**Tests:**

- **Point in time:** no feature at τ reads a minute labeled ≥ τ, or a print known at or after τ. The test poisons every later minute and checks that every feature is unchanged.
- **Same-minute baselines** use only earlier days.
- **Target alignment:** with and without latency, and a window that runs past 15:00 is dropped.
- **Ratio rules:** the |NCP| < 1000 rule and the 9999.9999 cap match `monitor-flow-ratio.ts`.

### Phase 5: lead-lag, registered hypotheses, sweep

**Files:** **create** `ml/src/market_tide/analysis.py` and `ml/tests/test_market_tide_analysis.py`.

**Lead-lag:**

- **What:** per day, the cross-correlations of 1-minute ΔNCP, ΔNPP, ΔNV and ΔB (REST market tide, and the tape's SPX + SPXW) with SPX 1-minute returns, at lags −30 to +30.
- **Averaging:** averaged over days, with day-block intervals.
- **Why first:** it answers whether tide leads, lags or moves with price before any rule is tested.

**Hypotheses:** H1–H14 as registered.

**Sweep:**

- **Grid:** every feature × universe × h × time block (08:45–10:00, 10:00–12:00, 12:00–14:30), with the IC statistics above.
- **Selection:** BH runs over the whole sweep on IS, on the Newey–West p-values, which need no resampling. Survivors are re-tested on OOS for the same sign and the practical gate.
- **Compute:** a sweep cell gets its bootstrap interval only if it survives BH on IS. Before the bootstrap loop, the script prints the cell count and a timing estimate, under the same 2-hour stop as Phase 6.
- **History:** survivors on UW-native series also run on H, with SPY.

**Tests:**

- the pooled IC and the Newey–West p on a fixed input;
- the block bootstrap;
- BH;
- the event study's matched controls and the overlap skip;
- the incremental-IC residualization (the IS fit is applied to OOS unchanged);
- the "too few days" case (< 10 days → no interval).

### Phase 6: machine learning

**Files:** **create** `ml/src/market_tide/model.py` and `ml/tests/test_market_tide_model.py`.

**Models:** gradient-boosted trees (XGBoost 3.4.1, installed, `nthread=4`). Each target (T1 at h = 15 and 30; T3 at h = 30) gets two: P only, and P + every tide feature.

**Walk-forward:**

- Train on all earlier months and test on the next month, starting with the first OOS month.
- Within a day, drop training rows whose target window overlaps the test rows.
- Hyperparameters are fixed on IS by an inner time-ordered split and never retuned on OOS.

**Metric:** the OOS pooled IC gain of P + tide over P, with a day-block interval.

**Permutation null:**

- **What:** reassign each day's tide features to a different day of the same sample, keeping minute of day, and retrain. Repeat 50 times.
- **What counts:** the real gain must beat the null's 95th percentile.
- **Timing guard:** before the loop, the script times one fit, multiplies it out, and prints the estimate. It stops if that exceeds 2 hours unless it is re-run with `--long`.
- **Hours:** it runs under the same rule as the tape read.

**SHAP:**

- **What:** the top features and the top pairwise interactions of the P + tide model.
- **Status of an interaction it finds:** **exploratory**, because OOS was used to find it. It becomes a claim only if it holds on H (for UW-native series) or on days after 12-10.

**Stop rule:** if Phases 5 and 6 find nothing that clears the gate on OOS, the report says so and no further variants are mined. Earlier studies drew the same line (`project_0dte_put_share_downday_signal`: "stop mining variants").

**Tests:**

- **Walk-forward splitter:** no test row's day appears in training, and the within-day purge holds.
- **Permutation harness:** checked on a tiny synthetic set where the true signal is known.
- **Timing guard:** stops on an over-budget estimate.

### Phase 7: grading the P/C ratio alerts (needs the backtest's `trades.parquet`)

**Files:** **create** `ml/src/market_tide/alerts.py` and `ml/tests/test_market_tide_alerts.py`.

**Two sets of fires.**

- **Logged fires (headline where they exist).** These are the `market_alerts` rows of types `ratio_roc` and `ratio_surge`, read once in daytime by `alerts.py pull-logged` (read-only) into a local, gitignored parquet. They are what the owner actually saw. The live reading differs from a rebuild on final data in four ways:
  - `fetchLatestFlowTick` takes the newest non-null tick, which can be the minute still forming;
  - the cron runs after `cronJitter`;
  - `detectRatioROC` compares with the last stored row older than `NOW()` − 30 s, and `detectRatioSurge` with the row at `NOW()` − 5 minutes, both by wall clock, and from 2027-01-01 within the age limits under "Rule versions";
  - `/net-flow/expiry` is on the `unusual-whales-api` skill's "suspect, restates" list.
- **Rebuilt fires.** Rebuild `ratio_roc` and `ratio_surge` minute by minute from REST `net-flow/expiry`, the alerts' own input, with the tape's better 0DTE index variant as a cross-check. The rebuild covers the months before logging began, and it gives the alternatives below a like-for-like baseline. The port:
  - **Thresholds:** those in `api/_lib/alert-thresholds.ts`: `RATIO_ROC_MIN_DELTA` 2.0, `RATIO_ROC_PREMIUM_MIN` $500k, `RATIO_LOOKBACK_MINUTES` 5, `RATIO_DELTA_MIN` 0.7 and `RATIO_PREMIUM_MIN` $1M.
  - **Critical cut:** 0.9, which `detectRatioSurge` in `api/cron/monitor-flow-ratio.ts` hard-codes rather than reading from that file.
  - **Comparison rows:** as the live queries choose them. ROC compares with the latest earlier minute with a non-null ratio, and surge with the latest non-null-ratio minute at least 5 minutes earlier. From 2027-01-01, ROC uses only the minute before, and surge only a minute 5 or 6 back. A reading with |NCP| < 1000 is stored with a NULL ratio, so it is skipped as a comparison row. Ratios are rounded to 4 decimals, as the DECIMAL(8,4) column stores them.
  - **Also ported:** `classifyDirection`, the dedupe in `writeAlertIfNew`, and the per-type cooldown (`isOnCooldown` in `api/_lib/alerts.ts`, `COOLDOWN_MINUTES` 5).
- **Rule versions** (`git log` on `api/_lib/alert-thresholds.ts` and `api/cron/monitor-flow-ratio.ts`):
  - 2026-04-02: the surge alert launched, with a $5M premium floor;
  - 04-07: the floor dropped to $1M;
  - 04-14: `ratio_roc` was added;
  - 04-16: the near-zero denominator guard was added;
  - 04-28: `cronJitter` was added;
  - 11-07 and 11-08: the cron began reading only today's session ticks and the newest tick;
  - 2027-01-01: each comparison got an age limit, 90 s for `ratio_roc` and 6.5 minutes for `ratio_surge`; before that there was none.

  Today's thresholds and the denominator guard have been in force since 04-16, and the port applies the age limits only from 2027-01-01, so it matches the logged fires from 04-16 on. Fires from 04-02 to 04-15 ran under older rules: they are counted and left out of the grade.

- **Agreement:** the share of logged fires from 04-16 on that the rebuild reproduces within ±2 minutes, with the same type and direction. It is reported separately for 04-16 to 11-06 and for 11-09 on, because the reading mechanics changed between them. Fires are matched on minute and ratio, not on sign: `flow_ratio_monitor` stores absolute values under wall-clock stamps.
  - **Below 70%:** results on rebuilt fires are labeled "rebuilt alert, not the live one". The verdict on the live alert rests on the logged fires alone, with their n stated.
- **`combined` alerts.** While `monitor-iv` existed, a surge could also write a `combined` alert ("Tighten all stops immediately"), through `checkForCombinedAlert(today, 'ratio_surge')` in `api/_lib/alerts.ts`. That ended when the IV stack was removed on 2026-04-30 (8adc47447). Those in the graded window (04-16 to 04-30) are graded with their surge's direction and reported on their own, as description only.

**T4, the spread target.** Use the backtest's 09:00, 10:00 and 11:00 entries.

- **Inputs:** each spread's short strikes and entry time come from `trades.parquet`. The backtest's Phase 3 (`simulate.py`) writes them; Phase 7 waits for it.
- **Exit policy:** the backtest's primary one, the hold to 14:30. A spread is "open at f" if it was entered at or before f. Its P&L is the 14:30 hold's.
- **A touch:** SPX reaching the short strike in some minute. The test uses that minute's SPXW `underlying_price` high for the call short and its low for the put short (Phase 2's price series).
- **The outcome:** whether a touch happens before 14:30, and the spread's P&L.

**Grade:**

- **Timing:** fires by time of day. This tests the unverified observation that they cluster near the open, where the ratio's small denominator makes it jumpy.
- **Price after a fire:** the forward SPX return and range after each fire, by direction, under the event tests above.
- **Spread after a fire:**
  - **What qualifies:** each fire at minute f, at each entry e ≤ f whose spread on the fire's side is open and untouched at f. That is the put spread for BEARISH and the call spread for BULLISH.
  - **The outcome:** a touch in (f, 14:30].
  - **The control:** the same entry's spread at the same clock minute f on the sample's other days, where it is also open and untouched at f and no fire of either type came in [f − 30, f].
  - **Which fires the control filter uses:** the same set being graded. A grade of logged fires uses only days from 04-16 on, so a day before logging began can't pass as "no fire". A grade of rebuilt fires uses the rebuilt fires on every day.
  - **The effect:** the touch rate after fires minus the control's, averaged within each day and then across days, with the day-block interval.
  - **Why so strict:** a fire that comes after the touch, or on a day already moving hard, can't be credited with predicting it.

**Three registered alternatives,** with thresholds set on IS and tested once on OOS:

- (a) bounded put share S over a rolling 15-minute window, against its same-minute percentile;
- (b) the current rules with thresholds set per time block;
- (c) a sign-aware relabel: keep the current fires, but label each by the sign of the 0DTE index ΔB over the lookback rather than by the ratio's direction. This follows the ratio check's finding that high ratios were mostly put selling.

**Out of scope:** any change to the live alert. That would be its own spec and an owner read, since alert scores are trade math.

**Tests:**

- port the detector cases in `api/__tests__/monitor-flow-ratio.test.ts` as fixtures, and check that the rebuilt detector agrees on each;
- the hard-coded 0.9 critical cut, and the 5-minute cooldown;
- the logged-to-rebuilt matcher (±2 minutes, type and direction);
- the spread grade: a fire after the touch is excluded, and a control minute with a fire in the 30 minutes before it is excluded;
- a touch found from the minute's high or low but not from its last print;
- alternative (c)'s relabel on a put-selling case.

### Phase 8: report

**Files:** **create** `ml/src/market_tide/report.py` and `ml/tests/test_market_tide_report.py`.

**The report:** `docs/tmp/market-tide-study-<run date>.md`, force-added so it is tracked.

- It holds aggregates only.
- It leads with plain language and one worked example.
- It answers the owner's three questions first, one line each.
- Beside every result on the 0DTE index ratio, it notes that OOS overlaps the earlier ratio check.

**A local companion with per-day tables:** `docs/tmp/market-tide-study-<run date>-days.md`, never force-added.

**Plots** in `ml/plots/market-tide/`, aggregates only:

- the lead-lag curve;
- forward return by decile for H3;
- the alert-fire histogram by time of day.

**Afterwards:** findings worth keeping go to memory through the research index.

## Thresholds and constants

| Name                               | Value                                                                                                                                                                                                                         | Source                                                                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Decision latency                   | 1 minute (0 reported as a ceiling)                                                                                                                                                                                            | author; open question 1                                                                                          |
| Decision points                    | from 08:45 (feature tests) or 08:31 (event tests) to the last τ with τ + 1 + h ≤ 15:00, non-overlapping per h; to-14:30 and to-close at 09:00, 10:00 and 11:00                                                                | author: 15 minutes of tide before the first feature test; the alerts can fire from 08:31; the backtest's entries |
| Price staleness                    | last print ≤ 2 minutes before c                                                                                                                                                                                               | author                                                                                                           |
| Slope windows k                    | 1, 5, 15, 30 minutes                                                                                                                                                                                                          | author                                                                                                           |
| Horizons h                         | 5, 15, 30, 60 minutes; to 14:30; to 15:00                                                                                                                                                                                     | author                                                                                                           |
| Same-minute baseline               | prior 20 sessions, excluded days not counted; missing below 10                                                                                                                                                                | author                                                                                                           |
| Large print                        | net premium > $250k                                                                                                                                                                                                           | author                                                                                                           |
| H6 divergence                      | B ≥ 1 same-minute SD (prior 20 sessions) below its session high                                                                                                                                                               | author                                                                                                           |
| REST statuses, per (day, endpoint) | `malformed` (wrong day; all-zero at ≥ 10 rows) and `error` (5xx or timeout after 3 attempts) retried up to 3 runs; `gappy` below 380 of 390 minutes; `interval_mismatch` above 2 of 78 boundaries outside Phase 0's tolerance | `assertUsable`; author                                                                                           |
| Validation gate                    | median per-day increment ρ ≥ 0.8, tape against REST                                                                                                                                                                           | author                                                                                                           |
| Tide clock                         | the best lag must beat the others by ≥ 0.1 in median correlation                                                                                                                                                              | author                                                                                                           |
| Alert agreement                    | ≥ 70% of logged fires from 2026-04-16 on reproduced within ±2 minutes, same type and direction; reported separately before 11-07 and from 11-09                                                                               | author; rule history                                                                                             |
| VIX1D in P                         | the day's open; the prior day's close where the file has only a close (through 2023-03-31)                                                                                                                                    | Cboe file, probed                                                                                                |
| Live-row filter                    | 0 ≤ `created_at` − `timestamp` ≤ 5 minutes                                                                                                                                                                                    | author                                                                                                           |
| FDR                                | BH, q = 0.10, per family (H1–H14; sweep; alerts)                                                                                                                                                                              | the backtest spec                                                                                                |
| Bootstrap                          | moving blocks of 5 days, 10,000 resamples, 90% interval; < 10 days → no interval                                                                                                                                              | the backtest spec                                                                                                |
| Newey–West lags                    | 5 days                                                                                                                                                                                                                        | author                                                                                                           |
| Practical gate, direction          | OOS pooled IC ≥ 0.05 with the interval above 0, same sign as IS, survives BH, and incremental IC over P ≥ 0.03                                                                                                                | author; open question 3                                                                                          |
| Practical gate, events             | hit rate ≥ the matched-control rate + 5 points, with the day-block interval of the lift above 0, on ≥ 30 OOS days with an event                                                                                               | author; open question 3                                                                                          |
| Practical gate, range              | OOS incremental IC over P ≥ 0.05 with the interval above 0, same sign as IS, and survives BH                                                                                                                                  | author                                                                                                           |
| Permutation null                   | 50 day reassignments; beat the 95th percentile                                                                                                                                                                                | author                                                                                                           |
| Compute guard                      | XGBoost `nthread=4`; the sweep's bootstraps and the permutation loop stop if their estimate exceeds 2 hours without `--long`                                                                                                  | author                                                                                                           |
| Ratio rules                        | the `RATIO_*` values in `api/_lib/alert-thresholds.ts`; critical 0.9 in `detectRatioSurge`; `COOLDOWN_MINUTES` 5 in `api/_lib/alerts.ts`                                                                                      | live code                                                                                                        |
| UW REST concurrency                | 1 request in flight, backing off on a 429                                                                                                                                                                                     | UW's 3-per-account cap, shared with the crons and the nightly                                                    |
| REST and tape hours                | not 08:00–15:30 CT on a weekday                                                                                                                                                                                               | the backtest spec                                                                                                |

## Open questions

1. **(owner)** Latency: is 1 minute between reading the dashboard and acting right? **Default:** 1 minute.
2. **(owner)** Price: SPX is the target because the owner trades it, with SPY as secondary. **Default:** SPX primary.
3. **(owner)** Practical gates: is a 5-point hit-rate lift enough to change how you trade? An example would be 50% → 55% of 30-minute moves going down after a fire. **Default:** the table's values.
4. **(author, settled)** Discovery uses 2026 IS, not H, so tape variants and UW-native series share one split with the backtest. H replicates.
5. **(author, settled)** UW's "noise" filter is unpublished. Phase 3 picks the closest tape universe, and the report says how close it got.
6. **(author, settled)** Half days (2026-11-27, and those in H) are excluded: too few decision minutes remain before their 12:00 close for the 60-minute and to-close targets.

## Non-goals

- Changing the live alerts, the dashboard panels or any cron. A result that holds becomes its own spec.
- The Lottery retry on honest labels (spec 2), GEXBot and Periscope readings, and directional-buy rules.
- Tuning the backtest's spreads on tide. Phase 7 grades the alerts against the spreads as the backtest defines them.
- **Moving live tide capture to the websocket.**
  - UW's `market_tide` channel carries the data `fetch-flow.ts` polls over REST, and CLAUDE.md's "websocket over REST" rule says it belongs in uw-stream.
  - `docs/superpowers/specs/uw-api-ws-alignment-2026-10-23.md` already plans it. W7 is a shadow writer into `ws_market_tide`; W10 validates it against `flow_data` and then swaps `fetch-flow.ts`'s writer.
  - This study doesn't build it. Once it is live, it would give a forward test of anything the study finds.

## Risks

- **REST values are UW's reconciled finals, not what showed live** (`unusual-whales-api` skill, "value restatement"; memory `project_flow_data_live_bugs_2026_11_06`: live rows were mid-window snapshots).
  - **The late-print problem:** a reconciled minute may include prints reported after it ended, which no live reader could have seen. The tape avoids that by known time.
  - **How it's handled:** Phase 3's restatement check measures the gap.
- **Too many looks.** Ten families × ten universes × six horizons × three time blocks is thousands of tests. Three things guard against it:
  - BH runs within each family;
  - H1–H14 were fixed before any data was read;
  - only OOS verdicts count.
- **OOS isn't fresh for the ratio R or the opening tide.** The ratio check in Why used days in OOS for both, and each such result notes it.
- **A rebuilt alert isn't the live alert.** The live cron reads forming minutes on a jittered wall clock. Phase 7 grades the logged fires where they exist and states the rebuild's agreement with them.
- **Activity grew through 2026** (memory: participation rose about 50% from January to June). Raw dollar levels drift, so every threshold except the descriptive dollar table uses F2's normalized forms.
- **Dependence.** Minutes of one day share a tape, and neighbouring days share a regime. So:
  - decision points don't overlap;
  - intervals resample blocks of days;
  - p-values use Newey–West over days.
- **A clock offset.** A one-minute mismatch between tide labels and price would fake or hide a lead. Phase 3's price clock check rules on it before H14 counts.
- **The shared UW cap.** A local script outside the Redis semaphore can add a fourth request when the crons hold all three slots. One request at a time, outside trading hours, with backoff on a 429, keeps that rare and harmless.
- **One year of tape, one volatility regime.** H covers UW-native series only; tape-only variants have no history beyond 2026.
- **Compute.** The cube reads every 2026 print, tens of GB of column data per day. Phase 0 sizes it. The run is resumable and stays outside trading hours, and the model loop prints its cost before it starts.
- **A null is the likely outcome.** The report states plainly which readings carry no forward information, rather than hunting for a variant that passes.
