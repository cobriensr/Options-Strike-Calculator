# Capture UW's intraday IV term structure; read GEXBot's archived per-strike profile

**Status:** Part A approved by the owner on 2026-12-28, to be built ahead of the stocks work; its plan is `docs/superpowers/plans/2026-12-28-uw-iv-capture.md`, which also lists what changed since this spec was written. Part B still awaits the owner's go-ahead. Revised after adversarial review (rounds 1–3, the last allowed).
**Owner decisions (2026-12-11):** after a data-coverage audit of UW, GEXBot and Schwab, the owner chose two items to act on next: UW's intraday IV term structure and implied move, and GEXBot's classic per-strike GEX profile. The owner's Schwab fills are out of scope for now ("don't worry about my fills for the moment").

## Goal

Store UW's `iv_term_structure:SPX`, `iv_term_structure:SPXW` (on trial) and `interpolated_iv:SPX` websocket channels in Neon, at most one row per key per minute. Make GEXBot's archived classic `gex_zero` per-strike profile readable for research.

## Why

- **UW's IV term structure is lost every day it isn't captured.**
  - The REST endpoints (`/stock/{ticker}/volatility/term-structure`, `/stock/{ticker}/interpolated-iv`) take only a `date` and return one snapshot per date, with no intraday history.
  - Today the repo stores one term-structure snapshot after the close (`api/cron/fetch-vol-surface.ts`, 21:35 UTC, table `vol_term_structure`). The analyze endpoint calls interpolated-iv live and stores nothing (`fetchIvTermContext`).
  - For a premium seller, the 0DTE implied move through the morning is what the market is paying.
  - The owner decided to capture `iv_term_structure:SPX` on 2026-10-02 (`docs/superpowers/specs/uw-api-ws-alignment-2026-10-23.md`, "Decisions (user, 2026-10-02)" item 3). Task W6 of `docs/superpowers/plans/2026-10-23-uw-ws-capture.md` was never built. That plan's migration ids 191–196 are stale.
- **A 1-minute 0DTE IV table already exists, with no writer.**
  - `iv_monitor` (migration #25) was written by `api/cron/monitor-iv.ts` from interpolated-iv until that cron was removed on 2026-04-30 (commit 8adc47447).
  - Two readers still use it: `build-features-phase2.ts` takes its first row of the day as `zeroDteVol`, and `engineerMonitorFeatures` in `build-features-monitor.ts` reads it for `iv_open`, `iv_max`, `iv_range`, `iv_at_t2` and the crush rate. Those features have been NULL since April, unless `scripts/backfill-iv-monitor.mjs` has written rows since (unverified).
  - The tables here are its natural replacement. Repointing `engineerMonitorFeatures` is a follow-up (Non-goals); `zeroDteVol` may fold into A6 (open question 3).
- **GEXBot's per-strike profile is already captured, but nothing reads it.**
  - `fetch-gexbot-fast` fetches classic `gex_zero` for 16 tickers every minute. `mergeClassic` keeps only `CLASSIC_BASIC_FIELDS` and drops `strikes[]`.
  - But the end-of-day archive (`api/cron/archive-gexbot-eod.ts`, R2 `gexbot-eod/{TICKER}/{date}.zip`, since 2026-10-28) holds the same response every ~2 s for every ticker. That's 13,360 SPX snapshots on 10-28, with the history windows included.
  - The EOD design (`2026-10-28-gexbot-eod-capture-design.md`, Non-goals) dropped live strike polling for that reason. No script reads the ZIPs.
  - So the gap is a reader, not capture. The afternoon pin study will need one.

## Part A: UW IV channels in uw-stream

### What the channels send (UW docs; live types unverified)

- **Join frames:**
  - `{"channel":"iv_term_structure:SPX","msg_type":"join"}`
  - `{"channel":"iv_term_structure:SPXW","msg_type":"join"}`
  - `{"channel":"interpolated_iv:SPX","msg_type":"join"}`
- **Which SPX expiries the channel sends is unsettled.**
  - **REST sends only the monthlies.** UW calls the channel the live counterpart of `/stock/:ticker/volatility/term-structure`. The docstring of `addVolSurfaceFeatures` in `build-features-phase2.ts` says that endpoint "only returns monthly+ expiries (min DTE ~15)". The stored `vol_term_structure` points agree: 23 and 51 days on 02-25, 10 and 38 days on 03-10 (`docs/tmp/live-data-integrity-2026-11-06/vanna-scale-check.md`).
  - **The websocket may send more.** Its doc in `docs/unusual-whales-openapi.yaml` (`/api/socket/iv_term_structure`) calls its entries "the raw per-expiry entries that the `interpolated_iv` channels interpolate onto fixed horizons", and those horizons include 1, 5 and 7 days. So `iv_term_structure:SPX` may carry daily expiries too.
- **`iv_term_structure:SPXW` is on trial for the daily expiries.** UW already treats SPXW as its own websocket ticker (`option_trades:SPXW` is subscribed in production). Whether this channel accepts it is unknown. A probe can't settle it, because the production token on a second host drops production. So A5 subscribes it, and keeps it only if it sends daily expiries that the SPX channel doesn't.
- **`iv_term_structure`:** one message per expiry whose values changed, at most every ~5 s per ticker. It carries no timestamp:
  - `ticker`, `date` (the trading date), `expiry`;
  - `volatility`: annualized decimal, the average of the ATM call and put IV;
  - `implied_move`: SPX points;
  - `implied_move_perc`: a fraction.
- **`interpolated_iv`** (`docs/unusual-whales-openapi.yaml`, `/api/socket/interpolated_iv`): `ticker`, `date`, `days` ∈ {1, 5, 7, 14, 30, 60, 90, 180, 365} trading days, `is_exact` (true when a real expiry matched), `volatility`, `implied_move`, `implied_move_perc`, in the same units.
- **Parsing:** accept numbers and numeric strings for every value (the unusual-whales-websocket skill warns UW often sends strings). Every value may be null.
- **Unknowns, settled on the first captured session (A5):**
  - whether `iv_term_structure:SPX` sends daily expiries or only the monthlies;
  - whether `iv_term_structure:SPXW` exists and sends daily expiries, including a 0DTE row;
  - whether `interpolated_iv` `days = 1` means today's expiry or the next session's;
  - whether a join sends a full snapshot of every expiry, or only later changes;
  - which trading date UW stamps in `date` before the open;
  - whether the channels send anything overnight.

### Storage

Two tables from one numbered migration. Main's latest is #218; take the next free id at build time, and update `api/__tests__/db.test.ts`.

- **`ws_iv_term_structure`:**

  | Column              | Type                      |
  | ------------------- | ------------------------- |
  | `ticker`            | TEXT NOT NULL             |
  | `trade_date`        | DATE NOT NULL             |
  | `expiry`            | DATE NOT NULL             |
  | `ts_minute`         | TIMESTAMPTZ NOT NULL      |
  | `volatility`        | DOUBLE PRECISION NOT NULL |
  | `implied_move`      | DOUBLE PRECISION NULL     |
  | `implied_move_perc` | DOUBLE PRECISION NULL     |
  | `received_at`       | TIMESTAMPTZ NOT NULL      |

  Primary key `(ticker, ts_minute, expiry)`, so "the curve at minute m" and "day d" are prefix scans. One expiry's history is the rarer query and scans by ticker and time.

- **`ws_interpolated_iv`:**

  | Column              | Type                      |
  | ------------------- | ------------------------- |
  | `ticker`            | TEXT NOT NULL             |
  | `trade_date`        | DATE NOT NULL             |
  | `days`              | SMALLINT NOT NULL         |
  | `is_exact`          | BOOLEAN NULL              |
  | `ts_minute`         | TIMESTAMPTZ NOT NULL      |
  | `volatility`        | DOUBLE PRECISION NOT NULL |
  | `implied_move`      | DOUBLE PRECISION NULL     |
  | `implied_move_perc` | DOUBLE PRECISION NULL     |
  | `received_at`       | TIMESTAMPTZ NOT NULL      |

  Primary key `(ticker, ts_minute, days)`.

- **The timestamp:** `ts_minute` = floor(receive time, 1 minute), because the frames carry no timestamp. Within a minute the last value wins (`db.bulk_upsert_replace`), which keeps rewrites idempotent (R6). This is the rule the 10-23 spec set.
- **The trade date:** `trade_date` is the receive time's date in ET, the way `GexStrikeExpiryHandler` uses `_today_et`, not UW's payload `date`. Before the open UW may still stamp the previous session, which would file Monday's 08:05 CT rows under Friday and make Monday's expiry read as 3 DTE.
  - A frame whose payload `date` differs from the ET receive date is still written, under the ET date, and counted. A5 reports the count.
  - A frame whose `expiry` is before `trade_date` (Friday's expiry arriving Monday morning) is dropped and counted.
- **A change log, not a minute grid.** UW sends a row only when an expiry's values change, so a key with no change in a minute has no row for that minute. Frames outside the write window are dropped, so an expiry that doesn't change after 08:00 has no row until it does. **Readers take the latest row at or before minute m** for each key. A5 measures each expiry's first in-window row and the gaps between rows.
- **No upper expiry filter.** Every expiry UW sends is stored. The REST leg A6 retires stores every expiry it gets, about 19 a day (`docs/tmp/research-data-inventory-2026-05-29.md`), so a cap would lose the long end.
- **Volume:** an upper bound, because only changed values arrive. If a channel sends the full SPX/SPXW ladder (roughly 80 expiries), at most about 35k rows (~4 MB) a day; the monthlies alone are a few thousand. `ws_interpolated_iv` adds about 3.5k. No cleanup job: even at the upper bound, about 1 GB a year, the whole history is worth keeping.

### Handlers

- **Classes:** `IvTermStructureHandler` (`uw-stream/src/handlers/iv_term_structure.py`) and `InterpolatedIvHandler` (`uw-stream/src/handlers/interpolated_iv.py`), modeled on `GexStrikeExpiryHandler`:
  - filter and parse in `enqueue`;
  - truncate to `ts_minute`;
  - dedupe by key in `_flush`;
  - sort rows;
  - write with `bulk_upsert_replace`.
- **Registry: one handler subclass per channel, so `ticker` comes from the channel, not the payload.** A handler never sees which channel a frame came on: `Router.dispatch` (`router.py`) calls `handler.enqueue(payload)`, and `main._build_handlers` builds one instance per handler class. So the term-structure handler gets per-ticker subclasses (`SPXIvTermStructureHandler`, `SPXWIvTermStructureHandler`), each with a class-level `TICKER`, mapped by exact entries in `uw-stream/src/channel_registry.py` (`EXACT_CHANNEL_NAMES` and `handler_class_for_channel`), the way `interval_ba` maps `SPXWIntervalBAHandler` and its siblings. Each subclass gets its own instance, so SPX and SPXW rows never collide, even if UW stamps both `SPX` (UW folds SPXW into SPX on `greek_flow_expiry`, per `plans/2026-10-23-uw-ws-capture.md` W6). `interpolated_iv:SPX` gets the same treatment with one subclass.
- **The write window:** 08:00 CT to 30 minutes after the close, on trading days. That is the Neon window's start and the trading-day rules of `in_neon_window` in `handlers/periscope.py` (early closes and holidays), but a later end: Cboe's regular session for SPX and SPXW options runs to 15:15 CT (only expiring PM-settled SPXW stop at 15:00), so the Neon window's 15:15:59 end would drop the last updates. Neon stays awake until 18:00 CT. Overnight frames never wake Neon.
- **Frames outside the window** are dropped and counted, not held. Once a minute, if any were dropped, the handler logs that minute's count per channel. A join brings a burst of one frame per expiry if UW sends a snapshot, and joins mostly happen at overnight reconnects, so this log is A5's evidence on the snapshot question.
- **R4:**
  - a malformed frame is logged by class and counted, and never stops the handler;
  - a failed flush surfaces through the handler base's existing error path.
  - Tests cover each case.

### Connections

- **The problem:**
  - `Settings.channel_shards` (`uw-stream/src/config.py`) gives every per-ticker family its own shard, and `_validate_shard_count` refuses more than `UW_MAX_CONNECTIONS` (10).
  - Production uses 9 today: six family shards of `[45, 45, 45, 43, 45, 41]` channels (`test_channel_shards.py`), Periscope alone on conn6, and two `option_trades` mirrors.
  - Two more families, each on its own shard, would make 11, and `Settings()` would fail at boot.
- **Two places these channels must not go:**
  - **Periscope's shard.** `_bind_periscope_reconnect` (`uw-stream/src/main.py`) binds Periscope's self-heal only when every channel on its shard starts with `periscope:`. Any other channel there switches the heal off and sends a `periscope_shared_shard` error at every boot. The Periscope design chose a Periscope-only shard on purpose (`2026-12-07-uw-periscope-capture-design.md`, open question 9).
  - **A 10th socket.** That sits exactly at UW's cap and leaves no headroom.
- **The change:**
  - Name the two families (`iv_term_structure`, `interpolated_iv`) as low-rate snapshot families, in one frozen set in `config.py`. Their channels are taken out of the per-ticker family grouping.
  - **Fold order in `channel_shards`:** family shards first, then the globals' fold (unchanged), then the IV channels' fold, then the mirrors appended. The IV channels fold as one group, the way the globals do: onto the first family shard that fits them all, never onto a `periscope:` shard. Only if none fits do they get their own shard. Folding them before the globals would move the globals and change two shards.
  - **Where they land** (local dry run of `Settings.channel_shards` with the production list plus `periscope:SPX`, 2026-12-12): conn0 `option_trades` 45; conn1 `option_trades` + 4 globals 45; conn2 `gex_strike_expiry` 45; conn3 `gex_strike_expiry` 43; conn4 `net_flow` 45; conn5 `net_flow` 41; conn6 Periscope 1; conn7–conn8 mirrors.
    - With all three IV channels, the group lands on conn5 (`net_flow`, 41 → 44).
    - If A5 drops the SPXW trial, the two left land on conn3 (`gex_strike_expiry`, 43 → 45).
  - Every shard keeps its index; only the receiving shard gains channels.
  - Option-trades mirrors copy only `option_trades:` channels, so the IV channels are never doubled.
- **The cost:** a drop on the receiving shard pauses the IV feeds together with that shard's other family for a reconnect gap of a few seconds. The IV rows are minute-level, so the cost is at most one minute's value.
- **Tests and docs:**
  - **In `uw-stream/tests/test_channel_shards.py`:**
    - the production list plus `periscope:SPX` plus the three IV channels gives 9 shards, with conn0–conn8 keeping their indices and the IV group on conn5;
    - the same with the two non-trial IV channels puts them on conn3;
    - the Periscope shard holds only `periscope:SPX`;
    - a layout with no room anywhere puts the IV channels on their own shard, not Periscope's.
  - **In `uw-stream/tests/test_main.py`:** with the IV channels present, `_bind_periscope_reconnect` still binds and sends no `periscope_shared_shard` event.
  - **In `uw-stream/README.md`:** update the shard map and the Channels table.
  - **In `config.py`:** update the `channel_shards` docstring, whose "family-contiguous" wording no longer holds for the receiving shard.

### Silence alarm

- **What's missing:** `subscription_watchdog.py` alerts on channels that never ack a join, but not on a channel that acks and then goes quiet. Without an alarm, capture-or-lose data could stop silently, which is the failure this plan exists to prevent.
- **Which channels:** only IV-family channels present in `settings.channels`. A channel that isn't subscribed (A4 deployed before A5, or a channel later removed from `WS_CHANNELS`) is never checked, so it can't raise a false alarm.
- **The check:**
  - During a session, measure silence from the latest of three times: 08:30 CT on that day, the process's boot, and the last data frame the channel's handler accepted. Each handler subclass records that time itself. `ChannelMetrics.last_message_ts` won't do: `state.touch` in `router.py` refreshes it for an error frame too, so a channel UW refuses would look alive.
  - 15 minutes of silence sends one Sentry event per channel per session, at `level="error"`, the level Periscope's stale alert uses (`capture_message` in `handlers/periscope.py`).
- **Session hours:** 08:30 CT to the close, on trading days only.
  - The trading day and the close come from `market_calendar`'s `MARKET_CLOSED_DATES` and `EARLY_CLOSE_DATES`, read the way `periscope._window_minutes` reads them (the close in ET, converted to CT).
  - `market_calendar` has no session-open constant (its 09:31 ET is a trade-window open), and Periscope's 08:00 CT is the Neon window's start. The open here is the cash open, 08:30 CT, named as a constant in the watchdog.
  - So weekends, holidays and early closes never alarm, and a weekend's silence never carries into Monday's open.

### Phases (Part A)

1. **A1, the migration** (owner reads it before it ships): `api/_lib/db-migrations.ts`, `api/__tests__/db.test.ts`. Hold it on a worktree branch until the owner says yes.
2. **A2, handlers and registry:** the two handler files (with their per-ticker subclasses), `channel_registry.py`, `uw-stream/tests/test_iv_term_structure.py`, `uw-stream/tests/test_interpolated_iv.py`. Deploying this subscribes nothing yet. Per the deploy-order rule, the handler ships before `WS_CHANNELS` names it. The tests cover an SPX and an SPXW frame both stamped `"ticker":"SPX"` landing under their own tickers, an expiry before the trade date dropped, a date-mismatch frame written under the ET date, the window's 15:30 CT end, and the per-minute out-of-window log line.
3. **A3, connections:** `config.py` `channel_shards`, `tests/test_channel_shards.py`, `tests/test_main.py`, `uw-stream/README.md`.
4. **A4, silence alarm:** `subscription_watchdog.py` and its test.
5. **A5, switch on and check.** Only after A1's migration is applied in production (confirmed in daytime from `schema_migrations`) and A2–A4 are deployed:
   - read production's current `WS_CHANNELS` alone: pipe `railway variables --service uw-stream --json` into a one-liner that prints only that key (it isn't a secret; nothing else is printed);
   - build `Settings` locally with the new `WS_CHANNELS` value and print `channel_shards`. It must show 9 shards, the IV group on conn5 and Periscope alone;
   - after 15:00 CT, append `iv_term_structure:SPX,iv_term_structure:SPXW,interpolated_iv:SPX` to `WS_CHANNELS` on Railway (through the CLI, never printed);
   - tell the owner first: if `iv_term_structure:SPXW` is accepted but stays silent, the silence alarm sends an error-level Sentry event at about 08:45 CT on that session. That is the trial failing, not an outage;
   - after the next session, check:
     - **the SPXW trial:** whether it sends daily expiries, with a 0DTE row, that the SPX channel doesn't. If not, remove it from `WS_CHANNELS` after 15:00 CT (the other two then move to conn3; recheck the shards locally first);
     - **the SPX expiries against `vol_term_structure`:** the last in-window `iv_term_structure:SPX` row per expiry against that evening's REST snapshot, which the websocket-over-REST rule requires before A6. Match on expiry, with `dte` = `expiry − trade_date` in calendar days, as the REST `dte` counts (02-25 to 03-20 is 23). Compare `volatility` with `volatility`, and the websocket's `implied_move_perc` with `vol_term_structure.implied_move`: `storeTermStructure` writes `implied_move_perc ?? implied_move` there, so that column holds the fraction, not points. Record which expiries the REST set holds (third Fridays only, or more);
     - **the close:** each expiry's last frame time against 15:15 CT, which shows whether the 15:30 window end is enough;
     - **units:** `interpolated_iv` against the analyze endpoint's live interpolated-iv call;
     - **the change log:** each expiry's first in-window row and the gaps between rows, and the per-minute out-of-window counts around the night's reconnects. A burst of about one frame per expiry right after a join means UW sends a snapshot. If it sends none, a quiet far expiry has no row until it changes, and a carry-in at the window's open becomes a follow-up;
     - the counts of date-mismatch frames and of dropped past-expiry frames;
     - nothing written outside the window, and the Periscope self-heal still bound (no `periscope_shared_shard` event);
   - record the results in an "As built" section here.
6. **A6, retire the REST term-structure leg** (after A5's comparison passes and 5 clean sessions of capture):
   - **The cron:** remove the term-structure fetch and its `vol_term_structure` write from `api/cron/fetch-vol-surface.ts`, keeping its realized-vol and IV-rank legs, which have no websocket channel. Its skip guard (`SELECT COUNT(*) FROM vol_term_structure WHERE date = today`) and its `VOL_SURFACE_LEGS` / `nothingLanded` status logic are built around that leg, so they move to the remaining legs' tables and list.
   - **The reader:** repoint `addVolSurfaceFeatures` in `build-features-phase2` by date, with no fixed cutover date. For each date, use `vol_term_structure` when it has rows (history, and anything `scripts/backfill-vol-surface.mjs` refetches), else `ws_iv_term_structure`.
   - **What it reads from the websocket table,** to match the REST set exactly: `ticker = 'SPX'` only, never SPXW; only the expiries the REST set holds, which A5 records (third Fridays, unless A5 finds otherwise); the last row per expiry at or before the close + 15 min; and `dte` = `expiry − trade_date` in calendar days. Otherwise a daily expiry near 30 days would become "closest to 30 days" and silently change `iv_ts_spread`, `iv_ts_contango` and `iv_ts_slope_0d_30d` against their history.
   - **`zeroDteVol`** (owner, 2026-12-12): repoint it from the dead `iv_monitor` to the first in-window `ws_interpolated_iv` row of the day with `ticker = 'SPX'` and `days = 1`, provided A5 showed that `days = 1` means today's expiry. If it means the next session's, A6 stops and asks the owner. Use `iv_monitor` on dates where it has rows. The commit message names the source change, because the `iv_ts_*` features come back after months of NULL from a new table.
   - **Tests, in the same commit:** the cron no longer calls the term-structure endpoint and still reports each remaining leg honestly; the reader takes `vol_term_structure` on a date that has rows and the websocket table on one that doesn't; SPXW rows and non-REST expiries are ignored; `zeroDteVol` reads `iv_monitor` where it has rows and the first `days = 1` row otherwise.

**Deploy timing:**

- Pushes to `uw-stream/` go after 15:00 CT (CLAUDE.md, Deployment). A failed boot would stop the whole service, including the only live futures feed, which is why A5 checks the shards locally first.
- A1 deploys with Vercel. Its migration applies by the repo's normal route, after any migrations other sessions have pending (memory `feedback_dont_apply_other_sessions_migrations`), and never between 18:00 and 05:00 CT.

### The REST cron's term-structure leg retires (A6)

CLAUDE.md's websocket-over-REST rule (owner, 2026-10-28) says to retire a REST job once a websocket writer carrying the same data is live and checked against it. `fetch-vol-surface`'s term-structure leg is that job: `iv_term_structure:SPX` is UW's live counterpart of the same endpoint.

- **The end-of-day curve is still captured.** Cboe's regular session for SPX and SPXW options runs to 15:15 CT, and the IV handlers write until 15:30 CT, so their last row per expiry is the closing curve; A5 checks each expiry's last frame time. The REST job runs at 21:35 UTC, which is 15:35 CT in winter and 16:35 CT under daylight saving; either way the market is shut.
- **The long end is kept.** The websocket writer stores every expiry, as the REST leg did.
- **The reader moves, it doesn't block.** `build-features-phase2` reads `vol_term_structure` today; A6 repoints it.
- **What stays:** the realized-vol and IV-rank legs of the same cron, which have no websocket channel (the rule's no-channel exception).

## Part B: read GEXBot's archived per-strike profile

### What the archive holds (`api/cron/archive-gexbot-eod.ts`, EOD design spec)

- **Location:** each `gexbot-eod/{TICKER}/{date}.zip`, in the same R2 bucket as the Full Tape, has a gzip JSON entry for classic `gex_zero` (`{T}/classic/gex_zero/…json.gz`). For SPX on 10-28 that was 8.8 MB gzipped inside an ~85 MB ZIP: 13,360 snapshots from 13:30:02 to 20:00:00 UTC.
- **Snapshot contents:** `timestamp`, `spot` and `strikes[]`, where each row is `[strike, gex_vol, gex_oi, priors]`.
  - `gex_vol` and `gex_oi` are naive GEX (calls positive, puts negative) from today's volume and from open interest. Σ`gex_vol` = `sum_gex_vol`. The unit is not stated (an earlier note inferred $MM; unverified).
  - `priors` holds 5 absolute `gex_vol` values at about t−1, 5, 10, 15 and 30 minutes.
- **When priors fill in:** each fills only once its lookback has elapsed. On 10-28 the first non-zero values came 67, 307, 606, 906 and 1,806 s after the open, so the vendor's zeros last about 6–7 s past each lookback (timings from the round-1 audit; the round-2 review couldn't recheck them without a download). A strike that newly enters the ladder (the window follows spot) also shows zero priors.
- **Opening rows:** the first snapshots of a day carry all-zero scalars (`vendor.md`).
- **What it isn't:** this is GEXBot's naive GEX, not UW's dealer-signed or Periscope's MM-attributed GEX (memory `project_gexbot_uw_separate_sources`: ρ ≈ 0.04 with UW).

### The reader

- **Files:**
  - `ml/src/gexbot_eod/__init__.py`;
  - `ml/src/gexbot_eod/classic_strikes.py`;
  - `ml/tests/test_gexbot_eod_classic_strikes.py`.

  `boto3` is already in `ml/requirements.txt`.

- **Download:**
  - `ml/src/utils/r2.py` holds only Full Tape helpers (DuckDB httpfs and fsspec), and `zipfile` needs a seekable file. So the reader downloads each ZIP with `boto3` `get_object` into a temporary file in a scratch directory, and deletes it after reading.
  - Credentials come from the same environment variables `_r2_storage_options` uses (`R2_ENDPOINT_URL`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, bucket `R2_BUCKET_FULLTAPE`), loaded the way the ml scripts already load them, and are never printed.
  - One boto3 client, single-threaded (memory `feedback_boto3_shared_client_unverified_tls`).
- **Memory:** one ticker-day in memory at a time. The SPX classic entry is about 83 MB of JSON, roughly 1 GB of Python objects once parsed; the reader logs each day's peak memory.
- **Output,** per (ticker, date): read only the classic `gex_zero` entry and write `ml/data/gexbot_eod/classic_gex_zero/{TICKER}/{date}.parquet`.
  - **Columns:** `ts` (UTC), `spot`, `strike`, `gex_vol`, `gex_oi`, `prior_1m`, `prior_5m`, `prior_10m`, `prior_15m`, `prior_30m`.
- **Rows skipped,** and counted: opening snapshots whose scalars are all zero, or whose `spot` is ≤ 0.
- **Prior rules.** The writer decides, so no reader has to remember a rule. Prior k (1, 5, 10, 15 or 30 minutes) is kept as the vendor gave it only when both hold:
  - `ts` is at least k plus a grace of 15 s after the day's first kept snapshot. The vendor's zeros run about 6–7 s past each lookback; B1 measures that run on two days and raises the grace if it is longer.
  - the strike was in the ladder at `ts − k − grace`: the latest snapshot at or before that time lies within 15 s of it and contains that strike. The grace is the same 15 s, because a strike new to the ladder shows the vendor's zeros for the same 6–7 s past its lookback that every strike shows at the open. This also handles a strike that leaves the ladder and comes back, whose priors would otherwise read the vendor's zeros as real values and show a false full-size change.

  Otherwise prior k is NULL. Values ≤ −2147483 (the vendor's INT32 sentinel) also become NULL.

- **Defaults:**
  - tickers SPX, SPY and QQQ;
  - all dates since 2026-10-28;
  - one day at a time (owner CPU rule).
- **Resumable:** write to a temporary file and rename it into place, so a killed run never leaves a truncated file. A day whose file exists is skipped.
- **Coverage report:** dates present, missing, or holding no classic entry.
- **Tests:** a small fixture ZIP built in the test, with the R2 download mocked (`ml/conftest.py` blocks real botocore calls):
  - snapshots before and after each lookback plus the grace (priors NULL, then kept);
  - a strike entering the ladder mid-day, with the vendor's zero priors modeled through entry + k + 7 s (priors NULL until it has been present for each lookback plus the grace; a rule without the grace must fail this test);
  - a strike that leaves the ladder and comes back (priors NULL for the gap's lookbacks);
  - all-zero opening snapshots (skipped and counted);
  - a sentinel value (NULL);
  - a corrupt entry (the day is reported failed and no file is written);
  - an interrupted write (no file left at the final path).

### Phase (Part B)

- **B1, the reader:** the files above. It touches no live code and no Neon.
- **B2, live storage in Neon (deferred):** store `strikes[]` in `fetch-gexbot-fast`, which already fetches it at no extra cost. Only worth building when a live panel or the analyze prompt needs intraday per-strike change. The archive covers research.

## Data dependencies

- UW websocket token and the 10-connection cap (Railway uw-stream; `WS_CHANNELS` set through the CLI).
- One Neon migration (Part A); A6 changes `fetch-vol-surface` and `build-features-phase2` with no schema change.
- The R2 bucket for `gexbot-eod/` (Part B).

No new env vars (R7).

## Open questions

1. **(owner)** Part B tickers: SPX, SPY and QQQ, or more? The archive holds 60 tickers, so more can be read later at no capture cost. ES_SPX is the SPX chain shifted about +35 points (92.8% identical maxchange values, `gexbot-refresh-2026-10-28.md`), so it would add a near-copy of SPX. Default: SPX, SPY, QQQ.
2. **(owner)** B2, live GEXBot per-strike storage: defer until a panel needs it? Default: defer.
3. **(owner, answered 2026-12-12: "yes, fold it in")** Fold the `zeroDteVol` repoint in `build-features-phase2` into A6? `addVolSurfaceFeatures` sets the `iv_ts_*` features only when `zeroDteVol` is non-null, and `zeroDteVol` comes from the dead `iv_monitor`. So A6's term-structure repoint alone brings none of them back. The old source was UW's interpolated-iv `days ≤ 1` row, and the new `interpolated_iv` `days = 1` row is its near twin (once A5 confirms what `days = 1` means), but the features would return after months of NULL from a new table. Default: yes, fold it in, and A6 flags that source change in its commit. `engineerMonitorFeatures` in `build-features-monitor.ts`, the second reader of `iv_monitor`, stays a follow-up.
4. **(author, settled)** No upper expiry filter: every expiry UW sends is stored, as the REST leg did. Past expiries are dropped.
5. **(author, settled)** The IV channels fold, as one group after the globals, onto an existing family shard with room. Not Periscope's shard, which would switch off its self-heal. Not a 10th socket, which sits at UW's cap. Not the global channel forms, which stream every ticker.
6. **(author, open until A5)** The 0DTE implied move comes from `iv_term_structure:SPXW` if the trial sends a 0DTE row; else from `interpolated_iv` `days = 1`, if A5 shows it means today. If neither does, a follow-up computes it from the ATM SPXW straddle that `option_trades:SPXW` already captures.
7. **(author, settled)** The term-structure leg of `fetch-vol-surface` retires in A6, per the owner's websocket-over-REST rule, once A5's check against `vol_term_structure` passes.

## Non-goals

- Readers, panels or analyze-prompt use of the new UW tables, including the `iv_monitor` replacement (open question 3). Each gets its own change once data exists. The exceptions are A6's repoint of the `vol_term_structure` reader, which the REST retirement requires, and the `zeroDteVol` repoint if the owner folds it into A6.
- Schwab orders and transactions (owner, 2026-12-11).
- The other audit findings: skew, variance risk premium, the unused `/volatility/context` fields, GEXBot's 365-day history bundles, and the possible SPX/SPXW mix in `api/chain.ts`.
- Changing the `option_trades` mirror shards or `WS_MAX_CHANNELS_PER_CONN`.
