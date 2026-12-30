---
status: Draft
date: 2026-12-27
---

# Study: does the Lottery Finder's "volume since the open" gate count the right volume?

## Goal

Measure, on past Full Tape sessions, what the Lottery Finder would have fired, and how those fires would have paid, if its "volume since the open ≥ 10% of open interest" gate counted the day's volume instead of the last 7 minutes. The owner decides from the numbers whether live changes.

> **Result and owner decision, 2026-12-29.** Report run `20261230T015459509Z-fdc37c80`, 77 of 77 sessions 2026-09-08 → 2026-12-24, fidelity passed (contract-day Jaccard 0.9993). Known-at, day-paired, 98.33%, M = 1 point: `uw-volume` no worse, −0.04 (−0.22 to +0.13); `day-sum` no worse, −0.04 (−0.21 to +0.14), the same fires as `uw-volume`; `streaming` better, +0.34 (+0.02 to +0.64), smallest detectable 0.42. **The owner chose `streaming` for live (2026-12-29 ~20:30 CT).** Building it needs its own spec.

## Why

- **What the code says:** `LOTTERY_SPEC_V4.volToOiCumMin` (0.10, `api/_lib/lottery-finder.ts`) is commented "Cumulative-since-open vol/OI floor — chain context".
- **What the research did:** it tuned the gate on day-to-date volume. `p14_event_trigger.py` computes `cum_vol = g['size'].cumsum()` over each chain's session, commented "chain context: ≥10% of OI today". The original spec, `lottery-finder-2026-05-02.md` Task 1.4, says "Run trigger detector on each chain's day-to-date trade stream".
- **What live does:** `detectChainFires` starts `cumVol` at 0 and adds `cur.size` only over the ticks it is handed. `scanLotteryTicks` (`api/_lib/lottery-tick-scan.ts`) hands it only the last `SCAN_WINDOW_MIN` (7) minutes.
- **Since when:** this has been true for every ticker since the cron's first commit, `a423b267f` (2026-05-03). No spec or commit records it as intended.
- **Confirmation:** a `verifier` and a provenance search confirmed this on 2026-12-27.
- **Example**, with open interest 1,000: a chain trades 300 contracts in the morning, then 60 in a 5-minute burst. Research counts 360/1,000 = 0.36 and passes. Live counts 60/1,000 = 0.06 and fails.
- **The owner's decisions, 2026-12-27:** measure first. The deciding outcome is entry at the ask, trail 30/10 with a −30% stop, priced from the tape.

### A second effect the study must separate: the clipped window

- **The mechanism:** the 7-minute array cuts short the 5-minute window of any trigger older than about 2 minutes. A later run can then pass gates the full window would fail. For example, bid-heavy prints that fall out of the array lift the ask share.
- **The measurement:** 12.7% of live fires land more than 3 minutes after their trigger, and 94% of the 3–7 minute ones fail the gates over the full window (`docs/tmp/fire-insert-lag-results-2026-11-12.md`).
- **How the two effects interact:** today the 7-minute volume count happens to suppress many of those late fires. A since-open count lifts that brake. So some of what a since-open version "adds" will be clipped-window artifacts, not fires the research rule meant.
- **What the study does about it:**
  - it records each fire's lag;
  - it enters at the moment the alert could have been seen;
  - it splits the added fires by lag;
  - it checks each added fire against its full 5-minute window.

## Goals

- **Gate versions:** compare versions of the gate on the same sessions, with everything else held to live's rules. A streaming version models a detector with no clipping.
- **Outcome:** price each version's fires from the tape with one exit rule, on the house unit, the first fire per contract per day.
- **Fidelity first:** before any comparison counts, the 7-minute version must reproduce the real live fires closely enough to trust.
- **Ledger:** record every run in the research ledger.

## Non-goals

- **Changing live.** No change to `detect-lottery-fires`, `lottery-finder.ts` or uw-stream. A live change gets its own spec, owner read and Take-It plan.
- **Re-tuning the 0.10.**
- **Take-It scores for replayed fires.**

## Anti-goals

- **Tuning fidelity settings on outcomes.** The `scanEnd` offset and the tie-break are fixed below. `report` computes no outcome summary until `fidelity` has recorded its result.
- **Peak-touch as a win rate.** `peak_ceiling_pct` appears only as a diagnostic, labeled "PEAK CEILING (no stop)".
- **Exact-key matching across versions.** A looser gate moves later fire times through the 5-minute cooldown, so comparisons are per contract-day.
- **Entries before the alert existed.** The deciding entry is at or after the scan that emitted the fire.

## The versions (ledger variants)

The three windowed versions see the same 7-minute tick array, so all their other gates are identical. Those gates are the 5-minute window gate, the IV, delta and ask-share gates, the cooldown, and the first-tick spot check. Only the numerator of `volToOiCum` changes.

| Variant | Ticks the detector sees | `cumVol` at tick *i* | What it is |
|---|---|---|---|
| `gate=window7` | the 7-minute scan, each minute | sum of `size` over the scan's ticks up to *i* | live today |
| `gate=uw-volume` | the 7-minute scan, each minute | UW's `volume` on print *i* (the contract's cumulative session volume) | what a live fix would most cheaply read |
| `gate=day-sum` | the 7-minute scan, each minute | sum of `size` over the chain's kept prints so far that day, up to *i* | the research definition |
| `gate=streaming` (owner decision, question 2) | the chain's whole day-to-date stream, once per chain-day | the same running day sum | a detector with no clipped window: the original spec's design and the owner's streaming direction |

**Notes:**
- **Pre-market prints count.** `day-sum` counts the day's kept prints from the first one, pre-market included. SPY and QQQ options print before the open from 2026-10-19 on (`tape-facts.md` §3.3). Live's 8:25 CT scans include those prints, so a count from 08:30 would sit below `window7` there.
  - With the whole day counted, `day-sum` ≥ `window7` at every tick, so it can only add contract-days, apart from cooldown timing.
  - p14 clipped at 08:30 CT, but no pre-market SPY/QQQ prints existed then, so the two definitions agree on p14's data.
- **UW's counter.** `uw-volume` likely counts prints the detector drops (canceled ones). Whether it includes the current print is undocumented; that changes the gate by one print at most.
- **The streaming version** runs `detect_chain_fires` once over each chain's day of ticks, with its own cooldown, as p14 did.
  - **Bounds:** only triggers inside the cron's reach count, from the first scan's window start (9:25 ET + 16 s − 7 min) through the last `scanEnd`. So no pre-market fire and no fire after the close + 5 minutes. Earlier ticks still count toward its windows and its day sum.
  - **Spot:** the detector returns nothing when the first tick has no spot. So streaming feeds each chain's ticks from its first tick with a usable `underlying_price`. Its `cum_volume` is still the day sum over every kept print, so the cut doesn't change the count.
  - **No day-level print floor.** p14's `MIN_PRINTS = 100` is not applied. The detector's own 5-print window gate is.
  - **Entry:** priced at the trigger + 5 s, which is what a streaming detector would deliver. Also priced at the next cron `scanEnd` after the trigger + 5 s, so the report can separate the gate's effect from earlier entry.

## Approach (chosen)

A Python study script in `scripts/`, recorded in the research ledger. It walks each session minute by minute as the live cron does, runs the Python detector per version, and prices every first fire from the tape with one function. `scripts/lottery_exit_study.py` is the template for the ledger wiring, the R2 tape reads and the ask pricing.

**Rejected:**
- **A TypeScript replay of the real detector.** The ledger records only Python studies (research-integrity spec, "Phase notes"; `test_each_registered_entry_file_records_its_own_slug` parses the entry file with `ast`).
- **`scripts/backfill_lottery_fires_for_ticker.py --parquet-format fulltape`.** It has no 7-minute window and no cooldown seed. It also takes side from `ask_vol`/`bid_vol` deltas, which `ml/docs/FULL-TAPE-ML-ROADMAP.md` §2.2 forbids.
- **The `scripts/replay-lottery-fires-*.ts` and `docs/tmp/lottery-tapes/replay-day.ts` replays.** They read `ws_option_trades`, which keeps 2 days (`WS_OPTION_TRADES_RETENTION_DAYS`).

## Design

### Phase 1: bring the Python detector up to the live one

`scripts/lottery_detector_py.py` (`detect_chain_fires`) ports `detectChainFires`.

1. **Mirror the trigger-tick spot check.**
   - Live skips a trigger tick whose `underlyingPrice` is null or ≤ 0, and records `spotAtTrigger` (commit `288269005`). The port does neither.
   - Add both, with tests mirroring "skips the fire when the trigger tick has null underlying price" and "captures the per-fire trigger-tick spot" in `api/__tests__/lottery-finder.test.ts`.
   - Effect on other users: the port's other callers (`backfill_lottery_fires_for_ticker.py`, `ticker_discovery_audit.py`) will also skip null-spot triggers from now on, as live does. Neither runs on a schedule.
2. **Two Python-only extras, named as such in the file header** (which says the port must not diverge from the TS):
   - **an optional tick field `cum_volume`, default `None`.** When set, the cumulative gate uses it as `cumVol` for that tick. Nothing else reads it.
   - **`trigger_index` and `entry_index` on each fire,** the positions in the array passed in. They let the study find the exact entry print among same-time prints.
   - Tests: with the extras unused, every existing test passes unchanged. With `cum_volume` set, the morning-volume example above fires and the plain array does not.

### Phase 2: the study script

New `scripts/lottery_cumvol_gate_study.py`, ledger slug `lottery-cumvol-gate`, with five subcommands. Each one is one ledger run.

#### `ws-check`: reads Neon, 15:00–18:00 CT, Tuesday to Friday only

Before anything else, it checks the tape against the websocket on a small sample.
- **When:** the sample comes from the latest session that is both in `ws_option_trades` (2-day retention) and on the tape. The tape lands Tue–Sat at 07:15 UTC, and Friday's rows are purged before Monday, so on a Monday no session qualifies.
- **What it reads:** one 15-minute slice for about 20 SPY and QQQ chains, joined by trade id. It stays bounded, because a full session is about 8.5M rows and uw-stream is still writing (`api/cron/cleanup-ws-option-trades.ts`).
- **Refusals:** it refuses outside its window itself, and when no session qualifies.

It checks:
- **(a) Does the websocket send `volume`?** It compares `raw_payload->>'volume'` with the tape's `volume`. If the websocket lacks it, `uw-volume` still runs, but the report says a live fix can't read it.
- **(b) Do the ids match?** It checks whether the tape's `id` equals `ws_trade_id`.
- **(c) The other detector inputs,** on the joined rows: `executed_at` (and whether live truncates or rounds to the millisecond), price, size, side (the tape's `tags` mapping against live's `side`), IV, delta, OI and `underlying_price`. Mismatch rates go in the report, so a fidelity gap can be explained.

#### `port-parity`: local files only

`docs/tmp/lottery-tapes/tape-2026-10-2{6,7,8}.jsonl.gz` are saved `ws_option_trades` tapes, with the TypeScript replay's results beside them (`replay-2026-10-2{6,7,8}.json`).
- **What it does:** runs the port's `window7` over those tapes and compares with the TypeScript results.
- **Why:** it measures port error on its own, separate from the gap between the tape and the websocket. They are the same ticks, so any difference is the port.

#### `replay`: tape only, any hour

1. **Read each session's Full Tape** from R2 with `scripts/_tape_reader.py`, one day at a time, releasing each day when done.
   - Columns: `id, underlying_symbol, option_chain_id, option_type, strike, expiry, executed_at, price, size, underlying_price, tags, implied_volatility, delta, open_interest, canceled, volume, nbbo_bid, nbbo_ask`.
   - **Universe:** keep only chains that can produce a stored fire, which cuts the work before the walk.
     - Mode A: `LOTTERY_V3_TICKERS` at DTE 0.
     - Mode B: `LOTTERY_EXTENDED_TICKERS` minus SPY and IWM, at DTE 1–3 (`classify_mode`).
     - DTE is per chain per day, so a chain outside both can never produce an in-universe fire.
   - **Keying on the OCC root:** every chain's ticker is its OCC root, `left(option_chain_id, length(option_chain_id) − 15)` (`tape-facts.md` §3.4), not `underlying_symbol`. Live labels SPXW and NDXP by root, and the tape's NDXP label is unmeasured.
   - **Index roots:** SPXW and NDXP form a separate group (owner decision, question 3). RUTW is out.
     - Their spot is the tape's own UW `underlying_price`.
     - After the index spec's Phase 1, live will use Schwab SPX/NDX bars, with no fill in a minute that has no bar. So early-morning scans may fire in the study but not live. The report says so.
     - The report also says if either group comes out empty.
   - **Drops:** canceled rows and prices ≤ 0 are dropped. Live keeps the original print of a later-canceled trade, because the cancel conflicts on `ws_trade_id`; canceled rows are under 0.002% of the tape.
   - **Side** comes from `tags`, with the mapping uw-stream's `_derive_side` uses (`uw-stream/src/handlers/option_trades.py`). A test pins the mapping.
   - **Order and time:**
     - **Live's order:** live orders by (`executed_at`, `id`), where `id` is the table's BIGSERIAL, so ties go by insert order. uw-stream sorts each batch by `ws_trade_id` before inserting (`OptionTradesHandler._flush`), with two batches in flight at once.
     - **The best available match:** times at live's millisecond precision (truncated or rounded, per `ws-check` (c)), then the tape `id` when it equals `ws_trade_id`. Otherwise the full time, then UW's counter.
     - Neither reproduces live's tie order exactly. The next print in the array can be a same-millisecond sibling, so this moves the detector entry. `fidelity` reports the entry-price match rate.
     - Window bounds use the same millisecond time.
2. **Walk the cron's minutes** with `scanEnd` = each minute + 16 s.
   - The minutes run from 9:25 ET to the close + 5 minutes. That is `isMarketHours()` in `api/_lib/cron-helpers.ts`, with the close from `getMarketCloseHourET`, so half days end early.
   - The 16 s: Vercel starts this cron 15–16 s after each minute (Axiom run reports land at a median 21.0 s past the minute, `fire-insert-lag-results-2026-11-12.md`). `replay-day.ts` used 17 s.
3. **Copy each minute from `detect-lottery-fires`:**
   - ticks in `[scanEnd − 7 min, scanEnd]`, grouped by chain. Live's last slice is open-ended, and a print can land in it late. The replay models zero ingest lag, so ingest delays (once up to 62 s at the open) show up as fidelity gaps;
   - `PER_CHAIN_MIN_PRINTS` (5) and `oi > 0`, with OI the chain's max `open_interest` in the window;
   - `dte` from the ET date of the chain's first tick;
   - a cooldown seed from the replay's own stored-universe fires within `PRIOR_FIRE_LOOKBACK_MIN` (10), kept per version;
   - then `detect_chain_fires`, then `classify_mode`, then drop `OUT_OF_UNIVERSE`.
   - The entry is live's: `entryIdx = min(i + 1, n − 1)`, the next print in the array, or the trigger print itself when it is the array's last tick.
4. **Fill `cum_volume`** per version, as in the table. The streaming version runs once per chain-day after the walk.
5. **Price, then write one file per day,** with each fire per version.
   - **Fields:** emitting `scanEnd`, lag (`scanEnd` − trigger), trigger and entry index, time and price, and mode.
   - **The full-window re-check:** does the fire still pass with nothing clipped?
     - It re-runs `detect_chain_fires` on the chain's day ticks from the trigger − 5 minutes through the trigger, with no cooldown seed and the version's own `cum_volume`.
     - It records whether a fire lands on that trigger tick. Every v4 gate then sees the full window: window vol/OI, print count, IV, delta and ask share.
   - **Prices** for each first fire under each of its entry rules (below).
   - Pricing happens here, while the day's tape is in memory.
   - Files go under `docs/tmp/lottery-cumvol-gate/`, resumable by day, and are not attached to the ledger (wiring rule 5).
   - **Version stamps:** each file is stamped with the git sha and the `replay` run id. `report` refuses files with mixed stamps.

#### `fidelity`: reads Neon, 05:00–18:00 CT only

The comparison is trusted only if `window7` reproduces live.
- **What it reads:** live `lottery_finder_fires` for the sessions. Live means `inserted_at` within 30 minutes of the trigger (`LIVE_MAX_LAG`), with the index roots left out. It reads fire keys only, never outcomes.
- **What it compares, against `window7`:**
  - the Jaccard of the sets of (date, chain) with a fire, overall and per day;
  - the fire-key Jaccard on `(option_chain_id, trigger_time_ct)` within ±1 ms;
  - live `inserted_at` minus the replay's `scanEnd`, on matched fires (expected about 5 s; a drift points at the offset);
  - on matched contract-days, the share whose first fire was emitted within one minute of live's, and the entry-price match rate.
- **Bad days:** a list of days on which live runs failed, timed out or were missed.
  - It is pulled by hand from Sentry's `detect-lottery-fires` cron check-ins into `docs/tmp/lottery-cumvol-gate/bad-runs.csv`, which `fidelity` takes as an argument. No Axiom client.
  - Those days are left out of the Jaccard, and their dates are observed in the ledger.
- **Bar:** contract-day Jaccard ≥ 0.95 overall.
  - Pass or fail, the result is recorded.
  - On a fail, the report runs under a "low fidelity" heading, with the largest per-day gaps explained, and the owner decides whether to trust it.
- It refuses to read Neon from 18:00 to 05:00 CT itself.

#### `report`: no new reads

It refuses to run until a `fidelity` run exists over the declared fidelity window, 12-01 → 12-24. It prints that result first.

**Entry and exit (owner's picks: the exit rule, and question 1 on the entry time):**
- **Known-at entry, deciding (owner decision).** The first print at or after the emitting `scanEnd` + 5 s, at that print's `nbbo_ask`. This is when the alert could have been seen; live `inserted_at` lands about 5 s after the run starts.
  - For streaming, it is the trigger + 5 s, plus a cron-cadence entry (see the streaming notes).
  - **Wait cap:** a fire with no print within 5 minutes of its known-at time is unpriced ("no timely entry"). The report shows the distribution of entry delays.
- **Detector entry, secondary.** The entry print at its `nbbo_ask`, as the 11-06 payoff study priced it. It overstates late fires.
- **The path** is the contract's kept prints from the entry print, included, through 16:15 ET. Including it matches `docs/tmp/multileg-gap/stop_check.py`, so a wide spread can stop a fire at once. For example, ask 0.15 and a print at 0.10 is −33%, stopped. The report counts these.
- **Exit:** at the first print where either the trail is armed (the running max return is ≥ +30%) and the return is ≤ running max − 10 points, or the return is ≤ −30% (the stop). Otherwise it is the last print. The exit is at that print's price, so a gap through the stop counts at its real price.
  - This is `exit_r(..., stop=True, trail=True)` from `stop_check.py`, rewritten in the study with its own tests.
- **Unpriced:** a fire with no ask, an ask ≤ 0, or no print at or after the entry time is counted as unpriced.

**Unit:**
- First filter fires to entry print price ≥ `MIN_ALERT_ENTRY_PRICE` (0.10), as the feed does (`feed_rows`), then take the earliest `trigger_time_ct` per contract-day. That order avoids a false "dropped" when a looser version's earlier fire is under 0.10.
- Re-fires are counted per version but not priced.
- **This is not the feed's default view.** The app's feed, unless `showAll` is set (`api/lottery-finder.ts`), also hides fires below the `minTier` floor from `feed_cutoffs` and Q1/Q2-suppressed tickers (`keptSuppressionSql`). The study counts every first fire in the stored universe with an entry ≥ 0.10. A tiered view needs score inputs (flow, macro) that are out of scope here.

**Cohorts, for each other version X against `window7`:**
- **kept:** a first fire under both. Reports the timing shift and the return difference.
- **added:** a first fire under X only. Split by lag (≤ 2 min, > 2 min) and by whether the fire passes its full-window re-check.
- **dropped:** a first fire under `window7` only, by hour.

**Primary comparisons (pre-declared).** For each X:
1. **Whole feed (the decision number):** the day-paired difference in mean known-at return over all first fires, X − `window7`. This is what switching live would change, kept cohort included.
2. **Added fires (the explanation):** the day-paired difference of X's added first fires against `window7`'s first fires, on days that have both.

- **The statistic,** as the 11-06 payoff study computed it:
  - for each day *d*, *m*ₓ(*d*) is the mean known-at return over that version's priced first fires that day;
  - *D*(*d*) = *m*ₓ(*d*) − *m*_window7(*d*), on days where both have at least one priced first fire;
  - the decision number is the mean of *D*(*d*) over those days, every day weighted equally.
  - The pooled per-trade difference, with a day-block bootstrap, is reported beside it. The two differ when fire counts vary a lot by day, for example on the 11-27 and 12-24 half days.
- **Unpriced fires** are left out of each version's means. Each version's unpriced share is reported, and the report flags any two versions whose shares differ by more than 2 points.
- **Interval:** a bootstrap over days, 10,000 resamples, fixed seed. It is Bonferroni-adjusted over the three versions compared with `window7`, so 98.33%.
- **The smallest detectable effect:** the report gives the smallest difference the data could detect at 80% power at that level, so an interval spanning 0 isn't read as a match.
- **Reading** (margin M = 1 percentage point per trade, owner decision, question 2):
  - X is **no worse** if the whole-feed interval's lower bound is above −M;
  - X is **better** if it is above 0;
  - X is **worse** if the upper bound is below −M;
  - anything else is **inconclusive**.
  - The report states the reading; the owner decides.

**Also reported, per version:**
- first fires and all fires per day, by ticker, mode and hour;
- the mean and median return, the share stopped out (and stopped on the entry print), and the share at +50% or better;
- the share of added fires that fail the full-window re-check;
- peak ceiling, as a diagnostic;
- `uw-volume` against `day-sum`.

#### Ledger wiring

This follows `docs/superpowers/plans/2026-12-22-research-ledger-run-log.md`, "Wiring rules".
- **Registration:** one `Study` in `STUDIES` (`ml/src/research_ledger/registry.py`), in the same commit as the script and tests.
- **Window:** `declared_window` = (first session, last session) from the arguments. `run.observe_dates` is called on each tape day and on the dates of each Neon read.
- **Variants, declared before scoring** (rule 4 counts candidates, cohorts compared and hypothesis tests):
  - each version × each of its entry rules: the windowed versions × {known-at, detector entry}; streaming × {trigger + 5 s, cron cadence, detector entry};
  - each primary comparison: `test=<version>-vs-window7-feed` and `test=<version>-vs-window7-added`.
- **Seed:** the bootstrap seed, recorded.
- **Metrics:** the headline numbers the report already computes.
- **Attachments:** `report.md` and the per-version summary CSV.

### Phase 3: run and report

1. `ws-check`, 15:00–18:00 CT on a Tuesday to Friday, and `port-parity`, at any time.
2. `replay` on 12-01 → 12-24, then `fidelity` on those days, in the daytime.
3. `replay` on the remaining sessions, then `report` on all of them, under the heading the fidelity result calls for.
4. The report goes to the owner with its ledger run ids.

## Sessions and scope

- **Sessions:** 2026-09-08 → 2026-12-24, about 75 sessions.
  - Tape layout S1+ throughout. `trading_hours` exists only from 09-21, so hours come from time, not that column.
  - No detector change between 12-01 and 12-24, per the git log.
- **Tickers:** the live universe, keyed on the OCC root and cut to chains that can produce a stored fire. SPXW and NDXP form a separate group (owner decision, question 3).
- **Runtime:**
  - The cost is pure-Python detection across about 400 minutes a day and three windowed versions. Even after the DTE cut it may be 10–20 minutes a day, so over 15 single-core hours.
  - The plan profiles one day first. If the window is impractical, it shares the per-tick gate math across versions before cutting sessions.
  - `replay` runs single-process, one day at a time, resumable, and in the background (owner CPU rule).

## Files by phase

- **Phase 1:**
  - `scripts/lottery_detector_py.py`
  - `scripts/test_lottery_detector_py.py`
- **Phase 2:**
  - `scripts/lottery_cumvol_gate_study.py` (new)
  - `scripts/test_lottery_cumvol_gate_study.py` (new)
  - `ml/src/research_ledger/registry.py` (one `STUDIES` entry; not an owner read, per decision 11)
- **Phase 3:** none (outputs under `docs/tmp/`).

## Data dependencies

- **R2:** `fulltape/{date}-fulltape.parquet` per session, read with `TapeReader.from_env`, with about 2 GB of free cache headroom.
- **Neon, read-only:**
  - `ws-check`: a bounded sample of `ws_option_trades`, 15:00–18:00 CT, Tue–Fri;
  - `fidelity`: `lottery_finder_fires`, 05:00–18:00 CT.
- **Local files:**
  - `docs/tmp/lottery-tapes/` for `port-parity`;
  - `docs/tmp/lottery-cumvol-gate/bad-runs.csv`, pulled by hand from Sentry cron check-ins.
- No migrations, no new env vars, and no writes outside `docs/tmp/` and the ledger.

## Owner reads

- **The study script.** It computes numbers the owner decides on, so it is an owner read, as `lottery_exit_study.py` was. The version logic, pricing and comparison are held on a worktree branch until the owner says yes.
- **The Phase 1 port changes.** They are detector math, so they are shown in the same read.

## Pushing

`ml/src/research_ledger/registry.py` is a nightly watch path (`nightly/README.md`). A push holding it goes after 15:00 CT and outside 07:15–12:30 UTC. `scripts/lottery_detector_py.py` is not a watch path.

## Relation to the index live-fires spec

- Phase 3 of `2026-12-27-lottery-index-live-fires-design.md` copies live's 7-minute behavior, so it waits on the decision here.
- `fidelity` measures how far a tape replay sits from live on the non-index tickers. That informs the rebuild's fire-key bar, but doesn't set it, because the rebuild is a TypeScript replay through the cron's own Pass 1, not this Python port.
- That spec's Phases 1–2 don't touch the gate.

## Open questions (default picks)

### The owner's to decide

1. **The deciding entry time.** **Decided 2026-12-27: known-at.**
   - Default: known-at, the first print at or after the scan that emitted the fire plus 5 s, at the ask.
   - Alternative: the detector's entry print at the ask, as the 11-06 study priced it. That would credit a late fire with a price from minutes before anyone could have seen it.
2. **The streaming version, and what result moves live.** **Decided 2026-12-27: include streaming; M = 1 percentage point per trade.**
   - Default: include `gate=streaming`, and use the whole-feed margin M = 1 percentage point per trade.
   - Alternatives: leave out streaming; a different M; also cap extra alerts per day.
3. **SPXW and NDXP.** **Decided 2026-12-27: a separate, descriptive group.**
   - Default: replay them as a separate, descriptive group, using the tape's spot, outside the primary comparison, with no fidelity check, since they never fired live. SPXW is the owner's main chain, and the decision will apply to it once the index spec's Phase 1 ships.
   - Alternative: leave them out.

### The author's calls, open to correction

4. **`scanEnd` = minute + 16 s,** from the 11-12 measurement. `fidelity` checks it through `inserted_at` − `scanEnd`.
5. **The best available print order:** millisecond time, then the tape `id` when it equals `ws_trade_id`. Otherwise the full time, then UW's counter. Live's BIGSERIAL insert order can't be rebuilt, and `fidelity` reports the entry-price match rate.
6. **`day-sum` counts the day's prints from the first one,** pre-market included.
7. **The fidelity bar:** contract-day Jaccard ≥ 0.95, with bad-run days left out.
8. **The universe cut by ticker list and DTE** before the walk.
9. **The 0.10 floor applied before the first fire is chosen.**
10. **Streaming is bounded to the cron's reach** and starts at each chain's first tick with a usable spot. It has no day-level print floor.
11. **A 5-minute cap on the wait for a known-at entry.**
12. **The decision number weights every day equally,** as the 11-06 study did. The pooled per-trade difference is reported beside it.
13. **The bad-days list is pulled by hand** from Sentry cron check-ins.

## Review log

**Adversarial review, 2026-12-27 (verdict "revise").** Changes:

- **Owner questions 1–3** come from its blocker (the clipped-window fires and the entry lookahead) and its findings on the reading and on the index roots. Known-at entry, the lag split, the full-window re-check and the streaming version were added as defaults.
- **The offset is 16 s, not 48 s.** The 48 s was measured for the candles cron.
- **Pre-market SPY/QQQ prints:** `day-sum` now counts the whole day.
- **The reading's wording:** an interval spanning 0 is no longer read as "at least as well". The whole feed is the decision number; the smallest detectable effect and a margin were added.
- **Pricing** happens in `replay`, and `report` waits on `fidelity`. The entry index comes from the port. The entry print is in the path.
- **The unit** filters by the 0.10 floor first, then picks the first fire.
- **`ws-check`** confirms the websocket sends `volume` and whether ids match, so the replay can order prints as live does.
- **Smaller fixes:**
  - the canceled-print note;
  - the fidelity-fail path;
  - bad days from Sentry and Axiom;
  - test variants declared;
  - the Python-only extras named in the port's header;
  - the DTE cut and the runtime estimate;
  - the claim about the index rebuild's bar narrowed.

**Owner decisions, 2026-12-27:** questions 1–3, each on its default.

**Second adversarial review, 2026-12-27 (verdict "revise").** This is the last review the rule allows. Changes:

- **Streaming:**
  - bounded to the cron's reach;
  - starts at each chain's first tick with a usable spot;
  - no day-level print floor;
  - a cron-cadence entry added, so earlier entry isn't credited to the gate.
- **`report`'s fidelity gate** names the fidelity window (12-01 → 12-24), matching the run order.
- **`ws-check`** now:
  - takes a bounded sample;
  - runs 15:00–18:00 CT, Tue–Fri (no session qualifies on a Monday);
  - compares every detector input, not just `volume` and ids.
- **Print order:** live's tie order is BIGSERIAL insert order, so the replay's order is called the best available match, and `fidelity` reports the entry-price match rate.
- **The statistic is defined:**
  - day-weighted, with the pooled version beside it;
  - unpriced fires handled;
  - the smallest detectable effect at 80% power;
  - Bonferroni over three comparisons.
- **The "whole feed"** is stated to be all stored-universe first fires, not the tiered default view.
- **The index group** is keyed on the OCC root, and its spot difference from live's is stated.
- **Smaller fixes:**
  - the bad-days list comes from a hand-pulled Sentry file;
  - fidelity reports first-fire timing;
  - zero ingest lag is stated;
  - a 5-minute wait cap;
  - the full-window re-check is defined;
  - per-day files are stamped with a version;
  - a `port-parity` step on the saved websocket tapes.
