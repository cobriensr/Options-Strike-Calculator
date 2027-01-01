# uw-stream

Railway-deployed Python service that consumes the UnusualWhales websocket
(`wss://api.unusualwhales.com/socket`) and writes streamed data to Neon
Postgres in batches.

## Channels

`WS_CHANNELS` picks the channels. Each token must be one of these, or the
boot fails (`config.py` validates every token against
`src/channel_registry.py`):

| `WS_CHANNELS` token                                            | Handler                                                                                                      | Writes to (api migration)                                                                   | Write mode                                                                                                    |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `flow-alerts` (alias `flow_alerts`)                            | `handlers/flow_alerts.py`                                                                                    | `ws_flow_alerts` (#108)                                                                     | `ON CONFLICT (ws_alert_id) DO NOTHING`                                                                        |
| `option_trades:<TICKER>`, or `option_trades_lottery`           | `handlers/option_trades.py` (one shared instance for every ticker)                                           | `ws_option_trades` (#109)                                                                   | `ON CONFLICT (ws_trade_id) DO NOTHING`                                                                        |
| `option_trades:SPY`, `option_trades:SPXW`, `option_trades:QQQ` | `handlers/interval_ba.py` (subclasses of the option-trades handler)                                          | `ws_option_trades`, plus `interval_ba_alerts` (#144) and `interval_ba_live_settings` (#212) | alerts: `ON CONFLICT (option_chain, bucket_start) DO NOTHING`; settings: `ON CONFLICT (booted_at) DO NOTHING` |
| `net_flow:<TICKER>`, or `net_flow_lottery`                     | `handlers/net_flow.py`                                                                                       | `ws_net_flow_per_ticker` (#121)                                                             | `ON CONFLICT (ticker, ts) DO NOTHING`, under the same-millisecond rule (Net flow ticks, below)                |
| `gex_strike_expiry:<TICKER>`, or `gex_strike_expiry_lottery`   | `handlers/gex_strike_expiry.py`                                                                              | `ws_gex_strike_expiry` (#111)                                                               | `ON CONFLICT (ticker, expiry, strike, ts_minute) DO UPDATE` (last write wins)                                 |
| `off_lit_trades`                                               | `handlers/off_lit_trades.py` (keeps SPY and QQQ, 08:30–15:00 CT; drops extended-hours and contingent prints) | `dark_pool_prints` (#116)                                                                   | `ON CONFLICT (symbol, executed_at, price, size) DO NOTHING`                                                   |
| `futures_trades`                                               | `handlers/futures_trades.py`, aggregated to 1-minute bars                                                    | `futures_bars` (#42)                                                                        | `ON CONFLICT (symbol, ts) DO NOTHING`                                                                         |
| `futures_blocks`                                               | `handlers/futures_blocks.py` (every product, plus multi-leg strategies)                                      | `futures_blocks` (#196)                                                                     | `ON CONFLICT (trade_id, exchange, trade_date) DO UPDATE` (newest `reported_at` wins)                          |
| `periscope:SPX`                                                | `handlers/periscope.py` (the front two expiries of each snapshot, inside the Neon window)                    | `ws_periscope_snapshots`, `ws_periscope_expiries` (#217)                                    | header: `ON CONFLICT (ticker, snapshot_ts) DO UPDATE` for a better version; its expiry rows replaced          |
| `iv_term_structure:SPX`, `iv_term_structure:SPXW` (on trial)   | `handlers/iv_term_structure.py` (one handler a channel; see Schema)                                          | `ws_iv_term_structure` (#219)                                                               | `ON CONFLICT (ticker, ts_minute, expiry) DO UPDATE` (last write wins)                                         |
| `interpolated_iv:SPX`                                          | `handlers/interpolated_iv.py`                                                                                | `ws_interpolated_iv` (#219)                                                                 | `ON CONFLICT (ticker, ts_minute, days) DO UPDATE` (last write wins)                                           |

The three `*_lottery` shorthands each expand to one channel per ticker in
the Lottery Finder universe: 86 tickers, `_LOTTERY_TICKERS` in
`src/config.py`, mirrored from `api/_lib/lottery-finder.ts`. The universe
includes SPY, SPXW and QQQ, so `option_trades_lottery` also subscribes the
three Interval B/A channels. Those write alerts only when
`INTERVAL_BA_ENABLED=true` and the ticker is in `INTERVAL_BA_TICKERS_CSV`.
Duplicate channels are dropped, so an explicit `gex_strike_expiry:SPY`
next to `gex_strike_expiry_lottery` is subscribed once.

**Production (Railway, checked 2026-10-29, `futures_blocks` added
2026-12-07, `net_flow:SPX` added 2026-12-14, `gex_strike_expiry:RUT` added
2026-12-16)** sets `WS_CHANNELS` to `flow-alerts, off_lit_trades,
option_trades_lottery, gex_strike_expiry:SPY, gex_strike_expiry:QQQ,
gex_strike_expiry:SPX, gex_strike_expiry:NDX, gex_strike_expiry:RUT,
net_flow_lottery, net_flow:SPX, gex_strike_expiry_lottery, futures_trades,
futures_blocks, periscope:SPX`, with `INTERVAL_BA_ENABLED=true` and
`INTERVAL_BA_TICKERS_CSV=SPY,SPXW,QQQ`. Once the IV feeds are switched on
(below), `iv_term_structure:SPX`, `iv_term_structure:SPXW` and
`interpolated_iv:SPX` follow that list. It expands to 267 channels without
those three and 270 with them: 86 `option_trades`, 87 `net_flow` (the 86
Lottery tickers plus `net_flow:SPX`, which the universe lacks: it holds SPXW,
not SPX), 89 `gex_strike_expiry` (SPX, NDX and RUT are not in the Lottery
universe either), `periscope:SPX`, the four global channels, and the three IV
channels when on. Either way they run on 9 sockets: 7, plus 2 mirror sockets
that join the 86 `option_trades` channels a second time. One of the two also
joins four `net_flow` channels a second time, unless `WS_REDUNDANT_NET_FLOW`
is `off` (see Architecture).

`gex_strike_expiry:RUT` carries RUTW's chain: UW folds RUTW into `RUT`, as
it does SPXW into `SPX` and NDXP into `NDX`. Measured from the join's first
session (2026-12-17), RUTW's same-day chain has landed under `RUT` (121
strikes that day, 229 on 12-18), and no row ever sat under `RUTW`. The
handler stores the payload's `ticker`, not the channel suffix. UW's `greeks`
channel folds index weeklies into the root, and on the gex channel it
measurably does so for SPXW (rows land under `SPX`) and NDXP (under `NDX`).
`gex_strike_expiry:RUTW` (in the Lottery universe) is joined and acked, yet
`ws_gex_strike_expiry` held no row under `RUTW` or `RUT` as of 2026-12-14,
before `:RUT` was joined. The Greek Heatmap already reads RUTW under `RUT`
(`GEX_STORED_TICKER` in `api/_lib/db-greek-heatmap.ts`).

`periscope:SPX` is the last channel in `WS_CHANNELS` that opens a socket, and
it is appended there only when the Periscope capture is switched on (spec
`docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md`). Until
then there is no Periscope socket: one channel fewer, on 8 sockets, 6 plus 2
mirrors. Add it only after the handler is deployed (never before: a build
that does not know the token rejects it at boot).

The three IV channels are added the same way, after their handlers are
deployed. They also need the shard fold (Architecture, below): without it their
two families would open two more sockets, 11 in all, and the boot would fail.
Where they sit in the list moves no other channel, so they can follow
`periscope:SPX`.

To switch the IV feeds off, remove the three names from `WS_CHANNELS`. That
alone is the rollback. Never revert or roll back the handler code while
`WS_CHANNELS` still names them: a build that does not know a channel refuses to
boot, which stops every feed. It fails before Sentry starts, so the service
sends no alert. The same holds for any channel `WS_CHANNELS` names: reverting
the Periscope handler while `periscope:SPX` is still there stops every feed
too.

See `docs/superpowers/specs/uw-websocket-daemon-2026-05-02.md` for the
phased build plan, `docs/superpowers/specs/lottery-finder-2026-05-02.md`
for the option_trades consumer (Phase 1.4 cron), and
`docs/superpowers/specs/uw-cron-to-websocket-migration-2026-05-02.md`
for the cron retirement plan that depends on this service.

### Interval B/A: ticks that are stored but not judged

An Interval B/A handler judges a contract's 5-minute bucket on the ticks it
has seen in it. Two kinds of tick still reach `ws_option_trades` as raw rows
but are never judged, because the bucket they would be judged on is incomplete
(spec `docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md`, S4):

- A late tick for a bucket the contract no longer holds. A contract keeps its
  newest bucket and the two before it, so a bucket 3 windows behind the newest
  is dropped, and a late tick for it would rebuild the bucket from that one
  tick: a $300,000 ask print could fire at 100% in a bucket whose whole ratio
  was 37.5%. The handler counts these in `late_ticks_skipped` (a handler
  attribute, not a `/metrics` field) and logs one `late_tick_skipped` warning
  per ticker a minute, with the contract and both bucket times. A late tick for
  a bucket the contract still holds is judged with that bucket's earlier ticks.
- A tick in a bucket that began before the handler's channel was subscribed.
  The handler starts watching at the router's record of the channel's last join
  ack (`subscribed_at`), or at its first tick's wall-clock time when there is
  none, and logs one `interval_ba judging starts` line with the time and its
  `source` (`ack` or `first_tick`). After a restart the tick store is empty,
  so the bucket in progress would be judged on what came after the start: after
  a mid-session restart that is up to 5 minutes with no alert. After an evening
  deploy nothing is skipped, because the ack came the evening before and the
  08:30 CT opening bucket began after it. These are not counted.

## Architecture

```text
Upstash lease ─┐
               ▼
UW WS → N sharded Connectors (≤45 channels each) → receive queue → Router → per-handler queue → handler → INSERT … SELECT … FROM unnest(…) ON CONFLICT → Neon
                                                                     ↘ join-ack filter
                          health (/healthz, /metrics) · subscription watchdog · Sentry
```

Single asyncio process:

1. **Lease** (`src/ws_lease.py`): acquires one Upstash lease before any
   socket opens (see "WS connection lease" below).
2. **Connectors** (`src/connector.py`): one per shard.
   `Settings.channel_shards` splits the expanded channel list into groups
   of at most `WS_MAX_CHANNELS_PER_CONN` (45, under UW's 50-per-connection
   cap). A shard holds one per-ticker family, and the global channels fold
   into the first shard with room. The IV channels (`iv_term_structure:` and
   `interpolated_iv:`, `SNAPSHOT_FAMILIES` in `src/config.py`) are one
   exception: after the globals, they join as one group the first family shard
   that has room for all of them and no `periscope:` channel, else they get a
   shard of their own. The `net_flow` mirror is the other: with
   `WS_REDUNDANT_NET_FLOW` at `shadow` or `live`, `net_flow:QQQ`, `SPX`, `SPXW`
   and `SPY` are also joined, as one group, on a trade mirror shard that has room
   for all of them. With the production list that gives 7 sockets, then 2 mirror
   sockets (below), 9 in all:

   | Socket  | Channels                                                                                                           | Count |
   | ------- | ------------------------------------------------------------------------------------------------------------------ | ----- |
   | `conn0` | `option_trades:AAOI` … `option_trades:OKLO`                                                                        | 45    |
   | `conn1` | `option_trades:ORCL` … `option_trades:XOM`, 4 globals                                                              | 45    |
   | `conn2` | the first 45 `gex_strike_expiry` (SPY, QQQ, SPX, NDX …)                                                            | 45    |
   | `conn3` | the other 44 `gex_strike_expiry`                                                                                   | 44    |
   | `conn4` | `net_flow:AAOI` … `net_flow:OKLO`                                                                                  | 45    |
   | `conn5` | `net_flow:ORCL` … `net_flow:XOM`, `net_flow:SPX`, IV                                                               | 42–45 |
   | `conn6` | `periscope:SPX`, alone                                                                                             | 1     |
   | `conn7` | mirror of `conn0`'s `option_trades` channels                                                                       | 45    |
   | `conn8` | mirror of `conn1`'s 41 `option_trades` channels, + the 4 `net_flow` mirrors (`net_flow:QQQ`, `SPX`, `SPXW`, `SPY`) | 45    |

   `conn1`'s 4 globals are `flow-alerts`, `off_lit_trades`,
   `futures_trades` and `futures_blocks`: they fold into the first shard
   with room for all four, which is the 41-channel `conn1`. `periscope:SPX`
   is a per-ticker channel of its own family, `periscope:`, so it gets a
   shard of its own, and it is the last family in `WS_CHANNELS` to open
   one, so that shard follows the six (`tests/test_channel_shards.py`,
   `test_periscope_gets_its_own_shard_before_the_mirrors`). Without it in
   `WS_CHANNELS` there is no Periscope socket and each mirror's number is
   one lower. With `WS_REDUNDANT_OPTION_TRADES=false` there is no `conn7` or
   `conn8`: the seven above are the whole layout. With
   `WS_REDUNDANT_NET_FLOW=off`, `conn8` holds its 41 `option_trades` channels
   only.

   `conn5`'s IV channels are there only once `WS_CHANNELS` names them: it
   holds 45 channels with all three, 44 without `iv_term_structure:SPXW`,
   and 42 with none. With all three it is full, so one more `net_flow`
   channel would push the IV channels onto a socket of their own, the tenth,
   which is UW's last: they would be `conn7`, and the mirrors `conn8` and
   `conn9`. A single IV channel is different: it fits `conn3` (44 channels) and
   goes there instead, because the group takes the first family shard with room.

   Each connector reconnects with 1–60 s backoff (±20% jitter), resets
   the backoff only after a 60 s healthy session, re-sends every join
   after a reconnect, and re-joins any still-unacked channel every 60 s.

   **Mirror sockets.** Our UW sockets disconnected 70–120 times a weekday,
   summed over the six sockets of the time (1,072 drops from 10-29 to
   11-13), and UW replays nothing after a drop, so the trades in each gap
   were lost. With
   `WS_REDUNDANT_OPTION_TRADES` on (the default), `channel_shards` appends
   mirror shards after every other shard: every per-ticker `option_trades:`
   channel again, chunked at the same cap, with no globals. The mirrors are
   the highest `conn` numbers, so `conn0`–`conn5` keep their channel sets and
   indexes; the Periscope shard, `conn6`, sits below them and moves each
   mirror up by one. A trade then arrives twice, as identical frames, one per
   socket.
   `OptionTradesHandler.enqueue` drops the second copy by (trade `id`,
   `canceled` flag) before the queue: two generations of keys (about 160k
   at the open) rotate every 60 s on a monotonic clock, so a key is
   remembered for 60–120 s under steady traffic, and up to just under
   180 s when frames are sparse. A payload with no usable `id` passes through
   to `_transform` unchanged. The three Interval B/A handlers inherit
   `enqueue`, so a duplicate frame cannot double-count their premium.
   `Settings()` fails at boot when the socket count, mirrors included,
   exceeds UW's 10 connections per token. `WS_REDUNDANT_OPTION_TRADES=false`
   is the kill switch: Railway redeploys with the seven primary sockets and
   no dedupe, with no code change. Turn it off if the doubled `option_trades`
   frames make the receive or handler queues back up at the open.

   Known limits. The `subscribed` flag and the 60 s re-join are per channel
   name, not per socket, so one socket's ack hides the other socket's lost
   join: a mirror (or primary) that silently misses a join only loses its
   redundancy, and nothing alerts on it. If a handler queue is full and
   its backpressure policy evicts the first copy after its key was
   recorded, the second copy is dropped as a duplicate; that needs the
   overload the drop counters already report to Sentry.

   **The `net_flow` mirror.** The rollup builds `flow_data`'s `spy_flow`,
   `qqq_flow` and `spx_flow` rows by summing the ticks of SPY, QQQ, SPX and
   SPXW (`NET_FLOW_SOURCES`), and in production those four channels sit on one
   socket, `conn5`. Each tick is a signed delta and UW replays nothing after a
   drop, so without a second copy the ticks of a `conn5` drop are lost from
   `ws_net_flow_per_ticker` for good, and a lost tick can move a minute's sum
   either way. So unless `WS_REDUNDANT_NET_FLOW` is `off`, `channel_shards`
   also joins the four channels on a trade mirror shard (`conn8`), and the
   variable says what happens to `conn8`'s copies:

   - `shadow` (the default): they are compared, never written. Their frames
     go to a queue of their own, not to the router, and
     `NetFlowHandler.run_shadow` compares them with `conn5`'s copies, which
     are written as before. The queue holds 10,000 frames; a full one drops
     the new frame and counts it in `mirror_frames_dropped`.
   - `live`: their frames go to the router like any other, and
     `NetFlowHandler.enqueue` drops the second copy of a tick before the
     queue, keyed by ticker, time and the four amounts
     (`src/mirror_dedupe.py`). A copy that differs in any of them is stored
     as a second tick. So `live` waits for 3 clean shadow sessions and the
     owner's yes (spec
     `docs/superpowers/specs/2026-12-29-net-flow-mirror-socket-design.md`
     §3, "Shadow, then live", which says what a clean session is).

   The `subscribed` flag limit above applies in `live`: `conn8`'s ack can
   hide a lost join of one of the four on `conn5`, and then `conn5` does not
   re-send it. The ticks keep coming from `conn8`, whose copies are written,
   and the alarm below counts them as one-socket ticks. In `shadow` `conn8`
   leaves the four's flags alone (it does not reset them, re-join them or
   report them), so that can't happen; but a join `conn8` loses isn't re-sent
   before its next reconnect.

   **The copy-mismatch alarm.** Copies that differ (stamped per connection,
   say) would both be written in `live` and count a tick twice. So each
   dedupe interval is also judged when its line is logged, every 5 to 6
   minutes under traffic: `net_flow mirror shadow` in `shadow`,
   `net_flow redundant-socket dedupe` in `live`, each with the verdict as
   `judged`. An interval is judged only when all of these hold: 20 or more
   keys retired in it; no frame was dropped for load since its oldest key, at
   the receive queue or the shadow queue; `conn5` and `conn8` have each been
   connected on one session for that whole span; and the span lies inside the
   regular session. A judged interval with 1% or more of its keys from one
   socket only files a Sentry error,
   `uw-stream net_flow copies do not match` (with `(shadow)` on the end in
   `shadow`), and no more goes out until a judged interval is under 1%. A
   socket that stays connected but delivers nothing for a few seconds trips
   it too.

   **When it fires.** In `shadow`, read the split in the event:
   `primary_only` (`conn5` only) and `mirror_only` (`conn8` only), which the
   log line carries as `primary_only_interval` and `mirror_only_interval`.

   - Both rising about equally: the copies differ, so don't set `live`.
   - `primary_only` alone: `conn8` missed them (a lost join, not re-sent in
     `shadow`, or a quiet socket).
   - `mirror_only` alone: `conn5` missed them (a lost join, which it re-sends,
     or a quiet socket).

   Before `live`, even with no alarm: a `judged` interval in which both
   `primary_only_interval` and `mirror_only_interval` are above 0 may hold
   copies whose amounts differ, and `live` would store each as a second tick
   (spec §3, "Equal amounts before `live`").

   In `live` there is no split, and no second event goes out while the share
   stays up, so the alarm alone doesn't show that the copies differ. Read the
   `net_flow redundant-socket dedupe` lines after it:

   - A short quiet stretch on one socket clears by itself: the `judged` lines
     that follow have `single_copy_interval` back under 1% of
     `retired_interval`.
   - A long one also shows as a warning in the minutes around the alarm:
     `uw-stream socket silent`, naming `conn5` (360 s without data), or
     `uw-stream trade socket stuck` with `shard` `conn8` (60 s without a
     trade). `conn8`'s comes before the alarm, not after: the same check
     force-reconnects `conn8`, so the interval that holds those first 60 s
     is not judged.
   - If `judged` lines stay at 1% or more with neither, set
     `WS_REDUNDANT_NET_FLOW=shadow` in a uw-stream window. `conn8`'s copies of
     the four are then not written (as before `live`), the restart re-joins
     every channel, and the split on the `shadow` lines tells differing copies
     (both sides) from a delivery gap such as a lost join (one side). Neither
     side rising means the restart's re-join cleared it: a lost join or a
     quiet socket.
3. **Router** (`src/router.py`): parses `[channel, payload]` frames from
   the shared receive queue, drops join acks, and dispatches to handler
   queues.
4. **Handlers** (`src/handlers/`): batch, transform, and write each batch
   as one `INSERT … SELECT … FROM unnest(…) ON CONFLICT` statement
   (`src/db.py`, not `COPY`, not `executemany`), with one array parameter
   per column, so its text is the same for every batch size. Each table's
   column types are read from `pg_catalog` on its first write and kept for
   the process, and read again after a write to that table fails with a
   Postgres error that is not transient. After a migration changes the type
   of a column uw-stream writes, redeploy uw-stream in its push window, so
   the new type is read. A table with an array column
   (`interval_ba_alerts`, `interval_ba_live_settings`) keeps multi-row
   `VALUES`, chunked when a batch passes the parameter limit, as does a
   write to a column whose type is not a built-in scalar. The first write to
   each table through `src/db.py`'s bulk helpers logs `db insert path` with
   the `table`, the `path` (`unnest` or `values`) and the `reason`, and again
   only if the path changes. The Periscope snapshot has its own `VALUES`
   writer (`upsert_periscope_snapshot`).
5. **Health** (`src/health.py`): aiohttp on `$PORT`.
   - `/healthz` returns 200 `ok` when data arrived in the last 5 minutes,
     200 `starting` during the first 5 minutes before any message, and
     200 `ok_market_closed` when connected but quiet outside Mon–Fri
     09:30–16:15 ET. It returns 503 `ws_disconnected` when no shard is
     up, and 503 `no_messages` or `stale` when in-hours data is missing
     or older than 5 minutes. It feeds the Docker `HEALTHCHECK` only:
     the Railway service has no `healthcheckPath` because the check has
     no holiday calendar. On a holiday weekday a connected but silent
     daemon reports 503 `stale`, and a Railway health check would restart
     the container on it. Set one only after `health._is_trading_hours`
     gets a holiday calendar.
   - `/metrics` has top-level fields `uptime_seconds`, `ws_connected`
     (all shards up), `connections` (per shard), `last_message_ts`,
     `reconnects_last_hour`, `receive_queue_depth`, `receive_queue_drops`
     and `receive_queue_hwm`, plus three keyed sections: `channels` (per WS
     channel joined, or echoed by UW, e.g. `net_flow:TSLA`: `subscribed`,
     `last_message_ts`), `handlers` (per handler queue, keyed by
     handler name: `queue_depth`, `drop_count`, `write_attempted`,
     `write_count`, `lost_rows`, `dupes_dropped`, `single_copy`,
     `mirror_frames_dropped` (`net_flow`'s: mirror frames its full shadow
     queue dropped), `filtered`,
     `bad_stamps`, `shape_rejects`, `same_ms_kept`, `same_ms_repeats`,
     `same_ms_lost` (`net_flow`'s, see Net flow ticks), `flushes`,
     `flush_rows`, `flush_seconds`,
     `interval_flush_max_s`, `interval_batch_max`, `interval_queue_hwm`,
     `held_rows`, `held_since`, `held_retries`; zeroed from boot) and
     `sockets` (per shard, `conn0` to `conn8`: `frames`, `trade_frames`,
     `silences` and `twin`), a `memory` object (`rss_bytes`,
     `cgroup_bytes` and `gauges`, read per request) and a `rollups` object
     (each rollup pass's last success as an ISO UTC time; empty until one
     succeeds). The six handler
     fields from `flushes` to `interval_queue_hwm` and `receive_queue_hwm` are
     the flush and high-water numbers, `sockets` the per-socket counters and
     `memory` the memory numbers, explained under Pipeline diagnostics below.
     The three `held_*` fields are the rows a handler keeps overnight, which
     Night mode (futures), below, explains, and on eight handlers the rows an
     outage hold keeps (Outage hold, below).
     `lost_rows` counts the rows of flushes that failed after the DB
     retries; ON CONFLICT dedup skips don't count. When a handler that
     sets `isolate_bad_rows` splits a batch that failed on bad rows, only
     the rows the split dropped or left unresolved count in `lost_rows`
     (on the eight `hold_on_outage` handlers, rows a split left unresolved
     because an outage error or a shutdown stopped it are held or handed
     back instead: Outage hold, below); the rows it wrote count in
     `write_count`. A night-hold write (Night mode, below) that failed on
     bad rows is split whatever
     `isolate_bad_rows` says, and counts only the rows it dropped, plus the
     rows it left unresolved unless a transient error stopped it: those go
     back to the front of the held rows for the retry and are not counted.

     A split that loses rows sends one Sentry exception (tag `stage=flush`;
     throttled, see Throttled reports below)
     and one `flush failed` log line, both with `batch_size`, `lost_rows`,
     `split_calls` (the extra `_flush` calls it made), `stop_reason` and
     `sample` (the first row it dropped, else the first row it left
     unresolved, cut to 500 characters). `stop_reason` says why it stopped:
     `done` (it reached every row), `budget` (it spent `SPLIT_CALL_BUDGET`,
     64, extra calls; one bad row in a 500-row batch costs about 18, so two in
     a 5,000-row batch fit), `time` (`SPLIT_TIME_LIMIT_S`, 30 s, had passed
     since the split began, which means Neon is slow: on a healthy Neon all 65
     calls take about 3 to 20 s. The check sits between calls, so the call
     running at 30 s finishes, and the split can end later), `error` (an error that is
     not about the rows, a timeout or a deadlock, stopped it) or `shutdown`
     (the process is stopping: a split already running stops at its next call,
     and none starts). The rows it had not reached count in `lost_rows`,
     except that a `hold_on_outage` handler holds them, or hands them back,
     when `shutdown` or an outage error stopped the split (Outage hold,
     below). When it wrote every row it sends no exception, only an info
     line, `flush split recovered`, with `batch_size` and `split_calls`. A split that
     dropped every row, or ended on the budget or the time, also turns
     splitting off for that handler for `SPLIT_COOLDOWN_S`, 60 s, and its
     report carries `cooldown_s` (60.0). The
     cost: for those 60 s a failed batch is lost whole as before, even one with
     a single bad row, and its `flush failed` Sentry context has only
     `batch_size` (and `failures_not_sent`, below), so lost batches right after a
     report with `cooldown_s` are the cooldown at work. On `option_trades`, which
     runs two flush tasks, both can split before either starts the cooldown.

     **Throttled reports.** A payload or database shape change can fail every
     frame or every batch. That sent about 1,800 Sentry events an hour per
     handler from a per-batch report, and up to about 290,000 an hour from a
     per-frame one (the router on `futures_trades`, about 72 to 80 frames a
     second). Four reports now go through one throttle (`ThrottledCapture` in
     `src/sentry_setup.py`), each key at most `CAPTURE_THROTTLE_SENDS`, 10, in a
     window of `CAPTURE_THROTTLE_S`, 60 s: `Router.dispatch`'s failed `enqueue`
     (`component=router`), `Handler._add_row`'s failed `_transform`, Interval B/A's
     failed `_observe` (`stage=interval_ba_observe`) and the `stage=flush`
     reports of a lost batch and of a split that lost rows. The key is the report
     and the handler's name, so one handler's failures never use up another's ten,
     and two channels of one handler share theirs (the event keeps its `channel`
     tag). The flush reports share one key. A failure held back sends nothing and
     writes no line of its own; the event that is sent carries `failures_not_sent`,
     how many were held back since the key's last send. Every lost batch and every
     split that lost rows still writes its `flush failed` line, with
     `sent_to_sentry` (true or false), and `lost_rows` counts every row either
     way. A split's `cooldown_s` is in that line always, and in the event only
     when it is the one sent. `on_tick failed` keeps its own, slower throttle
     (one event per 600 s).

     **Outage hold.** Eight handlers (`option_trades`, `flow-alerts`,
     `off_lit_trades`, `net_flow`, `gex_strike_expiry` and the three IV
     handlers) hold a batch whose
     write fails because Neon is down or out of connections or memory,
     instead of counting it in `lost_rows`. They set `hold_on_outage`, which
     is safe only where writing the same rows again leaves the same end
     state: each is a `DO NOTHING` insert or a last-write-wins upsert, and
     none edits its list of rows. A hold starts on a connection error, a
     timeout (a Neon that does not answer) or SQLSTATE 53200 or 53300. It
     does not start on a bad row (the split above takes that), on 53100
     (the project is full and only the owner can clear it), on 53400 or on
     57014. The held batch is written again after waits of 1, 2, 4, 8, 15,
     then 30 s on every later retry (`HOLD_BACKOFF_S`), until a write
     lands; those rows show in `held_rows` and `held_since` while they
     wait, each failed retry adds to `held_retries`, and the batch joins
     `write_count`, not `lost_rows`. A split can hand its unresolved rows
     to the hold too: when an outage error stops it, the rows it had not
     reached are held, and when a shutdown stops it they are handed back,
     so only the rows it dropped for bad data count in `lost_rows`. A
     split that stops on the budget or the time, or on an error that is
     not an outage, still loses them. A held retry that fails on bad data
     is split in turn, so a hold and a split can follow one another until
     the outage ends; the chain keeps its backoff and sends one Sentry
     start message. A hold sends one Sentry warning, `uw-stream flush held:
     database unavailable` (tag `stage=hold`, with `err_type`, `sqlstate` and
     `batch_size`), when a handler's `held_rows` goes from 0 to more than 0,
     and nothing more until it is back to 0, except the spending-limit
     report below; a failed retry otherwise only logs, at most once a minute.
     When the error is 57P03 with `SPENDING_LIMIT_EXCEEDED` in its message or
     detail, Neon has suspended the project at its spending limit and only
     the owner can end it, so that report is an error, tagged
     `reason=neon_spending_limit`, which is what emails the owner. A hold that
     starts on another error, a timeout say, sends the warning, and the first
     retry that meets the spending limit then sends the error report too.
     Each hold sends it at most once, and not at all when the report at its
     start was already that one. A round of a chain sends no start message,
     so its own first retry that meets the limit sends it. Two holds that
     overlap (`option_trades` has two writers) may each send it, and Sentry
     groups them. At shutdown a held batch is handed back: its wait ends at
     once and the drain writes it, each hand-back as a slice of its own,
     ahead of the rows that arrived after it. That write is one attempt, so
     a Neon that is still down loses it, as it does any drain write.

     The cost: at one writer the consumer waits inside the hold, so the
     handler's queue is not read, and a queue that fills drops payloads under
     the backpressure policy (`drop_count`, which the drop reporter sends to
     Sentry as `component=backpressure`). That overflow is the escalation.
     `option_trades` has two writers, so one holding writer leaves the other
     free. Spec: `docs/superpowers/specs/2026-12-20-uw-stream-lease-acquire-and-flush-hold-design.md`
     (Part 3, the mechanism, and Part 4, which handlers).

     The three Interval B/A handlers (`option_trades:SPY`, `:SPXW` and
     `:QQQ`) inherit from `option_trades` and stay out, with
     `hold_on_outage = False` set on `IntervalBAHandler` (owner decision of
     2026-12-20). Their write could run again, but they detect as they read:
     a hold stops their `_transform`, and with it the detection, which stamps
     each alert with the wall clock and judges confluence over a 90 s window.
     With Neon down from 10:02 to 10:06 CT and a hold, nothing is detected for
     four minutes; at 10:06 the queued trades are read in a few seconds and
     each detection is stamped 10:06, so signals minutes apart fall inside one
     window and a confluence alert that never happened can go out four minutes
     late. Without a hold, detection keeps real time, and the trades of a
     failed batch are lost from `ws_option_trades`. Only the manual
     `scripts/reload-ws-option-trades-from-fulltape.py` restores them, from
     the next day's Full Tape; nightly does not write that table. The three
     handlers that get `db.refusal_retry()` (`periscope`, `futures_trades`
     and `futures_blocks`) stay out of the hold as well.

     The Interval B/A handlers' alert insert (`interval_ba_alerts`) reports on
     its own, because the raw ticks have committed by then: a failed alert
     insert never counts them in `lost_rows`. Three Sentry `stage` tags say
     what happened. `alert_bounds` (a warning, one per alert) means a value
     did not fit its column, and `outcome` says what was done: "kept with
     those columns NULL" (`underlying_price`, `top_trade_premium` or
     `top_trade_size` was bad, so the alert is written without it) or "not
     queued" (any other column was bad, so the alert is lost, with its
     columns listed). Only an enabled handler (`INTERVAL_BA_ENABLED=true` and
     its ticker in `INTERVAL_BA_TICKERS_CSV`) sends it to Sentry; a disabled one, the default, logs the same fields
     as a warning line. `alert_flush` (an exception, plus an
     `alert flush failed` log line) means the insert failed: `alerts` (the
     batch), `dropped` (the alerts the split gave up on, which are lost),
     `requeued` (the alerts put back for the next flush, as many as the
     1,000-alert cap kept), `trimmed` (what the cap took off the queue, the
     oldest first), `sample` (the first
     alert dropped, else the first put back, cut to 500 characters) and, when
     a split ran, `split_calls` and `stop_reason` (as above). A database
     error that is not about the rows is not split: every alert goes back.
     The alert split never starts the `SPLIT_COOLDOWN_S` cooldown. A split
     that wrote every alert sends only an info line,
     `alert flush split recovered`. `alert_notify` (an exception) means
     alerts were written but a push raised after the insert: `alerts` (the
     rows of that insert, a split subset when a split ran), `failed` (how
     many pushes raised) and `sample` (the first one). The other alerts still
     pushed, and none go back, so nothing is pushed twice.

     `dupes_dropped` counts the second copies of a mirrored message that a
     handler drops before its queue: trades on the option-trade handlers, and
     ticks on `net_flow` in `live`. It is not backpressure, so it never
     reaches `drop_count` or the drop reporter. `single_copy` counts trades
     (on `net_flow`, ticks) that only one socket delivered; it records no
     socket, so it can't say which socket missed one (`net_flow`'s `shadow`
     line does split them). A trade is counted once its 2-minute window
     closes, so it lags by up to ~2 minutes under steady traffic.
     `net_flow`'s dedupe sees only the mirrored tickers' ticks and rotates
     when one arrives, so a one-socket tick is counted about 2 minutes after
     it at most while ticks are steady, under 240 s after it while each
     rotation runs less than 60 s late, and otherwise only at whatever call
     finally retires it, which in a quiet market can be hours later (a later
     copy is matched for at least 60 s and never 180 s or more). Both stay 0
     on the option-trade handlers while `WS_REDUNDANT_OPTION_TRADES` is
     `false`, on `net_flow` while its mirror is `off` or left out, and on
     every other handler except `periscope`'s `dupes_dropped`, which counts
     the late frames of an old snapshot that it drops. In `shadow` `net_flow`
     drops nothing, so its `dupes_dropped` stays 0. The option-trade handlers
     and `net_flow` log both, plus their change since the previous line, at
     info level about every 5 minutes under traffic and never per frame. The
     messages are `option_trades redundant-socket dedupe`, and for `net_flow`
     `net_flow redundant-socket dedupe` (`live`) or `net_flow mirror shadow`
     (`shadow`).
     `filtered` counts payloads a handler discarded before its queue
     because they can never become rows. `gex_strike_expiry` sets it for
     frames whose expiry is not today's (ET): they are about 85% of what
     UW sends on that channel, and queued they filled the 50,000-slot queue
     and evicted today's frames. `periscope` sets it for frames of a ticker
     outside the captured set, and the three IV handlers for the frames
     they drop (see Schema). Like `dupes_dropped` it is not
     backpressure, so it never reaches `drop_count` or the drop reporter.
     `bad_stamps` counts what a handler dropped because no usable UW
     timestamp was left: missing, unparseable, before 2000-01-01 or more than
     5 minutes ahead of the clock (`utils/timestamps.parse_timestamp`). Like
     `filtered` it is not backpressure, so it is never part of `drop_count`.
     Its unit is what the handler's `_transform` sees, not distinct rows. UW
     re-delivers each futures print 2-11 times and the dedupe runs after
     `_transform`, so `futures_trades` counts one bad print 2-11 times. Every
     frame of a Periscope snapshot shares one timestamp and a snapshot is
     about 17 frames, so `periscope` counts frames, and one bad snapshot adds
     about 17. A flow alert whose `executed_at` is bad but whose `end_time` is
     good is saved by that fallback and is not counted. `futures_blocks` counts
     only a bad `executed_at`, `reported_at` or `quote_ts` (not a bad `price`
     or `trade_id`), and a stamp that is absent there is stored as NULL, not
     rejected. The counter is cumulative from boot and stays 0 for a handler
     that never rejects a stamp. The drop reporter alarms on it (see the
     Rejected timestamps bullet below, after Backpressure).
     `shape_rejects` counts payloads a handler dropped before its queue
     because the field its filter reads was not a string: a list, a dict or a
     number for `symbol` on `off_lit_trades`, or for `product` on
     `futures_trades`. The check runs before the set lookup, which raises on a
     list or dict. A frame with no such field, or a string outside the
     filter's set, is the ordinary firehose drop and counts nothing. Like
     `filtered` it is not backpressure, so it is never part of `drop_count`.
     Each handler logs one `shape_reject` warning a minute (`channel`, `field`
     and `value_type`, never the value). When a reject arrives after that
     minute and the minute suppressed others, the limiter first writes one
     summary warning, `payload field has the wrong type: N occurrences
     suppressed in last 60s` (also `kind="shape_reject"`, keyed by the
     handler), then opens a new window with a fresh line. With no later
     reject the summary is never written. The counter is cumulative from boot
     and stays 0 on every other handler.
     The shared handlers are named after their channel family
     (`option_trades`, `net_flow`, `gex_strike_expiry`), so one `handlers`
     row covers that family's per-ticker channels. Exception:
     `option_trades:SPY` / `SPXW` / `QQQ` get dedicated Interval B/A
     handlers with their own `handlers` rows, which the `option_trades` row
     does not include. Requests need an
     `X-Metrics-Token` header matching `INTERNAL_METRICS_TOKEN`; a missing
     or wrong header gets 401. While `INTERNAL_METRICS_TOKEN` is unset,
     every request gets 401 and the first one logs a warning. `/healthz`
     needs no header. With the token set, each refused request logs one
     warning with the reason (missing or wrong header) and the client
     (`X-Real-IP`, else the whole `X-Forwarded-For`, else the socket's peer,
     each cut at 200 characters), and at most once per reason per 10 minutes
     an ERROR `Secret check failed on metrics (client <address>)` that also
     files a Sentry event (`src/auth.py`); each reason has its own window, so a
     request with no header cannot hide a wrong token. A token set to fewer than 32 characters
     logs and files one ERROR at boot, `Configured secret shorter than the
     minimum: INTERNAL_METRICS_TOKEN`, and the service boots anyway. The
     refusal event carries a `reason` tag, `missing` or `wrong`. Neither
     report holds a token, a presented credential or a length. The SDK's
     aiohttp integration would attach the request's headers to any event
     filed during a request, so `sentry_setup._before_send` blanks the value
     of every request header whose name contains `token` or `secret`
     (`X-Metrics-Token` included) on every event. `init_sentry` also sets
     `include_local_variables=False`, so no event carries frame local
     variables; the key scrub and the compare in `health._check_token` (so no
     token is a local variable of the route an unhandled error passes through)
     stay as a second layer.
6. **Subscription watchdog** (`src/subscription_watchdog.py`): checks
   every 120 s after a 5-minute grace, and sends a Sentry warning when a
   configured channel stays unsubscribed for two checks in a row. The same
   check sends a Sentry error, emailed to the owner, when an IV channel has
   made no row for 15 minutes of the session (`iv_feed_silent`, see Stuck
   trade sockets).
7. **Notify** (`src/notify.py`): posts Interval B/A alerts to Vercel's
   `/api/push/notify` for Web Push. It does nothing unless both
   `VERCEL_NOTIFY_URL` and `INTERNAL_NOTIFY_SECRET` are set.
8. **Pipeline stats** (`src/pipeline_stats.py`): samples event-loop lag and
   DB pool use four times a second and logs one line a minute with the
   handlers' flush timing and queue high-waters, each socket's frame
   counts and silences, which the connectors count (`src/socket_stats.py`),
   and a `memory` object (resident set, container memory and the size of each
   in-memory store that can grow; `src/memory_stats.py`).
   See Pipeline diagnostics.
9. **Stuck-socket watchdog** (`src/stuck_sockets.py`): every 5 s, finds a
   connected `option_trades` socket that has received no trade frame for
   60 s while its twin kept receiving, sends a Sentry alert and forces a
   reconnect of it. It also sends a Sentry alert, and forces a reconnect of each
   connected copy, when no trade frame has reached any copy of a trade feed for
   60 s inside the trade window. Between 09:45 ET and the close, a non-trade
   socket (`conn2` to `conn5`) that is connected but delivers no data frame for
   360 s gets one forced reconnect and one alert, and one that stays down for
   120 s one alert, each once per outage. IV frames don't count as data frames
   on a socket shared with another family, and a channel that two sockets join
   doesn't count on a socket that also holds a channel no other socket has. See
   Stuck trade sockets.
10. **Periscope R2 archive** (`src/archive.py`): the one part that is not
    asyncio. A single daemon worker thread gzips each finalized Periscope
    snapshot and puts it in R2, so the event loop never waits on R2. Off
    unless the four `R2_*` variables are set. See Periscope R2 archive.
11. **Rollups** (`src/rollups.py`): a scheduler loop and a heartbeat watch over
    one list of passes, each a SQL rollup from a `ws_*` table into a legacy
    table, bar the ones that only watch. The list holds the flow-alerts watch (see
    Rollups, below) when a `flow-alerts` channel is joined, a rows watch for the
    dark pool and one for gex when their channels are joined, the net-flow pass
    when a `net_flow:` channel is joined, then the two trade-volume passes, which
    are always there. The
    scheduler wakes on each UTC minute boundary, or earlier (never sooner than
    a second) when an active pass asks, and runs every active pass once; a
    success is recorded in `state.rollup_last_success`, which `/metrics` shows
    as `rollups` and the pipeline minute line as `rollup_last_success`. The
    heartbeat sends a Sentry warning when a pass has been active for more than
    15 minutes (`ROLLUP_STUCK_S`) without a success. It is silent while no pass
    is active. Each alarm (`rollup_failed`, `rollup_stuck`,
    `rollup_loop_failed`) goes out once per ET session, for each pass (and, for
    `rollup_loop_failed`, each loop). A pass that files its own failure alarm
    (the trade-volume passes) skips `rollup_failed`. Neither loop can end: a failure is
    logged (one line a pass a minute, with its traceback) and the loop goes on,
    because the death of a background task exits the service. A pass whose
    `is_active` raises counts as inactive. One whose `next_wake` raises still
    runs at each minute boundary and is still watched, and only loses its early
    wake. The passes after either still run.
12. **Futures-silence watch** (`src/futures_silence.py`): every 30 s while the
    CME session is open, emails the owner when one of the six futures roots has
    had no frame past its limit (5 minutes for ES and NQ, up to 30 for ZN), and
    forces one reconnect of the futures socket when ES and NQ go quiet together.
    Started only when `futures_trades` is joined. See Futures roots silent, under
    Stuck trade sockets.

## Schema

The daemon writes to up to thirteen tables, depending on `WS_CHANNELS` (see
the channel table above):

- `ws_flow_alerts`: flow-alerts channel (migration #108; the same DDL is
  in `sql/001_ws_flow_alerts.sql`). Raw fields only; derived values like
  `dte_at_alert`, `distance_pct` live in the `ws_flow_alerts_enriched`
  view so the math stays re-runnable against historic rows.
- `ws_option_trades`: `option_trades:<TICKER>` channels. One row per
  OPRA print with side classification, IV, delta, and OI at trade time.
  Input feed for the Lottery Finder cron's v4 trigger detector. Schema
  lives in `api/_lib/db-migrations.ts` migration #109; the daemon
  assumes the table exists (see Deploy).
- `ws_net_flow_per_ticker`: `net_flow:<TICKER>` channels (migration #121).
  Two different ticks of one millisecond are both kept (see Net flow ticks).
- `ws_gex_strike_expiry`: `gex_strike_expiry:<TICKER>` channels
  (migration #111). Upserted, last write wins: a later frame for the
  same ticker, expiry, strike and minute replaces the earlier one.
- `dark_pool_prints`: `off_lit_trades`, SPY and QQQ only (migration
  #116).
- `interval_ba_alerts`: Interval B/A ask-side alerts from the SPY, SPXW
  and QQQ option-trades handlers (migration #144).
- `interval_ba_live_settings`: one row per process start, from the same
  handlers (migration #212). It holds what the live detector ran with:
  `enabled`, the `tickers` that have a handler and a subscribed
  `option_trades:<TICKER>` channel, the ratio, premium floor, window and
  multi-leg share, the multi-leg codes and the confluence window, keyed on
  `booted_at` (fixed at import). The nightly tape step reads it because it
  cannot read Railway's variables. The first flush past the raw-tick write
  records it; a failed write is reported to Sentry once and retried on later
  flushes, and never holds up the raw-tick or alert writes.
- `futures_bars`: `futures_trades` channel, aggregated to 1-minute
  OHLCV. Pre-existing table from `api/_lib/db-migrations.ts` migration
  #42 (`UNIQUE(symbol, ts)`); the daemon adds **no** migration and
  changes **no** columns.
- `futures_blocks`: `futures_blocks` channel, one row per CME block
  trade (migration #196), keyed `(trade_id, exchange, trade_date)`.
  Upserted, but only by a message whose `reported_at` is not older
  than the stored one (see "Futures blocks").
- `ws_periscope_snapshots` and `ws_periscope_expiries`: the
  `periscope:SPX` channel (migration #217), UW's Market Maker Periscope
  gamma, charm and vanna per strike. One header row per snapshot, keyed
  `(ticker, snapshot_ts)`, with its row and frame counts, whether it arrived
  complete and why it was finalized; and up to two child rows, one per
  expiry (the 0DTE and the next), each holding `strikes`, `gamma`, `charm`
  and `vanna` as `REAL[]` arrays of one length. UW sends a snapshot once a
  minute, as up to about 30 frames that the handler assembles before it
  writes. Written only from 08:00 CT to 15 minutes after the close (15:15 CT,
  or 12:15 CT on an early close) on trading days. A later version of the same
  `snapshot_ts` replaces the stored one only if it is complete and the stored
  one is not, or if both match on completeness and it has more received
  rows; the expiry rows are replaced in the same transaction. Neon holds only
  this slice. Every finalized snapshot, all expiries and any hour, also goes
  to R2 (see Periscope R2 archive). Spec:
  `docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md`.
- `ws_iv_term_structure` and `ws_interpolated_iv`: the
  `iv_term_structure:SPX`, `iv_term_structure:SPXW` and
  `interpolated_iv:SPX` channels (migration #219): implied volatility and
  implied move at the money per real expiry, and at fixed horizons (`days`).
  `ticker` comes from the channel, never the payload. UW sends an
  `iv_term_structure` frame for an expiry only when its values change, so that
  table holds changes. UW documents an `interpolated_iv` frame for every
  horizon at each update of a ticker (at most every ~5 s). Neither table is
  promised a row for every minute. The frames carry no timestamp: a row's
  `ts_minute` is the minute the frame arrived, `trade_date` is the ET date then,
  and the last frame of a minute wins. Written only from 08:00 CT to 30 minutes
  after the close (15:30 CT, or 12:30 CT on an early close) on trading days. A
  frame outside that window, an error frame, an expiry before the ET date, and a
  frame with no expiry or `days` or no volatility above 0 are dropped and
  counted in `filtered`. An unusable implied move is written as NULL, and a row
  whose payload `date` is not the ET date is written under the ET date. A minute
  with something to say logs one `iv feed minute` line per channel:
  `outside_window`, `past_expiry`, `rejected`, `date_mismatch` and
  `missing_move`. Each channel's first frame that is not an error frame also
  logs one `iv feed first frame` line per process, at any hour: its field names
  (40 at most, each cut to 64 characters) and the type name of each value, never
  a value. The first error frame of each channel since the process started sends
  a Sentry error. The
  handler's own alarm is `iv_move_missing`, and `iv_feed_silent` covers a
  channel that stops making rows (see Stuck trade sockets for both). Spec:
  `docs/superpowers/specs/2026-12-11-uw-iv-capture-and-gexbot-strike-reader.md`.

`ws_flow_alerts`, `ws_option_trades`, `ws_net_flow_per_ticker`,
`ws_gex_strike_expiry` and `futures_blocks` carry typed columns for
everything the daemon explicitly extracts plus a `raw_payload JSONB`
copy of the WS message for forward-compat. `futures_bars` (an
aggregate), `dark_pool_prints`, `interval_ba_alerts`,
`interval_ba_live_settings`, `ws_periscope_snapshots`,
`ws_periscope_expiries`, `ws_iv_term_structure` and `ws_interpolated_iv`
have no `raw_payload`.

The REST-fed `flow_alerts` table is **not touched**. Its cron
(`fetch-flow-alerts`) is retired, so the table holds history only, and
`api/_lib/uw-deltas.ts` (the analyze prompt's whale-flow signal) reads
`ws_flow_alerts`: `ticker = 'SPXW'`, `expiry` from the ET date through the
ET date + 1 day, `option_type` `C` or `P`.

### Net flow ticks

`src/handlers/net_flow.py` writes each `net_flow:<TICKER>` tick to
`ws_net_flow_per_ticker`, keyed `(ticker, ts)`. UW can send two different
ticks with the same ticker and millisecond, and the handler keeps both (spec:
`docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md`):

- **A repeat** has the ticker, millisecond and four amounts (`net_call_prem`,
  `net_call_vol`, `net_put_prem`, `net_put_vol`, premiums compared as stored,
  to the cent) of a stored row or of an earlier tick in the same flush. It is
  not written.
- **Any other tick** is written at the lowest free slot of its millisecond: the
  millisecond itself if no row holds it (the tick's own `ts`, since UW stamps
  whole milliseconds), else 1 µs later, and so on up to 999 µs. `raw_payload`
  keeps UW's `time`. A shifted row stays inside its millisecond, so a sum over
  a `ts` range does not change, except a range that ends with `<=` on that
  millisecond (`scripts/_lib/fire-flow-correction.ts`).
- **No free slot** is not expected. The tick is dropped, and an error goes to
  Sentry (`component=net_flow`, `kind=same_ms_lost`, at most once a minute).
  The same goes for a tick whose slot turns out to be taken in all 3 insert
  rounds.
- **Known limits.** Two genuinely different trades with equal amounts in the
  same millisecond are stored as one: the payload has no id to tell them from a
  resend, so the second counts as a repeat. And during a deploy handoff both
  daemon generations can write at once: if UW sent both of them the same tick,
  which needs a replay on connect, one generation's second insert can store it
  at a slot the other's read had not yet seen. Then the tick is stored twice.

A flush with no clash costs one insert. When a row was skipped or shares its
millisecond, the flush also reads those milliseconds and inserts again.

**Counts.** `same_ms_kept` (ticks written 1 µs or more after their
millisecond), `same_ms_repeats` (repeats, which were not written) and
`same_ms_lost` (ticks dropped for want of a slot) are on `/metrics`, cumulative
from boot, and stay 0 for every other handler. On the minute line, the
`net_flow` entry carries all three as the minute's change, and only when one of
them moved. A second line, `net_flow same-ms`, follows the minute line when a
ticker counted something: `minute_utc`, and `tickers`, which maps each ticker
to `[kept, repeats, lost]`.

A repeat counts our own re-runs as well as UW's resends. A hold retry, a
split's sub-call or a chunk replayed after a lost reply counts every row that
had already landed, up to a whole batch (5,000) at once. So when reading the
counts, leave out the minutes with a held, split, retried (a
`db transient error; retrying` line whose `label` is
`bulk_insert_returning_keys:ws_net_flow_per_ticker`: a replayed chunk) or
failed `net_flow` flush, and the minute after each (a retry counts its repeats
when it returns, which can be past the minute boundary).

The net-flow rollup has one edge with a shifted tick: see "A shifted tick"
under Rollups.

### Futures bars

`src/handlers/futures_trades.py` folds the global CME trade firehose
into `futures_bars`, replacing Databento as the source of those bars.

**Six product roots**, matched by **exact equality** on the payload's
`product` field:

| Root  | Contract            |
| ----- | ------------------- |
| `ES`  | E-mini S&P 500      |
| `NQ`  | E-mini Nasdaq-100   |
| `RTY` | E-mini Russell 2000 |
| `CL`  | WTI Crude Oil       |
| `GC`  | Gold                |
| `ZN`  | 10-Year T-Note      |

The micros (`MES`, `MNQ`, `MGC`, `MYM`, `M2K`) are **separate `product`
values** and are excluded. Never loosen the filter to a prefix match —
folding micro prints into their full-size parent corrupts both volume
and range.

**DX and VX are unavailable**, and their absence is not a bug: `DX`
(Dollar Index) is ICE-listed and `VX` (VIX futures) is Cboe CFE. Neither
trades on the CME feed this channel carries, so no subscription or
filter change can produce them. The Databento-era `futures_bars` rows
for those symbols simply stop being extended.

Design notes worth knowing before touching the handler:

- We join the **global `futures_trades`** channel, not six
  `futures:<CONTRACT>` ones (note UW's per-contract form uses a
  different prefix than the channel name). One subscription instead of
  six against the 50-channel-per-connection cap, and contract roll
  (ESU6 → ESZ6) needs no expiry calendar.
- **UW re-delivers every futures print 2–11×.** Naive summing inflated
  volume 1.93×–3.09× over a live probe, so prints are deduped on
  `(contract, trade_id)` within each minute bucket.
- `futures_bars.symbol` holds the **root** (`'ES'`), so the many contract
  months on the wire are collapsed to **one contract per root per CME
  trade date** (a session runs 17:00 CT to 17:00 CT; the trade date is the
  Chicago date of the instant plus 7 h). It is decided once, from the
  previous session's volume, and stored in `futures_front_month`; the
  rule lives in `src/futures_front_month.py`. Its trade-date and
  decision cases run against the same fixture as the TypeScript twin
  (`api/__tests__/fixtures/futures-roll-cases.json`); the fixture's third
  list, `pickScheduledFront`, is TypeScript-only, because that is the REST
  minute builder and this handler folds both year spellings of a contract
  into one bar. The handler's own deduped tally of outright prints per
  (root, trade date, contract) is saved to `futures_contract_volume`
  (source `live`, only the contracts whose count rose) about once a minute
  by day (at night, after each hourly bar write; see Night mode (futures),
  below), before a new date's decision is asked for, and once more on a
  clean shutdown (a crash loses at most the volume since the last save: a
  minute or so by day, up to an hour at night). A
  restart reloads it, so it never changes a decided session's contract.
  Every bar carries `futures_bars.contract`, the canonical name (`ESZ6`,
  also for `ESZ26`).
- **Reports at decision time** (`src/futures_front_month.py`), each logged
  at its level and also sent to Sentry by its own `capture_message`, tagged
  `component=futures_front_month` and its `kind`:
  `front_month_cycle_seed` (warning: no earlier decision and no earlier
  volume, so the listing-cycle seed decided); `front_month_clamped` (error:
  the date would have been later than the next stored decision, so that one
  was used); `front_month_stale_volume` (error: the incumbent's own session
  has no volume rows, because uw-stream was down for it, so the date was
  decided from older volume). The decision is still made in each case
  (refusing would leave the session's bars with no contract); a wrong pick
  from a stale volume is one session on the outgoing contract, and the owner
  may re-decide it by hand.
- **When the decision can't be had** (Neon unreachable at the 17:00 CT
  open), the session's minutes are gaps, logged as
  `kind="front_month_unknown"` at error level with the cause
  (`cause_kind`, `cause_err_type`). Each front-month database call is
  cut at 8 s, and a call that failed is not repeated for that root and
  date for 30 s, so an outage costs a flush one failed call and not a
  retry per root per flush. A call that times out also pauses every
  root's front-month calls for 30 s (the roots it skips name that timeout
  as the cause of their gaps), and the timed-out call itself waits 60 s,
  and 120 s after a second timeout in a row, so a hang confined to a few
  roots no longer blacks out the others. A tally that could not
  be saved or loaded holds back that root's next decision until it can. A
  failure that is not a Neon blip (a bad row, a rejected statement) is
  logged at error level, one line per root per minute, so it reaches
  Sentry; a blip stays a warning.
  A print for a trade date more than 3 days old never reaches the
  front-month path (`kind="stale_session_dropped"`).
- Only minutes **strictly older** than the newest minute seen for a
  product are written. That is what makes `ON CONFLICT DO NOTHING`
  correct: a partial bar written early could never be revised. The
  in-progress minute per product is deliberately lost on shutdown.
- A minute in which the front month printed nothing but a back month
  did is written as a **gap**, logged under `kind="front_sym_absent"`.
  Filling it with the back month's price would inject a carry-basis
  spike into the root series that `DO NOTHING` could never revise; a
  missing minute is the safer failure.
- **`/metrics` caveat:** this is the one aggregating handler, so its
  `handlers.futures_trades.write_attempted` counts trade prints while
  `write_count` counts bars. The gap between them is the aggregation
  ratio (~1.2M prints → ~8.6k bars/day), **not** a dedup or failure
  rate. Judge it by `handlers.futures_trades.write_count` (at night it
  steps once an hour; see `held_rows`) and
  `channels.futures_trades.last_message_ts`.
- **The frame stamp.** `enqueue` records, per root, the monotonic time of its
  last frame (`last_frame_at`, at most six keys), for every frame of a target
  root: outrights of any month, spreads and blocks. It is taken before the
  queue, so a slow flush to Neon can't make a root look silent. The
  futures-silence watch reads it (see Futures roots silent, under Stuck trade
  sockets).

**Sole live writer.** The sidecar's Databento bar writer (which
upserted with `ON CONFLICT DO UPDATE` and would have won every
contested minute) was removed on 2026-09-29, so this handler is the
only live source of `futures_bars`. Holes it leaves (deploys, lease
handoffs, socket drops) are repaired daily by the Vercel cron
`api/cron/backfill-futures-gaps.ts` from UW REST 1-minute candles (it also
runs at 12:00 UTC, Monday to Saturday, to repair the hole a night crash
leaves before `auto-prefill-premarket` reads it; see Night mode (futures),
below). That
cron's hole fill inserts `ON CONFLICT DO NOTHING`, so it never
overwrites a bar this handler wrote, and it builds each minute from the
same stored `futures_front_month` decision (deciding a date that has none
by the same rule). A later pass in the same run does rewrite a bar: it
rebuilds bars this handler stored short (a deploy, a reconnect or a
socket drop lost some of a minute's prints) from UW REST prints, after
backing the old rows up to R2 (`api/_lib/futures-short-bars.ts`). The live
insert stays `DO NOTHING`. Because this handler is the only live source,
`futures_trades` must stay in production `WS_CHANNELS`.

### Futures blocks

`src/handlers/futures_blocks.py` stores the global `futures_blocks`
channel in `futures_blocks`. Per UW's docs, CME reports a block as
`new`, then again as `update` or `delete`, and the newest message for a
block replaces the earlier ones.

- **Key:** `(trade_id, exchange, trade_date)`. CME reuses a `trade_id`
  in later sessions, so `trade_id` alone is not unique.
- **Upsert, newest wins:** `db.bulk_upsert_if_newer` replaces every
  column (including `raw_payload`) only when the incoming `reported_at`
  is at least the stored one, so a late older message never overwrites
  a newer one. A batch is collapsed to one row per key first, because
  Postgres rejects one upsert that touches a key twice.
- **`delete` is a row state** (`action = 'delete'`); rows are never
  removed. UW nulls the `quote_*` fields on a delete.
- **Every product is stored**, not only the six `futures_bars` roots. A
  multi-leg (`MLEG`) block has a NULL `price` and `product`; its legs
  are in `legs`.
- **Join without access:** UW answers with an `{"error": ...}` frame,
  which the router forwards like data. The handler rejects it, warns on
  every one, and sends one Sentry event per process.
- **Rejected frames:** a frame missing `trade_id`, `exchange`,
  `trade_date` or `action`, or with a field that doesn't parse, is
  dropped with a rate-limited `bad_<field>` warning. The first
  rejection of each field per process also goes to Sentry as likely
  schema drift.
- Blocks carry `qty` but no `size`/`side`, so they add nothing to the
  `futures_bars` order-flow columns.

### Night mode (futures)

Neon suspends its compute after 5 quiet minutes, and a write every flush
kept it awake all night. Between **18:00 and 05:00 America/Chicago**
(DST-aware, every day; `src/night_window.py`) the two futures handlers,
`futures_trades` and `futures_blocks`, keep what they would write and write
it **once an hour, at minute 3**, so the compute wakes once an hour and
suspends again. By day they write as they always did. Both are built on
`NightHoldHandler` (`src/handlers/night_hold.py`). Spec:
`docs/superpowers/specs/2026-12-07-neon-overnight-sleep-design.md`.
The window also exists in TypeScript, in `api/_lib/futures-night.ts`, for
the `fetch-futures-snapshot` cron (its window ends at 05:05 CT).

- **What is held.** `futures_trades` still folds, dedups and tallies every
  print at night, but the completed minute bars go to a held list instead of
  the insert, and the tally is not saved. `futures_blocks` holds its upsert
  rows. The list has no cap: the clock bounds it (about 360 bars an hour for
  `futures_trades`: six roots, one bar a minute), and each write empties it (a
  write that keeps failing transiently lets it grow until one lands; the
  30-minute warning reports that). The front-month path still saves the tally
  on a root's first print of a trade date, so a night restart wakes Neon for
  each root's first print, which the spec accepts.
- **The hourly write.** The consumer loop ticks every batch interval (2 s),
  and the first tick at or after minute 3 writes everything held in one
  call: the bars with `ON CONFLICT DO NOTHING`, the blocks through the
  newest-`reported_at` upsert (a block re-reported inside the hour is held
  twice and the newest wins). Then `futures_trades` saves its tally, so
  at night the tally is saved once an hour, after the bars, not once a
  minute. It writes even when no print arrives. A tick with nothing held
  and no unsaved tally makes no database call. At 05:00 CT everything held
  is due at once, so the last night write is at 05:00, not 05:03, and
  per-minute writes are back from 05:00.
- **A failed write.** A transient database error (`db.is_transient_db_error`,
  after the db layer's own retries; but a `ValueError` or `TypeError` is never
  transient, and neither is asyncpg's client-side bind-encode failure,
  `asyncpg.exceptions.DataError`, a `PostgresError` with SQLSTATE 22000 that is
  not in the transient set) keeps the
  rows held and retries 60 s later, day or night: an outage is retried once
  a minute, not on every tick. It counts in `held_retries` and logs a
  rate-limited `held_write_retry` warning, and adds nothing to `lost_rows`
  and sends no Sentry exception. Rows still held 30 minutes after they first
  came due send one Sentry warning (`uw-stream held rows not written for 30
  min`, tag `stage=held_write`).

  A row-data error (`db.is_row_data_error`: SQLSTATE class 22 or 23, or
  54000, such as that `DataError`) on more than one held row is split first,
  as a failed flush is (above): the rows are written again in halves, in
  order, and only the rows that still fail are dropped into `lost_rows`, so
  one bad row costs that row, not the hour. A split that a transient error
  stops keeps the rows it had not reached held, ahead of any held since, for
  the 60 s retry. One that stops on the call budget, the time limit,
  shutdown or any other error drops them into `lost_rows` too. Rows a split
  loses send one Sentry exception tagged `stage=held_write` and one
  `held write failed; rows dropped` log line, both with `held_rows`,
  `lost_rows`, `split_calls`, `stop_reason`, `sample` (the first row dropped,
  else the first not reached) and `final` (false); a split stopped by a
  transient error reports only the rows it dropped. A split that dropped
  every row, or ended on the budget or the time, starts the handler's 60 s
  split cooldown, shared with the flush split, and its report carries
  `cooldown_s`. A single held row, the shutdown write, a write that fails
  once shutdown has begun and a write during that cooldown are not split:
  they drop the rows as below.

  Any other failure drops the rows into `lost_rows` and sends a Sentry
  exception tagged `stage=held_write`, so one bad row cannot block every
  later write. A failed tally save never makes the write due again: it
  waits for the next slot.
- **Refused connections.** The bar insert and the block upsert (each
  handler's `_write_rows`) run inside `db.refusal_retry()`, by day and at the
  hourly night write alike. A refused connection (a transient database error
  that is not a `TimeoutError`, `ValueError` or `TypeError`) is retried for
  about 20 s before the write counts as failed: sleeps of 0.5, 1, 2, then 4 s,
  7 retries in all. A `TimeoutError` keeps the default rule of 3 attempts that
  ended in a timeout, and a `ValueError` or `TypeError` is raised at once.
  Nothing holds a failed day write, and a compute waking from suspend may
  refuse for a few seconds, so the longer retry serves both; without it the
  night slot would wait 60 s for its next try. While a write retries, it
  stalls the consumer task, which at night carries little futures volume. The
  front-month lookups and the tally save keep the default policy, because of
  their 8 s box. The shutdown writes are unchanged, because both of their
  policies win over this one: the drain's final flush makes one attempt
  (`db.single_attempt()`), and the held write keeps `db.connection_retry_only()`
  (Shutdown, below). One cost remains: a drain that arrives while the consumer
  is mid-retry on one of these writes waits for that write, up to about 20 s of
  its 30 s deadline (`DRAIN_DEADLINE_S`), before its own final flush. The wait
  was about 2 s before. The shutdown write of held rows may then get only
  about 10 s of that deadline, so the deadline can cut it, and a deadline hit
  reports the held rows through the drain-deadline event (Shutdown, below).
- **`/metrics` fields.** Every `handlers` row carries `held_rows` (rows held
  now), `held_since` (the ISO UTC time the oldest of them was held, null
  while none) and `held_retries` (cumulative count of held writes put back
  for a retry). They are 0, null and 0 on every other handler. A held row is
  not lost: it is in `held_rows` and not in `lost_rows` until a write drops
  it, and it joins `write_count` when it is written. `write_count` counts
  bars for `futures_trades` and blocks for `futures_blocks`, as it does by
  day. Each hourly write logs one info line, `held rows written`, with the
  row count, the seconds it took and `after_retry`, true when a transient
  failure had held that write back, plus `split_calls` when a split wrote
  every row after a row-data error.
- **Shutdown.** The drain writes everything held, day or night, after the
  base drain's final flush (at night that flush only holds, so this write
  sends its bars too), then saves the tally. This write retries a connection
  error for up to about 20 s (`db.connection_retry_only()`: sleeps of 0.5,
  1, 2, then 4 s), because the compute may still be waking from suspend; a
  `TimeoutError`, a `ValueError` or a `TypeError` is not retried. A write
  that still fails drops the rows into `lost_rows` and reports it, with no
  split: a split could push the drain past its deadline. If the
  drain hits its 30 s deadline, the Sentry event reports the held rows
  (`held_rows`, added to its `lost_rows`), and the cancelled write counts
  nothing a second time.
- **What a crash or a night deploy loses.** Held rows live in memory only.
  - A crash, or a drain that fails or hits its deadline, loses everything
    held: up to about an hour of bars for all six roots (by day it is about
    two minutes), and that hour's tally volume. A tally save rides the
    hourly write, so a night crash can lose up to an hour of volume. The
    bars are repaired from UW REST candles by the Vercel cron
    `api/cron/backfill-futures-gaps.ts`: its morning run at 12:00 UTC
    (Monday to Saturday; window 00:00 UTC to 05:00 CT that morning) lands
    before `auto-prefill-premarket` reads the overnight ES bars (13:30 and
    14:30 UTC). Without it the hole would wait for the next day's 06:00 UTC
    run.
  - The lost tally volume is not repaired. It only feeds the next session's
    front-month decision, and overnight volume is a small share of a session.
  - A clean deploy at night can lose up to an hour of tally volume too.
    Shutdown releases the WS lease before it drains the handlers, so the new
    generation can load `futures_contract_volume` before the old drain's
    tally save lands, and that save keeps the larger value (`GREATEST`), not
    the sum. A deploy before 18:00 CT is in day mode and has the usual loss
    only.
  - Held blocks are lost the same way. `repair-futures-blocks` (22:15 UTC,
    3-day lookback) refills them the next afternoon; nothing in the morning
    reads blocks.

### Periscope R2 archive

Every finalized `periscope:SPX` snapshot is also kept in Cloudflare R2: all
expiries, any hour, complete or not. Neon keeps only the front two expiries
inside the session window, and UW cannot replay the channel, so R2 is the
lossless copy. The code is `src/archive.py`. `handlers/periscope.py` hands it
each snapshot when it finalizes, and `main.py` starts it (`_start_archive`) and
stops it (`_shutdown`). Spec: "Phase 2: the raw board in R2" in
`docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md`.

**The Neon write.** A writer task makes it, not the code that folds frames. A
snapshot that finalizes inside the Neon window is handed to the archive first;
then one write job (the header and the front two expiries' rows) goes on the
writer's queue and the fold goes on, so a slow or hung Neon never holds the fold,
the reaper or the R2 hand-off. The queue holds `PERISCOPE_WRITE_QUEUE_SIZE` (8)
jobs, about eight minutes of a Neon that has stopped answering. The writer takes
the jobs in order, so a snapshot that is re-opened and finalized again is written
after its first version. It starts with the first job and again with the next one
if it ended; it runs in a copy of the context saved when the handler was built,
so the retry mode of the code that queued a job never reaches it.

The upsert (`db.upsert_periscope_snapshot`, called from
`PeriscopeHandler._write_job`) runs inside `db.refusal_retry()`. A refused
connection is retried for about 20 s (sleeps of 0.5, 1, 2, then 4 s) before the
snapshot counts as lost, with a `lost_rows` count and a Sentry exception tagged
`stage=periscope_write`. A `TimeoutError` keeps the default rule of 3 attempts
that ended in a timeout. The retry delays the writer only: the handler's queue
(`PERISCOPE_QUEUE_SIZE`, 64 frames) no longer has to cover it. A Neon that
accepts the connection and never answers costs the writer about 182 s a job.

**When Neon stalls longer than the queue.** A full queue drops the oldest queued
job: the newest minute matters most to a live reader, and R2 already holds every
snapshot. The drop adds 1 to `lost_rows` and logs the warning `periscope write
queue full: the oldest queued snapshot's Neon write dropped`, with
`kind=periscope_write_dropped`, `ticker` and the dropped `snapshot_ts`. The line
is rate-limited, so a long stall logs the first drop of each window, and the
suppressed count follows. It sends no Sentry event of its own: the drop
reporter's backpressure event (`component=backpressure`, `handler=periscope`,
rule 6347141) emails the rise in `lost_rows`, so a drop never adds a second email.
The gap is in `ws_periscope_snapshots` only; the board is in R2.

**What the lines say.** `periscope snapshot finalized` has `written=queued` for a
snapshot inside the Neon window (the write is queued, not yet made) and
`written=outside` for one outside it. The writer logs `periscope snapshot
written` for each job it finishes, with `ticker`, `snapshot_ts`, `outcome` (`yes`,
`no (guard)` when the stored version won, or `no (db error)`), `seconds` (the
write) and `waited_s` (the job's wait in the queue). `write_count` rises when the
writer lands a snapshot, not at the finalize. `stage=periscope_writer` is a bug in
a job outside the database call (the writer goes on); `stage=periscope_writer_died`
is the writer task ending on an exception (the next job starts it again). Neither
carries an `alert` tag.

**Drain.** `drain` first sets the writer to one attempt per job (`db.single_attempt()`
wins over `refusal_retry()`, because the drain has a fixed deadline), so the jobs
the handler's own flush queues are single attempts too. It flushes the handler
queue, finalizes the snapshots still in flight (reason `drain`; both only queue
jobs), logs `periscope drain` with `inflight_snapshots` and `queued_jobs` (the jobs
already queued when the drain began), and waits for the writer to write every job
inside `DRAIN_DEADLINE_S` (30 s). A write already in progress when the drain
begins finishes as it started, retries included: up to about 20 s on a refused
connection; on a Neon that accepts the connection and never answers, each attempt
costs the 30 s `command_timeout`, so it runs into the deadline, below. The writer
is stopped after the last job. At the deadline a running writer is cancelled
instead, and the jobs not written, the queued ones plus the one being written, are
added to `lost_rows` and logged as `periscope writes abandoned at drain deadline`,
with `jobs`; that holds when the writer had died with jobs queued, too. The base
drain's `drain deadline hit` event counts frames, not jobs, so its `lost_rows` is 0
for Periscope: read the abandoned-jobs line beside it.

**On and off.** The archive never keeps the service from booting.

- No `R2_*` variable set: off. One INFO line,
  `periscope archive off: R2 not configured`.
- All four set but no `periscope:` channel in `WS_CHANNELS`: off. One INFO
  line, `periscope archive off: no periscope channel`.
- Some but not all four set, or `R2_ENDPOINT_URL` not `https://`: off, and a
  Sentry error (`alert=periscope_archive_config`) names the variables. It
  fires on a service with no `periscope:` channel too, because a partial set
  is a mistake anywhere. Names only, never a value.
- Otherwise on. One INFO line, `periscope archive on`, with `writer_id` and
  `bucket`.
- If the archive fails to start, it is off, the other feeds still boot, and
  Sentry gets an error tagged `stage=archive_start`.

Set all four variables in one change, so the service never runs with a
partial set. Land the code first (in the push window, 16:00–16:45 CT on a weekday,
or from Friday 16:00 to Sunday 16:45 CT, as for any push to `uw-stream/`), then set
the variables with deploys skipped, then redeploy once, also inside that push window.

**Key.** `periscope/raw/{YYYY-MM-DD}/SPX/{snapshot_ms}-{writer_id}-{n}.jsonl.gz`

- The date is the UTC date of `snapshot_ts`. A snapshot at 18:30 CT on 12-09
  is 00:30 UTC on 12-10, so it lands under 12-10.
- `writer_id` is the boot time in epoch ms, `_`, and four hex digits. It is
  fixed for the process.
- `n` counts the snapshots handed to the archive since boot, from 0, taken at
  the finalize.
- A key is written once. A snapshot that is re-opened and finalized again, or
  finalized after a restart, gets a new key. The only key put twice is a
  retry's own, with the same bytes.
- Only under `periscope/`, never a key under `fulltape/`. Nothing here
  deletes or overwrites an object.

**Body and metadata.** The body has one line per frame, in arrival order:
the frame's payload, re-serialized with `orjson`. The lines hold the same
values UW sent, not the same bytes, because the router had already parsed
them. The whole body is gzipped once (level 6, `mtime=0`, so a retry sends
identical bytes). Content type is `application/gzip`. The user metadata, all
ASCII strings: `ticker`, `snapshot-ms`, `total-rows`, `received-rows`,
`invalid-rows`, `repeated-rows`, `frames`, `complete` (`true` or `false`),
`finalize-reason`, `received-at` (ISO 8601, UTC) and `writer-id`.

A snapshot keeps at most its newest 256 frame lines (`MAX_ARCHIVE_LINES`, about
15 deliveries of 17 frames, about 22 MB). Only a board that is replayed again
and again gets near it: a board that never completes is re-opened by every
replay, and each replay appends a whole delivery. The oldest lines go first, so
a delivery that finally completes keeps all its frames. `frames` still counts
every frame folded in, so an object with fewer lines than its `frames` metadata
lost its older duplicate deliveries. A line pushed out logs a warning (below).

**Queue and uploads.** The handler never waits for R2. One daemon worker
thread builds its own boto3 client and no other thread touches it: a client
shared across threads once sent requests with no certificate check (r2-storage
rule). Starting the archive also turns urllib3's `InsecureRequestWarning` into
an error for the whole process, so a request that would go out unverified is
refused. The client's timeouts are 5 s to connect and 15 s to read. The
numbers below are constants in `archive.py`, not environment variables.

- The queue holds 20 snapshots, the one being uploaded included. That is
  about 20 minutes of R2 outage. The snapshot being uploaded stays at the head
  until it lands.
- After each put the worker heads the object. `ContentLength` must equal the
  body's size and the ETag must equal its MD5. A mismatch is a failed attempt.
- A transient failure retries with no count limit, waiting 1 s, then doubling
  to 60 s. Transient means: no response from R2 (connection error, connect or
  read timeout, closed connection, a failed TLS handshake), an HTTP 5xx except
  501, 408 or 429, or the S3 codes `SlowDown`, `RequestTimeout`,
  `InternalError` and `ServiceUnavailable`. An outage fills the queue and loses
  nothing until the queue is full. The `InsecureRequestWarning` guard is not
  transient: it surfaces as a plain `HTTPClientError`, which takes the other
  path below.
- Any other failure (another 4xx such as `AccessDenied` or `NoSuchBucket`, a
  verify mismatch, an unexpected exception) retries 3 times. Then the snapshot
  is dropped and counted in `upload_drops`.
- A `submit` that finds 20 queued evicts the oldest, even one mid-upload, and
  counts `overflow_drops`. A put that lands after its snapshot was evicted
  still counts as `uploaded`.
- A snapshot the archive cannot use is refused and counted in `refused`: a
  timestamp outside the range of dates, or lines with no length. This is a
  backstop. The Periscope handler cannot trigger it today: it rejects an
  implausible timestamp (a change of UW's timestamp unit included) before the
  archive sees the snapshot, and its lines are always bytes.
- A stopped or dead archive refuses every snapshot, silently, also counted in
  `refused`.
- The archive is dead when its client cannot be built or its worker loop
  fails. What is queued is dropped and counted in `upload_drops`, and later
  snapshots are refused.
- At SIGTERM, `stop()` runs after the handler drains. It drops what is queued
  and returns at once, so it takes nothing from the 40 s draining budget. The
  drain's own snapshots are counted in the stopped line but not uploaded. A
  put already in progress lands or is abandoned (a daemon thread).

The counters `uploaded`, `upload_drops`, `overflow_drops` and `refused` are
not on `/metrics`. They show in the stopped log line and in the Sentry events
below.

**Log lines.**

- `periscope archive on`, with `writer_id` and `bucket`.
- `periscope archive off: R2 not configured`.
- `periscope archive off: no periscope channel`.
- `periscope archive stopped`, with `dropped_queued` and the four counters.
- `periscope archive left a snapshot at stop`, with `key`: the worker saw the
  stop flag and left that snapshot.
- `periscope archive is dead: N queued snapshots dropped`.
- `periscope archive dropped a snapshot (<kind>)`: a drop whose Sentry warning
  is not due yet. The line names the key (for `refused`, the `snapshot_ms`).
- `periscope archive upload failed`: one failed attempt, with the exception's
  class (a `ClientError` adds its status and code), never its text.
- `periscope archive could not build or upload a snapshot`, with `key`: an
  exception outside the retry loop, such as a line that is not bytes. That one
  snapshot is dropped and counted in `upload_drops`, and the worker goes on.
- `periscope snapshot hit its frame-line cap: oldest lines dropped`, with
  `ticker` and `snapshot_ts`: a warning, rate-limited to one a minute (the
  next one after the window carries a suppressed count). A board that never
  completes is being replayed. It sends nothing to Sentry.
- `periscope snapshot finalized` now has an `archive_key` field: the key the
  snapshot was queued under, or `null` when it was not queued (no archive, the
  archive refused it, or `submit` raised).
- The Neon writer's lines (`periscope snapshot written`, `periscope drain`,
  `periscope writes abandoned at drain deadline`, and the `periscope_write_dropped`
  warning) are under "The Neon write", above.

**Sentry.** Rule 6476937 emails every event whose `alert` tag starts with
`periscope_`, so each of these three emails the owner:

- `alert=periscope_archive_drop`: a warning, at most once per kind per 15
  minutes (a drop inside the window is a log line only). The `kind` tag is one
  of `upload` (gave up after the 3 retries of a failure that is not
  transient), `overflow` (a full queue of 20 evicted the oldest) and `refused`
  (an unusable snapshot).
- `alert=periscope_archive_dead`: an error on every occurrence. The client
  could not be built, or the worker loop failed. The queue is dropped and
  later snapshots are refused.
- `alert=periscope_archive_config`: an error at boot, as above.

These carry a `stage` tag and no `alert` tag, so that rule does not email
them:

- `stage=periscope_archive`: the handler's `submit` raised. The Neon write
  still happens.
- `stage=archive_start`: the archive failed to start (above).
- `stage=archive_stop`: `stop()` raised at shutdown.

Logs and events carry variable names, keys and counts, never a credential or
row data.

**Cadence.** UW sends a Periscope snapshot about once a minute, but none from
about 16:00 to 19:15 CT, when the SPX overnight session opens (seen on
2026-12-08). After an evening deploy, the first object lands after 19:15 CT.

**Checking that objects land.** List `periscope/raw/<UTC date>/SPX/` with a
one-off script under `ml/.venv`, run with `-I`, with one single-threaded boto3
client (the r2-storage TLS rule). Read-only: never write, delete or overwrite
an object. Count `InsecureRequestWarning` in the script's output:
`grep -c InsecureRequestWarning` must print 0. Never print a credential. In
the logs, look for the `periscope archive on` line after the deploy and an
`archive_key` on each `periscope snapshot finalized` line. Read them with:

```bash
railway logs -s uw-stream --filter '"periscope archive"' --json
```

### Rollups

`src/rollups.py` fills legacy tables from the `ws_*` tables, so a REST cron can
stop. Each write is one `INSERT … SELECT … ON CONFLICT … DO NOTHING` on the
target's existing unique key: during a deploy handoff two daemon generations can
run a pass at once, and the second writes nothing. A pass runs only inside its
own hours, so Neon is not woken between 18:00 and 05:00 CT. Spec:
`docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md`. The
scheduler, the heartbeat and the three generic alarms are described in
Architecture, item 11. Today there are up to six passes: `flow_alerts_watch`, then
the two rows watches (`off_lit_trades_watch` and `gex_strike_expiry_watch`), then
`net_flow`, `trade_volume_evening` and `trade_volume_catchup`.

**Net flow into `flow_data` (pass `net_flow`, SPY, QQQ and SPX).** It writes the
rows the REST cron `fetch-net-flow` wrote, from the websocket ticks in
`ws_net_flow_per_ticker`. It exists only when a `net_flow:` channel is joined:
without one, `build_passes` leaves it out and the service logs
`rollups: no net_flow channel is joined, so the net-flow pass is off` once.

- **The rows.** `spy_flow` (from ticker `SPY`), `qqq_flow` (`QQQ`) and `spx_flow`
  (`SPX` and `SPXW`, summed), one row per 5-minute label L, from 07:30 ET (06:30
  CT, `NET_FLOW_FIRST_LABEL`: where the REST rows begin) through the close label
  (16:00 ET, 13:00 ET on an early close). `NET_FLOW_SOURCES` maps each source to
  its tickers. `spx_flow` sums two because REST's `SPX` net-premium ticks are both
  chains, which the websocket stores as `SPX` and `SPXW`: `SPX` alone missed the
  net-flow gate on 3 of 5 sessions, the sum passed on all (spec, Phase 4b).
  `ncp` and `npp` are the sums of `net_call_prem` and `net_put_prem` over the
  ticks of the source's tickers stamped from ET midnight (`NET_FLOW_SESSION_START`)
  up to but not including `L + NET_FLOW_CUTOFF` (90 s: the owner's pick on
  2026-12-14, the cron's own write time). `net_volume` is the sum of call and put
  volume. A tick stamped exactly at `L + 90 s` belongs to the next label.
  `created_at` is `L + 90 s`, not a default, so that labels written together keep
  their order for the prior-day reader (`DISTINCT ON (source) … ORDER BY
  created_at DESC`). `otm_ncp` and `otm_npp` stay NULL, as the cron leaves them.
  Until the cron is deleted (Task 11, commit B2) `spx_flow` has two writers; both
  insert `ON CONFLICT DO NOTHING`, so the first one to a label keeps it.
- **Pre-open labels.** A label whose whole window closed by 09:26 ET, the cron's
  first run (`NET_FLOW_FIRST_LIVE_RUN`), holds the whole window in the REST rows,
  so it is written with a 5-minute cutoff. The label's own statement carries its
  own `$6`: a run can write two statements for one source, never more. SPX and
  SPXW send no tick before 08:30 CT, so `spx_flow`'s 06:30-08:25 CT labels hold
  none: each resolves empty (no row) and raises no alarm.
- **The key.** `flow_data` has `UNIQUE (date, timestamp, source)` (migration #4);
  the statement's `ON CONFLICT` names it. No migration and no new setting.
- **Hours.** Trading days, from the 09:30 ET open until 17:30 CT. The first run
  writes every label already ready, pre-open ones included. After the close it
  fills any label still missing, such as a close label a restart skipped.
- **When a label is ready.** The insert keeps its first value for good, so a label
  waits until its ticks are in. It is ready when either (a) the source's newest
  stored tick is `SETTLE_S` (5 s) past `L + cutoff`, or (b) the wall clock is
  `MAX_WAIT_S` (180 s) past it and the net-flow handler has written a row, for any
  ticker, stamped at or past `L + cutoff` (`NetFlowHandler.flushed_through`), or
  it is past 17:00 CT. Rule (a) has two edges, "Deploy handoff" and "A shifted
  tick", below. The mark is None after a restart until the handler's first
  flush, and None is never counted as reached. The newest tick is capped at the
  pass's own clock when it is read (`min(newest, now)`), the way the handler caps
  the mark, so a tick stamped ahead of the clock cannot ready a label early. A
  source's newest tick is the oldest of its tickers' newest ticks, each capped,
  and none if any of them has no tick: `spx_flow` waits for the slower of `SPX`
  and `SPXW`. One statement reads one row per ticker (`unnest` over the tickers
  with a `LEFT JOIN LATERAL`), so each ticker keeps its backward index scan and a
  ticker with no tick still returns its row; the minimum is taken in Python, since
  SQL `MIN` skips NULLs.
- **What a run does, per source.** (1) Reads the labels already in `flow_data` for
  the date and the source's newest tick. (2) Writes the ready missing labels, one
  statement per cutoff, then reads the labels again: a ready label with still no
  row has no tick in its window and no replay will bring one, so it is marked
  empty and not tried again. A label the other generation wrote first is not
  empty. An empty label after a written one in the same statement raises
  `net_flow_gap`. (3) Judges the alarms. A source is done once every label, the close label
  included, is written or marked empty, and the pass makes no more database calls
  for it that session.
  After a restart the first run reads what exists and fills what is missing, in one
  statement per cutoff however many labels that is.
- **Wakes.** Every UTC minute, and every 5 s from a label's cutoff until it is
  written or marked empty, so a ready label lands within seconds.
- **Alarms.** Each goes out once per source and ET session. They are Sentry
  warnings through `fire_once`, so `component=rollups` routes them to the owner's
  email (workflow 6507899). The stale and behind alarms stop at the close.
  - `net_flow_stale`: from 09:32 ET (open + `STALE_TICK_S`, 120 s), the source's
    newest tick is more than 120 s old, or there is none. For `spx_flow` that is
    the older of its two tickers, so a stalled `SPX` channel alarms while `SPXW`
    still ticks.
  - `net_flow_behind`: from the moment the first label is due (its cutoff plus
    `MAX_WAIT_S`), the newest resolved label (written or marked empty) is more
    than `BEHIND_S` (600 s) older than the latest label whose cutoff plus
    `MAX_WAIT_S` has passed. With nothing resolved yet, the newest resolved label
    counts as the one before `NET_FLOW_FIRST_LABEL`. It waits while the handler
    has no mark: nothing can resolve through rule (b) then, and `spx_flow`'s
    pre-open labels resolve only through (b) until its first tick of the day
    (their newest tick is the previous session's), so a restart before 08:30 CT
    would otherwise alarm on all 24. A handler that never writes is the stale
    alarm's case.
  - `net_flow_gap`: one statement wrote a label and left a later label of its own
    cutoff group empty. Every label sums the ticks from the same session start, so a
    later label's window holds the earlier one's: that pattern means the statement
    itself is wrong, and the rows it wrote with it. Labels empty before the first
    written one are the normal case (a stream that joined late) and do not alarm.
  - A source whose statement raises does not stop the other sources. The first
    error is raised after every source has run, so `rollup_failed` and the
    heartbeat see it.
- **Logs.** One INFO line, `rollups: net flow rolled`, per write: the source, the
  date, how many labels were tried, written and empty, and the first and last
  label.
- **Not covered.** A statement that writes nothing for every label of a group
  (a wrong bound, say) looks the same as a quiet ticker, and `net_flow_gap` cannot
  see it. The read-only run of the insert's `SELECT` against production before the
  cron stops, and the first sessions' compare with the REST rows, cover it. The
  gap alarm can in theory fire falsely when the other daemon generation of a deploy
  handoff writes the earlier label from a tick this statement's snapshot did not
  yet hold.
- **Deploy handoff.** Rule (a) of "When a label is ready" relies on the handler
  storing ticks in order, which holds per daemon generation. `main._shutdown`
  releases the WS lease (step 1b) before it drains the handlers (step 2), so the
  new generation can store a tick past a label's cutoff while the old one's drain
  still holds earlier ticks of that label. A label read in that moment freezes
  short, because the insert keeps its first value. A push in the push window,
  16:00–16:45 CT on a weekday or from Friday 16:00 to Sunday 16:45 CT, makes the
  overlap rare:
  the labels are normally all resolved by about 15:05 CT, and the pass
  then makes no more database calls for the day. The residual risk is a label
  written during an overlap, which stays short. The rollup never repairs it (the
  insert is `DO NOTHING`), nor do the `fetch-net-flow` cron (SPX only) or the REST
  backfill (it skips `spy_flow` and `qqq_flow` from `WS_ROLLUP_CUTOVER` on). The
  after-close repair (After an outage, below) corrects the label only when its day
  trips the per-column floor. Below that, by hand:
  delete the short row from `flow_data`, then restart uw-stream in the 16:00–17:00
  CT futures break (a restart takes effect at once, unlike a push, so it may use
  the whole break; it drops every socket, and outside the break it leaves a short
  futures bar), before the pass ends at 17:30 CT.
  The new process reads what is
  present and writes every missing label from the stored ticks, which by then hold
  all of them.
- **A shifted tick.** Rule (a) has one more exception. When two ticks share a
  millisecond (see Net flow ticks), the flush's second insert writes the
  shifted one after the first has committed later ticks. So a backlog flush
  that spans more than `SETTLE_S` (5 s) past a label's cutoff can let the
  rollup freeze that label without the shifted tick, if it reads between the
  two inserts. Before the same-millisecond rule that tick was never stored, so
  the label is no worse than it was.
- **After an outage.** The pass never rewrites a label (`DO NOTHING`), so a gap in
  the ticks leaves every later label of the session off. After the close, the
  `fetch-net-flow-history` cron (Vercel, 21:25 UTC: 15:25 CT in winter, 16:25 CT
  under daylight time) re-derives today's and the three trading days before it
  (looks 1 to 3, nearest first) for `spy_flow` and `qqq_flow` from these ticks
  plus UW's REST minutes. A day trips when a label is missing or off by at least
  1% of the day's largest `ncp` or `npp` (the per-column floor), and is then
  corrected, in one upsert per source and day. The value each correction
  replaces goes to `flow_data_revisions` (writer `fetch-net-flow-history`; the
  original is seeded as `uw-stream-rollup`), and every correction emails
  (Sentry, `component=rollups`). The three looks are the retry, with no one
  acting: a day whose repair did not happen (REST failed, Neon was down, the
  save failed, the run was skipped) is repaired by the next run that reaches it,
  and a day already repaired trips nothing, so it costs a read. A later REST
  answer with a hole in it leaves a repaired day alone, except for a hole at
  08:25 CT (see REST incomplete below). `build-features` rebuilds every day a
  repair rewrote since look 3 (`repairedDaysRebuilt` in its metadata). A check
  that ran and failed (a read or the save rejected, an unreadable or empty REST
  answer, another day's ticks) emails on every look, as `net_flow_repair_failed`
  or `net_flow_repair_skipped`, and its text says whether a later look comes
  (`The next run re-checks <date>.` or
  `This was the last re-check of <date>; no later run looks at it.`). A check
  that could not run (Neon unavailable, out of time, REST fetch failed, or REST
  incomplete) is silent while a later look covers the day; on its last look it
  is named in one `net_flow_repair_unchecked` message for the run. REST
  incomplete is one of two things, and both write nothing. Either REST has no
  flow for a short minute, which the repair would fill with zeros. Or neither
  feed answers for a trading minute (a stretch of 10 s or more with no websocket
  tick overlaps it, and REST has no flow for it), and the labels already hold a
  correction or the day does not trip. When the labels hold none and the day
  trips, the repair writes what REST covers, and its email says what is
  `still missing`. The 08:25 CT minute is not tested this way, because on many
  days it has no flow at all. A save Neon did not answer, the 60 s abort
  included, may have landed: it sends one warning on every look,
  `net_flow_repair_write_uncertain`, with the same ending, and stops the later
  checks. A check starts only within 150 s of the run's start.
  `spx_flow` is checked in shadow (against the websocket-only rebuild, writing
  nothing, on today and look 1 only) until its start date in `NET_FLOW_SOURCES`
  (`api/_lib/net-flow-labels.ts`); setting that date also switches its writes on.
  Spec: `docs/superpowers/specs/2026-12-16-net-flow-repair-design.md`.

**Trade volume into `strike_trade_volume` (passes `trade_volume_evening` and
`trade_volume_catchup`).** They write the rows the REST cron
`fetch-strike-trade-volume` wrote, from the tape in `ws_option_trades`, once a
session is over. Both are always built: they read the tape, not the net-flow
mark, so no `net_flow:` channel is needed.

- **The rows.** One row per label ticker, strike, side (`call` or `put`) and
  minute of the regular session. `bid_side_vol` and `ask_side_vol` are the summed
  `size` of the trades whose `side` is `bid` and `ask`; `mid_vol` is the total
  less both, so it includes `no_side`; `total_vol` is the sum. Expiries are
  combined. `ts` is the trade's minute, and the session runs from the 09:30 ET
  open up to but not including the close. A canceled trade is left out
  (`canceled = FALSE`; the websocket sends no cancels today). The conflict
  target is the table's unique index (`uniq_strike_trade_volume_key`). No
  migration and no new setting.
- **The 17 label tickers and their roots.** `STRIKE_TRADE_VOLUME_ROOTS` is the
  17 `STRIKE_IV_TICKERS` of `api/_lib/constants.ts`; a test fails if the two
  drift. Each label has a root set, bound twice in its statement: as the
  `ws_option_trades.ticker` values and as the OCC roots (the symbol less its last
  15 characters, as `ws_option_trades` has no root column). A ticker is its own
  root, except `SPXW` → {SPX, SPXW}, `NDXP` → {NDX, NDXP} and `RUTW` → {RUT,
  RUTW}, because the REST paths covered every option on the underlying. What
  production holds (Phase 0e, 2026-12-14): the weekly roots are stored under the
  tickers `SPXW`, `NDXP` and `RUTW`, and the `option_trades:SPXW` channel carried
  no SPX-root trade (NDXP and RUTW likewise no NDX- or RUT-root one). So today
  those three labels cover the weekly roots only; the monthly spellings are bound
  for the day UW stores them under the label. All 17 labels are in
  `_LOTTERY_TICKERS` (a test fails if one leaves it), so their `option_trades`
  channels are already joined.
- **Which sessions.** `_eligible(now)`: the trading days D with D ≥ today
  ET − `WS_OPTION_TRADES_RETENTION_DAYS` (2; a test fails if it drifts from the
  TypeScript constant) and close(D) + 30 min (`TRADE_VOLUME_SETTLE`) already
  passed. The cleanup cron deletes the rows before ET midnight of today − 2, so a
  session is whole while D ≥ today − 2: Friday's is eligible on Saturday and
  Sunday and not on Monday. A pass never reads a session the sweep has begun on,
  and never one still in progress (the insert keeps its first value for good, so a
  half-full session would stay half full).
- **Hours.** `trade_volume_evening` runs on a trading day from close + 30 min
  (15:30 CT; 12:30 CT on an early close) until 17:30 CT, and works on that day's
  session. `trade_volume_catchup` runs every day, weekends included, from 07:00 to
  07:30 CT, before the open and so never against market-hours inserts, and works on
  every eligible session: what a failed evening, or a restart that fell across it,
  left. Both wake on the UTC minute. A pass that failed tries again at the next
  5-minute slot (`TRADE_VOLUME_RETRY_S`); in the minutes between it raises the same
  failure again without a db call, so those minutes are not counted as successes.
- **What a run does, per session.** (1) One probe: does `strike_trade_volume` have
  any row for any of the 17 label tickers in a regular-session minute
  (`TRADE_VOLUME_PRESENT_SQL`, served by `idx_strike_trade_volume_ticker_ts`)? If
  so, the session is skipped whole: the REST cron's rows on the cutover day stay,
  and a rerun is harmless. (2) If not, all 17 statements, one per label ticker, run
  in one transaction (`db.execute_in_transaction`, retried as a whole), so a
  session is written whole or not at all, and a ticker with no trades does not
  make the pass run again every 5 minutes. Each of these statements gets 120 s
  (`TRADE_VOLUME_STATEMENT_TIMEOUT_S`) because the biggest of the 17 runs at the
  pool's 30 s edge; every other uw-stream statement keeps the pool's 30 s. (3) The
  date is marked done, for both passes. A done date makes no more db calls, so a
  normal evening costs one probe and one write at 15:30 CT and nothing after, and
  the next morning's catch-up finds the date done. The done set drops dates older
  than today ET − 2. (4) The transaction returns each statement's command tag and
  elapsed time, so the row count and the seconds of every label are known. A label
  whose tape was empty writes 0 rows and its insert still succeeds, so the labels
  at 0 are looked up once more
  (`TRADE_VOLUME_LABELS_WITH_ROWS_SQL`, one query for all of them): one that has
  rows in the session after all (another writer's, which landed between the first
  probe and the transaction) is only logged, and the labels still without rows are
  one `trade_volume_empty_labels` alarm. That is the one extra query, and only on
  a session with an empty label.
- **Cost.** One statement per label ticker, and each reads only its own label's
  rows of `ws_option_trades`: a bitmap scan through
  `ws_option_trades_ticker_executed_idx` (`ticker`, `executed_at`), each heap
  page once, in physical order. The transaction sets that up with two planner
  settings, `enable_indexscan` and `enable_seqscan` off
  (`TRADE_VOLUME_PLANNER_SETTINGS`), which `db.execute_in_transaction` sends as
  `set_config(name, value, true)` after `BEGIN`: they end with the transaction
  and leave nothing on the pooled connection. Why: with the planner's own choice,
  every statement walks `ws_option_trades_executed_idx` over the whole session
  and applies `ticker = ANY(...)` as a filter, so the 17 statements read every
  ticker's rows 17 times over (about 12 GB a session against a 6 GB file cache),
  and an `INSERT ... SELECT` gets no parallel workers. (Phase 0e's 2.6 to 2.9 s
  for SPXW, SPY and QQQ was a parallel `SELECT`, not the insert.) That is why a
  committed run of the 17 took 107 to 161 s, and the first attempt at 15:30 CT
  timed out on 12-17, 12-18 and 12-21 at the pool's 30 s and on 12-22 and 12-23
  at 120 s, on SPY, the first statement. Measured 12-21 to 12-23 on SPY's
  `SELECT` with no parallel workers: the bitmap plan took 19.0 s cold and 10.8 s
  warm, the walk 37.7 s warm and over 110 s cold. Sequential scans are off as
  well because SPY's bitmap plan costs within about 15% of a full scan of the
  heap, and a busy day could tip the planner into a serial scan of 32 GB;
  `enable_indexscan` off also rules out index-only scans. Only the access path
  changes, not the rows written. The statements run one after another inside
  the transaction, and each gets `TRADE_VOLUME_STATEMENT_TIMEOUT_S` (120 s), not
  the pool's `command_timeout` (30 s). If the first try still times out, the
  retry still commits, and the `db transaction statement failed` warning names
  the statement (see Logs). The scheduler runs the passes in turn, so a write
  delays the net-flow
  pass's next run by its length; the net-flow labels are written by about 15:05
  CT, before the evening window opens, unless a feed outage holds them to the
  17:00 CT sweep. The 07:00 CT catch-up delays nothing: the net-flow pass is not
  active until the 08:30 CT open, so the catch-up is the only pass running at that
  hour.
- **Alarms.** Sentry warnings through `fire_once`, so `component=rollups` routes
  them to the owner's email (workflow 6507899, which emails every event).
  - `trade_volume_failed`: a session's attempt raised. Once per pass and session
    date, filed under the date being written, not today's: a catch-up failure for
    yesterday's session and an evening failure for today's are separate alarms.
    One session failing does not stop the next from being tried; the first error
    is raised after all have run.
  - The pass files this alarm itself (`RollupPass.own_failure_alarm`), so the raise
    is logged but does not also send the generic `rollup_failed`: one failure, one
    email. The pass's success stays unrecorded, so `rollup_stuck` is the escalation,
    once per pass and ET day, after 15 minutes of failure.
  - A deploy handoff can run a pass in two generations at once. The second's
    inserts find the first's keys and do nothing; if both are inside their
    transaction together, Postgres can abort one for a deadlock. That one raises,
    alarms, and the next slot finds the session written.
  - `trade_volume_empty_labels`: not a failure. A session was written, and some
    label ticker has no row in it (its insert wrote 0 and the follow-up lookup
    found none): a channel not joined, a ticker UW spells another way, or the feed
    down. One event per pass and session, not per label; its message lists the
    labels. The pass still succeeds and the date is done, so this alarm is the
    only signal.
- **Logs.** `rollups: trade volume rolled` per written session (the pass, the
  date, the label count, the total rows, the rows of each label in `rows_by_label`,
  the seconds each label's statement took in `elapsed_by_label` (one decimal, in
  label order, SPY first) and the seconds the transaction took),
  `db transaction statement failed` (a warning, once for each attempt in which a
  statement of the transaction raised: the `label` `rollups:trade_volume_insert`,
  the `statement` index, which is the label's place in `STRIKE_TRADE_VOLUME_ROOTS`
  counting from 0 (SPY is 0) or `"settings"` for a planner setting, the
  `elapsed_s` that statement ran and the `err_type`; a `TimeoutError` at about 120
  s names the statement that hit the limit, which the committed attempt's
  `elapsed_by_label` cannot), `rollups: trade volume labels present`
  when a label that wrote 0 was found full all the same (it lists them), and
  `rollups: trade volume already present` per session found with rows.
- **The cutover (2026-12-16).** The passes went live at 17:07 CT, after the REST
  cron had written that session's rows, so the evening pass found them, skipped
  the date and still succeeded: that is when `trade_volume_evening` first
  appeared in `rollup_last_success` on the minute line. The cron was retired at
  17:10 CT. The first session the rollup wrote was 2026-12-17: every label
  ticker's row count was within ±25% of 0e's (511,652 rows in all against
  496,242), and one strike's minute, SPY's 716 call at 11:42 CT, matched
  `ws_option_trades` exactly.
- **Not covered.** No test runs the SQL against Postgres; the explicit casts, and
  the 2026-12-17 compare, stand in for it. Nor does any test send the
  `set_config` call through real asyncpg or show the plan Postgres picks with the
  two planner settings off; the 2026-12-23 read-only `EXPLAIN` is the evidence for
  the plan. The first live evening pass on the settings is the check: its
  `rollups: trade volume rolled` line has an `elapsed_by_label` with no label near
  the 120 s limit, and there is no `db transaction statement failed` or
  `db transient error; retrying` for `rollups:trade_volume_insert` that day. A
  session written while the tape
  was incomplete (uw-stream down for part of it) stays as written: to refill one
  inside the retention window, delete its `strike_trade_volume` rows and restart
  the service, since the done set is in process. The restart drops every socket, so
  it goes in the 16:00–17:00 CT futures break, as in "Deploy handoff" above.

**Flow-alerts watch (pass `flow_alerts_watch`).** It writes nothing: it alarms when
the `flow-alerts` channel goes quiet while its socket stays up. `ws_flow_alerts` is
the only source of whale flow (`computeWhaleFlowPositioning` reads it, and so does
the analyze prompt), and the channel shares `conn1` with option_trades channels, so
the stuck-socket watchdog stays quiet when only flow-alerts stops, and
`subscription_watchdog` catches only a missing ack or a NACK for it. It exists only
when a `flow-alerts` channel is joined: without one, `build_passes` leaves it out and
the service logs `rollups: no flow-alerts channel is joined, so the flow-alerts watch
is off` once.

- **The clock.** The time the handler's `last_written_at` was set (every handler
  has one, set by the base `Handler`): the wall
  clock after a flush returns. Rows of every ticker count, and a flush whose rows
  the table already had (`ON CONFLICT DO NOTHING`) counts too: the channel delivered
  them. A flush that raises leaves it alone. It is None until the first flush and
  after a restart, so the pass counts from the later of that and the start of the
  process (`FLOW_ALERTS_SILENT_S` of quiet is owed to a new process too). No filter
  by ticker: SPXW alone goes quiet for up to 5 minutes, so one ticker's silence
  would be noisy.
- **The alarm.** `flow_alerts_silent`, source `flow-alerts`: the clock is more than
  `FLOW_ALERTS_SILENT_S` (300 s) old. One event per ET session through `fire_once`,
  however long the silence lasts, with the same tags as the net-flow alarms
  (`component=rollups`, `alert`, `source`), so it reaches the owner's email through
  workflow 6507899. Production, 12-14 to 12-16, 08:45 to 15:00 CT: the worst gap
  between rows of any ticker was 16 to 18 s (p99.9 8 s), so 5 minutes is more than
  17 times it.
- **Hours.** A trading day, from the session open + 15 minutes
  (`FLOW_ALERTS_WATCH_AFTER_OPEN`) until its close, taken from `session_bounds`: 08:45
  to 15:00 CT, and to 12:00 CT on a half day. Never on a weekend or a holiday. A
  channel that was already quiet at the open is alarmed at 08:45 CT, not before.
- **Wakes.** Every UTC minute while active; it asks for no earlier wake. A success is
  recorded on each run, a silent channel included: `flow_alerts_silent` is its
  alarm, `rollup_failed` covers a failure to read the mark, and `rollup_stuck` is the
  escalation, as for the other passes.
- **Why a pass, not the heartbeat.** The framework already wakes each active pass
  once a UTC minute, which is the cadence the watch needs. The heartbeat only
  watches for passes with no success, so it would have needed a second clock.

**Rows-stopped watches (passes `off_lit_trades_watch` and `gex_strike_expiry_watch`).**
They write nothing: each alarms when its table stops getting rows while the
service is up. They are the flow-alerts watch (one class, `_RowsWatch`) over the
dark pool table `dark_pool_prints` and gex `ws_gex_strike_expiry`. A UW field
rename on one of these channels makes the handler reject every row while frames
keep arriving: no handler error, no row, and nothing else would say so. The same
watch also alarms when the rows keep landing with a column empty on every row
(`column_empty`, see Empty columns below). A watch exists only when its handler is
joined (`main._row_sources` finds it by type); without one, `build_passes` leaves
it out. A watch that is off logs nothing.

| Alarm          | Source (tag)        | Fires when                                                               | Per               |
| -------------- | ------------------- | ------------------------------------------------------------------------ | ----------------- |
| `rows_stopped` | `off_lit_trades`    | the table's write clock is more than `ROWS_STOPPED_S` (300 s) old        | outage, see below |
| `rows_stopped` | `gex_strike_expiry` | the same, with N = `ROWS_STOPPED_S["gex_strike_expiry"]` (300 s for now) | outage, see below |
| `column_empty` | `off_lit_trades`    | rows are landing and a watched column has had no value for over N        | column, see below |
| `column_empty` | `gex_strike_expiry` | the same, with that table's N                                            | column, see below |

- **The clock, the hours and the wakes** are the flow-alerts watch's: the later of
  the handler's `last_written_at` and the start of the process, from the session
  open + 15 minutes until its close, a pass on each UTC minute. The alarm is due
  when the clock is _more than_ N old, as for flow-alerts. N is `max(300 s, 3 x the
  worst gap seen)`: the dark pool's worst gap was 34 s over the 8 sessions from
  12-15 to 12-24, and gex's 15 s on 12-24 (a half day; one full session is still
  to measure).
- **Once per outage, not once per session.** The watch keeps its own state, one
  set a table: armed or fired, the clock it fired on, the session, whether the
  held-back line was logged, and the time of its last event. It sends
  `capture_message` itself, not through `fire_once`, which allows one event per
  session. A write later than the clock it fired on ends the outage: the table
  is armed again, and `rows resumed` logs with `stopped_s` (seconds from the
  clock it fired on, the later of the last write before the outage and the
  process start, to the newest write when the pass saw rows land again). A new
  ET session arms it as well. So a Neon slowdown at 10:00 does not use up the
  day's email and hide a field rename at 13:00. `flow_alerts_silent` stays once
  per session.
- **The alert floor.** At most one event per table in `ROWS_ALERT_FLOOR_S`
  (300 s). An event the floor holds back stays due: `alarm held back by the alert
  floor` logs once per outage, and the event goes out at the first later pass
  where it is still due and the floor has lifted. If rows come back first,
  nothing is sent. One table's floor never holds back the other's event.
- **A hold does not skip it.** During a Neon outage hold no write lands, so the
  watch fires N after the last write, about when the hold began, and its message
  says how many rows are held. The held retry that lands moves the write clock
  and arms the table again, so a second hold the same day sends again. A long
  Neon outage can send three emails: flow-alerts, dark pool and gex.
- **The message.** Template `%s has written no row for over %d s (newest write,
  or the start: %s; newest frame: %s; held rows: %d)`, with the table, N, the
  clock, the age of the newest frame on the table's channels (`N s ago`, or
  `none since the start`) and the handler's `held_rows`. The frame age tells a
  rename (frames fresh, rows stopped) from a silent channel (both stale); a
  `held rows` above 0 means the rows are held by a Neon outage, not lost to a
  shape change. Tags `component=rollups`, `alert=rows_stopped` and `source`, so
  workflow 6507899 emails it.
- **Empty columns (`column_empty`).** The same watch catches the other face of a
  UW field rename: the rows keep landing, with a column NULL on every row,
  because the parsers write NULL for a key that is gone. Each handler names the
  columns UW always fills (`Handler.watched_columns`, each by name and its place
  in the row tuple, built from the handler's `_COLUMNS`), and `_mark_written` keeps
  a clock for each (`column_filled_at`): the time a landed write last had a value
  there. A split moves them from the rows it landed, not the rows it dropped. For
  gex the rows are those handed to `_flush`, before its per-key dedupe (after a
  split, the batch less the rows it dropped or left unresolved), so a superseded
  row's value counts, even if the table kept a NULL for that key; that is
  harmless for the every-row check, which is about a column empty on every row.
  - Dark pool: `volume`, `nbbo_bid`, `nbbo_ask`, `nbbo_bid_quantity` and
    `nbbo_ask_quantity`. None was NULL on any row of the 8 sessions from 12-15 to
    12-24.
  - Gex: `price` and the 24 Greeks, `call_gamma_oi` to `put_vanna_bid_vol`. None
    was NULL on any row of 12-24 (a half day; one full session is still to
    measure).
- **When a column is empty.** Only while rows land (the write clock at most N
  old): with rows stopped, `rows_stopped` is the one email. A column's clock is the
  latest of its last value (`column_filled_at`, with the gex caveat above), the
  start of the process, and the first pass that saw rows land after a pass that
  saw them stopped, so a restart, or an outage that has ended, is not read as a
  column that has been empty. It is empty when that clock is _more than_ N old
  (the table's N, as above). A new ET session clears the pass-based floor, so a
  column with no value since the previous session is reported at the session's
  first pass (08:45 CT), as the flow-alerts watch reports a channel that was
  already quiet at the open.
- **Once per column.** One event a pass names every column that is empty at that
  pass, so two that go empty together share an email, and a column that goes empty
  later gets its own. A column fires once: a value that lands after the clock it
  fired on arms it again (`column filled again` logs, with the `column`), and a
  new ET session arms every column. The event shares the table's alert floor with
  `rows_stopped`: a column the floor holds back stays due and goes out at the
  first later pass where it still is, with its own `alarm held back by the alert
  floor` line (`alarm=column_empty`) once while it is held. If a value lands
  first, nothing is sent. The column check never runs during an outage, so a Neon
  hold sends `rows_stopped` and no column alarm.
- **The column message.** Template `%s rows are landing with %s empty on every
  row for over %d s (newest write: %s)`, with the table, the column names
  (comma-separated), N and the time of the newest write. Tags
  `component=rollups`, `alert=column_empty` and `source`, so workflow 6507899
  emails it.
- **Not covered.** A partial loss, such as a field missing on some rows only, or
  one gex socket or one ticker going quiet: rows keep landing, and this watch
  sees only that they all stopped. The column check sees only a column with no
  value on any row: a column empty on some rows only is a partial loss too.

## Environment

Settings live in `src/config.py` (pydantic-settings). A bad value fails
at boot, not at first use.

| Var                                            | Required       | Notes                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                 | yes            | Same Neon connection used by `api/`                                                                                                                                                                                                                                                                                                                  |
| `UW_API_KEY`                                   | yes            | Advanced-tier UW key (websocket access required)                                                                                                                                                                                                                                                                                                     |
| `SENTRY_DSN`                                   | no             | Empty disables Sentry. Events have `server_name=uw-stream` (Sentry host display) and tag `service=uw-stream` (filter key). Read from the process environment only                                                                                                                                                                                    |
| `PORT`                                         | no             | Default 8080. Railway provides one.                                                                                                                                                                                                                                                                                                                  |
| `LOG_LEVEL`                                    | ignored        | Parsed by `config.py` but not applied; logs are always INFO                                                                                                                                                                                                                                                                                          |
| `WS_CHANNELS`                                  | no             | Comma-separated; default `flow-alerts`. Tokens: exact channels (`flow-alerts`, `off_lit_trades`, `futures_trades`, `futures_blocks`, `iv_term_structure:SPX`, `iv_term_structure:SPXW`, `interpolated_iv:SPX`), per-ticker channels (`option_trades:<T>`, `net_flow:<T>`, `gex_strike_expiry:<T>`, `periscope:SPX`), or the shorthands `option_trades_lottery`, `net_flow_lottery`, `gex_strike_expiry_lottery`. An unknown token or an empty list fails the boot |
| `WS_MAX_CHANNELS_PER_CONN`                     | no             | Default 45. Channels per socket (UW caps at 50). The socket count, mirrors included, must be 10 or fewer (UW's per-token cap) or the boot fails                                                                                                                                                                                                      |
| `WS_REDUNDANT_OPTION_TRADES`                   | no             | Default `true`. Kill switch for the mirror sockets (below). `false` restores the sockets from before them (7 with Periscope) and idles the dedupe, with no code change; a redeploy applies it                                                                                                                                                                         |
| `WS_REDUNDANT_NET_FLOW`                        | no             | Default `shadow`; `off` turns it off. `shadow` or `live` (any case) joins `net_flow:QQQ`, `SPX`, `SPXW` and `SPY` a second time, on a trade mirror socket. With no trade mirror, or no room on one, the four are left out and boot files a `uw-stream net_flow mirror skipped` Sentry error. Any other value reads as `off` and files the `WS_REDUNDANT_NET_FLOW not understood` Sentry error. A change restarts uw-stream: make it in a uw-stream window. It exists so a variable, not a code change, can promote or undo the mirror if UW treats a twice-joined `net_flow` channel unlike an `option_trades` one |
| `WS_RECEIVE_QUEUE_SIZE`                        | no             | Default 10000. Buffer between connectors and router. Read from the process environment only                                                                                                                                                                                                                                                          |
| `WS_QUEUE_SIZE`                                | no             | Default 50000 (per handler queue). The shared `option_trades` handler ignores it: 200000, with two writers (see Queue size and writers).                                                                                                                                                                                                             |
| `WS_BATCH_SIZE`                                | no             | Default 500 rows                                                                                                                                                                                                                                                                                                                                     |
| `WS_BATCH_INTERVAL_MS`                         | no             | Default 2000 ms                                                                                                                                                                                                                                                                                                                                      |
| `WS_BACKPRESSURE_POLICY`                       | no             | `drop_oldest` (default), `drop_newest`, or `block`                                                                                                                                                                                                                                                                                                   |
| `WS_LOG_SAMPLE_RATE`                           | no             | Default 0.001 (1 in 1000 messages logged); must be in [0, 1]                                                                                                                                                                                                                                                                                         |
| `INTERVAL_BA_ENABLED`                          | no             | Default `false`. `true` writes Interval B/A alerts to `interval_ba_alerts`                                                                                                                                                                                                                                                                           |
| `INTERVAL_BA_TICKERS_CSV`                      | no             | Default `SPY,SPXW,QQQ`. Which of the three handlers may alert                                                                                                                                                                                                                                                                                        |
| `INTERVAL_BA_RATIO_THRESHOLD`                  | no             | Default 0.75 (ask-side share of a bucket's premium)                                                                                                                                                                                                                                                                                                  |
| `INTERVAL_BA_PREMIUM_FLOOR`                    | no             | Default 250000 ($)                                                                                                                                                                                                                                                                                                                                   |
| `INTERVAL_BA_WINDOW_SEC`                       | no             | Default 300                                                                                                                                                                                                                                                                                                                                          |
| `INTERVAL_BA_MULTI_LEG_SHARE_MAX`              | no             | Default 0.5. Rejects a bucket when at least this share of its premium is multi-leg. The multi-leg `trade_code` list mirrors `api/_lib/multileg-codes.ts`, and a test fails if the two drift                                                                                                                                                          |
| `INTERVAL_BA_PUSH_CONFLUENCE_ONLY`             | no             | Default `true`. Only alerts with a cross-symbol confluence partner send a Web Push                                                                                                                                                                                                                                                                   |
| `VERCEL_NOTIFY_URL`                            | no             | Vercel `/api/push/notify` URL. Push is off unless this and the secret are set                                                                                                                                                                                                                                                                        |
| `INTERNAL_NOTIFY_SECRET`                       | no             | Shared with Vercel's variable of the same name                                                                                                                                                                                                                                                                                                       |
| `INTERNAL_METRICS_TOKEN`                       | cond.          | Required for `/metrics`: requests must send it in an `X-Metrics-Token` header. Unset, `/metrics` answers 401 to every request; the service still boots. Under 32 characters it is reported at boot (an ERROR and a Sentry event) and still works                                                                                                    |
| `WS_LEASE_ENABLED`                             | no             | Default `true`. WS connection lease (deploy-overlap guard, see below). `false` bypasses it. When `true`, both KV vars below are required                                                                                                                                                                                                             |
| `KV_REST_API_URL`                              | cond.          | Upstash REST base URL, same store the main app uses. Required when `WS_LEASE_ENABLED=true`                                                                                                                                                                                                                                                           |
| `KV_REST_API_TOKEN`                            | cond.          | Upstash REST bearer token. Required when `WS_LEASE_ENABLED=true`                                                                                                                                                                                                                                                                                     |
| `WS_LEASE_TTL_MS`                              | no             | Default 30000. Lease TTL; lapses on its own if the holder dies without releasing                                                                                                                                                                                                                                                                     |
| `WS_LEASE_RENEW_MS`                            | no             | Default 10000 (ttl/3). Must be less than `WS_LEASE_TTL_MS` (checked at boot)                                                                                                                                                                                                                                                                         |
| `WS_LEASE_ACQUIRE_TIMEOUT_S`                   | no             | Default 60. How long a boot polls a lease that another generation holds before it exits non-zero for Railway to restart and retry (never force-steals). The window opens at the first poll that finds the lease held and counts only that time: an Upstash error neither starts it nor extends it (see the WS connection lease note)                 |
| `WS_LEASE_KEY`                                 | no             | Default `uw-stream:ws-conn-lease`. The Upstash key the lease lives under                                                                                                                                                                                                                                                                             |
| `R2_ACCESS_KEY_ID`                             | no             | Periscope R2 archive. Set all four `R2_*` variables or none. On Railway, make each one a reference variable to the `nightly` service's copy                                                                                                                                                                                                          |
| `R2_SECRET_ACCESS_KEY`                         | no             | One of the four. A secret: held as a secret string, never logged                                                                                                                                                                                                                                                                                     |
| `R2_ENDPOINT_URL`                              | no             | One of the four. Must start with `https://`, or the archive stays off and a Sentry error says so                                                                                                                                                                                                                                                     |
| `R2_BUCKET_FULLTAPE`                           | no             | One of the four. The private bucket `nightly` also uses; the archive writes only under `periscope/`                                                                                                                                                                                                                                                  |
| `RAILWAY_ENVIRONMENT`, `RAILWAY_DEPLOYMENT_ID` | set by Railway | Sentry `environment` and `release`                                                                                                                                                                                                                                                                                                                   |

`config.py` also reads a local `.env` for its own fields. The vars marked
"process environment only", and the Railway ones, are not read from
`.env`.

## Local development

```bash
cd uw-stream
python -m venv .venv
source .venv/bin/activate            # Windows (Git Bash): source .venv/Scripts/activate
pip install -r requirements-dev.txt  # runtime deps + pytest/ruff; the image installs requirements.txt only
# create .env from the env table above; set WS_LEASE_ENABLED=false unless you
# also set both KV_REST_API_* vars
PYTHONPATH=src python -m main        # same as the image (ENV PYTHONPATH=/app/src); works on Windows too
# in another shell, with INTERNAL_METRICS_TOKEN exported to the value in .env:
curl http://localhost:8080/healthz
curl -H "X-Metrics-Token: $INTERNAL_METRICS_TOKEN" http://localhost:8080/metrics | jq
```

`requirements.in` pulls `tzdata` on Windows for the CT and ET time
zones. Use a separate UW token for local runs: UW's websocket docs say a
token connected from more than one machine at a time gets dropped
connections, so the production key here would knock production's sockets
off.

## Tests

```bash
cd uw-stream
pytest -k flow_alerts # one suite

# What CI's uw-stream Quality Gate runs on Python 3.12 (check-only: format drift fails it)
ruff check src/ tests/ conftest.py
ruff format --check src/ tests/ conftest.py
pytest --cov=src --cov-report=term-missing
```

## Dependencies

`requirements.in` is the file to edit: the ranges, the caps and the pins, each with
the reason on its line. `requirements.txt` is generated from it and pins every
package, transitive ones included, so a Railway build installs exactly what the file
names and only a commit changes a version. Do not edit it by hand.

- To change a range, edit `requirements.in`, then run the command in the first lines
  of `requirements.txt` (`uv pip compile --universal --python-version 3.12
  requirements.in -o requirements.txt`, from `uw-stream/`). Every other pin stays. To
  move one package within its range, add `-P <package>` to that command.
- Run the tests. The Dockerfile installs the file with `--no-deps`, and a `pip check`
  step fails the build when the file is missing a dependency or holds a pair that does
  not fit, in which case Railway keeps the current deployment.
- `requirements-dev.txt` keeps plain ranges: it affects only CI and local tests.
- A push redeploys the service, so land a change on main early in the CME futures
  break: 16:00–16:45 CT on a weekday, or from Friday 16:00 to Sunday 16:45 CT. A
  redeploy drops every socket, and outside the break it leaves a short futures bar.
  That holds for a README-only change and for an applied Dependabot PR too: this repo
  applies those on main rather than merging them on GitHub. The pre-push hook, which
  refuses a push to main that changes anything under `uw-stream/` outside that window
  (see "Push guard" under Deploy), sees only local pushes, so a merge on GitHub would
  skip it.

## Deploy

Railway auto-deploys on push when `uw-stream/**` files change (the watch
path is set on the Railway service; the `railway.toml` that used to hold it
was removed 2026-12-20). Set env vars in the Railway dashboard before the
first deploy. The restart policy is also set on the service: restart on
failure only, up to 100 retries. A confirmed lease loss, a lease acquire
timeout (a peer held the lease for `WS_LEASE_ACQUIRE_TIMEOUT_S`) or an
unexpected task death exits 1, so Railway relaunches the container and it
re-acquires the lease; a clean SIGTERM (a deploy superseding this one, even
one that arrives while the boot is waiting) exits 0 and is not restarted. A
sustained acquire timeout means a wedged peer that needs eyes. An Upstash or
Neon outage at boot is not one of these exits: the boot waits it out
in-process, so an outage spends no restarts (see "WS connection lease" under
Operational notes). A database configuration error (wrong role or password,
unknown database, bad DSN) still fails the boot at once, because only a
redeploy fixes it. There is no `healthcheckPath` (see Health).

**Push guard.** `.githooks/pre-push` refuses a push to main that changes anything
under `uw-stream/`, a README or a test included, outside the push window: 16:00–16:45
CT on a weekday, or from Friday 16:00 to Sunday 16:45 CT. It is the CME futures break
less its last 15 minutes before the 17:00 reopen, which leave room for the build and
the old process's drain; a redeploy drops every socket, and outside the break it
leaves a short futures bar. `UW_STREAM_PUSH_WINDOW_OK=1` passes one push, and only
with the owner's go for that push: a fix for a broken live feed, or a holiday when
the market is already closed. The hook needs `git config core.hooksPath .githooks`
once per clone.

Schema is owned by `api/_lib/db-migrations.ts` and applied by
`migrateDb()`, which runs when the owner calls `POST /api/journal/migrate`
(or `POST /api/journal/init`). It does not run automatically on deploy.
Before enabling a new channel on Railway, ship its api/ migration and run
it, so the table exists when the daemon starts writing.

Ship a new channel's handler before adding its token to `WS_CHANNELS`.
The config rejects unknown tokens at boot, so adding the token first
crash-loops the build that is running.

(The legacy `sql/001_ws_flow_alerts.sql` file is kept for historical
reference only. The same DDL also lives as migration #108 in the api/
migration chain, and all schema changes go there.)

## Pipeline diagnostics

On 2026-11-13 trades landed in Neon 24 to 44 s late at every :x0 and :x5
minute. A slow Neon write, an exhausted connection pool and a blocked event
loop all look the same from outside. These numbers tell them apart. They are
logs and `/metrics` fields only: nothing here sends a Sentry event, except the
stuck-trade-socket alert and the silent-trade-feed alert (see Stuck trade
sockets, below).

### `/metrics` flush and high-water fields

Per `handlers` row:

- `flushes`, `flush_rows`, `flush_seconds`: cumulative. One flush is one
  `_flush` call, retries and backoff included; it counts whether it returned
  or raised, and a flush cut short by a cancel is not counted. `flush_rows`
  is the rows passed to `_flush`. For `futures_trades` that is trade prints
  (the batch passed to the write), not the bars written, like
  `write_attempted`. `flush_seconds` is the time spent inside those calls. Where
  two flushes run at once (the shared `option_trades` handler, see Queue size
  and writers) their times add, so it can grow by more than a minute in a
  minute. After a split (`isolate_bad_rows`), one flush is the first `_flush`
  call plus the split's sub-calls, timed together and counted once with the
  batch's rows, so a high `interval_flush_max_s` that comes with a
  `flush failed` or `flush split recovered` log line carrying `split_calls`
  is a split, not a slow Neon.
- `interval_flush_max_s`: the longest single flush since the last minute line.
- `interval_batch_max`: the most rows passed to one flush since the last
  minute line. A backlog take can exceed the normal batch size, up to
  `BACKLOG_BATCH_MAX` (5,000).
- `interval_queue_hwm`: the deepest the handler's queue got since the last
  minute line. `queue_depth` cannot show that peak: by the time anyone reads
  it the consumer has usually drained the queue.

At the top level, `receive_queue_hwm` is the deepest receive-queue depth the
router saw since the last minute line. It is not an exact instantaneous peak:
the router reads the depth after each frame it dispatches, and the connector
hot path is not instrumented, so a burst the router worked off between two
reads can have been deeper.

The `interval_*` fields and `receive_queue_hwm` are reset by the minute
line, so `/metrics` shows the values since the last line (at most a minute
and a bit), not since boot. Every other field is cumulative and never resets.

### The minute line

`run_pipeline_stats` (`src/pipeline_stats.py`) logs one line at every UTC
minute boundary, at info level, with the message `uw-stream pipeline minute`.
The line for a quiet minute is still sent, with an empty `handlers`: it is
the heartbeat, and it shows loop lag through the quiet hours. The first line
after a deploy covers only the part of the minute since boot. If the event
loop is blocked past one boundary the line only comes late: the labels still
run 12:34 then 12:35, with none missing. A label goes missing only when the
loop is blocked past two boundaries, and the late line then covers more than
a minute. A stall that straddles a boundary puts its lag on the line for the
minute that just ended: the reporter yields to the sampler once before it
logs.

If the log call or the line's own arithmetic raises, the pass changes
nothing: no baseline moves and no interval field resets. The next line then
carries both minutes (`flushes`, `rows` and `dropped` summed over the two,
the high-waters and maxima the larger of the two), and the first minute's
label is missing from the sequence.

The `net_flow same-ms` line (see Net flow ticks) goes out after the minute line
and after the reset. If it raises, the minute line is already out and consumed,
so only that minute's per-ticker numbers are lost, and nothing is counted
twice.

| Field                            | Meaning                                                                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `minute_utc`                     | ISO start of the minute the line reports.                                                                                                                                                                    |
| `loop_lag_max_s`                 | The longest the event loop kept the sampler waiting past its 0.25 s sleep (elapsed minus 0.25 s, never below 0). Near 0 is healthy; seconds mean something blocked the loop.                               |
| `loop_lag_over_1s`               | How many of those samples were 1 s or more.                                                                                                                                                                  |
| `pool_size_max`                  | Most connections open in the DB pool (its max is 10), sampled four times a second. `null` when the pool was never sampled.                                                                                   |
| `pool_size_min`                  | Fewest connections open at any sample in the minute. Below `pool_size_max` means the pool changed size inside it; "How to read a late-data minute" lists the causes. `null` when never sampled.              |
| `pool_in_use_max`                | Most connections checked out (size minus idle) at any sample. A hold shorter than 0.25 s can fall between two samples. `null` when never sampled.                                                          |
| `receive_queue_hwm`              | As under `/metrics` above, for the minute.                                                                                                                                                                   |
| `receive_queue_dropped`          | Frames the receive queue dropped in the minute.                                                                                                                                                              |
| `handlers`                       | One entry per handler that had activity in the minute: a flush, a queue depth above 0, a new drop, a new filtered payload or a new same-millisecond count. Keyed by handler name.                            |
| `flushes`, `rows`, `flush_s`     | In a handler entry: flushes, rows passed to `_flush` and seconds spent in `_flush` during the minute (changes in the cumulative `/metrics` counters). Rows are prints for `futures_trades`.                |
| `flush_max_s`, `batch_max`       | In a handler entry: the longest single flush, and the most rows in one flush.                                                                                                                                |
| `queue_hwm`                      | In a handler entry: the deepest the handler's queue got.                                                                                                                                                     |
| `dropped`, `filtered`            | In a handler entry: payloads its queue dropped (backpressure), and payloads it discarded before the queue because they can never become rows.                                                                |
| `same_ms_*`                      | In a handler entry, only when one of them moved: `same_ms_kept`, `same_ms_repeats` and `same_ms_lost`, the minute's change in the counts of `net_flow`'s same-millisecond rule (see Net flow ticks).         |
| `sockets`                        | One entry per registered shard (`conn0` to `conn8`), idle ones too, keyed by shard name. The next two rows are its fields; the section below explains how to read them.                                          |
| `frames`, `trade_frames`         | In a socket entry: frames received on that socket in the minute, and how many of them were option-trade frames (join acks and other channels are not).                                                           |
| `max_trade_gap_s`, `silences`    | In a socket entry: the longest gap between two trade frames on that socket, and how many gaps of 0.5 s or more there were.                                                                                       |
| `memory`                         | One object on every line, traffic or not: `rss_mb`, `cgroup_mb` and `gauges`. See Memory numbers, below.                                                                                                     |
| `rss_mb`, `cgroup_mb`            | In `memory`: the process's resident set and the container's memory, in MB to one decimal. `null` when the file cannot be read, never 0.                                                                      |
| `gauges`                         | In `memory`: the size of each in-memory store that registers a gauge, by name, as a whole number. A gauge that raised that minute is missing.                                                                |
| `rollup_last_success`            | One object on every line: each rollup pass's last success as an ISO UTC time, keyed by pass name. Empty until a pass has succeeded since boot. A reading: nothing resets it.                                 |

All seconds are rounded to 3 decimals. Memory is in MB of 1,048,576 bytes.

How to read a late-data minute:

- A handler's `flush_max_s` is high, `loop_lag_max_s` is near 0 and
  `pool_in_use_max` is below the pool size: the write itself was slow, so
  Neon or the network. Check `pool_size_min` first (next bullet). If that
  handler logged `flush failed` or `flush split recovered` with
  `split_calls` in the minute, the long flush was a split (`isolate_bad_rows`):
  many writes timed as one flush, not a slow Neon.
- A `pool_size_min` below `pool_size_max` in a minute where a handler entry
  shows `flushes` above 0, once the pool is warm (not in the first minutes
  after a deploy, and not after a stretch of more than 300 s with no flushes,
  such as the CME 16:00-17:00 CT break or the Sunday 17:00 CT open: the pool
  is then at 0 or 1 connections and grows as flushes need more, so the first
  minute with flushes shows `pool_size_min` 0 (1 right after a deploy, from
  the boot check's connection) and `pool_size_max` 1 or more), is pool churn.
  asyncpg closes a pool connection idle for 300 s (its default
  `max_inactive_connection_lifetime`, which `src/db.py` leaves alone) and
  hands connections out last in, first out, so the ones only a burst uses
  expire and reconnect on the next burst. That fits lag at the `:x0` and `:x5`
  minutes. asyncpg counts only connected holders in both `get_size()` and
  `get_idle_size()`, so a flush waiting while asyncpg opens a new connection
  shows in neither pool number, and `pool_in_use_max` can stay low. The line
  then reads as "the write itself was slow" when the wait was the reconnect.
  `pool_size_max` alone hides the dip; `pool_size_min` shows it. It is a
  measurement, not a fix: nothing here changes a pool setting.
- The pool has no floor (`min_size=0` in `src/db.py`), so Neon can suspend
  its compute when nothing writes. It starts at 0 connections, and boot opens
  1 for its `SELECT 1` check. With no floor, every connection closes after
  300 s idle and none is reopened until a write needs one. So in a minute
  where no handler entry shows `flushes` above 0, `pool_size_min` below
  `pool_size_max`, down to 0, is that idle close and not churn, and a
  `pool_size_min` of 0 in a quiet minute is normal. Spec:
  `docs/superpowers/specs/2026-11-16-uw-stream-pool-floor.md`.
- `pool_in_use_max` equals the pool's maximum (10) in the same minute as a
  high `flush_max_s`: flushes waited for a free connection. The pool was
  exhausted.
- `loop_lag_max_s` of a second or more, with every busy handler showing slow
  flushes and deep queues in that one minute: the event loop was blocked, and
  the flush timing is a symptom of it.
- `queue_hwm` climbing toward the queue size with `batch_max` near 5,000: the
  handler was falling behind and taking a backlog each flush.

Read the lines from Railway with:

```bash
railway logs -s uw-stream --filter '"pipeline minute"' --json
```

Railway reads the phrase only with its double quotes, so they must reach it: the
single quotes are the shell's. Run the command from Git Bash or PowerShell 7.3+.
Windows PowerShell 5.1 strips the inner quotes it passes to a native exe, and the
filter then reaches Railway as two keywords.

Use the app's `time` field in each entry, not Railway's `timestamp`, and
`minute_utc` to join a line to Neon's per-minute data.

### Queue size and writers

Every handler has one queue and, by default, one writer: 50,000 payloads
(`WS_QUEUE_SIZE`) and one flush at a time. The exception is the shared
`option_trades` handler, the one that takes every `option_trades:<TICKER>`
channel except SPY, SPXW and QQQ: it has a 200,000-payload queue and two
writers (`queue_size` and `flush_concurrency` in
`src/handlers/option_trades.py`; `WS_QUEUE_SIZE` does not reach it). Its
two batches are written at the same time, each on its own pool connection,
and may commit in either order, which `ON CONFLICT (ws_trade_id) DO NOTHING`
allows. Each batch is sorted by `ws_trade_id` before the insert, so the two
transactions always take their row locks in one order and cannot deadlock on
a trade and its same-id cancel (Postgres 40P01 is not retried and would lose
the batch). The three Interval B/A handlers inherit from it and set both back to
the defaults: their `_flush` aggregates in memory, so it must stay one at a
time. Batches are built exactly as before (500 rows or 2 s, topped up from
the backlog to 5,000); with two flushes already in flight the consumer holds
the next batch until one finishes.

The deploy check is the `handler built` boot line, one per handler, with
`handler`, `first_channel`, `queue_size` and `flush_concurrency`: the shared
`option_trades` handler's should say 200,000 and 2.

Why: on 2026-11-12 at 8:32 to 8:35 CT the full 50,000-row queue evicted
24,585 trades, because the one writer drained about 700 to 1,100 rows/s
against about 1,050/s arriving while Neon was slow. That morning needed room
for about 75,000 rows; 200,000 is about five minutes of backlog at that rate.

Memory: a queued payload is the parsed frame, a dict. The shape comes from
live rows: recent `ws_option_trades.raw_payload` values have 39 keys and about
990 bytes of JSON (the test fixture has 13 keys and 322 bytes, under half, and
understates it). A frame rebuilt with the live keys, JSON types and value
lengths, parsed by `orjson`, 20,000 held, took 2,808 bytes each by
`tracemalloc` (5,005 bytes counting every shared key in full). So 200,000
queued payloads hold about 540 MiB, up to about 960 MiB, plus 8 bytes a slot.
Read the real figure from `rss_mb` beside `queue_hwm` on the minute line. For
scale, the process has so far peaked at 1.0 GB (see Memory numbers); a full
queue adds the figure above to that.

How to read the shared handler's entry on the minute line at the open:

- `queue_hwm` against 200,000. The open's backlog peaked at about 15,700 on
  2026-11-13 and passed 50,000 on 11-12. A peak near 200,000 is a queue about
  to drop.
- `batch_max` at 5,000 means a backlog: at least one flush in the minute took
  the most it can (`BACKLOG_BATCH_MAX`). A minute at about 500 had none.
- `flush_s` is the seconds spent inside `_flush`, summed over the flushes
  that ended in the minute. One writer can pass 60 on its own: a flush that
  started in the previous minute counts in the minute it ends, and one with
  retries can run about 92 s. So `flush_s` above 60 plus `flush_max_s` can
  only come from two writers; a value under that line shows nothing either
  way. It is not a stall by itself: `flush_max_s`, the longest single flush,
  is the number to watch for a slow Neon. A split (`isolate_bad_rows`) is one
  flush too: the first `_flush` call and the split's sub-calls, run back to
  back on one writer and timed together with the batch's rows counted once,
  so it can run past 92 s: the first call's time, plus the split, which starts
  no sub-call after 30 s (`SPLIT_TIME_LIMIT_S`) but lets the one running
  finish. A high `flush_max_s` that comes with a
  `flush failed` or `flush split recovered` log line carrying `split_calls`
  is a split, not a slow Neon.
- `dropped` is 0 when nothing was evicted. Anything above 0 on `option_trades`
  is trades lost to the queue cap, and a `component=backpressure` Sentry
  warning follows within a minute.
- `pool_in_use_max` can now reach 2 from this handler alone. It matters only
  beside the other handlers' flushes and the pool's 10.

### Memory numbers

The process's memory climbs through the trading day: 0.46 GB on 2026-11-09,
0.58 on 11-12 and 0.69 on 11-13, and the process before it reached 1.0 GB. A
`memory` object says where it goes. It is on every minute line (in MB) and at
the top level of `/metrics` (in bytes, read when the request arrives).
`src/memory_stats.py` reads it.

| Minute line | `/metrics`     | What it is                                                                                                                                                                                                                                       |
| ----------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rss_mb`    | `rss_bytes`    | The process's resident set, from `/proc/self/statm`. The process alone.                                                                                                                                                                          |
| `cgroup_mb` | `cgroup_bytes` | The container's own cgroup figure (`memory.current`, or `memory/memory.usage_in_bytes` on cgroup v1); check it against Railway's graph. It counts page cache, which the process does not own.                                                      |
| `gauges`    | `gauges`       | The size of each in-memory store that can grow, by name. Each is a callback its owner registered; the minute reporter and a `/metrics` request call it, and nothing calls it per frame. Today there are six, listed below.                      |

`cgroup_mb` can be below `rss_mb`: RSS counts shared file pages (the interpreter
and its libraries) that are not charged to this container. Compare climbs, not
levels.

`rss_mb`, `cgroup_mb`, `rss_bytes` and `cgroup_bytes` are `null` when the file
cannot be read (a Windows or macOS dev machine, a container with no cgroup
mount) or does not hold a number. They are never 0.

The gauges, where `<name>` is the handler's name (`option_trades`, or
`option_trades:SPY`, `option_trades:SPXW` and `option_trades:QQQ` for the
Interval B/A handlers):

- `<name>.dedupe_keys`: trade keys the redundant-socket dedupe holds across
  its two generations, about 160,000 at the open. All four option-trade
  handlers have one: the Interval B/A handlers inherit the dedupe.
  `net_flow.dedupe_keys` is the same count for the mirrored tickers' ticks,
  registered only while their channels are on two sockets.
- `<name>.chains`: contracts held in an Interval B/A handler's tick store. It
  is swept only past 5,000 contracts, so it is the suspected slow grower: it
  holds yesterday's contracts until then.
- `<name>.ticks`: the prints held across those contracts' buckets. It walks
  the contract and bucket pairs once per call (a few thousand in a normal
  session), not the prints.
- `periscope.inflight_rows`: rows the Periscope handler holds for snapshots
  still being assembled, plus the newest incomplete one it keeps in case that
  snapshot is re-opened.
- `periscope.inflight_frame_bytes`: the bytes of those same snapshots' frame
  lines, which are kept for the archive. 0 while no archive is bound.
- `periscope_archive.queued_bytes`: line bytes in the archive's queue, the
  snapshot being uploaded included. It exists only while the archive is on. A
  kept snapshot's lines are both in the queue and in
  `periscope.inflight_frame_bytes` (the same objects), so do not add the two.

What the Periscope R2 archive adds to the process (tracemalloc, 2026-12-09):

- boto3 adds about 30 MB. The import is about 19 MB, paid at boot even when
  the `R2_*` variables are unset. The client is about 12 MB, only while the
  archive is on.
- The queue's worst case is about 60 MB: 20 snapshots of about 3 MB of JSON
  each at in-session size. That assumes no replays. Each re-opened version
  re-queues every earlier line of its snapshot, so a reconnect storm during
  an R2 outage can pass it. A snapshot keeps at most its newest 256 lines
  (about 22 MB), so no version grows past that however often it is replayed.
  The versions of one snapshot share their line objects, so the memory held is
  less than the sum, but `periscope_archive.queued_bytes` adds each version in
  full and reads high in a storm: treat it as an upper bound.
- Both are on top of the Periscope handler's own in-flight snapshots.

A gauge that raises is left out of that minute's `gauges` and logged as at
most one warning a minute, `memory gauge failed`, with `gauge`, `err_type` and
`err`. The 60 s window of the shared rate limiter can still be open when the
next minute line comes, so a broken gauge logs every minute or two. The
limiter's own summary line can add a second warning in the same minute:
`memory gauge failed: N occurrences suppressed in last 60s`, which comes with
the first failure after a window that suppressed any. It sends nothing to
Sentry, and the rest of the line is unaffected. The
registry holds at most 32 names, and registering a name again replaces the
callback.

How to read a climb:

- `cgroup_mb` rises and `rss_mb` stays flat: page cache, the kernel caching
  files. It is not uw-stream.
- `rss_mb` rises and a gauge rises with it: that structure is the cause. The
  gauge's name says which.
- `rss_mb` rises and every gauge stays flat: something no gauge measures.
  Register a gauge on the next suspect.
- `rss_mb` steps up at the open while a handler's `queue_hwm` is high: that is
  queued payloads (see [Queue size and writers](#queue-size-and-writers)). It
  may not come back down after the queue drains, because CPython and glibc keep
  freed memory. A step that holds is allocator retention, not a leak. A climb
  with a low `queue_hwm` and every gauge flat is the unmeasured case.

Read the numbers from the same logs as above (`memory` on each line), or from
`/metrics` on a running instance (a local one here, on port 8080):

```bash
curl -s -H "X-Metrics-Token: $INTERNAL_METRICS_TOKEN" http://localhost:8080/metrics | jq .memory
```

### Socket numbers and the twin-silence warning

Each `option_trades:<TICKER>` channel is joined on two sockets (`conn0` and
its mirror `conn7`, `conn1` and `conn8`), and the dedupe drops the second
copy of every trade. That hides a socket that missed trades the other one
delivered. On 2026-11-13, 345 trades reached Neon from only one of the two
sockets with no disconnect on either. These numbers name the socket that
went quiet. The connector counts them for every frame it receives
(`src/socket_stats.py`), with integer additions and one ring-slot update per
trade frame: no await, no log call and no extra clock read.

With `WS_REDUNDANT_OPTION_TRADES=false` there are no mirror sockets, so no
shard has a twin (`twin` is `null` everywhere) and no twin warning is logged;
the counts and silences still run.

- A **trade frame** is a frame for an `option_trades:` channel that is at
  least 100 characters long. Join acks share the prefix but are about 50
  characters, and up to 45 arrive in a burst after each connect, so they
  count in `frames` only.
- A **silence** is a gap of 0.5 s or more between two trade frames on one
  socket. A gap is never measured across a reconnect.
- The minute line's `sockets` entry for a shard has `frames`,
  `trade_frames`, `max_trade_gap_s` and `silences` for that minute. The
  counts reset after each line. A shard with no `option_trades` channels
  (`conn2` to `conn6`) shows zero trade frames and no gaps.
- `/metrics` has a top-level `sockets` block with one row per shard:
  `frames`, `trade_frames` and `silences`, cumulative since boot, and
  `twin`, the shard that joins the same `option_trades` channels (`conn0`
  and `conn7` are twins), or `null` when it has none.

`max_trade_gap_s` is the widest gap between two trade frames on that socket
in the minute, of any length. Only `silences` counts the gaps of 0.5 s or
more, whether or not the twin was streaming. A thin stretch of the market, or
a stall of the whole event loop, raises both on both sockets. Read them next
to the twin-silence warnings below, not alone.

Two cases the gap numbers handle in a fixed way:

- A gap that spans a minute boundary is credited to the minute whose trade
  frame ends it, because the gap is measured when that frame arrives.
- A gap that never ends is never counted: no silence and no warning, since
  both wait for the next trade frame. The sign is `trade_frames: 0` on one
  shard while its twin's is non-zero. `src/subscription_watchdog.py` checks
  only a trade channel's `subscribed` flag, and `/healthz` uses the global
  `last_message_ts`, which the twin keeps fresh, so neither sees it. The
  stuck-socket watchdog does, after 60 s (see Stuck trade sockets, below).

**The warning.** When a gap of 0.5 s or more ends on a socket and its twin
received at least 10 trade frames inside that gap, the connector logs one
warning, `trade socket went quiet while its twin kept receiving`, on the
first trade frame after the gap. It is a log line only: nothing goes to
Sentry. Its fields are `shard`, `twin`, `gap_s`, `twin_trade_frames`,
`silence_start_utc`, `silence_end_utc`, `twin_window_clipped` and
`twin_also_silent`. The twin's frames are counted in the 0.1 s buckets
strictly inside the gap, leaving out the two buckets at its edges: after an
event-loop stall both sockets resume together and the twin's buffered frames
land in the resume bucket, so counting it would report a stall as one socket
going quiet. That narrows the false reports but does not end them. The two
sockets do not resume in the same bucket: the first socket's task drains its
buffered frames before the other's runs, and a bucket edge inside that drain
puts the first socket's frames strictly inside the second socket's gap. So
the warning also carries `twin_also_silent`. It is `true` when the twin was
itself silent during this gap: its latest silence ended after this gap
began, or its own gap is still open (its last trade frame is 0.5 s or more
before this frame). `true` points to a loop stall seen by both sockets rather
than a quiet socket: check the minute line's `loop_lag_max_s`. `false` is the
one-sided case the warning exists for. The flag is also set when the twin's
silence overlapped only part of this gap: only its start (the twin's latest
silence ended just after this gap began), only its middle, or only its tail
(the twin's last trade frame came 0.5 s or more before this frame, after this
gap began). If `loop_lag_max_s`
is near 0 in that minute's line while `twin_also_silent` is `true`, it was not
a stall: compare `gap_s` with the twin's `max_trade_gap_s` in the same minute.
The twin's counts are kept for 120 s; a longer gap sets `twin_window_clipped` to
`true`, and `twin_trade_frames` then covers only the last 120 s. The warning
is rate limited to one a minute per shard. Twin silences have no counter of
their own: `silences` counts every gap of 0.5 s or more, twin or not. The
rate limiter's `N occurrences suppressed` summary carries the extra
warnings, and only when a later warning lands after the window closes. If the
check itself fails it logs `twin-silence check failed` at error level, which
sends one Sentry event a minute per shard, and the receive loop carries on.

**Lost or only delayed?** The dedupe's own line, `option_trades
redundant-socket dedupe` (every 5 to 6 minutes under traffic), carries
`single_copy_interval`: the trades only one socket delivered since the
previous line. The running total is `single_copy` on `/metrics`. A trade
counts as a single copy once its 2-minute window closes, so under steady
traffic a miss shows up there up to about 2 minutes after the silence. The
figure is per handler, not per socket: the silence names the socket, and
`single_copy_interval` says whether anything was lost.

- A silence with a matching rise in `single_copy_interval` means trades were
  lost on that socket: its twin delivered them and it did not.
- A silence with no rise means the socket was only delayed: its frames came
  late, the dedupe saw both copies of every trade, and nothing was lost.

### Stuck trade sockets

The silence warning above waits for the next trade frame to end a gap, so a
trade socket that stays connected but never delivers another trade frame
raises nothing. The stuck-socket watchdog (`run_stuck_socket_watchdog`,
`src/stuck_sockets.py`) covers that. Every 5 s it asks
`socket_stats.find_stuck` which shards are stuck. A shard is stuck when all
four hold:

- it has a twin;
- it and its twin are both connected (`state.connections` says so). A twin
  that is down is not carrying the trades while this socket reconnects;
- it has had no trade frame for 60 s, counted from its last trade frame or,
  if the connection has had none yet, from the connection's start;
- its twin received at least 100 trade frames in those 60 s.

| Constant                      | Value | Meaning                                                                   |
| ----------------------------- | ----- | ------------------------------------------------------------------------- |
| `STUCK_S`                     | 60 s  | The open gap that makes a shard a candidate.                              |
| `STUCK_TWIN_MIN_FRAMES`       | 100   | Trade frames the twin must have in the last `STUCK_S`.                    |
| `STUCK_CHECK_INTERVAL_S`      | 5 s   | The check period.                                                         |
| `FORCED_RECONNECT_COOLDOWN_S` | 300 s | At most one forced reconnect per shard in this time, across incidents and across both rules (stuck shard and silent feed), and at most one Sentry event per shard or group. |

The first two are in `src/socket_stats.py`, next to the test; the other two
are in `src/stuck_sockets.py`. The quietest minute at lunch on 2026-11-13
carried 3,938 trades for conn0's half of the tickers and 6,407 for conn1's, about
40 times the twin minimum, so a normal lunch lull does not reach it.

For each stuck shard the watchdog keeps one **incident**, from the check that
first finds the shard stuck until a trade frame arrives:

1. **The alert.** One Sentry warning, `uw-stream trade socket stuck`, tagged
   `component=stuck_sockets`. Its extras are `shard`, `twin`, `gap_s` (the
   shard's open gap), `twin_trade_frames` (the twin's frames in the last 60 s),
   `last_trade_utc` (the shard's last trade frame, or `null` if its connection
   has had none) and `forced_reconnects` (forced reconnects so far in this
   incident: `0`, unless the alert floor held this alert back, in which case it
   goes out after the first forced reconnect and reports 1 or more). It means
   the shard has been up and silent for a minute while its twin kept receiving:
   the backup for that half of the tickers is gone, and the dedupe is passing
   the twin's copy alone.
2. **The forced reconnect.** Straight after the alert the watchdog calls
   `Connector.force_reconnect`, which aborts the socket. The connector then
   reconnects and re-joins every channel, as for any drop (about 2 s), and the
   twin, which `find_stuck` checked is connected, carries every trade
   meanwhile, so a false alarm costs nothing. Each one logs `forcing reconnect
   of a stuck trade socket` at warning level. A shard gets at most one per
   300 s, whatever incident it is in and whichever rule asks (the silent-feed rule
   below shares the cooldown): at most 12 an hour per stuck shard. They
   count in `reconnects_last_hour` and towards the reconnect storm alert like
   any other drop. The storm alert fires at 45 an hour with 9 shards, while a
   futures feed is expected (see Reconnect storm, under Operational notes), and the
   forced reconnects alone can reach that: 12 an hour for one stuck shard, 24
   with one stuck shard in each pair, and up to 48 if all four trade shards
   (`conn0`, `conn1`, `conn7`, `conn8`) are each stuck for part of the hour, a
   pair's two sockets in turn. The 48 is over the 45, so in that case the storm
   alert is expected, and it is telling the truth.
3. **The escalation.** If the shard is found stuck again at a later check and
   the incident has forced a reconnect, the watchdog sends one more event for
   the incident, an error: `uw-stream trade socket still stuck after a forced
   reconnect`, with the same extras (`forced_reconnects` is then 1 or more). It
   arrives about 5 minutes after the first alert, not about 1: the alert floor,
   below, explains why. It means the reconnect did not help: the new connection
   also went 60 s with no trade frame while its twin received at least 100 (or
   the abort did not end the old connection). A fresh connection that has not
   been quiet for 60 s yet is not escalated. The service keeps forcing a
   reconnect every 300 s but sends no further event for the incident. A redeploy
   is the next move if nothing else explains it. An incident that has not yet
   forced a reconnect (the cooldown from an earlier incident is still running)
   does not escalate.
4. **The end.** When the shard's last trade frame is later than the incident's
   start, the incident ends and the watchdog logs `stuck trade socket
   recovered` with `shard`, `duration_s` (to the check that saw the trade frame,
   so up to 5 s late) and `forced_reconnects` (in this incident). A later stick
   opens a new incident, which sends a new alert unless the alert floor holds it
   back. The incident also ends when the trade window opens, if it is older than
   60 s (see The trade window, below), and not at the close.

**The alert floor.** A shard gets at most one Sentry event, the alert or the
escalation, per 300 s. That bounds Sentry at 12 an hour per shard. Without it,
a socket that delivers one trade frame between 60 s silences would open a new
incident, and send a new warning, about every 65 s: 55 an hour. An event the
floor holds back is logged instead, as `stuck trade socket alert held back`,
with the event it would have been (`event`), the shard's numbers and
`since_last_alert_s`, once per incident and event. A held-back event stays due,
the alert and the escalation alike: it goes out at the first check after the
floor lifts at which the shard is found stuck, if the incident is still open. So
a stick that begins within 300 s of an earlier alert still reaches Sentry, and
one that ended first sends nothing. The alert goes first and the escalation
waits behind it. In the usual run the escalation therefore follows the alert by
about 5 minutes, not about 1: the first 60 s after a forced reconnect are always
inside the floor. The floor does not limit the forced reconnects, which have
their own 300 s cooldown.

**Who gets the email.** Every Sentry event tagged `component=stuck_sockets` (the
stuck-shard alert and escalation, the silent-feed alert and escalation, the
non-trade socket alerts `socket_silent` and `socket_down`, the IV handlers'
`iv_move_missing`, the subscription watchdog's `iv_feed_silent`, the
`net_flow` mirror's `net_flow_mirror_mismatch` (see Architecture),
`net_flow_mirror_skipped` and `net_flow_mirror_bad_setting` (see the
`WS_REDUNDANT_NET_FLOW` row under Environment), the futures-silence watch's
`futures_silent` (see Futures roots silent, below), and the `check failed` errors
of the stuck-socket watchdog and of the IV feed check) emails the owner
through Sentry Alert 6345235, at most once per issue per 5 minutes. The
project's high-priority rule
(3176627) cannot do it alone: it emails nobody for a repeat on an issue that is
already open.

The `forced` field on the disconnect line (`WS connection unavailable`, `WS
transport error` and the clean-close line) is the reason the watchdog, or the
futures-silence watch, gave for a drop it asked for, and `null` for every other
drop. It has four values:
`stuck_trade_socket` (the stuck-shard rule above), `silent_trade_feed` (the
silent-feed rule below), `silent_shard` (the non-trade socket rule below) and
`futures_silent` (the futures-silence watch's whole-feed rule, below). Leave
the lines with any non-null `forced` out of any statistic on genuine drops, such as
the RST and FIN counts.

A pass is skipped when its own sleep overran by 1 s or more
(`LOOP_LAG_FLAG_S`). After a loop stall the first socket to resume drains its
backlog before its twin's task runs, so the twin can look stuck for one pass.
The minute line's `loop_lag_max_s` shows the stall.

On shutdown `main._shutdown` cancels the watchdog and the futures-silence watch
(below), and waits for both to stop, before it cancels the connectors. A
cancelled connector leaves its shard marked connected with its last trade frame
frozen, so a watchdog still running would find a quiet socket stuck while the
service is closing it.

Each stuck shard's handling, each trade group's check (below), each non-trade
socket's check and each pass is guarded on its own: a failure logs
`stuck-socket check failed` at error level, one Sentry event a minute per shard or
group, and the ones after it and the loop carry on. A forced reconnect only acts
while the connector's receive loop is running, so a drop the server started is
never labelled `forced`. A call that
does nothing for that reason is not counted as a forced reconnect: no log line,
no count and no cooldown, and the next pass that finds the shard stuck tries
again. Read the lines with:

```bash
railway logs -s uw-stream --filter '"trade socket"' --json
railway logs -s uw-stream --filter '"option trades"' --json
railway logs -s uw-stream --filter '"silent trade feed"' --json
railway logs -s uw-stream --filter '"check failed"' --json
```

Railway reads a quoted phrase as a substring and a bare word as a keyword, so the
double quotes must reach it: the single quotes are the shell's. Run the commands
from Git Bash or PowerShell 7.3+. Windows PowerShell 5.1 strips the inner quotes it
passes to a native exe, and each filter then reaches Railway as separate keywords.
Each filter is a substring of the lines it is for. Every Sentry event is also
written to the log as `<event> (context=...)`, at the level the event is filed at
(an error event is an ERROR line), so the event lines are among the matches.

- `"trade socket"` catches every Task 6 line: `uw-stream trade socket stuck`,
  `uw-stream trade socket still stuck after a forced reconnect`, `forcing
  reconnect of a stuck trade socket`, `stuck trade socket recovered`, `stuck
  trade socket alert held back` and `stuck trade socket incident ended by the
  trade window`. It also catches the older twin-silence warning, `trade socket
  went quiet while its twin kept receiving`.
- `"option trades"` catches every Task 7 and Task 8 event and state line: `option
  trades silent on every copy` (and its `uw-stream` Sentry event), `uw-stream
  option trades still silent after a forced reconnect`, `option trades silent
  alert held back`, `option trades resumed` and `option trades silent incident
  ended by the trade window`.
- `"silent trade feed"` catches the one line the others miss, Task 8's `forcing
  reconnect of a silent trade feed`, one per shard per forced reconnect.
- `"check failed"` catches the guard lines neither of the others does:
  `stuck-socket check failed` and `trade-window check failed`, the subscription
  watchdog's `IV feed check failed`, and the older `twin-silence check failed`.

#### Every copy of a trade feed silent

The comparison above cannot see both copies of a feed stop at once (each one's
twin then shows no trade frames), nor a deployment with no twins
(`WS_REDUNDANT_OPTION_TRADES=false`). `/healthz` cannot either: it uses the
global last-message time, which the GEX and net-flow sockets keep fresh. So the
same pass also watches each **trade group**: a primary trade shard with its twin
(`conn0` with `conn7`, `conn1` with `conn8`), or, with no twins, each trade
shard alone. A trade shard is a connector with any `option_trades:` channel.

For each group the watchdog keeps the time of the latest trade frame seen on any
of its sockets, starting at the group's first pass. It keeps it itself, not on
the sockets, because a reconnect clears a socket's last trade frame. It reads the
sockets once per check, so the time is exact to within one check (5 s): a trade
that arrives and is then cleared by a reconnect of every socket of the group
before the next check is missed, and the alert can come up to 5 s early. A group is
**silent** when the trade window is open and that time is `GROUP_SILENT_S` (60 s)
or more ago. The lunch lull on 2026-11-13 never came near it: its quietest
minute carried 3,938 trades for conn0's half of the tickers. At the first silent
pass the watchdog opens an incident:

- One warning log line, `option trades silent on every copy`, and one Sentry
  error with the same text, `uw-stream option trades silent on every copy`,
  tagged `component=stuck_sockets`. Its extras are `shards` (the group's
  sockets), `connected` (each one's connected flag, so `false` means a socket
  that is down and reconnecting, `true` on both means UW is sending nothing or
  both lost their joins), `since_last_trade_s` (counted from the watchdog's
  first pass if no trade has arrived since it started), `twins_enabled` and
  `forced_reconnects` (forced reconnects so far in this incident: `0` on an event
  that goes out in the opening pass, since the event goes first). Not every
  silence is a fault: a market-wide circuit-breaker halt stops the trades on every
  copy for real, so check for one before looking at the sockets.
- **The forced reconnect.** At every check while the incident is open, the
  opening pass included, the watchdog calls `Connector.force_reconnect` on each of
  the group's shards that is connected (`connected` is `true`), unless that shard
  was forced within 300 s. That cooldown is per shard and shared with the
  stuck-shard rule above: a shard gets at most one forced reconnect per 300 s
  whichever rule asks. Both copies are forced in the same pass: the feed is silent
  on both, so nothing is lost during the reconnect (about 2 s). The connector
  reconnects and re-joins every channel, as for any drop, and the disconnect line
  carries `forced: "silent_trade_feed"`. Each one logs `forcing reconnect of a
  silent trade feed` at warning level, with `group`, `shard`,
  `since_last_trade_s` and `forced_reconnect_number` (in this incident). A shard
  that is not connected is skipped: its connector is already reconnecting it. A
  call that does nothing (the connector's receive loop is not running) leaves no
  line, no count and no cooldown, and the next pass tries again. A call that raises
  starts the cooldown but is not counted or logged as a forced reconnect: the
  group's guard logs `stuck-socket check failed` (Sentry event, tagged
  `component=stuck_sockets`), and the group's other shard is tried on the next pass.
  With `WS_REDUNDANT_OPTION_TRADES=false` each trade shard is its own group, so a
  silent socket is reconnected too, which the stuck-shard rule never does. The
  incident counts its forced reconnects in `forced_reconnects`.
- **The cadence** is the stuck-shard rule's: once per shard per 300 s while the
  feed stays silent, with no cap, so recovery comes within 5 min of the cause
  clearing. One silent group makes 2 shards x 12 = 24 forced reconnects an hour.
  Both groups silent (a UW-wide trade outage) make 48, over the reconnect storm
  alert's 45 an hour (9 shards), so the storm alert also fires after about 56
  minutes of a full outage. There is no env var and no kill switch: `WS_REDUNDANT_OPTION_TRADES=false`
  does not turn this off, and a redeploy of the previous commit does.
- **The escalation.** If the incident is still open at a check 60 s
  (`GROUP_SILENT_S`) or more after its first forced reconnect, the watchdog sends
  one more event for it, an error: `uw-stream option trades still silent after a
  forced reconnect`, tagged `component=stuck_sockets`, with the same extras as the
  first event (`forced_reconnects` is then 1 or more). It means the fresh sessions joined and still delivered no trade
  for 60 s, so the cause is not on our sockets: a UW-side fault, a market-wide
  halt, or a holiday missing from both calendars. A redeploy would do what the
  forced reconnect already did, so it is not the next step: check for a halt and a
  holiday, then UW's side. With no forced reconnect yet (no shard was connected,
  or each call did nothing) it waits. The first event goes first and the
  escalation waits behind it.
- The incident ends when any socket of the group receives a trade frame, or when
  the trade window changes. Forcing stops with it, so nothing is forced outside the
  window. The watchdog logs `option trades resumed` with `group`, `shards`,
  `duration_s` (to the check that saw the trade, so up to 5 s late) and
  `forced_reconnects`.
- The alert floor applies, with its own clock per group: at most one Sentry event
  per group per 300 s, the first event and the escalation alike. A feed that leaks
  one trade frame between 60 s silences would otherwise send one about every 65 s.
  A held-back event is logged once as `option trades silent alert held back`, with
  the event it would have been (`event`), the group's numbers and
  `since_last_alert_s`, and the incident is open all the same. It stays due: it
  goes out at the first check after the floor lifts, if the feed is still silent.
  A silence that ended first sends nothing. With a first force at the opening, the
  escalation is due 60 s later and goes out when the floor lifts, about 5 min after
  the first event, in the same pass as the second forced reconnects.

**The trade window** is `market_calendar.in_trade_window` (`src/market_calendar.py`,
pure): a trading day (Monday to Friday, not a NYSE closure) from 09:31 ET up to,
not including, one minute before the close, which is 16:00 ET or 13:00 ET on an
early-close day. The minute after the open lets trading start. The minute before
the close stays clear of the equity options' 16:00 close, after which conn0's
half has no trades. Outside it nothing alerts and nothing is forced, and the
groups' times keep being tracked, so a feed silent since the evening before
alerts, and its sockets are reconnected, on the first pass after the open.

When the window changes, open incidents end with one log line each. Both kinds
of line carry `shard` (stuck socket) or `group` (silent feed), `window` set to
`opened` or `closed`, `duration_s` (the incident's age at the pass that ended it)
and `forced_reconnects` (the forced reconnects the incident made):

- A silent-feed incident ends on either change: `option trades silent incident
  ended by the trade window`.
- A stuck-socket incident ends only when the window opens, and only if it is
  older than 60 s: `stuck trade socket incident ended by the trade window`. It
  otherwise ends only when a trade frame arrives, so one for a socket that stays
  stuck through the close would carry overnight, and the next session would start
  with no new alert. The open ends it, and the stick alerts afresh. One that began
  in the minute before 09:31 is part of this session and is left alone, so it
  keeps its escalation.
- A stuck-socket incident is left alone at the close because the twin keeps
  streaming for 15 minutes after it (the index options trade to 16:15 ET). Ending
  it there would find the shard stuck again in the same pass and send a second
  pair of events, "stuck" and, 5 minutes later, "still stuck".

The stuck-socket checks themselves do not depend on the window, so a wrong
calendar cannot switch them off. If reading the window fails, the pass logs
`trade-window check failed` at error level (one Sentry event a minute), skips the
silent-feed check and runs the stuck-socket checks as usual; the change is
retried on the next pass.

**The calendar** is a copy. The daemon cannot import TypeScript, so
`src/market_calendar.py` holds `MARKET_CLOSED_DATES` and `EARLY_CLOSE_DATES` as
copied from `src/data/marketHours.ts`, and `tests/test_market_calendar.py` reads
that file and fails when the two differ. It fails, it does not skip, when the file
is missing. The uw-stream CI job checks out the whole repository, so the test can
read it there. Edit both files together when a year's holidays are added. A
comment in `marketHours.ts` says so.

**Non-trade sockets: silent or down.** The rules above watch trade sockets. The
shard rule (`_check_shards`, last in each pass) watches every other socket that is
not Periscope-only: a connector with no `option_trades:` channel, and with some
channel that does not start with `periscope:`. Today that is the gex and net_flow
sockets, `conn2` to `conn5`. The scope is read from each connector's channels, so a
new `WS_CHANNELS` order moves it with them. A socket that holds Periscope next to
another family is watched. A Periscope-only socket (`conn6`) is not: its handler
heals it (see Not covered).

| Alarm             | Fires when                                                                                                     | What goes out                                                                   | Once per                         |
| ----------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------- |
| `socket_silent`   | the socket is connected and no data frame has arrived for `SHARD_SILENT_S` (360 s)                             | one forced reconnect, then a Sentry warning `uw-stream socket silent: <shards>` | outage                           |
| `socket_down`     | the socket has not been connected for `SHARD_DOWN_S` (120 s)                                                   | a Sentry warning `uw-stream socket down: <shards>`, no reconnect                | outage                           |
| `iv_move_missing` | 100 rows in a row of one IV channel have no usable `implied_move` or `implied_move_perc` (`MOVE_MISSING_ROWS`) | a Sentry error `uw-stream <channel>: no implied move on 100 rows in a row`      | channel, per process             |
| `iv_feed_silent`  | an IV channel has made no row for `IV_SILENT_S` (900 s), counted and judged inside the session                 | a Sentry error `uw-stream IV feed silent: <channel>`                            | channel, per ET date and process |

- **A data frame** is one the router passes on: a payload that is not a join ack and
  has no `error` key. It stamps `ChannelMetrics.last_data_at`, a monotonic time per
  channel. A connect brings up to 45 join acks, and an `{"error": ...}` payload
  from UW would not mean the channel is alive, so neither counts.
- **IV frames don't count as data** for `socket_silent` on a socket shared with
  another family. The frames of the IV channels (`SNAPSHOT_FAMILIES`) would keep
  the socket's clock fresh after net_flow on it stopped. They don't re-arm the
  alarm there either. A socket that holds only IV channels is judged by their
  stamps, under the same 360 s: a quiet spell that long gets it one forced
  reconnect and one `socket_silent` warning, then nothing until a frame arrives.
  No socket is IV-only with the production list; it takes an IV group that fits no
  family socket (Architecture, above).
- **Shared channels don't count as data** for `socket_silent` on a socket that also
  holds a channel no other socket has. A channel's stamp is kept by name, not by
  socket, so a `net_flow` mirror would keep `conn5`'s clock fresh after `conn5`
  itself went quiet. They don't re-arm the alarm there either. The IV rule above
  applies first, so a socket whose only channels of its own are IV ones is judged by
  its shared channels. The `option_trades:` mirrors sit on trade sockets, which the
  shard rule does not judge. With `WS_REDUNDANT_NET_FLOW` at `shadow` or `live`,
  `net_flow:QQQ`, `SPX`, `SPXW` and `SPY` are on two sockets too (where a trade
  mirror has room), so `conn5`, their own socket in production, is judged on its
  other channels only.
- **The clock for silence** is the newest data frame that counts on any of the
  socket's channels, but never earlier than the start of the process or the start
  of the socket's current connection. So a reconnect restarts it. A socket that was dead
  before the window opened is judged at the first check of the window.
  360 s is one N for every watched socket, from the rows watches' rule
  (`max(300 s, 3 x the worst gap)`, rounded up to a minute): over the 8 sessions
  from 12-15 to 12-24 no socket had a minute without frames, so the worst gap was
  under 120 s.
- **The clock for down** starts at the first check that sees the socket not
  connected, and is cleared when it is connected. A socket that has never connected
  counts from its first check in the window. `run` is already reconnecting a down
  socket (its backoff caps at 60 s), so this alarm forces nothing. It covers the
  stale `subscribed` flags the subscription watchdog cannot see past.
- **The window** is from the session's open + 15 minutes to its close
  (`market_calendar.session_bounds`: 09:45 to 16:00 ET, or to 13:00 on an early
  close). It is not the trade window. Outside it the rule does nothing and keeps no
  state, so the first check inside judges the clocks as they stand: a socket dead
  since the evening before is reported at 09:45 ET, and one down at that time
  120 s later.
- **Once per outage.** Each alarm is armed or fired, per socket. A silent socket
  re-arms when a data frame arrives later than the check that judged it
  (`data resumed on a silent socket` logs, with `silent_s`: the seconds from the
  check that judged the socket silent to the check that saw the data, not from
  its last data frame, so 45 for a socket judged silent at 360 s whose data came
  back after 400 s). It re-arms the same way if the data frame lands on a socket
  that has meanwhile dropped, and a silent event the alert floor was still holding
  back is then never sent. A reconnect alone never re-arms it: the
  forced one moves the connection start, and a socket that UW has stopped
  publishing on would otherwise be emailed and reconnected every 6 minutes all
  session. A down socket re-arms when it is connected again. A new ET date arms
  both alarms for every socket.
- **The one reconnect.** `Connector.force_reconnect` with reason `silent_shard`,
  through the same per-shard 300 s cooldown as the other two rules. It is forced
  while the socket is connected, whether or not the email has gone out. A cooldown
  still running, or a call that did nothing (the receive loop was not running),
  leaves it for a later check, so the event can say `reconnect_forced: false`.
  No further reconnect is forced for the outage.
- **The event.** Sockets that fall due at one check share one event, named by their
  sorted names in the message, so Sentry files each set as its own issue. Its
  context has `shards`: for each, `channels` (how many), `families` (the sorted
  channel prefixes), and for a silent one `since_data_s` and `reconnect_forced`,
  for a down one `down_s`. Tags are `component=stuck_sockets` and
  `alert=socket_silent` or `alert=socket_down`.
- **The alert floor** is the one above: at most one event per socket per 300 s,
  shared by both alarms. A socket under its floor is left out of the event, logs
  `socket alert held back` (with `alert`) once per outage and alarm, and stays due.
  It goes out at the first check after the floor lifts if the alarm still holds,
  and nothing is sent if the socket recovered first. For example, `conn2` goes
  silent and its event and reconnect go out at 10:00:00. The reconnect fails and
  the socket stays down from 10:00:02, so `socket_down` is due at 10:02:02 but held,
  and goes out at the first check after 10:05:00 if the socket is still down. A
  silent event stays due until data frames resume, connected or not (a down socket
  delivers none). So a silent event the floor held back, on a socket that then
  dropped, goes out first when the floor lifts, and `socket_down` waits for the
  floor in turn.

`iv_move_missing` and `iv_feed_silent`, in the table above, are not part of the
shard rule. The IV handlers (`src/handlers/iv_feed.py`) send `iv_move_missing`,
once per channel for each process, so that a renamed field does not leave the
column NULL with nothing said. The subscription watchdog sends `iv_feed_silent`
(the rules are in `src/iv_watch.py`):

- **The clock** is rows, not frames (`ChannelMetrics.last_row_at`): frames whose
  field UW renamed keep arriving, make no row, and do not hold the alarm off.
  Silence counts from the latest of the session's open, the process start and the
  channel's last row.
- **When.** Only from the open to the close of a trading day
  (`market_calendar.session_bounds`: 09:30 to 16:00 ET, or to 13:00 on an early
  close), for the configured IV channels, once per channel per ET date. The
  watchdog looks every 120 s, so with a process up since before the open, a
  channel with no row since then is reported between 09:45 and 09:47 ET.
- **After a restart.** The record of what has been reported is in memory, one
  per process. So a restart in the session (a redeploy is one) can report a
  channel that is still quiet a second time, 15 to 17 minutes after the new
  process starts.
- **The gate.** It runs after the watchdog's 5-minute startup grace and only while
  some socket is connected: with every socket down, `socket_down` reports it.
- **The event** carries `channel` and `silent_s` (seconds since the latest of
  those three times).
- **A failing check** logs `IV feed check failed` and sends a Sentry error tagged
  `component=stuck_sockets`, at most once an hour for as long as it fails (it
  has a rate limiter of its own). The subscription check carries on.

#### Futures roots silent

None of the rules above sees the futures feed. The futures socket (`conn1` in
production) also holds `option_trades` channels, so the trade rules judge it by
its option frames, which are quiet outside the cash session, and the shard rule
leaves every trade socket out. Rows can't be the signal either: from 18:00 to
05:00 CT the bars are held and written once an hour (Night mode (futures)). So
the futures handler stamps each root's last frame (see The frame stamp, under
Futures bars), and the futures-silence watch (`run_futures_silence_watch`,
`src/futures_silence.py`) compares each root's silence with its limit every
30 s. It reads no database, so Neon stays asleep overnight. `main._run` starts it
only when `futures_trades` is joined, with the connector whose channels hold
`futures_trades`: its name is the socket in the email, and it is the socket the
whole-feed rule reconnects. Design:
`docs/superpowers/specs/2026-12-31-futures-silence-alert-design.md`.

| Constant                               | Value                                                             | Meaning                                                                              |
| -------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `FUTURES_SILENCE_LIMIT_S`              | ES 300 s, NQ 300 s, GC 600 s, CL 900 s, RTY 1,200 s, ZN 1,800 s   | A root is silent when its silence is at its limit or past it.                        |
| `FUTURES_SILENCE_CHECK_S`              | 30 s                                                              | The check period, and the whole-feed rule's margin.                                  |
| `FUTURES_SILENCE_HALF_DAY_STOP_CT`     | 12:00 CT                                                          | On a half day the watch ends here, on the trade date itself.                         |
| `FUTURES_SILENCE_EMAIL_COOLDOWN_S`     | 1,800 s                                                           | At most one email per key (the whole-feed rule, or one root) in this time.           |
| `FUTURES_SILENCE_RECONNECT_COOLDOWN_S` | 1,800 s                                                           | At most one forced reconnect in this time.                                           |

Each limit is at least 1.5 x (the root's longest run of empty minutes + 2
minutes), rounded up to 5 minutes, from the front-month bars of 75 sessions
(07-29 to 11-11-2026). ES and NQ share one limit: the whole-feed rule's margin
compares each with its own, so with two limits the lower one would cross first
and send a lone email. A test holds the limits' keys equal to the handler's six
roots, and ES's limit equal to NQ's. They are code constants, not env vars.

- **When it watches.** While `market_calendar.feed_window_start` gives an open:
  17:00 CT on the evening before a trade date up to 16:00 CT on it, or 12:15 CT on
  a date in `EARLY_CLOSE_DATES`. On such a half day the watch ends at 12:00 CT on
  the trade date; the evening before is watched as on any day. Nothing is watched
  in the daily break, at the weekend or on a NYSE closure.
- **The silence** of a root is the time since the latest of its last frame, the
  window's open, the watch's start and the root's floor (set when the whole-feed
  rule ends, below). So the 17:00 open and a redeploy each give every root its
  full limit. The stamps, the watch's start and the floors are monotonic seconds,
  and the open is a UTC time: each pass reads both clocks once and moves the open
  onto the monotonic clock by the seconds since it.
- **Rule 1, the whole feed.** ES and NQ print every minute, so both quiet means
  the whole feed is down, or CME halted equities. It starts at the first pass at
  which one of the two is silent and the other is within one check (30 s) of its
  limit, with one email, `uw-stream futures feed silent: ES and NQ (whole feed or
  exchange halt)`, whose `silent_s` gives all six roots. While it lasts, rule 2 is
  off for every root with no frame since it started: this email covers them. A
  root that trades on, such as CL in an equity-only halt, stays under rule 2. It
  ends at the first pass at which ES or NQ has had a frame since it started, and
  logs `futures silence feed rule ended` with `duration_s` and `fresh_roots`: each
  root with no frame since the start begins fresh, with its floor at that pass,
  its alarm armed and any email held for it dropped. A root that traded through
  keeps its own clock and alarm.
- **The reconnect.** At rule 1's start, if the socket is connected
  (`state.connections`) and no reconnect was tried in the last 30 minutes, the
  watch calls `Connector.force_reconnect("futures_silent")` once. Nothing else
  heals a futures channel that UW acknowledged and then stopped sending on. It
  costs about 2 s without `conn1`'s other channels that no other socket carries
  (`flow-alerts`, `off_lit_trades`, `futures_blocks`); its `option_trades`
  channels are mirrored on `conn8`. The email's `reconnect` field gives the
  outcome: `forced`, `not acted` (the receive loop was not running, so the
  connector is already reconnecting), `raised`, `cooldown` or `not connected`. A
  call that forced or raised starts the cooldown, one that did not act doesn't.
  A call that raises logs `futures silence reconnect failed` at error level and
  the email still goes. The reconnect is tried only at rule 1's start, even when
  the email is held, and a held email reports the outcome from the start. The
  cooldown is the watch's own, not the stuck-socket watchdog's 300 s one, so in
  cash hours each of them can reconnect `conn1` once within a few minutes.
- **Rule 2, one root.** Each root's alarm is armed or fired. An armed root that
  is silent fires. Roots that fire at one pass share one email, named by the
  sorted roots: `uw-stream futures feed silent: CL, GC`. A fired root is armed
  again by its first frame after it fired, and sends nothing more while it stays
  quiet. Rule 2 never reconnects: one root's silence is most likely on UW's side.
- **The cooldown.** Each key emails at most once per 30 minutes. A fire inside
  it is held, not dropped, and logs `futures silence email held by the cooldown`
  with `key` and `since_last_email_s`; the rule moves on as usual. A held rule 1
  start's line also carries `reconnect`, so every start's reconnect outcome is on
  record, on its email line or on this one, even when a reconnect that fixed the
  feed ends rule 1 and the email is dropped. A held key
  emails at the first pass after its cooldown lifts if its fire still stands, in
  one email with any roots firing then. One whose fire ended first is dropped and
  logs `futures silence held email dropped` with `key` and `reason`: `feed rule
  ended`, `root printed` or `started fresh`. So a feed that trickles a burst every
  few minutes emails about once every 30 minutes, and one that then dies for good
  still emails, at most 30 minutes after the last email.
- **The email** is a Sentry error tagged `component=stuck_sockets` and
  `alert=futures_silent`, so rule 6345235 emails it. Its context has `rule`
  (`feed` or `root`), `silent_s` and `limits_s` (all six roots for rule 1, the
  roots named for rule 2), `socket`, `connected` (at the time it is sent),
  `window_open`, `uptime_s` (since the watch started), `note` and, for rule 1,
  `reconnect`. Silence can be on the exchange's side: a CME outage or a
  circuit-breaker halt fires it too, and the `note` says so. A down socket still
  emails, with `connected` false. Each root set is its own Sentry issue, so rule
  3176627 may send a second email for a new one.
- **For example,** an equity-only halt at 08:00 CT: ES and NQ stop, CL keeps
  trading. Rule 1 emails at 08:05. CL stops at 08:20 while the halt goes on, and,
  having printed after rule 1 started, emails on its own at 08:35.
- **When the watch ends** (the window closes, or the half-day stop comes), it logs
  `futures silence watch: session summary`, with `window_open`, each root's
  longest silence in the session (`longest_silence_s`), its fires (`fires`) and
  whether rule 1 started (`feed_rule_started`). Every alarm, floor and held email
  is then reset. The email and reconnect cooldowns carry over.
- **Every root seen.** Once a session, when each root has had a frame since the
  open, it logs `futures silence watch: every root seen`, with `window_open`,
  `seen_after_open_s` (per root, the seconds from the open to its latest frame at
  the first pass that saw one, so within 30 s of its first frame) and
  `watcher_started_after_open_s`.
- **A pass that raises** logs `futures silence check failed` at error level, one
  Sentry event a minute, tagged `component=futures_silence`, and the loop goes
  on. That tag is not `stuck_sockets`, so a broken watch does not email every
  minute through rule 6345235; a new issue still emails once through rule
  3176627. No pass is skipped after loop lag: the limits are minutes, and a skip
  would blind the watch while the lag lasts.
- **On shutdown** `main._shutdown` stops the watch at step 0, with the stuck-socket
  watchdog. Once the producers stop, the stamps freeze, and the drain can run for
  up to 30 s, so a root near its limit would otherwise email during a shutdown.

Read the lines with:

```bash
railway logs -s uw-stream --filter '"futures silence"' --json
railway logs -s uw-stream --filter '"futures feed silent"' --json
```

The first catches the watch's own lines, its two error lines included; the
second the email lines (`uw-stream futures feed silent: ...`).

**Not covered:**

- A single channel going quiet while the other channels of its socket keep
  sending data: the socket's clock is its newest data frame. That includes one
  ticker's channel on a gex or net_flow socket. The IV channels are the
  exception: `iv_feed_silent` watches each one's rows, from the open to the close.
- The Periscope socket (`conn6`), which this watchdog does not watch. Its handler
  does: a stale-feed alert, and a forced reconnect when no snapshot has closed for
  5 minutes. Two further watches cover rows, not sockets: the rollups net-flow
  pass alarms when the `net_flow` ticks of SPY, QQQ, SPX or SPXW go stale during
  the session (`net_flow_stale`, see Rollups), and the rows watches alarm when
  `ws_gex_strike_expiry` or `dark_pool_prints` stops getting rows (`rows_stopped`,
  see Rollups). The rows watches catch only a silence that stops every channel of
  a table. `off_lit_trades` is one channel on `conn1`, so `conn1` going quiet is
  caught, without saying which socket.
- A non-trade socket that goes quiet or drops outside the shard rule's window
  (09:45 ET to the close).
- A feed that stops outside the trade window.
- For the futures-silence watch: a UW wire-format change under which every frame
  of a root is rejected later (a new `sym` shape, say), since the stamp is taken
  before the queue and stays fresh while the bars stop (those rejections log at
  warning only); a missing front month while other months or spreads of the root
  still trade, since every frame counts; a receive-queue backlog, which delays the
  stamps by its length (the pipeline stats report that queue); CME's short
  sessions on NYSE holidays, which are not watched; and the last 15 minutes of a
  half day, after 12:00 CT, when CL and GC still trade.
- A holiday that is in neither calendar. The window reads it as a trading day,
  so the alert fires once per trade group (two events with twins), with
  `connected` true on both sockets, and then the escalation, and the trade
  sockets are reconnected every 5 minutes all day: 48 forced reconnects an hour, as
  in a full outage. With no frames on the non-trade sockets, the shard rule
  also judges each of `conn2` to `conn5` silent at its first check inside its
  window (09:45 ET, or 360 s after its last connect if that came after 09:39
  ET): one `socket_silent` event for the sockets due at a check, once per
  outage, and one forced reconnect for each. `iv_feed_silent` goes out for each
  configured IV channel at about 09:45 ET, or 15 minutes after a later process
  start. The rows watches send
  `rows_stopped` for `dark_pool_prints` and `ws_gex_strike_expiry`, once each, at
  09:45 ET, or at the first pass over 300 s after the process start if that is
  later (a redeploy at 11:00 fires at about 11:05). The calendar runs through
  2028. The TypeScript
  file's own test fails once its last listed holiday is under 60 days out, and
  the parity test then carries the update across.

### Splitting the RST half

About half the drops are TCP resets (535 of 1,072 between 10-29 and 11-13), and a
reset can come from Railway's network or from Cloudflare's edge, which fronts
`api.unusualwhales.com`. Every session now records which data centre it landed on
and which address it left from, so the two can be told apart. These are log
fields only. None of it is a Sentry event, and the connector keeps `egress_ip` out
of the context it sends with an unexpected disconnect. One path is open:
Sentry's logging integration attaches INFO and WARNING log lines, with their
fields, to the next event as breadcrumbs, so an event can carry a line that has
`egress_ip` in it.

**Region.** On 2026-12-13 uw-stream moved from Railway us-west2 to
us-east4-eqdc4a. Its sockets now land at Cloudflare colo IAD, so reset counts
from that date are a new baseline. The counts above are from before the move.

**What a session records.**

- `cf_ray` and `cf_colo`, from the `CF-RAY` header of the handshake response
  (`<16 hex>-<COLO>`, for example `a5a99a668950d873-MCI`). `cf_ray` is the whole
  header, the ID Cloudflare and UW look a connection up by. `cf_colo` is the part
  after the last dash, the data centre's airport code, kept only when it is three
  capital letters. Both are on the `WS connected, awaiting messages` line and on
  every disconnect line: `WS connection unavailable`, `WS transport error` and
  `WS closed cleanly, reconnecting after grace`. A missing, repeated or empty
  header gives `null` for both, an odd suffix gives the ray and a `null` colo, and
  neither stops the session.
- One `egress trace` line per session, from one GET of
  `https://api.unusualwhales.com/cdn-cgi/trace` (Cloudflare answers it, on the
  websocket's own host). Its fields are `shard`, `egress_ip` (the address
  Cloudflare saw), `trace_colo` and `trace_loc` (the data centre and country that
  answered), and `cf_colo`, the socket's own. The trace is a separate TCP
  connection, so `trace_colo` can differ from `cf_colo`: the socket's is the one
  that matters for its drops.
- `egress_ip` on the disconnect line too, when the lookup had finished before the
  drop. `null` when it was still running or had failed.

**How the lookup runs.** It starts as a background task once the connect's joins
are sent, so the receive loop never waits on it. One short-lived HTTP session
each, a 5 s limit for the whole request (`_TIMEOUT_S` in `src/egress.py`), no
retry: the next session looks again. It is cancelled when the session ends and at
shutdown. A timeout, a refused or reset connection, a non-200, a body over the
4 KiB cap (`_MAX_BODY_BYTES`) and a body with no valid `ip=` (missing, not an
address, or an IPv6 address with a scope id) store nothing and log one
`egress trace lookup failed` warning, at most one a minute per shard, with `shard`,
`exc_type` and, for the last three, `err`: `HTTP <status>`, `body too large` or
`no valid ip line`. The first two, and any other exception, are named by `exc_type`
alone (`err` is `null`).

**Reading it.**

1. Take the disconnects with `cause_type` `ConnectionResetError` and `forced`
   `null`, keep only the lines with a non-null `session_s`, and group them by
   `cf_colo`. A null `cf_colo` with a null `session_s` is a drop before the
   handshake finished (a reset during it, or a rejected 503): it has no colo to
   compare, and it can match `ConnectionResetError` too, so it would blur the
   reading. Resets that cluster on one colo point at that edge location. Resets
   spread across every colo the sockets use point at the path before Cloudflare,
   which is Railway's network. Compare each colo's share of resets with its share
   of socket time (sum `session_s` by `cf_colo`). With a single colo, step 1 cannot
   separate the two. Step 2 covers only resets before 2026-12-13. Since the move,
   every socket lands at IAD, so for a later reset only step 3 is left.
2. For each reset, look for a `ws-canary` drop within 2 s either side, by each
   line's own timestamp (uw-stream's `time`, the canary's `ts`), not Railway's log
   timestamp, and compare the two `cf_colo` values. The canary logs the same two
   fields on its `connect` events and `drop` records. If both dropped in the same
   moment on different colos, what they share is Railway's side. If only the
   sockets on one colo dropped, it is that colo. The canary ran from 2026-10-29
   until 2026-12-13, so step 2 works only for resets in that window.
3. Look at `egress_ip` across the `egress trace` lines. A change in it, between
   sessions of one shard or between shards, near a burst of resets, points at
   Railway's network too.

## Operational notes

- **Resubscribe on reconnect.** UW's server forgets joins on disconnect.
  The connector re-sends every join frame after each reconnect.
- **Connect logs.** A connect logs one line per shard, not two per channel.
  Railway drops a replica's log lines past 500 a second, and the
  `sent join frame` and `channel ack received` lines of about 250 channels
  landed inside one second (drops reported 2026-11-11, 11-13 and 11-14). Both
  are debug lines now, which production does not emit (the logger is at
  INFO). Each connector logs `shard joined` (info) with `shard`, `channels`,
  `acked` and `elapsed_s` once all its channels are acked. If some are still
  unacked 30 s after the joins began (the wait before the re-join pass), it
  logs `shard join incomplete` (warning) with the same fields and `unacked`,
  the name of each such channel. That covers a join UW never answers, a lost
  one and one UW refuses with an error frame. The watchdog still alerts on a
  channel that stays unsubscribed. `acked` reads the same per-channel-name
  flag as the re-join pass, so the mirror sockets' limit above applies to it
  too, in both directions. A twin that resets the shared flag after this
  socket's ack can make this shard name a channel in `unacked` that its own
  socket acked. That is harmless: the re-join pass sends it again on this
  socket. In `shadow`, `conn8` leaves the four mirrored `net_flow` channels
  out of its line: its `channels` is 41, not 45, and neither `acked` nor
  `unacked` covers them. Two gaps in what the line reports:
  - Recovery is not logged. After a `shard join incomplete`, the ack of a
    re-sent join is a debug line. To see that the channels came back, read
    `subscribed` on `/metrics`, or note that the next minute's
    `re-sending joins for stuck channels` warning does not come.
  - A session that drops before its last join is acked, and before the 30 s
    run out, logs no join line, neither one. That includes a drop the
    stuck-socket watchdog forces. The only record of how far it got is the
    disconnect line, with `session_s` and `frames`.
- **String-encoded numerics.** Every UW WS field that _could_ be a number
  arrives as a JSON string. Handlers cast at the boundary.
- **`flow-alerts` uses a hyphen** even though the docs URL is
  `flow_alerts`. Subscribe with the hyphen; `config.py` maps
  `flow_alerts` to it.
- **Backpressure.** Bounded `asyncio.Queue` per handler, plus the shared
  receive queue in front of the router. Drop policy is configurable. When
  a handler's batch fills while more is queued (a backlog, usually after a
  slow flush), it takes up to 5,000 queued rows into that one flush
  (`BACKLOG_BATCH_MAX`) instead of writing 500 per round trip. The shared
  `option_trades` handler has a 200,000-row queue and writes two batches at
  once (see Queue size and writers); every other handler keeps 50,000 rows
  and one writer. Every
  60 s the `drop_reporter` task (`src/drop_reporter.py`) sends one Sentry
  warning tagged `component=backpressure` for each queue that dropped
  payloads or lost flush rows since its last report. It gives the new
  amounts (`dropped`, `lost_rows`) and the running totals (`drop_total`,
  `lost_rows_total`). A quiet interval sends nothing. On shutdown the task
  sends one last report for the drops since its previous tick. The
  cumulative counters stay on `/metrics`.
- **Rejected timestamps.** The same `drop_reporter` pass watches `bad_stamps`
  (see `/metrics`, above), because a rejected row otherwise leaves only a
  rate-limited warning log line, so a UW change of stamp unit or name would
  stop a table filling with nothing to show for it. When one handler's count
  reaches `BAD_STAMP_ALARM_MIN` (10) in an Eastern (`America/New_York`) day,
  the pass sends one Sentry warning, `uw-stream <handler> rejected
  timestamps`, tagged `component=stamp_guard` and `handler=<name>`, with the
  context `day`, `rejected_that_day`, `rejected_since_last_pass` and
  `rejected_total`. It sends at most one per handler per ET day, so the code
  holds the email to once a day, and the handler's name is in the message text
  so each handler is its own Sentry issue. Because of the unit above, 10 is 10
  odd rows on most handlers, but 1-5 odd prints on `futures_trades` and one odd
  snapshot on `periscope`. The count for a day starts at the first pass of that
  day, from the total at that moment. The boot day starts at 0 (the counters
  start at 0 with the process), so rejections before the first pass count. A pass
  checks the day it was counting before it starts a new one, so a burst just
  before ET midnight is reported under the day it happened in, with `day` saying
  which. The final pass on shutdown checks too. A restart starts the counters
  at 0 and forgets the day's alarm, so it can send one more for a day that
  already had its email. Three Sentry workflows email the owner and are what
  turn events into mail. The first two are "every event" with action interval
  0:
  - **6507898**, "uw-stream: rejected timestamps (every event)", matches
    `component=stamp_guard`: these alarms.
  - **6507899**, "uw-stream: rollup alarms (every event)", matches
    `component=rollups`: the alarms `rollups.fire_once` sends, and the
    `rows_stopped` and `column_empty` events the rows watches send themselves. It groups by
    template, so two sources of one alarm share an issue, and a non-zero
    action interval would swallow the second source's email.
  - **6536416**, "uw-stream: unusable values from UW (every event)", matches
    any uw-stream event whose `kind` tag starts with `unusable_`: the events
    of the "Unusable values" bullet below. It emails at most once every 30
    minutes per issue.
- **Unusable values.** A value UW sent that no column can hold (not a
  number, a NaN, an infinity, or past the column's range) is rejected or
  written as NULL in `_transform`, and each kind reaches Sentry at most once a
  minute per scope (`rate_limited_log.error`, tagged `component=<scope>` and
  `kind=<kind>`; the Interval B/A handlers share the `option_trades`
  scope). `gex_strike_expiry` is the exception to the range check: it tests
  only for a NaN, an infinity and text that is not a number. A strike past
  `NUMERIC(12, 4)`, or a price or Greek whose exponent asyncpg's encoder cannot
  send, passes `_transform` and fails at the flush, where the split isolates
  the row and reports it. Sentry workflow 6536416 (above) emails the owner on
  every event whose `kind` tag starts with `unusable_`, so a new unusable kind
  must keep that prefix. The kinds: `unusable_price_or_size` (`option_trades` and
  `off_lit_trades`: a price, a size, or for `off_lit_trades` a premium wider
  than its column; the frame is rejected), `unusable_numeric_field`
  (`net_flow`: a premium or a volume; `gex_strike_expiry`: the strike; the IV
  handlers: `volatility`, with the `field` and the `raw` value, cut to 200
  characters; the frame is rejected) and `unusable_value_nulled` (`option_trades`,
  `flow-alerts`, `off_lit_trades` and `gex_strike_expiry`, for its price and
  24 Greek columns; the IV handlers, for `implied_move`, `implied_move_perc`
  and `is_exact`; `net_flow` has no optional columns: an optional column
  written as NULL, with the `column` and the `raw` value, cut to 200
  characters, in the context). A NaN is unusable everywhere, quiet or
  signalling, though Postgres would store it (owner decision 2026-12-18, the
  spec's open question 6): in a nullable column it is NULL, in a NOT NULL one
  the frame or alert row is rejected, each with the same event as any other
  unusable value. So is an infinity in `gex_strike_expiry`'s price and Greek
  columns, which are unconstrained NUMERIC and would store it (owner decision
  2026-12-18; the other tables' columns have a precision and never did). A
  field that is missing or empty, or a price or size that is not
  positive, is not one of these: it stays a rate-limited warning
  (`non_positive_price_or_size`, `invalid_price_or_size`,
  `missing_numeric_field`, `missing_strike`) that reaches no Sentry event.
- **Disconnects.** Each dropped socket logs one line with the shard, the
  exception, both close frames, the underlying cause (with errno), the
  session length, frames received, time since the last frame, both
  socket addresses, `cf_ray` and `cf_colo` (the Cloudflare data centre the
  socket landed on), `egress_ip` (uw-stream's address as Cloudflare saw it, `null`
  until the session's lookup finishes; see Splitting the RST half, above), and
  `forced` (the reason when the stuck-socket watchdog
  dropped the socket on purpose, `stuck_trade_socket` or `silent_trade_feed`,
  `null` otherwise). The token is scrubbed from
  it. A temporary `ws-canary` Railway service measured which network hop resets
  these connections, from 2026-10-29. It was removed on 2026-12-13 without a
  verdict.
- **Reconnect storm.** A Sentry error, `uw-stream reconnect storm`, fires when
  reconnects in the last hour, across all shards, reach 5 per shard (45 with 9
  shards, 35 with the mirror sockets off), while a futures feed is expected. Only
  reconnects since that feed window opened count. It fires once per incident: at
  most one an hour for the whole process (the connector reads
  `RECONNECT_HORIZON` in `src/state.py`, the horizon the count covers, so the two
  cannot differ), and a storm still going when the hour ends alerts again, if a
  feed is still expected. A second incident inside that hour is not announced;
  its drops still log and show in `reconnects_last_hour`.
  - **The feed window** is the CME equity futures session of a trade date
    (`feed_window_start` in `src/market_calendar.py`): 17:00 CT on the evening
    before to 16:00 CT on the date, 12:15 CT on an early-close date. A weekend
    date and an NYSE closure have none. CME runs a short session on some of those
    closures (MLK Day, for one), and a storm in it pages nobody.
  - **Outside it** (the daily 16:00–17:00 CT break, the weekend, the evening
    before a closed date), reconnects at the threshold write a
    `reconnect_storm_off_hours` warning line, at most one a minute, plus a count
    of those held back. They send nothing and don't use up the hour's alert, so a
    storm that runs through the 17:00 reopen alerts once its reconnects since the
    open reach the threshold.
  - **The event's `reconnects_last_hour`** is the count the alert used, so for an
    hour after a feed window opens it can be lower than `/metrics`'
    `reconnects_last_hour`, which takes no account of the window.
- **What reaches Sentry.** Four sources:
  - the service's explicit captures (`capture_exception`, `capture_message`
    in `src/sentry_setup.py`);
  - ERROR records of the `websockets` and `asyncio` loggers, through an
    `EventHandler` that `init_sentry` attaches to each (a failed keepalive
    ping, `unexpected internal error`, `parser failed`, `Exception in
    callback`, `Task exception was never retrieved`);
  - `AioHttpIntegration`, for an exception the health handlers don't catch;
  - `ExcepthookIntegration`, for an uncaught exception.

  The other default integrations add breadcrumbs, not events (the service
  starts no threads of its own for `ThreadingIntegration` to report). The
  service's own error log lines are not events: the SDK's logging integration
  is set to `event_level=None`, so one is a breadcrumb on the next event. A
  failure that is logged at error level and must reach Sentry sends its own
  capture beside the log line (the throttled `rate_limited_log.error` does it
  for itself, once per window). Before 2026-11-13 each logged-and-captured
  failure filed two issues.
- **Shutdown drain.** On SIGTERM the daemon closes its sockets, releases
  the lease, then drains every handler at once. Each drain waits for its
  in-flight flushes to finish (one, or two on the shared `option_trades`
  handler), then writes what is left in its queue and
  batch in slices of up to 5,000 rows (`BACKLOG_BATCH_MAX`), one DB attempt
  each with no retry, all inside a 30 s deadline (`DRAIN_DEADLINE_S` in
  `src/handlers/base.py`). The two futures handlers then write the rows they
  hold too, and that write does retry a connection error (see Night mode
  (futures)). The deadline is hard: at 30 s the drain is
  cancelled and left to unwind, not waited for. If it hits, the rows not yet
  written are lost and a Sentry warning gives the counts (`lost_rows`, with
  `held_rows`, the rows a handler holds outside its batch, 0 unless it
  overrides `_held_row_count` (the two futures handlers do), and
  `in_flight_flushes`, how many flushes were
  still writing); every flush
  still running at that point is cancelled too, so those rows are neither
  written later nor counted again.
  Every other shutdown step has its own bound too
  (`_SHUTDOWN_STEP_TIMEOUTS_S` in `src/main.py`); a step that overruns is
  reported to Sentry (tag `step`) and the next one runs. Before the lease is
  released the daemon aborts any connector socket still open (a hung close
  handshake leaves one) and counts the frames left in the receive queue as
  dropped; the lease renewal stops first, so a drain longer than a renew
  interval is not read as a lost lease. The drop reporter sends a last
  report when it is cancelled, after the drains.
- **Draining time.** Railway SIGKILLs the old deploy
  `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` after SIGTERM (Railway's default is
  0). It is 40, set only as that service variable on the Railway service.
  `drainingSeconds` in a `railway.toml` used to be a second copy, but
  Railway stops reading config-as-code files for existing services on
  2027-01-01 (its docs, checked 2026-12-20), so the file was removed
  2026-12-20. The shutdown bounds, a second `release_lease` bound (`_run`'s
  `finally` repeats that step), and Sentry's 2 s exit flush must fit under
  it (39.5 s of 40);
  `tests/test_handlers.py::test_drain_deadline_fits_railway_draining_seconds`
  checks the sum against its `RAILWAY_DRAINING_SECONDS` literal (40), which
  must change together with the variable.
- **Single process.** One process holds every shard's connection. If one
  socket drops, only that shard's channels go quiet while it reconnects.
  An `option_trades` channel is the exception: its mirror socket keeps
  delivering, so the gap is covered unless both drop together. When `conn5`
  drops, the `net_flow` ticks of SPY, QQQ, SPX and SPXW are covered the same
  way in `live`. In `shadow` `conn8`'s copies of those four are only
  compared, so they go quiet with `conn5` and that gap is lost as before. If
  the process dies during market hours, all data goes dark until Railway
  restarts it. Acceptable for a personal trading tool, but worth knowing.
- **Checking the mirror sockets.** After a deploy that has them on,
  `/metrics` should list `conn0` to `conn8` under `connections`, and the
  `option_trades` `dupes_dropped` should climb at about the rate of that
  handler's trades (the second copy of each) with `single_copy` a small
  fraction of it. At the open, `receive_queue_depth`, each handler's
  `queue_depth` and `drop_count`, and `receive_queue_drops` should look like
  the day before; if they climb, set `WS_REDUNDANT_OPTION_TRADES=false`.
  For the `net_flow` mirror in `shadow`, read the `net_flow mirror shadow`
  lines. The first after a deploy should show `mirror_acks_interval` above 0
  (the acks of `conn8`'s four joins; a later line shows 0 unless `conn8`
  reconnected), and a line logged in the session with `retired_interval`
  above 0 should show `matched_interval` above 0. If `conn8`'s `net_flow`
  frames did not start with the shadow prefix, its copies would reach the
  writer instead: 0 mirror acks, `matched_interval` 0, every key in
  `primary_only_interval`, and `net_flow`'s `same_ms_repeats` in `/metrics`
  climbing as the writer drops the second copies. Then set
  `WS_REDUNDANT_NET_FLOW=off` in a uw-stream window. The same three signs
  with `same_ms_repeats` flat mean `conn8`'s four joins were refused or lost
  instead: in `shadow` they are not re-sent, so nothing is compared and
  nothing extra is written. A restart in a uw-stream window re-joins them;
  if they fail again, set `off`, since UW then won't send these channels to
  a second socket.
  Like any push to `uw-stream/`, a deploy drops every socket for a few
  seconds, so push only early in the futures break: 16:00–16:45 CT on a weekday,
  or from Friday 16:00 to Sunday 16:45 CT.
- **WS connection lease (deploy-overlap guard).** UW caps the token at 10
  websocket connections (per `src/ws_lease.py`). Production runs 9 sharded
  sockets with the mirror sockets on (7 with them off); the lease module
  was sized for a planned ~8, and `Settings()` refuses to boot a layout
  over 10. The exposure is the Railway deploy handoff, where the new
  container boots while the old is still draining, so both briefly hold
  their sockets (18 > 10 today) and the new gen's joins get silently
  rejected.
  To prevent this, every boot acquires a single Upstash-backed TTL'd lease
  (`WS_LEASE_KEY`) BEFORE opening any socket: a new deploy waits for the
  old gen to release (or for the TTL to lapse) before connecting. On clean
  shutdown the lease is released only AFTER our sockets close, so the next
  gen never connects while ours are open. If a peer still holds the lease
  after `WS_LEASE_ACQUIRE_TIMEOUT_S` (a wedged old gen), the daemon exits
  non-zero and lets Railway restart + retry rather than force-stealing the
  lease (stealing would re-introduce the overlap). That window counts only
  time the lease was held by another generation. A confirmed mid-life loss
  of the lease routes into the normal graceful shutdown. Implementation in
  `src/ws_lease.py`; spec in
  `docs/superpowers/specs/uw-stream-ws-connection-lease-2026-06-03.md`.
  - **An Upstash or Neon outage at boot is waited out in-process.** Exiting
    would spend one of Railway's 100 restarts per cycle, and no socket is
    open yet, so waiting costs nothing but time.
    - Upstash: a poll that fails (a 5xx, a network fault, an unreadable
      body, a body with neither a result nor an error, a 401 or 403) is
      retried, the pause doubling from 0.5 s to 5 s, with no time limit.
      Sentry gets an error event with `reason` `acquire_upstash_error` on
      the first failure and again every 10 minutes while it lasts. A 401 or
      403 (a bad token, which a retry never clears) reports
      `acquire_upstash_auth` instead, with its own message text, so a token
      that needs action files as its own Sentry issue and does not hide
      inside an outage issue that clears by itself. These
      three reasons (`acquire_upstash_error`, `acquire_upstash_auth` and
      `boot_db_unreachable`) email the owner through Sentry rule 6545019.
      When Upstash answers, the log line
      `ws lease acquired after upstash errors` says how long it waited.
    - Neon: the boot database check (`init_pool`) retries the same way, and
      reports `boot_db_unreachable` from the third database failure in a
      row, again every 10 minutes. One or two blips at boot stay quiet. The
      first failure of each error type in a wait also logs its traceback, so
      a bug in the boot path still leaves a stack in Railway's logs.
    - A database configuration error (wrong role or password, unknown
      database, bad DSN) still fails the boot at once: only a redeploy
      fixes it.
    - A SIGTERM during either wait ends it and exits 0, with no timeout
      event and no socket opened.
