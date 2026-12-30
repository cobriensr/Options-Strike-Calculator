---
status: Draft
date: 2026-12-27
---

# Live Lottery Finder fires on SPXW and NDXP

## Goal

Make the Lottery Finder fire live on SPXW and NDXP 0DTE chains, as it does on SPY and QQQ, by giving their trades an index spot price. Then fill in the history those tickers missed.

## Why

SPXW is the owner's primary traded chain. On 2026-12-26 `lottery_finder_fires` held 16,625 SPXW rows, every one a backfill dated 2026-01-02 → 06-10, inserted more than an hour after its trigger. NDXP has no rows at all. SPY and QQQ fire live every session.

The owner asked for SPXW and NDXP live fires on 2026-12-27, after the investigation below.

## What happens today

The investigation (2026-12-26, read-only; the `verifier` confirmed each step) found one cause. The production counts in this doc come from the author's read-only SQL on 12-26 and 12-27.

1. **Subscribing and storing work.** uw-stream joins `option_trades:SPXW` and `option_trades:NDXP`.
   - Both have been in `_LOTTERY_TICKERS` (`uw-stream/src/config.py`) since `fc470cb56` (2026-05-07), and `Settings.channels` expands `option_trades_lottery` over that set.
   - Trades are stored under their own roots. The 12-24 session held 1,048,831 SPXW rows and 27,650 NDXP rows, and none under 'SPX' or 'NDX'.
   - The comment on `LOTTERY_V3_TICKERS` (`api/_lib/lottery-finder.ts`) says "the WS daemon doesn't subscribe to SPXW". It has been wrong since that same commit.
2. **UW sends no spot on index option trades.** On every SPXW, NDXP and RUTW trade sampled on 12-24, `raw_payload->>'underlying_price'` was the empty string. On SPY and QQQ it was always set.
   - `_transform` in `uw-stream/src/handlers/option_trades.py` stores `""` as NULL, through `_decimal`.
   - On 12-24, 897,030 of 897,030 SPXW 0DTE trades and 22,849 of 22,849 NDXP 0DTE trades had a NULL `underlying_price`.
   - Every other gate input arrives: open interest on all trades, IV and delta on 99.7%, and the ask/bid side.
3. **The detector drops any chain without a spot.** `readSlice` in `api/_lib/lottery-tick-scan.ts` passes the NULL on as `underlyingPrice: null`. `detectChainFires` (`api/_lib/lottery-finder.ts`) then:
   - returns no fires when the first tick of the chain's 7-minute scan window has no spot;
   - skips any trigger tick that has none.

   Both checks deliberately mirror the research script (`iloc[0]`). No other code path writes live SPXW or NDXP fires.
4. **Mode A doesn't use spot in any gate.** No `LOTTERY_SPEC_V4` gate reads it, and `classifyMode` reads it only for Mode B's moneyness check. The spot is still load-bearing elsewhere:
   - `spot_at_first` is `NUMERIC(12,4) NOT NULL` on `lottery_finder_fires`.
   - Take-It derives `is_itm_at_fire` and `otm_distance_pct` from it and also uses its raw value (`api/_lib/takeit-features.ts`, `ml/src/takeit/build_training_set.py` `derive_common_features`).
   - The feed's moneyness chip and OTM badge read it.
5. **Silent Boom shows the rest of the data path works.** It fires live on SPXW (103 alerts since 11-01, every one with a NULL spot), because it sums spot with `FILTER (WHERE underlying_price IS NOT NULL)`.
   - Interval B/A already fills SPXW's spot when it reads alerts, with `index_price_at('SPX', …)` (`api/interval-ba-alerts.ts`).

RUTW has the same gap, but there are no RUT bars to price it from (see Non-goals).

## Goals

- SPXW and NDXP 0DTE chains are detected by the same live detector, with the same v4 gates, as every other Mode A ticker.
- An index fire's spot is always the index price at the trade's time, under the repo's one closed-bar rule. That rule is `index_price_at`, migration 218 (spec `2026-12-05-index-candles-schwab-design.md` §6).
  - This holds for live and rebuilt fires alike.
  - Any UW price on these roots is ignored. The Full Tape's SPXW prints carry one; the websocket's never do.
- A missing index price never becomes a fire, and a lagging index feed shows up in the run's counters and in Sentry. Within a day the price has no age cap, by owner decision 4 of `2026-11-24-spx-candle-placeholder-repair.md` (2026-11-25).
- History for SPXW and NDXP from 2026-06-11 up to the go-live session is rebuilt with the live detector's own logic.

## Non-goals

- **RUTW.** `index_candles_1m` has no RUT bars. It keeps not firing live.
- **`range_pos` for index fires.** It stays NULL by decision D8 (`uw-api-ws-alignment-2026-10-23.md`; `CASH_INDEX_ROOTS` in `api/_lib/constants.ts`).
- **Per-strike GEX (`gex_strike_*`) on live index fires.** The live lookup reads `strike_exposures WHERE ticker = <root>` (`fetchMacroSnapshot` in `api/cron/detect-lottery-fires.ts`), and neither root has rows there during the session:
  - On 12-24, 0 of 78,406 SPXW rows arrived within 10 minutes of their timestamp. The rollup writes them all after the close.
  - NDXP's rows are stored as 'NDX'.

  So live index fires keep `gex_strike_*` NULL, which matches the SPXW training rows (99.6% NULL). Reading the live 'SPX' rows instead would give live fires a value training never saw.
- **uw-stream.** It is untouched, so no push window applies. Its SPXW test fixture (`uw-stream/tests/fixtures/interval_ba_sample.json`) carries a spot UW never sends; correcting it is a separate follow-up.
- **`detectChainFires` and the v4 constants.** No change.
- **The Jan–Jun SPXW and RUTW rows.** They stay as they are.
- **Take-It retraining and lottery-weight promotion.** Both stay owner-gated, as today.
- **Silent Boom and Interval B/A.** No change.

## Anti-goals

- **A fire priced from another day's bar.** In the summer outage (07-22 → 09-04), Periscope lottery fires read an earlier day's close because their spot lookup had no date bound (`scripts/_lib/lottery-spot-repair.mjs`). `index_price_at` is bounded to the fire's own ET day.
  - Within the day there is no age cap, by owner decision 4 (2026-11-25): "A cap would skip live events while the candle feed lags."
  - A lag is reported instead (Phase 1).
- **Index fires that vanish without a trace.** A failed or empty price lookup has to show up by name.
- **Any change to how a non-index ticker is detected.** Its inputs that count other tickers' fires do change once SPXW and NDXP fire. That needs the owner's decision: Open question 6.

## Approaches

### The spot source

1. **In the cron, from `index_price_at` (chosen).**
   - One query per run returns the SPX and NDX price for each minute of the scan window. The cron fills the NULL spot of SPXW and NDXP ticks before detection.
   - It reuses the house rule and its existing tests. It needs no migration and no ingest change, and it touches only the two roots.
   - Cost: the spot is Schwab's closed 1-minute bar, so it can be up to about a minute behind the trade. UW's tape price, which the old backfill used, is near real-time.
2. **At ingest, in uw-stream.**
   - uw-stream would have to read Neon's index candles or find a UW index-price channel. That ties ingest to the Schwab candle cron and its push windows.
   - It would also change Silent Boom's and Interval B/A's inputs. Rejected.
3. **Relax the detector's spot checks for Mode A and let `spot_at_first` be NULL.**
   - Needs a migration.
   - Take-It's moneyness features and the feed's moneyness chips go NULL for every index fire.
   - It breaks the research-parity check. Rejected.
4. **Other prices.**
   - `spot_exposures.price` is SPX only and rounded to 5 points: 7420 and 7425 on 12-24.
   - `gexbot_snapshots.spot` is a 180 s snapshot from a second vendor.

   Both are coarser than the 1-minute index bars. Rejected.

### The backfill (Phase 3)

1. **Replay the live TS detector over Full Tape rows (chosen).**
   - It walks each day minute by minute, as the cron does. Each step takes the 7-minute window, groups by chain, applies the same index spot rule and the same cooldown seed, and runs `detectChainFires`.
   - Rebuilt fires come out as live would have made them.
2. **`scripts/backfill_lottery_fires_for_ticker.py --parquet-format fulltape`.** It exists and is fast, but it differs from live in four ways:
   - It calls `detect_chain_fires` once per chain-day, so its `cum_vol` covers the whole day. Live's covers only the 7-minute window, so the port passes the "vol/OI ≥ 0.10" gate more easily.
   - It takes trade side from deltas of the cumulative `ask_vol`/`bid_vol` columns. Live reads `tags`, through `_derive_side`.
   - Its `spot_at_first` is the day's first tick.
   - It has no trigger-tick spot check.

   The Jan–Jun SPXW rows came from this script, which is why they aren't comparable with live fires. Rejected.
3. **Reload the tape into `ws_option_trades`, then run a replay template.**
   - The detector would be exact.
   - But it writes about a million or more rows a day into a production table that keeps 2 days.
   - The replay templates (`scripts/replay-lottery-fires-*.ts`) are stale: no V2 score, no cluster bonus, a fixed date. Rejected.

## Design

### Phase 1: live index spot (the fix)

**New module `api/_lib/lottery-index-spot.ts`:**

- `INDEX_SPOT_SYMBOLS`: `SPXW → 'SPX'` and `NDXP → 'NDX'`. These are the roots that need a spot and have bars. RUTW has no bars. The SPX and NDX monthlies never get a Lottery mode.
- **No age cap on the price within the day** (owner decision 4, 2026-11-25; Open question 7 confirms it applies here). A cap would lose fires, not delay them: `SCAN_WINDOW_MIN` is the 5-minute window plus 2 minutes of slack. So a trigger at T keeps its full window only while `scanEnd ≤ T + 2 min`, about two runs. After that, its window and its window-based `cumVol` are cut short, and the v4 gates can fail.
- `INDEX_SPOT_STALE_ALERT_MS = 300_000`, for the alarm only (below); it never stops a fill.
  - `closedSchwabBars` (`api/_lib/index-bar-rules.ts`) holds Schwab's newest closed bar back until a later bar appears. So at detect time, about 16 s into the minute, the newest `price_at` can be about 76 s old on a normal run. Five minutes leaves room for that and one missed candle run.
  - The plan measures how often bars are held back, from `index_candles_1m_revisions.seen_at` minus the bar time, before fixing the number.
  - It is not an env var (R7): there is one caller, and a change should go through review.
- `fetchIndexSpotMinutes(db, from, to)`: one query, no per-tick calls. For each symbol and each minute `m` from the floor of the scan's first minute to the floor of `scanEnd` plus one minute, it returns `index_price_at(symbol, <ET date of m>, m)` with `price_at`.
  - **Why one lookup per minute is exact.** Bar timestamps are whole minutes, and the rule only asks which bars have closed by `t`. So `index_price_at(s, d, t)` equals `index_price_at(s, d, date_trunc('minute', t))` for every `t`. The first-minute branch (the 09:30 ET bar's open for `t` in 09:30:00–09:30:59) holds the same way.
  - The pglite test pins this equivalence.
- `fillIndexSpots(groups, minutes)`: a pure function. It covers each chain whose ticker is in `INDEX_SPOT_SYMBOLS` and whose expiry is the tick's ET date (0DTE). Index chains at DTE 1–7 are left alone: `classifyMode` drops their fires anyway, and filling them would inflate `totalFires` and the new counters. For every tick of a covered chain it:
  - looks up the tick's (symbol, minute);
  - sets `underlyingPrice` to that price when one exists;
  - otherwise sets it to null.

  A UW price on the tick is replaced either way, so every index fire is priced by the one rule. The replay (Phase 3) reads tape prints. SPXW's carry a UW price, but NDXP's never do: on 2026-12-09, 0 of 23,138 NDXP 0DTE prints had one (checked 2026-12-29, verifier-confirmed). So NDXP's history comes only from this fill. It returns counts per symbol: ticks priced, ticks left without a price, and 0DTE chains seen.

**Wiring in `api/cron/detect-lottery-fires.ts`:**

- Start `fetchIndexSpotMinutes` with the three setup reads (scan, cooldown seeds, Take-It prefetch). It depends only on `scanEnd`.
- Hold its outcome rather than throw it, as the seeds read does. After the scan answers and before Pass 1, call `fillIndexSpots`.
- If the lookup failed:
  - 0DTE index chains get no spot and are dropped, as today;
  - every other ticker is untouched;
  - the run sets `indexSpotLookupFailures = 1` and calls `reportRunProblem('index-spot-lookup', …)`;
  - the failure counts toward `degraded`, so a run that inserted fires is `'partial'`.
- **Stale bars are checked per symbol**, because `fetch-spx-candles-1m` handles SPX and NDX separately and can fail one alone. For each symbol whose 0DTE chains appear in the scan, the run checks whether its newest `price_at` in the lookup is within `INDEX_SPOT_STALE_ALERT_MS` of `scanEnd`. If not, that symbol's bars are lagging or have stopped. The fill still uses them, because there is no cap, so the run calls `reportRunProblem('index-spot-stale', …)` with the symbol named and the age. It counts toward `degraded`, since fires may have been written with an old spot. The check only applies while `scanEnd` is between 09:35 ET (08:35 CT) and the session close from `getMarketCloseHourET`, so a half day ends early.
  - The 09:35 floor skips the opening. The candles cron now stores each bar 3–6 s after it closes, but the first minutes are where a slow first run would otherwise raise a false alarm.
- **Index chains run last in Pass 1.** A run that has an index fire pays one more serial flow-series fetch: about 1.1 s warm and 5.7–7.6 s cold, against `FLOW_PHASE_BUDGET_MS` (25 s) and the 2-failure breaker in `api/_lib/ticker-flow-snapshot.ts`. Pass 1 iterates groups in the order they were first seen, and SPXW is usually first. Moving SPXW and NDXP groups after every other group, keeping the others' order, means a cold index fetch can only spend budget left over once every other ticker has had its fetch. That keeps the anti-goal that non-index tickers don't change.
- New run counters: `indexSpotTicksFilled`, `indexSpotTicksMissing`, `indexSpotChains` (each split by symbol) and `indexSpotLookupFailures`. They go in the log payload and in `metadata`. None is added to `AXIOM_TOP_LEVEL_KEYS`.
- Correct the stale SPXW comment on `LOTTERY_V3_TICKERS`.
- Phase 1 is 6 files, against a 5-file rule that is soft; the 6th is that comment.

Example: an SPXW 7425C prints at 10:02:40 CT with no spot. Its minute is 10:02 CT (11:02 ET), and `index_price_at('SPX', '2026-12-28', 11:02 ET)` returns the 11:01 ET bar's close, say 7418.62, with `price_at` 11:02:00 ET (40 s before the trade). The tick gets 7418.62. If the chain then triggers, `spot_at_first` and `spot_at_trigger` are index closes from the same rule.

**What the live fires then go through (recon 2026-12-27):**

- *Mode:* `classifyMode` gives both roots Mode A at DTE 0 only. They aren't in `LOTTERY_EXTENDED_TICKERS`, so DTE 1–3 fires are dropped.
- *Score:* `scoreLotteryV2` adds `ticker_weights[ticker] ?? 0`. The live weights (`seed-2026-06-17`) give SPXW −1 and NDXP nothing (0).
  - The direction gate needs the ticker's flow series, which exists for both in `ws_net_flow_per_ticker`.
- *Ticker stats:* `lottery_ticker_stats` has no row for either ticker. So they get no inversion bonus and no Q1/Q2 suppression, which is neutral. `writeLiveTickerStats` only updates existing rows (`api/_lib/lottery-ticker-refit.ts`), so a refit won't add rows for them.
- *Take-It:* scoring is TypeScript (`takeit-features.ts` → `predictTakeitScore`).
  - The live bundle has a `ticker_bucket_SPXW` column, learned from the Jan–May backfilled rows. On 12-24, 1,653 fires were scored with v2026-05-16, and every one carried `ticker_bucket_SPXW` and none `ticker_bucket_NDXP`. So NDXP falls into `ticker_bucket_OTHER`.
  - The feature `prior_session_win_rate_same_ticker` comes from `loadPriorWinRates` in the cron, which averages `peak_ceiling_pct >= 20` per day over every earlier row of the ticker, with no live/rebuilt filter. For SPXW that is the Jan–Jun backfill; NDXP has no value.
- *Context fields:* GexBot context fills, because `mapToGexbotTicker` maps SPXW → SPX and NDXP → NDX. `range_pos` stays NULL (D8) and `gex_strike_*` stays NULL (Non-goals).
- *Other tickers' inputs that count fires (Open question 6):*
  - `deriveBurstStormDistinctCount` (`takeit-features.ts`, `BURST_STORM_WINDOW_MIN = 30`) counts the distinct underlyings among recent same-type fires. Its list comes from `fetchRecentSameType`, which reads every ticker. SPXW and NDXP fires raise it, and with it `burst_storm_badge`, on every other ticker's later fires. Both are Take-It features, and training builds them the same way (`add_burst_storm`).
    - Example: a TSLA call at 10:05 CT, after an SPXW call at 10:00 and an NDXP call at 09:50, counts two more distinct tickers, and its `takeit_prob` moves.
  - `computeClusterSize` counts other tickers' tier-1 fires, so an SPXW tier-1 fire can raise SPY's stored `cluster_bonus`.
  - Silent Boom's `lottery_cofire_within_5min` and `lottery_cofire_diff_chain_within_5min` flip from 0 to 1 on SPXW Silent Boom alerts that follow an SPXW lottery fire.
  - Training already counts the Jan–Jun SPXW rows in these features. So live comes closer to training for those months, and Phase 3 fills in the months after.
- *After the fire:* nothing pushes a notification per fire. `enrich-lottery-outcomes`, `evaluate-round-trip`, the honest exit and nightly's outcome fill all work from the contract's own prints, with no underlying price.

**Expected volume.** The old backfill averaged 175 SPXW fires a day, about 41 chains. Live will likely be lower, because the port's whole-day `cum_vol` is more permissive. NDXP trades about 2% of SPXW's volume. Against 1.7k–8.7k fires a day across all tickers, that is about +3%.

**Correction, 2026-12-29: NDXP fires far more than its volume share.** The volume-gate study's replay gave NDXP zero fires, only because the tape has no NDXP spot. With a placeholder spot on every NDXP print, 12-09 gave 451 NDXP fires under the 7-minute window and 402 under `streaming`, against SPXW's 2,978 under the 7-minute window. That is 15% by fire count, on one heavy day, so it isn't a daily rate.

**Tests (TDD, in the same commit):**

- `api/__tests__/lottery-index-spot.test.ts`, an input/output table for `fillIndexSpots`:
  - a NULL tick is priced from its minute;
  - a positive UW price is replaced by the index price;
  - when no valid index price exists, a positive UW price becomes null;
  - SPY ticks, RUTW ticks and SPXW chains at DTE 1–7 are untouched;
  - a same-day price of any age is used, and a minute with no row leaves the tick null;
  - a first-minute tick takes the 09:30 open;
  - the counts per symbol are right.
- `api/__tests__/lottery-index-spot-pglite.test.ts`, `fetchIndexSpotMinutes` against `index_candles_1m` with migration 218's function:
  - per-minute rows equal `index_price_at` at the tick's own time;
  - the ET date is taken from the minute;
  - a half day ends at its last regular bar;
  - pre-open minutes have no row.
- `api/__tests__/detect-lottery-fires.test.ts`. The existing SPXW fixtures (`streamFor('SPXW', …)`) carry a spot of 1170, so add NULL-spot cases:
  - an SPXW chain with NULL spot fires, with `spot_at_first` equal to the bar close;
  - a rejected lookup drops SPXW while SPY still fires, and the counter, `reportRunProblem` and `'partial'` status follow;
  - NDX 6 minutes old while SPX is fresh: NDXP still fires on the old NDX price, and the report names NDX and its age;
  - the stale check is quiet before 09:35 ET and after a half day's close;
  - NDXP gets the NDX price;
  - index groups run after every other group in Pass 1, and the others keep their order.

  **The ripple on existing tests.** The lookup starts on every run, so the cron test mocks `lottery-index-spot.ts` at the module boundary (`vi.mock`, R3), rather than queueing one more `mockSql` answer in each of its tests. The three existing SPXW cases (`streamFor('SPXW', …)`, with a UW spot of 1170) change: their spot now comes from the mocked index price, and each asserts that value.

### Phase 2: the price overlay on index fires

**Not yet verified live.** `LotteryRow` draws its price overlay through `useTickerCandles` → `/api/ticker-candles`. That endpoint sends `symbol: ticker` to Schwab `/pricehistory` (`api/ticker-candles.ts`). Schwab's index symbols are `$SPX` and `$NDX`, so an SPXW or NDXP row likely gets an error or an empty chart. `IntervalBARow` and `SilentBoomRow` use the same path. Silent Boom already fires live on SPXW, so if the bug reproduces it is live there today, and this fix covers both.

- Start by reproducing it in dev.
- If it reproduces, map the cash-index roots to their Schwab index symbol in `ticker-candles.ts` (SPXW and SPX → `$SPX`, NDXP and NDX → `$NDX`), with a test.
- Schwab data may be served openly, so the endpoint's auth doesn't change.

This phase ships on its own and isn't an owner read.

### Phase 3: rebuild 2026-06-11 → the go-live session

> **Status, 2026-12-27: on hold.** The live "volume since the open" gate counts only the 7-minute scan, but the gate was tuned on whole-day volume (confirmed 2026-12-27). This phase copies the 7-minute behavior, so it waits on the owner's decision from `2026-12-27-lottery-cumvol-gate-study-design.md`. Phases 1 and 2 don't touch the gate.
>
> **Update, 2026-12-29: no longer on hold.** The owner chose the study's `streaming` version, and `2026-12-29-lottery-streaming-detector-design.md` (approved) builds it. This phase's rebuild uses that spec's streaming core (its Phase 2), not the 7-minute walk, and its modules carry this spec's names.

**A new script, `scripts/backfill-lottery-index-fires.ts` (name is the builder's call).** For one ET date at a time:

1. **Read the trades.** Read SPXW and NDXP trades from the Full Tape (`fulltape/{date}-fulltape.parquet` in R2; every day from 06-11 on is in a layout that has every column used here).
   - Select by OCC root (`option_chain_id` prefix), not `underlying_symbol`: the tape's NDXP label is unmeasured.
   - Write the root ('SPXW' or 'NDXP') as each tick's ticker, and so as each fire's `underlying_symbol`. If the tape's label were copied and read 'SPX' or 'NDX', `classifyMode` would return `OUT_OF_UNIVERSE` and the day would yield zero fires without a word.
   - Drop canceled trades and prices ≤ 0, as `readSlice` does.
   - Take side from `tags` with the same mapping as uw-stream's `_derive_side`. Tape `tags` are a brace string (`{ask_side,bullish}`; layouts in `nightly/tests/_interval_ba_tape.py`), so the parser accepts that form.
   - The tape's `underlying_price` is not used. `fillIndexSpots` replaces it, as for live.
   - How rows get from parquet to the script (a DuckDB extract to a per-day file, or a parquet read in Node; `@dsnp/parquetjs` is a dependency) is the builder's call.
2. **Walk the session one cron minute at a time, as `detect-lottery-fires` does.** For each minute:
   - take the 7-minute window and group by chain;
   - fill spot with `fetchIndexSpotMinutes` and `fillIndexSpots` from Phase 1, against the same `index_candles_1m`, which has SPX and NDX bars on every trading day from March on;
   - seed the cooldown from fires the replay has already emitted;
   - call `detectChainFires`, `enrichFires` and the mode filter.

   Pass 1's per-group steps live inline in the cron handler today: the eligibility filter (`PER_CHAIN_MIN_PRINTS`, `oi`), DTE from the first tick, the per-fire date re-derivation, and the mode filter. They move into one `api/_lib` function that both the cron and the script call, so the replay can't drift from live (R3; plan B–E, finding 7). This is a cron change, so it is an owner read.
   - **The replay's `scanEnd`** is each minute plus 16 s, the offset at which Vercel starts detect. Axiom run reports land a median 21.0 s past the minute, and the INSERT follows about 5 s after the start (`docs/tmp/fire-insert-lag-results-2026-11-12.md`). An earlier draft used 48 s, which was measured for the candles cron. Where Axiom holds a session's logged run starts, the plan may use those instead.
3. **Write only what live writes and the replay can rebuild faithfully.** Live and rebuilt rows must be comparable.
   - **Written:**
     - the detector fields, `spot_at_first` and `spot_at_trigger`;
     - `alert_seq` and `minutes_since_prev_fire`, as each run computes them;
     - `flow_quad`, `tod`, `mode`, and the reload and cheap-call tags;
     - `gamma_at_trigger` (the tape has gamma);
     - the macro snapshot and `direction_gated`. `direction_gated` comes from `macro.mkt_tide_otm_diff` (the `directionGated` block in the cron).
   - **How the macro is read: what was known then.** `fetchMacroSnapshot` moves from the cron into `api/_lib/lottery-macro-snapshot.ts` and takes an optional `knownAt`. The replay passes the replayed run's `scanEnd`; live passes nothing, so it behaves exactly as today. With `knownAt` given, the three reads change differently:
     - **`spot_exposures` and `strike_exposures` add `created_at <= knownAt`.** Their writers insert with `DO NOTHING`, and `created_at` defaults to `NOW()`, so `created_at` is when a value became known.
     - **`flow_data` reads through `flow_data_revisions`.** `created_at` is not enough there:
       - `upsertClosedBuckets` (`api/_lib/flow-bucket-store.ts`) rewrites `spy_etf_tide`, `qqq_etf_tide` and `zero_dte_greek_flow` with UW's restated values and never touches `created_at`;
       - the net-flow repair (`api/_lib/net-flow-repair-store.ts`) inserts and updates `spx_flow` rows after the close with a backdated `created_at`.

       So the read takes, per (source, timestamp), the latest revision with `seen_at <= knownAt` (index `idx_flow_data_revisions_asof`, migration 206; revisions start 2026-03-23). Where a (source, day) has no revision at all, it falls back to `flow_data` with `created_at <= knownAt`, and the dry run counts those fires per day.
     - `market_tide_otm` is first-write-wins, so `direction_gated` is safe either way.
     - This keeps out the rows live never saw. That includes the SPXW rows the rollup writes after the close (plan `2026-10-29-lottery-phase-b-e.md`, finding 3). So rebuilt SPXW fires get `gex_strike_*` NULL, as live ones do, without a special case.
     - The move touches the cron, which is an owner read; see Owner reads.
     - On days whose macro rows were themselves written later, the filter leaves the macro NULL: live knew nothing then either. The 07-22 → 09-04 UW outage is the known case. The dry run reports, per day, how many fires got no macro.
   - **Scored after insert, by the existing repair code.** `score`, `score_version`, `cum_ncp_at_fire` and `cum_npp_at_fire` are filled by the code `fire-flow-repair.ts` and `lottery-flow-rescore.ts` already use to re-score past-day fires, run over every rebuilt day.
     - The old reason to leave them NULL, a past day's series double-counting its REST rows (phase B–E plan, finding 3), no longer holds. `fetchTickerFlowSeries` now reads one table per ticker-day.
     - It also has to be done for every day. That repair runs inside `enrich-lottery-outcomes` over the current ET date plus `FLOW_REPAIR_LOOKBACK_DAYS` (4), for fires dated from `SEED_WEIGHTS_LIVE_FROM` (2026-09-08) on. So it would score only the newest rebuilt days, and leave the rest NULL and tier 3.
     - The plan settles whether the script calls that code per day, or the code gains a date-range entry point.
   - **Left NULL, and why:**
     - Take-It columns: `backfill_takeit.py` is refused pending an owner decision;
     - the GexBot columns (`gex_one_cvroflow` … `gex_captured_at`): Neon keeps only about a day of `gexbot_snapshots`, and older days are in the Blob archive (phase B–E plan, finding 5), which is out of scope;
     - `range_pos`: decision D8;
     - `cluster_bonus`, and the anchor and spread columns. Anchors could be rebuilt from the tape's trade code and `id`; see Open question 5.
4. **Insert safely.**
   - **Refuse any date that already holds an SPXW or NDXP row.** Re-running a day means undoing it first from its manifest. ON CONFLICT only catches an exact key, and a re-run against a revised bar can move a trigger by seconds (say from 10:14:52 to 10:14:31) and keep both rows.
   - The rebuild ends with the session before Phase 1's first live session, so it never overlaps live rows.
   - `ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING` stays as a second line of defense. Batches are at most 500 rows (R5).
   - Write a JSONL manifest of the inserted ids, appended and flushed after each batch, so the owner can undo the run. Since a day that holds rows is refused, a crash mid-day must still leave a manifest that undoes what landed.
   - The insert lag marks every row as rebuilt, so `is_live_fire` in `scripts/enrich_lottery_outcomes.py` treats it as one.
5. **Check the replay against live before any `--apply`.** The tape and the websocket differ in ways that can move fires:
   - the tags format;
   - same-millisecond order, which live breaks by `ws_option_trades.id` and the tape has no equivalent for;
   - live's open-ended last slice;
   - live's `scanEnd` falling about 16 s into the minute.

   - **Measure the achievable bar first, on SPY and QQQ.** Live fires depend on things no replay reproduces: each run's real `scanEnd`, runs that failed or were killed, and which bars were stored at run time. Plan `2026-10-29-lottery-phase-b-e.md`'s ≥ 98% Jaccard bar compared two replays with the same timing, so it may not be reachable against live.
     - The script takes its roots as an argument. Replay two or three recent SPY and QQQ sessions from the tape (dry run), with the tape's own UW spot, since the fill covers index roots only. Compare fire keys with their live rows, using plan B–E's fire key.
     - That measures the mechanics before any index session exists. The result goes to the owner, with a proposed bar.
   - **Then check the index roots against live.** Once Phase 1 has run its first one or two sessions and nightly has landed their tapes, replay those sessions for SPXW and NDXP and compare with their live rows against the agreed bar.
   - Below the bar: stop, report the differences, and don't apply. Never lower the bar to pass.

   So the index check still waits for Phase 1's first sessions, but the mechanics can be proven before then.

**After the insert:**

- Nightly's `enrich-outcomes` fills outcomes and `peak_ceiling_pct` by itself, because the rows have `outcome_tape_version IS NULL`. It works newest first and may take several nights to drain.
- `realized_flow_inversion_pct` is written only for fires from 12-11 on.
- **The rebuilt rows don't reach the lottery-weight refit.** `ml/src/lottery_scoring.py` keeps only `SINGLE_LEG_FILTER` rows (`anchor_leg_kind = 'single'`), and the anchors stay NULL here. It also keeps only rows dated from `NEW_RULE_FROM` (2026-12-11) on.
- **The rebuilt rows do change one live Take-It input.** Once nightly fills their `peak_ceiling_pct`, `loadPriorWinRates` includes them: SPXW's `prior_session_win_rate_same_ticker` shifts, and NDXP gets its first value.
- They also enter Take-It training (`LOTTERY_SQL` has no filter) the next time the owner retrains. See Open question 5.

**Running it:**

- A dry run first, printing fires per day and ticker, and fires without macro per day. Then a hand check of one or two rows against the tape.
- `--apply` only with the owner's go, in an absolute window. `marketHoursRefusal` (`scripts/_lib/backfill-cli.mjs`) refuses 08:15–15:30 CT on weekdays. The script also refuses 18:00–05:00 CT itself, because Neon sleeps then, and `marketHoursRefusal` doesn't cover it.
- One heavy command at a time on this machine.

**Tests:**

- In `scripts/_lib` (`npm run test:scripts`):
  - the minute walk;
  - the cooldown seed across minutes;
  - root selection and the written root;
  - the side mapping on brace-string tags, matching `_derive_side`'s cases;
  - the refusal of dates that already hold rows, and of the Neon window;
  - the insert column set;
  - the manifest.
- In `api/__tests__`, for `lottery-macro-snapshot.ts` (pglite, so values are checked, not just SQL text):
  - a `spy_etf_tide` row restated after `knownAt` returns the value seen at `knownAt`, from `flow_data_revisions`;
  - an `spx_flow` row inserted after the close with a backdated `created_at` is not seen;
  - a `strike_exposures` row created after `knownAt` is not seen;
  - without `knownAt`, every read is unchanged;
  - the cron's existing macro tests pass untouched.
- For the shared Pass 1 function: the cron's existing detection tests pass through it unchanged.

No test touches R2 or Neon.

### Phase 4: owner decisions, no code unless chosen

See "Open questions" 1–7. The owner decided all seven on 2026-12-27, each on its default pick, so no code here.

## Data dependencies

- **Tables and functions:**
  - `index_candles_1m` (SPX and NDX, written each minute by `api/cron/fetch-spx-candles-1m.ts`, with an ETF-derived fallback when Schwab fails);
  - `index_price_at` (migration 218);
  - `ws_option_trades`, `lottery_finder_fires`, unchanged.
- **No migration and no env var.**
- **Phase 3:** the R2 Full Tape, through the existing R2 helpers (the `r2-storage` skill), plus Neon writes.

## Owner reads

- **Phase 1:** `api/_lib/lottery-index-spot.ts` and `api/cron/detect-lottery-fires.ts`. They set the spot on a fire and change which fires exist, which is trade math. Hold them on a worktree branch until the owner says yes. Strict review tier.
- **Phase 3:** the backfill script, `api/_lib/lottery-macro-snapshot.ts`, the shared Pass 1 function, and the cron changes that move `fetchMacroSnapshot` and Pass 1's per-group steps into them. The rows the script writes:
  - change a live Take-It input (`prior_session_win_rate_same_ticker`);
  - enter Take-It training at the next retrain.

  They don't reach the lottery-weight refit.
- **Phase 2:** not an owner read.

## Rollout and checks

- **Phase 1 deploys through Vercel only.** Any time outside market hours, after the owner's yes.
- **First session after deploy, around 09:00 CT and again after the close (read-only SQL):**
  - live SPXW and NDXP fire counts, and insert lag ≤ 2 min;
  - for a sample of fires, `spot_at_trigger` matches the closed-bar close that was known at the run. Check it against `index_candles_1m_revisions`, which logs every value the candle writer stored (`seen_at`), not against today's `index_candles_1m`. A bar replaced later (`etf_live` → `schwab`, or the nightly settle) would otherwise look wrong. `spot_at_first` can't be checked this way: the window's first tick isn't stored;
  - `detect-lottery-fires` duration, p50 and p95 against the prior week;
  - Sentry for `index-spot-*` events.
- **Watch items, from recon; none blocks Phase 1:**
  - *Per-minute flow fetch:* index chains run last (Phase 1), so other tickers are protected. Watch how often the index fetch itself is skipped, which leaves an index fire's `score` NULL at the fire.
  - *`enrich-lottery-outcomes`:* more tick visits against its 150 s start deadline. NDXP's thin-day risk is Open question 4.
  - *`evaluate-round-trip`:* a "run budget spent" deferral.
  - *`wave2-confirmation`:* it resolves on any same-ticker, same-direction follow-up within 60 min, so SPXW will nearly always read 'confirmed'.
  - *The feed:* Hot Right Now slots and suspicious-cluster flags.
- **Rollback:** revert the Phase 1 commit. A revert doesn't wait for the owner read. Push it, then tell the owner.

## Methodology note (flagged, not silent)

The spot on SPXW and NDXP fires changes source:

- **Old backfilled rows (Jan–Jun):** UW's tape `underlying_price`.
- **New live rows, and rebuilt rows from about 10-12 on:** the closed-bar close of Schwab's own index bar. It is normally under two minutes old; during a feed lag it is older, since there is no cap.
- **Rebuilt rows from 06-11 to about 10-11:** the same rule, but those days' bars are `etf_fit`: ETF bars times a fitted ratio (index-candles spec §5). Schwab's own bars start about 10-12, and the author's 12-27 count shows sources `etf_fit` through September, mixed in October, and `schwab` from November.
- **Rebuilt rows read the bars as they stand now**, after any later replacement or settle, not as first written. Live reads them as they stood at the run. The difference is small, and it touches only the recorded spot, never which fires exist: Mode A doesn't gate on spot.

The difference reaches `spot_at_first`, `spot_at_trigger`, the moneyness chip and OTM badge, and Take-It's `is_itm_at_fire`, `otm_distance_pct` and raw `spot_at_first` features. For a 0DTE SPXW strike 20 points out, a 3-point spot difference moves `otm_distance_pct` by about 0.04 percentage points.

Separately, live and Jan–Jun rows are built under different detector windows (see Approaches, the backfill), so the two sets shouldn't be pooled without a filter.

## Open questions (default picks)

### The owner's to decide

1. **Take-It on live index fires.** **Decided 2026-12-27: score as-is.**
   - Default: score them with the live bundle, as every other ticker is.
   - Alternative: leave `takeit_prob` NULL for SPXW and NDXP until a retrain that includes live index fires.
   - Why it's a question: two of SPXW's inputs come from the Jan–Jun backfilled rows, which were built under the wider detector window. Those are the bundle's `ticker_bucket_SPXW` and the live `prior_session_win_rate_same_ticker`.
2. **How far back to rebuild.** **Decided 2026-12-27: both from 06-11.**
   - Default: both tickers from 06-11 to the session before go-live.
   - Alternative: NDXP from the first day with NDX bars (late February), since NDXP has no history at all.
3. **`lottery_ticker_stats` rows for SPXW and NDXP.** **Decided 2026-12-27: none for now.**
   - Default: none, so they are never suppressed and get no inversion bonus.
   - Alternative: seed them in a follow-up refit.
4. **NDXP on thin days.** **Decided 2026-12-27: (a), NDXP ships with SPXW.** `enrich-lottery-outcomes` leaves a fire unenriched as `tapeGap` when any 5-minute stretch after its entry has no prints for its ticker. That puts a Sentry warning out and marks the run `'error'`, retried on every run while the fire is in retention.
   - Recon found such stretches for NDXP on 12-14 (19), 12-15 (8) and 12-16 (3), and none from 12-17 on. SPXW had none on any full day 12-14 to 12-23.
   - Options:
     - (a) ship NDXP with SPXW and accept a red run when it happens (default; the recent sessions are clean, and a red run is an honest gap flag);
     - (b) ship SPXW first and NDXP later;
     - (c) change the `tapeGap` rule for thin tickers first, which is its own change.
5. **Phase 3's reach.** **Decided 2026-12-27: (a), rebuild as written.** As written, the rebuilt rows feed Take-It's live prior win rate and its next training set, but not the lottery-weight refit, because their anchors are NULL.
   - Default (a): rebuild as written.
   - (b): also rebuild the anchor columns from the tape's trade code and `id`, so the 12-11 → go-live rows can reach the refit. This needs more script, and the anchor rule is an owner read of its own.
   - (c): skip Phase 3, and let live fires build the history.
6. **Other tickers' inputs that count fires.** **Decided 2026-12-27: accept.** Once SPXW and NDXP fire, these move for other tickers: Take-It's `burst_storm_distinct_count` and `burst_storm_badge` on other lottery fires, SPY's and others' stored `cluster_bonus`, and Silent Boom's lottery co-fire features on SPXW alerts. See "What the live fires then go through". Phase 3's labeled rows change the same features in other tickers' 06-11 → go-live training rows.
   - Default: accept. These are what the features measure. Training already counts the Jan–Jun SPXW rows in them, so live moves closer to training.
   - Alternative: keep index fires out of these counts, which changes three featurizers and needs a retrain to stay consistent.
7. **No age cap on the index price within a day.** **Decided 2026-12-27: same rule, no cap.** This follows owner decision 4 of `2026-11-24-spx-candle-placeholder-repair.md` (2026-11-25), made for the Periscope lottery spot.
   - Default: the same rule here. A lag is alarmed at 5 minutes per symbol, and fires keep being made on the latest same-day bar.
   - Alternative: a cap. It loses fires, not delays them, because a trigger keeps its full window for only about two runs.
   - The first draft of this spec had a 2-minute cap. The second review caught that it contradicted the decision.

### The author's calls, open to correction

8. **The 5-minute stale alarm** (Phase 1), to be checked against how often Schwab's newest bar is held back.
9. **The index price always wins over a UW price on these roots,** so live and rebuilt fires share one rule.
10. **Only 0DTE index chains are priced.**
11. **Index chains run last in Pass 1.**
12. **The rebuild's rules:**
    - it reads the macro as it was known then (`knownAt`, with `flow_data` through its revisions);
    - it scores with the existing repair code;
    - it shares Pass 1 with the cron;
    - it refuses dates that already hold rows;
    - it must pass a fire-key bar measured on SPY and QQQ, then checked on the index roots, before `--apply`.
13. **Pooling old and new rows in Take-It training.** No change here. When the owner next retrains, decide whether to filter out the Jan–Jun rows built by the Python port.

## Review log

**Adversarial review, 2026-12-27 (verdict "revise").** Changes:

- **Blocker.** The rebuilt SPXW fires would have kept the tape's UW price. Now the index price always replaces a UW price on these roots. The methodology note says which days' bars are `etf_fit` and which are Schwab's.
- **The rebuild's macro** is read with a `knownAt` bound, so rollup rows written after the close stay out and SPXW's `gex_strike_*` comes out NULL, as live. `fetchMacroSnapshot` moves to `api/_lib`, and that move is listed as an owner read.
- **Corrected claims.**
  - The rebuilt rows don't reach the refit (`SINGLE_LEG_FILTER`, `NEW_RULE_FROM`). They do change Take-It's live prior win rate.
  - `direction_gated` comes from the macro, so it is written.
  - The GexBot columns are listed, with the reason they stay NULL.
- **Phase 1.**
  - The stale check is per symbol.
  - Index chains run last in Pass 1.
  - Only 0DTE chains are priced.
  - More cron tests.
  - The rollout check compares `spot_at_trigger`.
- **Phase 3.**
  - Dates that already hold rows are refused, and the rebuild ends before go-live.
  - There is a fire-key check against live sessions before `--apply`.
  - The script writes the root as the ticker, parses brace-string tags, and refuses the Neon window itself.
- **New owner questions:** 4 (NDXP thin days) and 5 (Phase 3's reach).

**Second adversarial review, 2026-12-27 (verdict "revise").** This is the last review the rule allows. Changes:

- **The 2-minute cap is gone.** It contradicted owner decision 4 (2026-11-25), and it lost fires rather than delaying them. A 5-minute per-symbol alarm replaces it, with Open question 7.
- **Other tickers' fire-counting inputs** (burst storm, cluster bonus, Silent Boom co-fire) are now named, and the anti-goal is narrowed to detection. See Open question 6.
- **Phase 3.**
  - `flow_data` is read as-of through `flow_data_revisions`, because restated and backdated rows defeat a `created_at` bound.
  - Score and flow are filled by the existing repair code instead of being left NULL. The old double-count reason is out of date, and the repair would have scored only the newest rebuilt days.
  - The replay's `scanEnd` is fixed at minute + 48 s. (Corrected 2026-12-27 to 16 s: the cumvol study's review found that 48 s was the candles cron's offset, not detect's.)
  - Pass 1's inline steps are shared with the cron.
  - The fire-key bar is measured on SPY and QQQ first.
  - The manifest is flushed per batch.
- **Smaller fixes.**
  - The rollout spot check reads `index_candles_1m_revisions`.
  - The cron test mocks the new module, and the three existing SPXW cases are named as changing.
  - Phase 2 names `SilentBoomRow`.
