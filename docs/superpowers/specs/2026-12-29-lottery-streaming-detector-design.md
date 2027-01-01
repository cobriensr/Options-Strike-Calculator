---
status: Approved (owner, 2026-12-29 ~23:50 CT)
date: 2026-12-29
---

# Lottery Finder: a streaming detector service

## Goal

Replace the per-minute `detect-lottery-fires` Vercel cron with an always-on TypeScript service on Railway. The service checks each option trade soon after it lands in Neon, fires on the whole day's volume, and writes each fire within seconds of its trigger. It scores fires with the cron's code; "What changes for a fire" lists every difference.

## Why

- **The owner's decision (2026-12-29).** The volume-gate study (`2026-12-27-lottery-cumvol-gate-study-design.md`, report run `20261230T015459509Z-fdc37c80`, 77 sessions 2026-09-08 → 2026-12-24) found `streaming` **better** than today's gate. That is +0.34 percentage points of return per first fire, 98.33% interval +0.02 to +0.64, with the smallest detectable effect 0.42. The owner chose it for live.
- **What `streaming` means.** The study's `streaming_fires` (`scripts/_cumvol_engine.py`) does three things:
  - it runs `detect_chain_fires` once over each chain's whole day of prints, so the cooldown runs continuously;
  - the "volume since the open" gate counts the day's prints, not the cron's 7-minute slice;
  - each fire is priced 5 s after its trigger (the study's known-at entry).
- **Much of the gain is speed.** About +0.18 of the +0.34 came from entering sooner: streaming's `known_at` minus its `cron` entry is +0.18 per fire. That figure is per fire while the decision number is per day, so the split is approximate. The rest, from which fires are picked, was never tested on its own. A service that delivers fires late gives part of the gain back (owner question 4).
- **Where it runs (owner decision, 2026-12-29).** A new TypeScript service:
  - reads new `ws_option_trades` rows from Neon;
  - keeps each chain's state in memory;
  - reuses the TypeScript detector and scoring;
  - retires the cron.

  uw-stream stays unchanged. The owner's 11-13 rule bars lottery detection from the Python uw-stream, and the TypeScript port of uw-stream has no spec.

- **Take-It's inputs (owner decision, 2026-12-29, re-asked as question 2).** `trigger_vol_to_oi_cum` keeps the trailing 7-minute value Take-It learned on, and the day count goes in a new column.

## What happens today

Recon 2026-12-29. A fact marked † comes from the recon or review reports and was not re-read by the author; the plan re-checks it.

- **The cron.** `api/cron/detect-lottery-fires.ts` runs every minute from 08:25 to 15:05 CT (12:05 on a half day). Its gate is `isMarketHours` in `api/_lib/cron-helpers.ts`: 09:25 ET to close + 5 min. Each run:
  1. reads every ticker's prints from the last 7 minutes (`scanLotteryTicks`, `SCAN_WINDOW_MIN = 7`, `api/_lib/lottery-tick-scan.ts`), with `canceled = FALSE AND price > 0`;
  2. seeds each chain's cooldown from its newest stored fire of the last 12 minutes (`PRIOR_FIRE_LOOKBACK_MIN = SCAN_WINDOW_MIN + LOTTERY_SPEC_V4.cooldownMin`; it was 10 until `2026-12-30-lottery-cooldown-seed-fix.md`, which makes a repeat rare, not never: two overlapping runs can still give one, while a late print can leave a wrong stored fire but no second one);
  3. runs `detectChainFires` (`api/_lib/lottery-finder.ts`) on chains with at least `PER_CHAIN_MIN_PRINTS = 5` prints;
  4. enriches and scores the fires (`enrichFires`, `scoreLotteryV2`, cluster bonus, macro snapshot, `range_pos`, GexBot, Take-It);
  5. inserts each fire into `lottery_finder_fires` with `ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING`.
- **`detectChainFires` is one loop over a time-sorted array.**
  - Its gates use a rolling 5-minute window (`LOTTERY_WINDOW_MIN`): prints, size/OI, IV, |delta|, ask share.
  - The gate on `cumVol / oi` counts from the start of the array. Live, that is the 7-minute slice, so every stored live fire has a 7-minute `trigger_vol_to_oi_cum` ≥ 0.10.
  - The cooldown is 5 minutes from the previous trigger. A seeded cooldown also skips every tick before the seeded fire, so the cron writes no fire earlier than, or within 5 minutes of, a stored one its seed holds. Until `2026-12-30-lottery-cooldown-seed-fix.md` the seed missed fires 10–12 minutes back, and the cron did write such repeats. They are now rare, not never: two runs that overlap can still give one. A late print can leave a stored fire the complete data would not give, but not a second one.
  - Entry is the next print, or the trigger print when it is the last in the array (`Math.min(i + 1, n − 1)`).
  - It returns nothing when the array's first tick has no spot, and it sets `spotAtFirst` from that tick.
- **Fields counted within one call.** `alertSeq`, `minutesSincePrevFire` (`detectChainFires`) and `burstRatioVsPrev`, `entryDropPctVsPrev`, `reloadTagged` (`enrichFires`) are counted over the fires of one call only.
  - With the seed, a live fire is almost always the first of its run. It then gets `alert_seq = 1`, `minutes_since_prev_fire = 0`, null ratios and no RE-LOAD tag. This is derived from the code; the production distribution is unchecked (no Neon SQL 18:00–05:00 CT).
- **Take-It** is an XGBoost model (`ml/src/takeit/train.py`). Its features are every training column outside `NON_FEATURE_COLS`, including `trigger_vol_to_oi_cum`, `spot_at_first`, `entry_price`, `alert_seq`, `minutes_since_prev_fire`, `burst_ratio_vs_prev`, `entry_drop_pct_vs_prev`, `reload_tagged` and `cheap_call_pm_tagged` (`api/_lib/takeit-features.ts`, `ml/src/takeit/build_training_set.py`). It is scored before the INSERT.
- **Anchor legs.** These are the cron's `anchorRequests` → `lookupAnchorLegs` (`api/_lib/anchor-legs.ts`). The lookup reads the chain's prints from `trigger − 30 s` to `trigger + 30 s`.
- **Cluster bonus.** `computeClusterSize` / `applyClusterBonus` are local to the cron and symmetric within a run. The result is stored in `cluster_bonus` and not added to `score`. No reader was found† in `api/`, `src/`, `ml/src` or `nightly/src`.
- **Lag and delivery.** Production trigger-to-insert lag is a median of 40–105 s, with p95 about 5–7 min (the comment on `INSERT_MARGIN_MIN`, `api/_lib/wave2-rule.ts`).
  - `wave2-confirmation` assumes each fire is inserted within `INSERT_MARGIN_MIN = 15` minutes and labels fires 75–90 minutes old (`SETTLE_AGE_MIN = 75`)†.
  - The app's feed (`useLotteryFinder`) polls every 30 s (`POLL_INTERVALS.OTM_FLOW` in `src/constants/index.ts`). Nothing pushes a fire to the owner.
- **How rows arrive.** uw-stream flushes `ws_option_trades` every 2 s or at 500 rows (`ws_batch_size`, `ws_batch_interval_ms` in `uw-stream/src/config.py`).
  - Up to five write transactions can be open at once†: `OptionTradesHandler.flush_concurrency = 2`, plus three `IntervalBAHandler` raw-tick writers. Each batch is inserted in `ws_trade_id` (UUID) order.
  - Ids (`BIGSERIAL`) are assigned at insert and seen at commit, so prints routinely commit out of time order, and a reader polling `id > last_seen` can miss a row whose transaction commits late†.
  - Late landings of 24–44 s are recorded (`uw-stream-pipeline-diagnostics-2026-11-13.md`†), and once 62 s at the open.
  - The table has `received_at` (transaction start) but no `inserted_at`, and keeps 2 days (`WS_OPTION_TRADES_RETENTION_DAYS`)†.
- **Shared code outside Vercel†.**
  - `getDb()` is Neon's HTTP driver and runs in plain Node.
  - `api/_lib/sentry.ts` is enabled only when `VERCEL_ENV === 'production'`, and its `environment` and `tracesSampleRate` key on Vercel and `NODE_ENV`.
  - The cron wrapper needs `@vercel/functions`.
  - `uw-stock-candles.ts` imports `uwFetch` through the `api-helpers.ts` barrel, which pulls in `botid/server`, Schwab and Redis.
  - `api/_lib/db.ts` imports the migration and other `db-*` modules.
  - The UW rate and concurrency limiters are no-ops without the Upstash variables.
  - The root `.dockerignore` excludes `api/`, `src/` and `package*.json`.
  - No TypeScript service runs on Railway today.

## What changes for a fire

Everything else is computed by the cron's code, unchanged.

| What                                                          | Today (cron)                                                                                            | Service                                                                                                                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The "volume since the open" gate                              | 7-minute slice                                                                                          | the day's count (the study's `streaming`)                                                                                                                                            |
| Cooldown                                                      | seeded each minute from stored fires                                                                    | continuous over the day, always from stored fires (a blocked trigger starts none)                                                                                                    |
| `trigger_vol_to_oi_day`                                       | none                                                                                                    | new column, the gate's day count / OI                                                                                                                                                |
| `trigger_vol_to_oi_cum`, `spot_at_first`, the sequence fields | the slice's                                                                                             | the same values, from a virtual slice (Phase 2; owner questions 2 and 6)                                                                                                             |
| `open_interest`                                               | max over the slice                                                                                      | running max over the chain-day                                                                                                                                                       |
| Entry                                                         | next print if the run sees it (0–60 s after the trigger, about 30 s on average), else the trigger print | the same rule: next print if it executed by the fire's cutoff, the scan end of the cron run that would have found it; provisional after 10 s, final at the cutoff (owner question 3) |
| Macro, flow, GexBot, net flow context                         | as of the trigger, read 40–105 s later                                                                  | as of the trigger, read after it (the flow series is extended past the trigger first), so a row not yet written is missing                                                           |
| Take-It's same-type and co-fire lookbacks                     | back from the run time                                                                                  | back from the trigger                                                                                                                                                                |
| `range_pos` (research only)                                   | before the insert                                                                                       | a deferred fill; skipped in shadow                                                                                                                                                   |
| SPXW/NDXP spot (once the index spec's Phase 1 ships)          | the newest index bar stored by the run                                                                  | the newest stored at processing, often one bar older                                                                                                                                 |
| Burst-storm inputs (the same-type lottery fires)              | stored before the run, so same-run fires don't see each other                                           | every fire stored before this one                                                                                                                                                    |
| Co-fire inputs                                                | `silent_boom_alerts`, back from the run time                                                            | `silent_boom_alerts`, back from the trigger (the service writes none)                                                                                                                |
| `cluster_bonus` (no reader)                                   | symmetric within a run                                                                                  | symmetric over ±5 min, filled 6 min after the trigger                                                                                                                                |
| Silent Boom's lottery co-fire inputs                          | see fires 40–105 s late                                                                                 | see them seconds later                                                                                                                                                               |

## Goals

- Fires match the study's `streaming` version on the same days: the service's fire set meets the fidelity bar (contract-day Jaccard ≥ 0.95, Phase 6).
- A fire reaches the table within seconds of its trigger: median ≤ 10 s, measured in shadow.
- One TypeScript detector loop for everything live and for the TypeScript replays. The study's Python port stays the research reference. The TypeScript `streaming` mode is checked against it before Phase 4 ships (Phase 2's parity run) and again in Phase 6.
- No fire is lost to a restart or a deploy: a restart rebuilds the day and writes what it missed, under owner question 7's limit.

## Non-goals

- No change to the v4 gates' values (`LOTTERY_SPEC_V4`), the score, the tiers, the feed's filters or Take-It's model.
- No change to uw-stream.
- No pre-market fires. The reach stays the cron's (Phase 2).
- No rebuild of past fires here. That stays with Phase 3 of `2026-12-27-lottery-index-live-fires-design.md` (see "Effects on other specs").

## Anti-goals

- A second TypeScript detector that drifts from the first.
- A service that keeps Neon awake overnight or on holidays.
- A silent switch. The cron keeps writing live fires until the shadow checks pass and the owner says go.
- Two alerts on one chain inside one cooldown.

## Approaches

The owner picked the first on 2026-12-29.

1. **A new TypeScript service that reads Neon (chosen).** It reuses `api/_lib`, leaves uw-stream as is and retires the cron. A fire lands a few seconds after its entry print (at most 10 s after the trigger) plus scoring time. Cost: the first TypeScript Railway service, and steady small Neon reads during the session.
2. **Port uw-stream to TypeScript and detect inside it.** This is the 11-13 rule's path, and the fastest detection. But it is a rewrite of the live feed with one cutover (one UW token per machine), and there is no gain until it is done.
3. **Keep the cron but have it pick streaming's fires.** The smallest change. It keeps the next-scan entry, so roughly half the gain, and that half was never tested alone.
4. **A Python detector inside uw-stream.** It breaks the 11-13 rule, leaves two detectors and adds work to the feed's process.

## Design

### The fire, end to end (example)

A made-up SPY 0DTE call, on a full day:

- 10:02:41.300 CT, a print takes the chain's day count over 10% of OI while the 5-minute gates pass.
- uw-stream commits it by about 10:02:43, and the service reads it on its next poll.
- The chain's next print is at 10:02:44.100. That is the entry, as the detector rules today.
- The service scores the fire and inserts it at about 10:02:46.
- At 10:04:11, 90 s after the trigger, it fills the anchor-leg columns. At 10:08:41 it fills `cluster_bonus`.
- The feed shows the fire at its next check.

If the next print hadn't come by 10:02:51, the fire would have gone in with the trigger print as a provisional entry. It would have been updated if the next print executed by 10:03:16, the fire's cutoff, and been final after that (owner question 3).

Today the cron's 7-minute count may not pass at all. If it does, the fire lands with the 10:03 run, at a median 40–105 s after the trigger.

### Phase 1: extract the per-fire pipeline (no change in behavior)

The cron's handler holds Pass 1 (enrich, flow, score), the anchor lookup and Pass 2 (macro, `range_pos`, cluster bonus, direction gate, Take-It, GexBot, INSERT). Move them out of the handler:

- `api/_lib/lottery-macro-snapshot.ts` gets `fetchMacroSnapshot`. That is the name `2026-12-27-lottery-index-live-fires-design.md` Phase 3 already uses.
- `api/_lib/lottery-fire-pipeline.ts` gets Pass 1, the anchor lookup and Pass 2. It is also that spec's "shared Pass 1 function".
- The cron and the service call the same functions.

**A scoring context.** The run-scoped caches (`tickerFlowCache`, `candleCache`, the Take-It context, `priorByChain`) and the run-age cutoffs (`CANDLE_RUN_CUTOFF_MS`, the flow deadline) move into a context object.

- The cron builds one per run, as today.
- The service rebuilds the context every minute, so a cached failure expires within a minute. The flow series are the exception: they live for the session day, outside the per-minute context, because the data only grows.
- A cache never serves a fire from data read before that fire's trigger. Before it serves such a fire, the service extends the ticker's flow series (`fetchTickerFlowSeries`, per-tick `ws_net_flow_per_ticker`) with a re-read that overlaps the last 60 s. Rows are merged by their key, so a row that committed late is added, not lost, and the running sums are recomputed in memory. The plan reads `fetchTickerFlowSeries` to settle how its SQL sums move into the cache.
- The service warms each universe ticker's series when polling starts, so the cold first read (5.7–7.6 s at the open, `api/_lib/fire-flow-repair.ts`) is off the alert path.
- The cron's context keeps today's run-age cutoffs (`CANDLE_RUN_CUTOFF_MS`, the flow deadline). The service's context uses per-fire deadlines.
- The lookbacks take an `asOf` from the context. That covers Take-It's same-type 35 minutes and co-fire 10 minutes (`SEQ_LOOKBACK_MIN`, `COFIRE_LOOKBACK_MIN` in `api/_lib/takeit-detect.ts`) and the burst-storm and co-fire reads. The cron passes its run time, as today. The service passes the fire's trigger, so a fire written late sees what it would have seen on time.
- The context has an `addStoredFire` method. The service calls it after each insert, so a later fire in the same minute sees it in its burst-storm list (the same-type lottery fires). It doesn't touch the co-fire list, which the lottery reads only from `silent_boom_alerts`.

**Cut the barrel import.** `uw-stock-candles.ts` imports `uwFetch` from `./uw-fetch.js`, not `api-helpers.ts`.

**Where the constants go.** `PER_CHAIN_MIN_PRINTS` and `PRIOR_FIRE_LOOKBACK_MIN` move to `api/_lib/lottery-tick-scan.ts`, beside `SCAN_WINDOW_MIN`, since they describe the 7-minute walk, which the TypeScript replay scripts keep.

**Tests.** Behavior is unchanged, but three tests move with the code:

- `api/__tests__/detect-lottery-fires.test.ts` moves its `uwFetch` mock from `../_lib/api-helpers.js` to `../_lib/uw-fetch.js`, so its four "null range_pos" cases still exercise the real `fetchStockCandles1m`.
- `api/__tests__/lottery-finder.test.ts`, and its `scripts/_lib/gate-plan.mjs` rule, read `TICKERS_WITH_GEX_STRIKE` from wherever `fetchMacroSnapshot` lands.
- `scripts/test_cumvol_engine.py::test_walk_constants_are_lives` reads the two constants from `lottery-tick-scan.ts`.
- New unit tests cover the modules, including the R4 failure modes: flow fetch error, anchor lookup reject, Take-It prefetch failure, INSERT reject.

**Owner read** (trade math, a refactor counts).

### Phase 2: the streaming detector core (pure TypeScript)

**One loop.** Turn `detectChainFires`' loop into a stepper in `api/_lib/lottery-finder.ts`:

- `createChainDetector(config)` returns an object with `push(tick, oi)`, `expire(nowMs)` and `finish()`. The config gives the DTE, the cooldown check and a mode:
  - `slice`, the batch path with today's semantics: the volume count runs from the first pushed tick, `spotAtFirst` is the first tick's spot, and a seeded fire's cooldown skips every tick before it ends.
  - `streaming`, for the service and the TypeScript replays: the semantics below. The stepper is pushed every kept print. Prints before the chain's first usable-spot print add to the day count only, and the detector's ticks start at that print, as in `streaming_fires` (`chain.day_cum[first:]`).
- OI comes with each tick. The batch path passes its fixed OI; the stream passes the running maximum.
- `expire(nowMs)` is the only thing that ends a wait for an entry print by time, and the batch path never calls it.
- `detectChainFires` becomes "push every tick in `slice` mode, then finish", with unchanged output and unchanged tests.

**Entry.** The entry follows the cron's rule (owner question 3, decided 2027-01-01). A fire's **cutoff** is the first of `cronScanEnds(date)` at or after its trigger: the scan end of the cron run that would have found it, 0–60 s after the trigger. The chain's next print is the entry if it executed at or before the cutoff. Otherwise, whether it came later or not at all, the trigger print is the entry. In `streaming`:

- a next print pushed while the fire waits settles it at once, with that print or, if it executed after the cutoff, the trigger print;
- `expire(nowMs)` with `nowMs` at or past the cutoff settles a waiting fire with the trigger print as final;
- `expire(nowMs)` 10 s after the trigger, with the cutoff still ahead, emits the fire with the trigger print as a provisional entry;
- a provisional fire's next print replaces its entry, and Take-It is rescored, if it executed at or before the cutoff. At the cutoff the provisional entry is final.
- The service passes `expire` the start time of its last completed poll, so a print committed before the cutoff is seen, as the cron's query at the cutoff would see it. A print the service sees only after the cutoff, such as a late commit caught by the overlap re-read, never changes a final entry. It is counted.
- Example: a trigger at 10:00:05 has its cutoff at 10:00:16. A next print at 10:00:09 is the entry. If none has come by 10:00:16, the trigger price is final then, and a print at 10:00:40 changes nothing. A trigger at 10:00:20 (cutoff 10:01:16) with no print by 10:00:30 goes out provisional, and a print at 10:00:55 replaces its entry.
- The replacement rewrites every column that depends on the entry: `entry_price` and the entry's time and id columns, `cheap_call_pm_tagged` (`isCheapCallPm` checks `entryPrice < 1`), `takeit_features`, `takeit_prob` and `entry_provisional = false`. It sets `takeit_top_features` back to NULL, so `takeit-fill-shap` explains the new vector.
- A replaced entry can cross the feed's two price filters, `MIN_ALERT_ENTRY_PRICE` and `entry_price * trigger_window_size * 100 >= minPremium` (`api/lottery-finder.ts`). So the fire can appear in or leave the feed at that moment, and Phase 6 counts how often for each.

The replays (`finish()`) keep today's rule, the trigger print when it is the last.

**Streaming semantics (the study's `streaming_fires`).** Per chain-day:

- **Start:** the chain's first kept print with a usable spot. A kept print is uncanceled, with price > 0, in `(executed_at, id)` order.
- **The volume gate:** it reads the day count, the sum of `size` over every kept print of the chain that day, pre-market included. It counts only inside the reach and is 0 outside it, so a trigger outside the reach can't fire or start a cooldown.
- **The reach:** from the cron's first run that day less 7 minutes (that is, `open − 5 min + 16 s − 7 min`) through its last run (`close + 5 min + 16 s`). On a full day that is 08:18:16 → 15:05:16 CT. Open and close come from the market calendar, so a half day ends early.
- **The cooldown:** continuous over the day. A trigger at t is emitted only when both hold:
  - (a) the stepper's own last emitted fire is at least 5 minutes before t;
  - (b) the config's check `canFire(t)` passes. In the service that is the write rule: the chain has no stored fire later than t − 5 min (Phase 4). In a replay it always passes.

  Every emitted fire starts the stepper's own cooldown from its trigger, as `detectChainFires` does (`lastFireTs = tsMs`), whatever happens to it next. That covers a fire waiting for its entry, written, queued for a retry, too old to write after a restart, or dropped as out of universe, which the study's `streaming_fires` and the cron both let hold the cooldown. A trigger that (b) blocks is not emitted: it starts no cooldown and waits for no entry. A fire the database blocks makes the service re-derive the chain (Phase 4).

- **OI:** the running maximum of the chain's `open_interest` so far that day. The study used the chain-day's whole maximum, which looks ahead. Open interest is set before the open, so the two should agree; Phase 6 counts disagreements.
- **No print floor** at the day level (owner, 2026-12-28). The detector's own minimum of 5 prints in the window stays.

**What the stepper computes, per fire, against a virtual 7-minute slice.** Take the virtual scan end `vscan` to be the first of the cron's scan ends at or after the trigger (the study's `cron_scan_ends` with `bisect_left`). On a full day the first scan end is 08:25:16, so a trigger between 08:18:16 and 08:25:16 takes 08:25:16. The slice is `[vscan − 7 min, trigger]`. Then:

- `trigger_vol_to_oi_cum` = the slice's size / OI. This is what Take-It learned on, by the owner's decision (question 2).
- the new column `trigger_vol_to_oi_day` = the day count / OI. This is what the gate used.
- `spot_at_first` = the spot of the first usable-spot print at or after `vscan − 7 min` (never past the trigger). The mode is classified against it, as the study did.
- `alert_seq`, `minutes_since_prev_fire`, `burst_ratio_vs_prev`, `entry_drop_pct_vs_prev`, `reload_tagged`: what the cron would have written, the first-of-run values (owner question 6).

**Tests.**

- An input/output table for the stepper.
- The loop as it is before this phase is kept as a frozen test oracle, a test-only copy. A property test on made-up tick streams checks that `slice` mode, pushed one tick at a time, gives exactly what the oracle gives.
- A parity fixture for `streaming` mode: a made-up tick stream, committed with the fires the Python `streaming_fires` gives on it. A script that ships with the fixture generates them. Vitest checks the TypeScript against it.
- Before Phase 4 ships, a by-hand parity run of `streaming` mode against `streaming_fires` on the saved tapes the study's `port-parity` used (`docs/tmp/lottery-tapes/`). The result goes in the plan's ledger, so Phase 6 sees only ingestion effects.
- Tests for the reach boundary, a trigger the cooldown check blocks (it starts no cooldown), pre-spot prints counting toward the day only, `expire` and the provisional entry, the running OI, and the virtual-slice fields against a hand-worked case.

**Owner read.**

### Phase 3: the migration

One numbered migration in `api/_lib/db-migrations.ts`, with its `api/__tests__/db.test.ts` updates:

- `lottery_finder_fires.trigger_vol_to_oi_day NUMERIC NULL`. Old rows stay NULL.
- `lottery_finder_fires.entry_provisional BOOLEAN NOT NULL DEFAULT false` (owner question 3).
- `lottery_finder_fires.fills_pending TEXT[] NULL`: the deferred fills still to run on the fire (Phase 4). The cron writes NULL.
- The columns are added before the shadow table is created, so it gets them.
- A table `lottery_finder_fires_shadow`, `LIKE lottery_finder_fires INCLUDING ALL`, with its `id` default replaced by its own sequence, so shadow rows don't draw live ids. The shadow phase writes here.
- While the shadow table exists, a migration that alters `lottery_finder_fires` alters it the same way. A pglite test runs the migrations and checks that the two tables have the same columns and types.

**Owner read.**

### Phase 4: the service core (`lottery-stream/`, name is the builder's call)

The code and its tests, run locally against pglite. Nothing deploys in this phase.

Its first commit also brings its tsconfig, the vitest include, ESLint and a gate area (`AREA_PATTERNS` in `scripts/_lib/gate-plan.mjs`), so the gate checks the code from the start. The same goes for `LOTTERY_STREAM_TARGET` (`shadow` | `live`, a deploy-free switch for cutover and rollback, which R7 allows). It is read in `env.ts` and listed in `docs/ENVIRONMENT.md` and `.env.example` in that commit.

**The day.** Each session day (market calendar in `src/data/marketHours.ts`; no SQL on weekends or holidays), the service:

- reads the day's stored fires (target table) and loads the day's universe prints so far, paged under the HTTP driver's 64 MiB cap;
- polls from 08:10 CT;
- stops reading prints at the end of the reach, and runs the deferred fills and the sweep for 15 more minutes (to 15:20:16 on a full day);
- runs an end-of-session reconciliation, which counts ids read against the table for the day's id range and reports the difference;
- is idle, with no connection or query, until the next session. Neon sleeps 18:00–05:00 CT.

**Memory.** Prints are kept per chain in typed column arrays, as the Python `ChainDay` does, not one object per print.

- Budget: about 2 GB resident at 5.1 million universe prints, the study's largest day.
- A cold load of a full day should take at most 3 minutes.
- The plan measures both before Phase 5.

**The universe.** It reads only the tickers in `LOTTERY_V3_TICKERS ∪ LOTTERY_EXTENDED_TICKERS`, at DTE ≤ 3.

- A chain outside that set can never classify into a mode (`classifyMode`), and a chain's cooldown is its own, so dropping it early leaves the fire set unchanged.
- The cron reads every ticker today.

**The poller.**

- Every second it reads full rows for `id > high_water`.
- Every 10 s it reads only the ids above the high-water mark of L ago (at least 60 s), and fetches full rows for any it hasn't seen.
- L is set above the longest uw-stream write transaction, which the plan measures (`interval_flush_max_s`), plus the 10 s between overlap reads and the 1 s poll. Example: id 100 is assigned at 5.5 s and commits at 60.5 s, while id 101 commits at 6 s. The overlap read at 70 s starts from the high-water mark at the 10 s mark, which already includes 101, so with L = 60 s id 100 is lost.
- So each row is read in full about once, plus a cheap id overlap. The cron reads each row seven times.

**Late prints and the write rule.** A print older than its chain's last processed tick is a late print. The chain is re-derived from its stored day in `streaming` mode.

- **The write rule** is the cron's (owner question 1, decided): no fire on a chain earlier than, or within 5 minutes of, one already stored. So a trigger at t is allowed only when the chain has no stored fire that day later than t − 5 min.
- The rule is the stepper's check (b), so a re-derived chain takes its cooldown from its stored fires, as the cron's seed does. A derived trigger the rule blocks starts no cooldown. An emitted fire holds the cooldown from its trigger through its entry wait and its pipeline (check (a)), so a later print in the same burst can't fire while the first is unstored.
- A chain has at most one INSERT in flight. The INSERT enforces the rule in SQL: `INSERT … SELECT … WHERE NOT EXISTS` a stored fire on the chain that day with `trigger_time_ct > t − 5 min`, plus `ON CONFLICT … DO NOTHING`. Inside one writer that is race-free. It doesn't serialize two writers, and the lease (below) is the only guard across instances.
- A fire the database blocks means the chain holds a stored fire the service didn't know of. The block is counted and logged, the fire is dropped, and the chain is re-derived from its stored fires.
- **A re-derivation keeps the cutoff.** It calls `expire(print time)` before it pushes each print, so each fire's entry follows the cutoff rule in trade time, as live. Without it, a trigger at 10:00:00 with the next print at 10:08:00, re-derived at 10:10, would be stored with the 10:08 price. After every re-derivation, as at a restart, each stored `entry_provisional` fire on the chain whose cutoff the wall clock hasn't passed is finished from the chain's prints: its next print if it executed by the cutoff, else the trigger print. One whose cutoff has passed is final, and a re-derived entry that differs from it is counted, not written. Check (b) blocks such a fire in the re-derivation itself, so it would otherwise never get its entry.
- **A failed INSERT** (one that `withDbRetry` gives up on) goes to a retry queue, retried each minute until 15 minutes after its trigger (owner question 7's limit). While queued it holds the cooldown. Past the limit it is dropped, logged and counted, and it still holds the cooldown for the rest of the day.
- Example: F1 is stored at 10:00:05.0. A print at 10:00:04.2 commits 3 s late, and re-derivation triggers at 10:00:04.2, which the rule blocks. A passing tick at 10:05:04.5 doesn't fire. The first passing tick at or after 10:05:05.0 does.

**One writer.** The service takes an Upstash lease before it reads or writes, like uw-stream's (`uw-stream/src/ws_lease.py`). A new instance in a deploy overlap waits for it. The plan sets the TTL and renewal under R6. An instance that fails to renew stops writing before its lease can expire, then exits. Railway restarts it, and the restart path, which takes the lease first, recovers the day.

**SPXW and NDXP.** Their 0DTE chains take their spot from Schwab index bars, using `fillIndexSpots` from `2026-12-27-lottery-index-live-fires-design.md` Phase 1.

- Live, the rule is the newest bar stored when the print is processed, with no age cap (that spec's decision 4), refreshed every few seconds.
- On a re-derivation, the newest bar stored now would look ahead. So a print takes the newest bar that ends at or before its own time, less the usual storage delay. The plan measures that delay from `index_candles_1m`; the memo puts it near 64 s. A rebuilt fire then sees about what live saw.
- A print before the day's first bar waits for it.
- Until that module exists, the two stay silent, as today.

**Per fire.**

- It runs the Phase 1 pipeline with the current minute's scoring context, with a bounded number at once.
- It inserts into the target table with `ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING`.
- It calls `addStoredFire`.
- Same-day cross-fire reads go to the target table, so in shadow the service sees its own fires: burst storm, cluster bonus, the write rule and the rebuild's stored keys. The co-fire read stays on `silent_boom_alerts`.
- Reads of earlier sessions stay on the live tables: Take-It's win rates (`loadPriorWinRates`, over `lottery_finder_fires.peak_ceiling_pct`), `lottery_ticker_stats` and outcomes.
- **Deferred fills:**
  - at trigger + 30 s + L (the ±30 s window plus the poller's overlap, about 90 s), the anchor and spread columns;
  - at trigger + 6 min, `cluster_bonus` over stored fires ±5 min;
  - `range_pos`, which is research only and not a Take-It input, off the alert path. It is skipped in shadow, so the service doesn't share the UW candle limiter with the cron.

  The INSERT writes NULL explicitly in each deferred column, since `cluster_bonus` defaults to 0, and lists the fire's deferred fills in `fills_pending`. A fill removes its name when it is done, whether its value is a value or NULL (a fire with no anchor print, or `range_pos` on a cash-index root, is done). A minute sweep runs the fills still pending on fires past their fill time and under 15 min old, which covers a crash. A fill still failing at 15 minutes is removed from the list and counted.

- Data stamped at or before the trigger but not yet written (net flow, macro, GexBot) is read as missing. That is what a real-time system can know. It can move `direction_gated` and the score on some fires; Phase 6 counts how many.

**A restart** works in this order:

1. take the lease, then read the day's stored keys and each chain's stored fire times;
2. re-derive every universe chain's day in `streaming` mode, with the write rule over the stored fire times as its cooldown check;
3. run the pipeline only for derived fires that the write rule allows, that aren't stored, and that fall inside owner question 7's limit. An allowed fire past the limit is not written, but it holds the cooldown like any emitted fire (Phase 2), so the next fire lands where live's would have;
4. finish provisional entries whose cutoff the wall clock hasn't passed; the rest are final;
5. run the sweep.

The run report counts late fires and skipped ones.

**Operations.**

- **Health:** `/healthz`, with no database call.
- **Heartbeat:** a new Sentry cron monitor on the cron's schedule (`* 13-21 * * 1-5` UTC), routed by the existing cron-alert rule. The service checks in every minute of that schedule. Idle minutes send `ok` with no database call, like the cron's skip check-ins: before polling starts, after the reach and fills, holidays and half-day afternoons. In session, the status is `ok` when the minute's polls and every fire's pipeline finished, and `error` when a poll failed or a pipeline threw. `sentryCheckInDirect` (`api/_lib/cron-instrumentation.ts`) returns early unless `VERCEL_ENV === 'production'`, so Phase 5a changes it too. The cron's degraded counters (`macroSnapshotFailures`, the `flowSeries*`, `takeit*`, `gex*` and `anchors*` counts) are logged per minute.
- **The feed-tier monitor:** the cron's `feedTier1..3` counts and its "completed" log line move to the service. The zero-tier-1 Sentry alert keyed on `message:"detect-lottery-fires completed" feedTier1:0` is re-pointed to the service's message at cutover (Phase 7). The cron's line is pino output on Vercel. The plan first reads that alert's query and data source, then sends the service's line through the same path. That path is unverified: the Sentry SDK's logs or a log drain.
- **Axiom:** one event a minute with prints read, late prints, fires, provisional entries, lag percentiles and the degraded counters, all in `meta`. Nothing is added to `AXIOM_TOP_LEVEL_KEYS`.
- **SHAP flags.** `takeit-fill-shap` (every 2 min) selects `takeit_features`, calls the sidecar, then writes with `UPDATE … WHERE t.takeit_top_features IS NULL` (`writeTopFeatures`). A replacement between its select and its update would leave flags for the old vector. So its UPDATE also matches the `takeit_features` it explained, and a replaced vector is explained on its next tick. `api/cron/takeit-fill-shap.ts` changes in this phase. Shadow rows get no SHAP flags, since that cron reads only the live table, and Phase 6 doesn't compare them.
- **No-trades warning:** a Sentry warning when no prints are read for 2 minutes inside the session, like the cron's empty-scan warning.

**Tests.** pglite and unit tests, with no real database or host:

- the poller, including a late-committing row caught by the id re-read;
- a late print and the write rule: the example's blocked trigger starts no cooldown, and the conditional INSERT blocks a fire inside a stored fire's cooldown;
- the lease: a second instance writes nothing until the first lets go;
- a provisional entry replaced by a print executed by its cutoff, with the SHAP reset; one left final by a print after it; and a fire whose cutoff comes before its 10 s wait, settled final with the trigger print at the cutoff;
- a fire served from a flow series extended past its trigger;
- the heartbeat's idle check-ins;
- the day load and the restart order;
- the deferred fills and the crash sweep;
- the shadow/live target;
- no query outside the session;
- the heartbeat's status rule, including a DB reject and a pipeline throw (R4).

**Owner read** (it computes and writes the scores).

### Phase 5: deploy plumbing

Split so each piece ships on its own:

- **5a, shared modules:**
  - `api/_lib/sentry.ts` is enabled when `RAILWAY_ENVIRONMENT === 'production'` too, with `environment` from that variable, the production trace rate and server name `lottery-stream`;
  - the direct check-in moves out of `api/_lib/cron-instrumentation.ts`, which imports `@vercel/functions` and the `api-helpers.js` barrel, into its own module that both use. It sends on `RAILWAY_ENVIRONMENT === 'production'` too;
  - `env.ts` reads `RAILWAY_ENVIRONMENT`, and it goes in `docs/ENVIRONMENT.md` and `.env.example`, in the same commit.
- **5b, build:**
  - an esbuild bundle of the service with its `api/_lib` and `src/` imports, in a Dockerfile built from the repo root, like nightly's;
  - the plan checks first whether Railway honors a per-Dockerfile ignore file; if not, it re-admits the files in the root `.dockerignore`, which is a nightly watch path, so that push follows nightly's window and keeps `nightly/tests/test_image_layout.py` green;
  - the watch paths: the service's own folder only (owner question 5, decided);
  - a pre-push guard like uw-stream's. It holds a push that touches the service's own folder from 08:00 to 15:25 CT on a session day: polling starts at 08:10, and the fills and the sweep end at 15:20:16. A fix for a broken live service goes out at once;
  - the redeploy after the close: at 15:30 CT each session day, a scheduled job deploys the service, through Railway's API, at the newest `main` commit whose CI run passed. Vercel holds a build until CI's Deploy Gate passes, but a Railway API deploy doesn't wait. A Railway restart reuses the old image, so it isn't enough. The plan first checks which mechanism Railway offers: a GitHub Actions schedule with a token scoped to the one service, or a Railway automation. A security review covers the token.
- **5c, repo integration:** `CLAUDE.md` (Architecture, Deployment), `docs/DEPLOYMENT.md`, the service README, `vercel.json` `ignoreCommand` (and its test), `.github/workflows/ci.yml` if CI needs a job for the service, `.github/dependabot.yml`.
- **5d, by hand:**
  - the Railway service: watch paths, restart on failure, the environment;
  - the Sentry monitor;
  - deploy in shadow.

**Environment.**

- Existing values: `DATABASE_URL`, `UW_API_KEY`, the Upstash `KV_REST_API_URL` and `KV_REST_API_TOKEN` (so it shares the UW limiters with Vercel), `BLOB_READ_WRITE_TOKEN` (the Take-It bundle), `SENTRY_DSN`, `AXIOM_*`, `LOG_LEVEL`.
- New: `LOTTERY_STREAM_TARGET` (Phase 4) and `RAILWAY_ENVIRONMENT` (5a, set by Railway). The redeploy job's Railway token lives in that job's secrets, not in the service.

### Phase 6: shadow (owner question 8 sets the bar)

The service writes `lottery_finder_fires_shadow` while the cron keeps writing live. After each session's Full Tape lands, a comparison reports:

- **Who runs it:** it runs unattended each shadow morning, once the Full Tape has landed. It is preferably a nightly step, since nightly already lands the tape, with the report in R2 like nightly's others. A scheduled job is the fallback if nightly's memory can't hold the replay, which peaked at 7.4 GiB in the study. The plan picks by nightly's memory limit.
- **Fire set:** the shadow table against the study's `replay` `streaming` fires for that day, main group, contract-day Jaccard. No day is left out for the service's own trouble: its failed minutes, missed polls and restarts are reported and count against it. Only a day whose Full Tape is incomplete is left out. The tooling extends the study's `fidelity` with a target table and version, or adds a small script beside it (builder's call). Either way it is an owner read.
- **The index group** (SPXW and NDXP, once the index spec's Phase 1 ships): reported apart from the main group, by root, with each side's fire count. A root with zero fires on either side over the shadow sessions is flagged for the owner, never counted as agreement.
  - **The reference has to fill index spot.** The Full Tape carries no `underlying_price` on NDXP prints: on 12-09, 0 of 23,138 NDXP 0DTE prints had one (checked 2026-12-29, verifier-confirmed). So the study's replay gives NDXP zero fires by construction. With a placeholder spot, 12-09 gives 451 window7 and 402 `streaming` NDXP fires.
  - So the index group's reference is a replay that fills spot for SPXW and NDXP from `index_candles_1m` (SPX, NDX bars) by the index spec's rule, as live does. It is built with the index spec's Phase 1.
  - The index group is reported with its own numbers and is not part of the cutover bar (owner question 8).
- **Fires the complete data doesn't give:** stored shadow fires that an end-of-day re-derivation over the day's complete prints doesn't reproduce at the same trigger time, and first fires whose trigger differs from the re-derivation's.
- **Lag:** trigger to `inserted_at`, as p10, median and p90, overall and by CT hour.
- **Scores:** on chains and trigger times shared with the cron, the share with equal `score`, tier, `direction_gated` and `takeit_prob` within 0.01. These are reported, with no bar, for the owner to read at cutover.
- **Also:**
  - provisional entries and their price change;
  - late prints, late fires and skipped fires;
  - running-OI against whole-day-OI disagreements;
  - the reconciliation's missed-row counts;
  - memory and one restart drill.

### Phase 7: cutover (owner's go)

- **The session day before, after the close:** push the commit that retires the cron: `vercel.json` `crons` and `functions` entries, `SCHEDULE_MAP`, the `cron-jobs.test.ts` count, the handler's tests rewritten around the pipeline module, the `gate-plan.mjs` rule. Then check that the production deployment no longer lists `detect-lottery-fires` among its crons. Vercel holds a build until CI's Deploy Gate passes, so the cron can't be retired in the minutes before the open.
- **Before 08:00 CT on cutover day:**
  1. set `LOTTERY_STREAM_TARGET=live`. On Railway that redeploys the service, and before 08:10 its cold load is empty;
  2. re-point the zero-tier-1 alert;
  3. mute the Sentry monitor `detect-lottery-fires`, so its missed minutes don't page. It is deleted by hand after the first live session.
- **Rollback, in this order:**
  1. set the target to `shadow`, so the service stops writing live. This restarts it, with up to 3 minutes of cold load, writing nothing live;
  2. revert the retire commit, which brings the cron back once CI's Deploy Gate passes (about 7–8 min).

  No live fires are written in between. That gap is the price of never having two writers. The cron's code stays in git history.

### Phase 8: faster delivery to the feed (owner question 4)

The default is a light "newest fire id" read every 5 s while the market is open, and a new id fetches the full feed at once. The 30 s full poll stays. So updates to stored rows still show as fast as today: a replaced provisional entry and its Take-It value, the SHAP flags, the anchor and spread badge, `cluster_bonus` and the wave-2 labels. It needs:

- a small API change, a since-id mode on `api/lottery-finder.ts` or a tiny endpoint beside it, behind the same owner-or-guest guard (UW-derived data);
- the hook change in `useLotteryFinder`.

It isn't an owner read.

## Effects on other specs

- **`2026-12-27-lottery-index-live-fires-design.md`.**
  - Phase 1's `fillIndexSpots` is reused by the service, and can still ship on the cron first.
  - Phase 3 reuses this spec's Phase 1 modules, which carry its names.
  - Phase 3's rebuild should use the streaming core (Phase 2 here), not the 7-minute walk. Its "on hold" note is updated once this spec is approved.
- **`2026-12-27-lottery-cumvol-gate-study-design.md`.** `test_walk_constants_are_lives` reads its constants from `lottery-tick-scan.ts` after Phase 1.

## Data dependencies

- **Reads:**
  - `ws_option_trades`;
  - the target table (stored keys, burst-storm and cluster look-backs);
  - `silent_boom_alerts`;
  - the macro tables `fetchMacroSnapshot` reads (`flow_data`, `spot_exposures`, `strike_exposures`);
  - `ws_net_flow_per_ticker` (flow series);
  - the GexBot snapshots;
  - `index_candles_1m` (index spot);
  - `lottery_ticker_stats`;
  - UW REST 1-minute candles (`range_pos`, as today);
  - the Take-It bundle in Vercel Blob;
  - Upstash (limiters, win-rate cache, the service's lease).
- **Writes:** `lottery_finder_fires` (after cutover) and `lottery_finder_fires_shadow`.
- **Migration:** one (Phase 3).
- **Environment:** as listed in Phase 5.

## Owner reads

Phases 1–4, 6 (the comparison tooling) and 7 are owner reads: trade math, a migration and the code that writes live scores. Phases 5 and 8 aren't. Phase 1 (about 11 files), Phase 4 (its wiring commit alone is about 7) and Phase 5c (about 8) split into plan tasks of at most 5 files each.

## Rollout and checks

Each phase ships on its own:

- Phases 1–4 change nothing live. Phase 1 is a refactor, Phase 2 a pure library, Phase 3 a nullable column and an empty table, and Phase 4 code that isn't deployed.
- Phase 5 deploys in shadow.
- Phase 7 waits for Phase 6's report and the owner's go.

**Unchecked, for the plan:**

- the live `alert_seq` distribution (read-only SQL after 05:00 CT);
- whether OI changes during the day;
- uw-stream's longest write transaction;
- the memory and reload budget;
- whether Railway honors a per-Dockerfile ignore file, and its memory limit;
- which Railway mechanism deploys the newest `main` on a schedule, and the scope of its token;
- Railway's deploy overlap for a new service (the lease assumes there is one, as for uw-stream).
- whether pglite handles `LIKE … INCLUDING ALL` with the generated `combined_score` column;
- the zero-tier-1 alert's query and data source;
- nightly's memory limit, for the Phase 6 replay;
- the storage delay of `index_candles_1m` bars, for the re-derivation's index spot.

## Open questions (default picks)

### The owner's to decide

1. **Prints that commit out of order.** **Decided 2026-12-29: the cron's rule.** The service fires on what has committed. A batch that commits a few seconds late can show the true trigger was 0.8 s earlier, or that there was no fire at all.
   - Default: the cron's rule. Once a fire is stored on a chain, nothing is written earlier than it or within 5 minutes of it. So there are never two alerts inside one cooldown, but a fire written on incomplete data stays, as it can today. Phase 6 measures how often.
   - **Correction, 2026-12-30** (`2026-12-30-lottery-cooldown-seed-fix.md`). The cron did not keep this rule when it was decided: its seed missed fires 10–12 minutes back, so it stored repeats. With the fix, two alerts inside one cooldown from the cron are rare, not never: two overlapping runs can still give one. A late print can leave a stored fire the complete data would not give, but not a second one.
   - Alternatives: a settle delay, processing a chain's prints only once they are 5 s old, which costs 5 s on every alert; or retracting superseded fires, which makes alerts vanish from the feed.
2. **`trigger_vol_to_oi_cum` for Take-It (re-asked with a new fact).** **Decided 2026-12-29: keep the 7-minute value.** A fire streaming adds where the cron has none usually carries a 7-minute value below 0.10, since otherwise the cron would have fired on it. Some don't, such as a later fire on a chain where the cron's own cooldown fell differently. Every live training row is at or above 0.10.
   - Take-It is a tree model, so it scores those fires as it scores its lowest-volume ones.
   - Default: keep the 7-minute value. Fires the cron also makes score exactly as today.
     - **Measured 2027-01-01** (`docs/tmp/lottery-stream/cron-replay.ts`, a replay of the cron's own functions at each scan end against Plan A's stepper, on the three October tapes). "Exactly" holds on 97.6–98.5% of the fires both make, matched by chain and trigger millisecond. On the rest (38, 60 and 100 fires, 1.5–2.4%), the stepper triggers on an earlier print of the same millisecond than the cron: the day's count has passed 0.10 there, while the cron's 7-minute count passes it one print later. Those fires carry a lower 7-minute value than the cron's (198 of 198), and their entry can differ too (below).
   - Alternative: the day count, which stays at or above 0.10 but raises the value, and moves Take-It, on the fires the cron also makes.
3. **The entry print.** **Decided 2026-12-29: wait up to 10 s, then a provisional entry.** Measured on the study's streaming first fires: the chain's next print comes within 5 s for 52%, within 10 s for 62%, within 30 s for 76% and within 60 s for 84%.
   - Default: wait up to 10 s, then write the fire with the trigger print as a provisional entry (`entry_provisional`), and replace it and rescore Take-It once when the next print comes. With no limit, the feed's entry and Take-It value could change once on about 38% of first fires.
   - Alternatives: always wait for the next print, which costs a quarter of first fires more than 30 s; or never wait.
   - **A limit on the replacement (review 2). Decided 2026-12-29: a 60 s cap. Replaced 2027-01-01 by the cron's cutoff** ("Entry", Phase 1). Only 84% of first fires get a next print within 60 s, so with no limit some entries and Take-It values would change tens of minutes after the owner saw the fire.
     - What the cron does: a fire the first run after its trigger finds takes the next print only if that run can see it, and that run reads 0–60 s past the trigger, about 30 s on average. Otherwise the trigger print is its final entry. A fire the cron finds only on a later run, once older prints leave its 7-minute read, takes a next print up to about 7 minutes after the trigger (373 s at most over 10-29 to 11-12, `docs/tmp/fire-insert-lag-results-2026-11-12.md`). The streaming detector triggers each fire at its own print, so it has no such later-run fires.
     - Measured on the three October tapes (4,000–7,400 streaming fires a day; `docs/tmp/lottery-stream/entry-gaps-exact.ts`), by the share of fires whose entry changes after it is shown, and the share whose entry differs from the cron's: a 60 s cap, 21–27% and 11–14%; a 30 s cap, 14–18% and 8–10%; the cutoff, 12–15% and none by construction. A fixed cap can't match the cron, whose limit falls at a different point in the minute for each fire.
     - Against a replay of the cron itself (`docs/tmp/lottery-stream/cron-replay.ts`, 2027-01-01), the cutoff's entry differs from the cron's on 13, 15 and 24 of the fires both make (0.4–0.6%). Every one is a fire triggered on a different print of the same millisecond (question 2's measurement), and none comes from the later-run exception: no fire the cron stores only on a later run is among the fires both make.
     - The cutoff keeps `entry_price`, a Take-It feature, as the cron would store it, for the reason question 2 keeps the 7-minute value. Its cost: the rule follows the cron's minute even after the cron retires.
     - Alternatives: a 60 s or 30 s cap, or no limit.
4. **Delivery to the feed.** **Decided 2026-12-29: the 5 s check (Phase 8), with the 30 s full poll kept.** Seconds from trigger to when the owner sees a fire:

   | Delivery                | When the owner sees it                           |
   | ----------------------- | ------------------------------------------------ |
   | Cron today              | 40–105 s median to insert, plus 0–30 s           |
   | Service + the 30 s poll | about 10 s plus 0–30 s, so about 25 s on average |
   | Service + a 5 s check   | about 10 s plus 0–5 s, so about 12 s on average  |
   | Study's assumption      | 5 s                                              |

   The owner's own reaction time comes on top of every line.
   - Default: Phase 8, the 5 s check.
   - Alternatives: keep the 30 s poll; or a web push for tier-1 fires.

5. **Deploys of shared code.** **Decided 2026-12-29: an automatic redeploy after the close.** The service bundles shared `api/_lib` and `src/` files, and through `db.ts` that reaches the migration and `db-*` modules. A guard on those files would hold most backend pushes until after the close.
   - Default: the service watches only its own folder. Shared-code changes reach it in an automatic redeploy after the close each session day. A fix for a broken live feed is redeployed by hand at once. Until the close, the service runs the code it started with. A migration that changes `lottery_finder_fires` is applied after the close.
   - Alternatives: watch the shared files with no window, so each daytime push restarts the service and delays alerts while it rebuilds (time measured in Phase 6); or a push window on all of them.
6. **The other Take-It inputs that depend on the slice.** **Decided 2026-12-29: the cron's values.** These are `alert_seq`, `minutes_since_prev_fire`, `burst_ratio_vs_prev`, `entry_drop_pct_vs_prev`, `reload_tagged` and `spot_at_first`.
   - Default: the cron's values, as for question 2. That keeps the sequence fields at their first-of-run values, which `api/lottery-finder.ts` already calls broken.
   - Alternative: compute them over the chain's day. That fixes the fields, matches the backfilled training rows, and shifts Take-It's inputs.
7. **Fires found late after a restart or outage.** **Decided 2026-12-29: write those within 15 minutes.** `wave2-confirmation` assumes every fire is stored within 15 minutes of its trigger.
   - Default: write those within 15 minutes, and log and count the rest.
   - Alternative: write them all, which can mislabel wave-2 on neighbors.
8. **The shadow bar.** **Decided 2026-12-29: the default bar, on the main group, with the lag from trigger to insert.**
   - Default: 5 sessions, each with contract-day Jaccard ≥ 0.95, fires the complete data doesn't reproduce ≤ 2% of stored fires, and a median lag ≤ 10 s. The bar covers the main group. The index group (SPXW, NDXP) is reported with its own numbers and no bar.
   - Alternative: more sessions, or a lag bar on p90.
   - **What the lag counts (review 2). Decided 2026-12-29: trigger to insert, median ≤ 10 s.** Trigger to insert includes the entry wait (median about 4 s on first fires, at most 10 s), uw-stream's 2 s flush, the 1 s poll and scoring. So a median of 10 s or less is tight.
     - Default: keep trigger to insert, median ≤ 10 s. The report also gives the lag from when the entry is known (the entry print's commit, or trigger + 10 s).
     - Alternatives: a 15 s bar on trigger to insert; or the bar on the entry-known lag, say 5 s.

### The author's calls, open to correction

9. The poller: full rows every second, an id re-read of the last L every 10 s, and L set from a measurement: the longest write transaction plus 11 s, at least 60 s.
10. Deferred fills: anchors at trigger + 30 s + L (about 90 s), `cluster_bonus` at + 6 min, `range_pos` (skipped in shadow), each written NULL at insert, and a minute sweep for NULLs.
11. OI is the running maximum, not the whole day's.
12. Polling starts at 08:10 CT, 8 minutes before the reach.
13. The bundle is built with esbuild in a repo-root Dockerfile.
14. Typed column arrays per chain, with a 2 GB and 3-minute budget.
15. SPXW/NDXP use the newest stored index bar at processing, with no age cap.
16. One writer: an Upstash lease, plus the write rule inside the INSERT.
17. The flow series is extended past a fire's trigger before it serves the fire, and warmed when polling starts.
18. The redeploy after the close at 15:30 CT, through Railway's API, with the push guard 08:00–15:20 CT.
19. `slice` and `streaming` modes in one stepper, a frozen oracle of today's loop, and a Python-generated parity fixture.
20. Every emitted fire holds the cooldown. There is one INSERT in flight per chain, a database block makes the chain re-derive, and a failed INSERT goes to a retry queue until 15 minutes.
21. `fills_pending` marks the deferred fills still to run.
22. Phase 6 runs as a nightly step (a scheduled job if nightly's memory can't hold it). The index group's reference fills spot from the index bars.

## Review log

**Adversarial review 1, 2026-12-29 (verdict "revise").** Changes:

- **Late prints (blocker):** a write rule (owner question 1), the end-of-day "fires the complete data doesn't give" check, and an end-of-session reconciliation.
- **Take-It's 7-minute value (blocker):** added fires fall below 0.10. Re-asked as owner question 2, with how a tree model treats it.
- **Entry wait:** measured from the study's day files and made owner question 3, with the provisional entry and `entry_provisional`.
- **Restart:** read stored keys first, run the pipeline only for new fires, a sweep for NULL fills, and one cooldown rule. The anchor fill moved to + 90 s, past L.
- **Memory:** typed column arrays and a budget.
- **Late fires:** the 15-minute limit from wave-2 became question 7's default.
- **Cross-fire inputs:** fixed with `addStoredFire`, and the target table named for cross-fire reads.
- **Operations:** the feed-tier monitor, its alert, the degraded counters and the heartbeat status rule.
- **Phase 1 tests:** the test moves listed (the `uwFetch` mock, `TICKERS_WITH_GEX_STRIKE`, the study constants).
- **The stepper:** takes OI per tick, and its time limit runs only through `expire`.
- **Phase split:** the old Phase 4 split into 4 (core) and 5a–5d.
- **Push window:** the reach through `db.ts` added, and question 5 reworked.
- **Smaller items:**
  - the "reads go down" claim fixed with an id-only re-read;
  - the Sentry environment;
  - SPXW spot timing;
  - the shadow table's own sequence;
  - "What changes for a fire" added;
  - Phase 8 needs an API change;
  - "one detector" reworded;
  - the two specs' extractions reconciled.

**Owner decisions after review 1, 2026-12-29.** Questions 1, 2, 3 and 5 were decided as their defaults: the cron's write rule for late prints; the 7-minute `trigger_vol_to_oi_cum`; a 10 s entry wait, then a provisional entry; an automatic redeploy after the close. Questions 4, 6, 7 and 8 stand on their defaults until the owner says otherwise.

**Adversarial review 2, 2026-12-29 (verdict "revise").** Changes:

- **The cooldown after a blocked trigger (blocker):** the cooldown always comes from stored fires, through the stepper's cooldown check. A blocked trigger starts none. The example and both cases are in Phase 4's tests.
- **One writer:** an Upstash lease, and the write rule inside the INSERT. The cutover retires the cron the evening before and checks the deployment. The rollback has an order.
- **Stale flow series:** a cache never serves a fire from data read before its trigger. The series is extended incrementally and warmed at the start, which takes the cold read off the alert path.
- **The stepper:** `slice` and `streaming` modes, with pre-spot prints in the day count. Today's loop is kept as a frozen oracle, with a Python-generated parity fixture and a by-hand parity run on the saved tapes before Phase 4 ships.
- **Provisional entries:** the columns to rewrite, the SHAP reset, the feed's price floor and the restart step. The time cap is owner question 3's open part.
- **Phase 8:** the 30 s full poll stays beside the 5 s id check.
- **Wiring:** the gate, the tsconfig, vitest and the `LOTTERY_STREAM_TARGET` work moved into Phase 4 (R7).
- **The shadow table:** migrations keep it in step, checked by a pglite test.
- **The heartbeat:** the schedule, idle check-ins and the `sentryCheckInDirect` change.
- **The redeploy after the close:** a scheduled deploy of the newest `main`, the push guard's hours, and "applied" for migrations.
- **Reads of earlier sessions** stay on the live tables.
- **Smaller items:**
  - the old monitor muted at cutover;
  - the cron keeps its run-age cutoffs;
  - `vscan` is the first cron scan end;
  - deferred columns written NULL;
  - lookbacks back from the trigger;
  - the plan splits Phase 1 and 5c;
  - `range_pos` skipped in shadow;
  - the lag measure is owner question 8's open part.

**Adversarial review 3, 2026-12-29 (verdict "revise", the last review allowed).** Changes:

- **Fires waiting to be stored (blocker):** every emitted fire holds the cooldown from its trigger, as `detectChainFires` does. There is one INSERT in flight per chain, and the lease is named as the only guard across instances.
- **A failed INSERT:** a retry queue until 15 minutes, holding the cooldown.
- **Too-old fires after a restart** hold the cooldown without being written. Out-of-universe fires hold it too, as in the study.
- **`takeit-fill-shap`** matches the features it explained.
- **The flow series** live for the day, with a 60 s overlap re-read.
- **Phase 6:**
  - it runs unattended (a nightly step);
  - the service's failed minutes count against it;
  - the index group's reference fills spot from index bars, since the tape has no NDXP spot (checked 2026-12-29), and the group sits outside the bar.
- **Deferred fills:** `fills_pending`, so a NULL value can be final, and the sweep runs to 15:20:16.
- **The redeploy** takes the newest `main` that passed CI.
- **Smaller items:**
  - the check-in module leaves the barrel behind;
  - the alert's log path is checked first;
  - question 2's premise reworded;
  - the premium floor counted;
  - Phase 4 splits;
  - re-derivation uses the bar known at the print's time;
  - a lost lease means exit and restart.

**Owner decisions after review 3, 2026-12-29 ~23:40 CT.** Every remaining question took its default: the 60 s replacement cap (3); the 5 s check (4); the cron's sequence values (6); late fires written within 15 minutes (7); and the shadow bar with the lag from trigger to insert, median ≤ 10 s, on the main group only (8). No owner question is open.

**Corrections before Plan B, 2027-01-01.** From a peer read of the spec (2026-12-30, each point checked by a verifier) and Plan A's final review. None changes an owner decision.

- **A re-derivation keeps the entry cap** (Phase 4, "Late prints"): it calls `expire(print time)` before each push, and finishes the chain's stored provisional fires afterwards.
- **The poller's overlap** (Phase 4, question 9): L also covers the 10 s between overlap reads and the 1 s poll. The anchor fill moves with it, to trigger + 30 s + L.
- **`addStoredFire`** (Phase 1) feeds only the burst-storm list. The lottery's co-fire inputs come from `silent_boom_alerts`, which the service doesn't write ("What changes for a fire", Phase 4, Data dependencies).
- **The cron's entry wait** (question 3, "What changes for a fire") is 0–60 s after the trigger, not 16–76 s. The 60 s cap is the cron's longest wait, not its typical one.

**Owner decision after the corrections, 2027-01-01.** Told that the cron waits 0–60 s, not 16–76 s, the owner kept the 60 s replacement cap (question 3).

**Owner decision, 2027-01-01 ~02:10 CT.** Asked to check the cron's wait again, then shown the tape counts for three rules, the owner replaced the 60 s cap with the cron's cutoff (question 3, "Entry" in Phase 1). Two facts were corrected with it:

- "60 s is the longest the cron waits" holds only for a fire the first run after the trigger finds.
- The 38% of first fires whose entry can change is the figure with no limit; a 60 s cap gives about 22%.

The rule changes the `streaming` stepper in `api/_lib/lottery-finder.ts`: Plan B's owner read 1 carries it, and `ENTRY_REPLACE_CAP_MS` goes.
