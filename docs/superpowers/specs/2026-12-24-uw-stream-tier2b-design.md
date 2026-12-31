# uw-stream Tier 2b: loud failures for UW shape changes and silent sockets

**Goal:** make uw-stream tell the owner when a feed stops. That means three changes:

- Stop a UW payload shape change from flooding Sentry and the event loop (T10+P2).
- Email when the dark-pool or gex table stops getting rows during the session, or keeps getting
  rows with a key column empty (P3/O4).
- Email, then reconnect once, when a socket with no twin goes quiet (T2).

Status: approved by the owner, 2026-12-24, after three spec reviews. Source findings: `docs/tmp/uw-stream-review-2026-12-20/findings.md`
(Tier 2: T2, T10 + P2, P3/O4), re-verified against the code on 2026-12-24 (below). The earlier Tier 2
work (S1, S4, F1, P4) is `2026-12-21-uw-stream-tier2-design.md`.

## Owner decisions (2026-12-24)

1. Spec all three remaining Tier 2 findings: T2, T10+P2, P3/O4.
2. Shape changes are caught by a **rows-stopped watch** per table, not by per-reason reject counters
   (rejected: counters, and counters plus the watch). The watch emails when frames arrive but no
   row is written (once per outage, decision 6). It misses a partial loss, such as a field missing
   on some rows only.
3. A silent socket gets **an email and one forced reconnect**, as Periscope heals itself. If the
   socket is still silent after that one reconnect, nothing more is tried, and the email stands
   (rejected: email only; email and keep reconnecting).
4. **The socket watch re-arms per outage** (asked after the spec review, 2026-12-24). Once frames
   come back on a shard, its next silence emails and reconnects again, and the same goes for the
   "socket down" email (rejected: once per session, which leaves a second outage the same day
   unreported).
5. **Phase 2 also watches for empty columns** (asked after the spec review, 2026-12-24). A renamed
   field that the table allows to be NULL writes rows with that column empty, and the rows-stopped
   watch can't see it: rows keep landing. So each watched table also has a short list of columns
   that must not stay empty on every row (rejected: accept the gap until a blank chart is noticed).
6. **Phase 2's two new alarms re-arm per outage too** (asked after the second spec review,
   2026-12-24). `rows_stopped` and `column_empty` arm again once rows or a column's values come
   back, so a second outage the same day emails too, at most one email per table per 5 minutes
   (rejected: once per session, where a Neon slowdown at 10:00 would use the day's email and hide
   a `symbol` rename at 13:00). `flow_alerts_silent` stays as it is, once per session.
7. **No hold skip** (asked after the third spec review, 2026-12-24). `rows_stopped` also fires for a
   Neon outage hold that lasts N or more, once per outage per table, and its message says the rows
   are held. The skip leaned on `flow_alerts_silent` and `net_flow_stale`, which email once per
   session, while the hold's own warning emails nobody. So a second outage the same day, or a lock
   that blocks one table, would have emailed no one (rejected: re-arm `flow_alerts_silent` per
   outage, which misses a one-table lock; accept the gap). A long Neon outage can now send three
   emails: flow-alerts, dark pool and gex.
8. **The throttle sends up to 10 events per key a minute** (asked after the plan review,
   2026-12-24). At one a minute, Sentry rule 3396290 (an error issue with more than 25 events in
   5 minutes, which emails the owner) could never fire for these errors, and rule 3396289 (50 an
   hour) only after about 50 minutes. Nothing else watches Interval B/A's detector, so a UW field
   change that breaks it would go unnoticed that long. At 10 a minute, 3396290 still emails about
   3 minutes into a failure that keeps going, and Sentry drops from about 290,000 events an hour to
   at most 600 per key (rejected: one a minute, accepting the delay).

## What the 2026-12-24 re-check found

Three verifiers read the code at 387d6c56f, which is main at 35e93a18d plus the held P4 `db.py`
change. That change doesn't touch these paths.

- **T10+P2 still holds, and there is a third site.**
  - Three unthrottled capture sites:
    - `Router.dispatch` calls `capture_exception` on any exception from `handler.enqueue` (tags
      `component=router`, `channel`).
    - `Handler._add_row` calls `capture_exception` on any exception from `_transform` (with a
      500-char sample).
    - New: `IntervalBAHandler._transform` calls `capture_exception` for each tick whose `_observe`
      raises (stage `interval_ba_observe`).
  - All three run once per frame, or once per tick.
  - `sentry_setup.capture_exception` also writes a `log.error` line on every call, so the throttle
    has to gate the call itself.
  - `OffLitTradesHandler.enqueue` (`payload.get("symbol") not in _ALLOWED_SYMBOLS`) and
    `FuturesTradesHandler.enqueue` (`payload.get("product") not in _TARGET_PRODUCTS`) raise
    `TypeError: unhashable type` on a list or dict value. A probe in the uw-stream venv confirmed it.
    No other `enqueue` override has this flaw.
  - The futures channel carries about 72–80 frames/s overnight (the `FuturesTradesHandler.enqueue`
    docstring), so one shape change there means about 290,000 Sentry events and error lines an hour.
- **P3/O4 has changed since the audit.**
  - net_flow and flow-alerts now have downstream alarms for "frames arrive, no rows": the rollups
    `net_flow_stale` and `flow_alerts_silent`.
  - `dark_pool_prints`, the table `OffLitTradesHandler` writes, has no alarm for "frames arrive, no
    rows". It has two narrower ones: a bad `executed_at` reaches the stamp guard
    (`drop_reporter`, `component=stamp_guard`), and a bad price or size reaches
    `unusable_price_or_size` (`off_lit_trades.py`). A renamed `symbol` reaches neither: the row is
    dropped as not SPY or QQQ.
  - `ws_gex_strike_expiry` is checked only after the close (`api/cron/rollup-ws-gex-strike-expiry.ts`,
    `empty-source`, which fires only when the whole day has no rows).
  - Option trades are caught by the `detect-lottery-fires` empty scan, and futures trades by the
    Vercel `futures-feed-stale` check (ES and NQ, cash session).
  - When a field is renamed, `/healthz`, `subscription_watchdog` and `stuck_sockets` all stay
    green, because `State.touch` runs in `Router.dispatch` before `enqueue`.
- **T2 holds, with three corrections.**
  - The sockets carrying the 89 `gex_strike_expiry:` channels (two shards) and the shard carrying
    45 `net_flow:` tickers have no live alarm. The README section "Not covered" says so: "The
    non-trade sockets (`conn2` to `conn5`): nothing alerts when they go quiet".
  - Correction 1: `net_flow_stale` covers only `NET_FLOW_SOURCES` (SPY, QQQ, SPX, SPXW,
    `rollups.py`). Those all sit on one shard, so the other net_flow shard has no cover at all.
  - Correction 2: `futures-feed-stale` is a Vercel cron, not part of uw-stream.
  - Correction 3: shard numbers depend on the order of `WS_CHANNELS` and the ticker count
    (`Settings.channel_shards`). So a fix keys on each connector's channels, never on `connN`.
  - `State.set_connection(name, False)` leaves the channels' `subscribed` flags set until the next
    `_subscribe_all`. Clearing them on a drop would collide with the `option_trades:` mirror design
    (the flag is per channel name, not per socket), so this spec leaves the flags alone and watches
    the connection instead (Phase 3).

The verifier notes are kept locally in `docs/tmp/uw-stream-tier2b-2026-12-24/` (git-ignored). This
section holds every fact the design rests on.

## Phases

Each phase ships on its own, in the futures break (16:00–16:45 CT on a weekday, or Friday 16:00 to
Sunday 16:45 CT). Order: 1a, 1b, 2a, 2b, 3. Phase 1 comes first because a UW shape change on a firehose can
saturate the event loop. Phases 2 and 3 only add alarms.

### Phase 0 (controller): measure the thresholds

The plan's first task measures two kinds of gap, each inside the session's open-to-close
(`market_calendar.session_bounds`). Every read is read-only.

1. **Row gaps, for Phase 2.** Neon queries, run between 05:00 and 18:00 CT.
   - `dark_pool_prints` (SPY and QQQ together): the worst gap between consecutive rows, over the
     sessions from 2026-12-15 to the latest full session. The builder first confirms the table
     keeps those days (`unverified`).
   - `ws_gex_strike_expiry` (all tickers together): the same, but this table keeps only the current
     ET day (`api/cron/cleanup-ws-gex-strike-expiry.ts`, weekdays 12:00 UTC). So each session is read
     on its own day, after its close and before 18:00 CT: 12-24's half day if it is read in time,
     and at least one full session from 12-28 on. Phase 2 can't be planned past this step until
     one full session is in.
   - `ws_flow_alerts`: as a cross-check against the 16–18 s already recorded beside
     `FLOW_ALERTS_SILENT_S`.
   - **Never-empty columns (owner decision 5).** For the same sessions, which candidate columns had
     no NULL in any row. Candidates: `ws_gex_strike_expiry`'s `price` and its 24 Greek columns
     (`GexStrikeExpiryHandler._transform` writes each through `_decimal`, which turns a missing key
     into NULL and reports nothing); `dark_pool_prints`'s `volume`, `nbbo_bid`, `nbbo_ask`,
     `nbbo_bid_quantity` and `nbbo_ask_quantity` (`OffLitTradesHandler._transform`). Only a column
     with zero NULLs goes on the watch list; one that is sometimes NULL for a normal reason stays
     off it. The gex columns are read on each session's own day, with the gex row gaps above.
2. **Frame gaps, for Phase 3.** Rows can't measure a socket. About 85% of gex frames are non-0DTE
   and are filtered before any row; `:SPXW` channels store as SPX; and some single-name tickers on a
   gex shard write no 0DTE row on most days. So Phase 3 is measured from frames.
   - Source: `sockets.<name>.frames` in the per-minute `pipeline_stats` line (from
     `SocketStats.interval_frames`; the line lists every shard each minute, idle or not), from the
     Railway logs, over the sessions from 2026-12-15 on that the logs still hold (retention
     `unverified`).
   - For each in-scope socket (Phase 3's scope rule), take the longest run of consecutive minute
     lines with zero frames. The worst frame gap is at most (run + 2) × 60 s, because the frames on
     either side of the run can sit at the far ends of their minutes; use that bound.
   - A minute line covers the minute before its stamp: the line stamped 14:30:00 UTC is the 14:29
     minute, before the open. Session minutes are the lines stamped from open + 1 min to close.
   - Shard membership comes from `Settings.channel_shards` over the production `WS_CHANNELS`, whose
     order the README's shard table records.
   - The counts include join acks, but Phase 3 counts data frames only. So also check that no
     session minute had under 100 frames on an in-scope socket: a connect brings at most 45 acks,
     so a minute above that carried data frames.

**Rule for every threshold N:** N = max(300 s, 3 × the worst gap seen), rounded up to a whole
minute. If any N comes out over 15 minutes, stop and ask the owner, because the email would then lag
the outage by that much. The measured values and chosen N go in this spec's "As measured" note.

- Phase 2 sets one N per table.
- Phase 3 sets **one N for every in-scope socket**: the largest over the sockets measured. It
  applies to any in-scope socket, including one added later that was never measured.

Column names, the exact queries and the log query are the builder's (`unverified` here).

### Phase 1: T10+P2, guards and throttled error reports

Two parts, each its own commit and review. Both can ship in the same break.

#### Phase 1a: guards

1. **Guards.**
   - `OffLitTradesHandler.enqueue` and `FuturesTradesHandler.enqueue` test
     `isinstance(value, str) and value in SET` before the set lookup. This copies
     `futures_blocks._action`, `futures_trades._parse_side` and `option_trades._derive_side`.
   - A string that isn't in the set stays a silent return, so the firehose filter costs nothing more.
   - A missing key (`None`) also stays a silent return, as today. A renamed `symbol` or `product`
     shows up as missing, and Phase 2's watch (dark pool) and `futures-feed-stale` (futures) catch
     it. Counting it here could warn on frames that lack the key for a normal reason (whether any
     do is `unverified`).
   - Any other value (a list, a dict, a number) is a shape reject. It is dropped, counted in a new
     `HandlerMetrics.shape_rejects`, and logged through `rate_limited_log.warning` (`scope="handler"`,
     `kind="shape_reject"`, `key=` the channel), so at most one line a minute per channel.
   - `/metrics` (`health.py`) shows the new counter. The README's metrics table and the `test_health`
     exact-dict pins change with it.

**Files (1a):** `uw-stream/src/handlers/off_lit_trades.py`, `uw-stream/src/handlers/futures_trades.py`,
`uw-stream/src/state.py`, `uw-stream/src/health.py`, `uw-stream/README.md`, plus their tests.

**Tests (1a, R4):**

- A list, a dict and a number for `symbol` and for `product`: no exception, the row is dropped,
  `shape_rejects` counts it, and there is one warning per window.
- A missing key and a non-target string are still silent drops, not counted.

#### Phase 1b: one throttle for the per-frame and per-batch error reports

1. **One throttle for the three capture sites, and the failed-flush reports.**
   - A helper in `sentry_setup.py` sends the first 10 exceptions per key per window through
     `capture_exception` (owner decision 8), each with its stack and a `failures_not_sent` count of
     what it held back since the last send. It only counts the rest, so it writes no error line and
     sends no event for them.
   - This is `Handler._safe_tick`'s pattern (`TICK_REPORT_INTERVAL_S`, `failures_not_sent`) moved
     to one place, with 10 sends a window in place of one.
   - Window: 60 s, the same as `MALFORMED_PAYLOAD_LOG_INTERVAL_S`.
   - Keys come from a closed set, all on the handler's name: `("router", handler name)` for
     `Router.dispatch`, `("handler", handler name)` for `Handler._add_row`,
     `("interval_ba", handler name)` for `IntervalBAHandler._transform`, and
     `("flush", handler name)` for `Handler._report_lost` and `Handler._report_split_loss`. That is
     four keys per handler instance,
     a few dozen in all, where keying on the channel would give one per channel (86 and more). The
     event that is sent still carries its `channel` tag. Never key on payload values. Since the key
     set is closed, the helper's state can't grow without bound (R1).
   - **Why `_report_lost` is in.** A shape change the database rejects (a raw field such as
     `trade_code` turning from a string into a list, which `db._insert_chunks_with_retry` can't
     bind) fails every batch. The first batch splits and drops every row, which starts the 60 s
     `SPLIT_COOLDOWN_S`, and every batch in that minute goes to `_report_lost`: one event every 2 s
     per handler, about 1,800 an hour. Through the helper that is at most 10 events a minute. `lost_rows`
     still counts every row, and `_report_lost`'s own `flush failed` line stays, one per batch, with
     a `sent_to_sentry` field as `_safe_tick`'s line has: one line per batch interval doesn't load
     the loop, and it keeps a record of each lost batch.
   - **`_report_split_loss` shares the `("flush", handler name)` key.** The split cooldown
     (`_start_split_cooldown_after`) starts only when a split drops every row or runs out of budget
     or time. So a shape change that hits some rows of each batch (say `trade_code` sent as a list
     on a few prints) splits every batch and sends one event per batch, about 1,800 an hour per
     handler, with no cooldown. Its `flush failed` line stays, one per split, with
     `sent_to_sentry`. A split that starts the cooldown still says so (`cooldown_s`) in the event
     when that event is the one sent, and always in its line.
   - **What stays as it is.** The night hold's split report (`NightHoldHandler._split_held`) runs
     only on a held write (hourly from 18:00 to 05:00 CT, plus a final write at shutdown), so it is
     already bounded. `_safe_tick`
     stays as it is, its `on_tick failed` line on every failure included: its Sentry is already
     throttled (600 s), and its line comes at most once per batch interval and says whether the
     event was sent.
2. **No new email routing.** No uw-stream rule matches `component=router` or the handler stage
   tags. The project's volume rules do: 3396290 (an error issue with more than 25 events in 5
   minutes) and 3396289 (more than 50 an hour) both email the owner (read 2026-12-24). At 10 events a
   minute per key (owner decision 8), 3396290 still fires about 3 minutes into a failure that keeps
   going. Whether the high-priority rule (3176627) emails a new issue of these once is `unverified`;
   Phase 1b changes nothing about it. If rows stop, Phase 2's watch emails too.

**Owner read: no (author's call).**

- The change to `interval_ba.py` is only the reporting inside the `except` branch of `_transform`.
  It changes no alert decision, score or number.
- Nothing else in Phase 1 computes a value the owner trades on.
- The owner can overrule this in review.

**Files (1b):** `uw-stream/src/sentry_setup.py`, `uw-stream/src/router.py`,
`uw-stream/src/handlers/base.py`, `uw-stream/src/handlers/interval_ba.py`, plus their tests.

**Tests (1b, R4):**

- 100 `enqueue` exceptions within one window give 10 `capture_exception` calls and no extra error
  lines. The next send after the window carries `failures_not_sent=90`.
- For `Router.dispatch`, two channels of one handler share one key: 20 exceptions alternating
  between them within a window give 10 sends, the first carrying the channel that raised first. (`_add_row` knows only its
  handler's name, and each Interval B/A handler has one channel, so this check is the router's
  alone.)
- The 100-in-a-window check for `_add_row` and for `IntervalBAHandler._transform`.
- 30 failed flushes in a row within one window give 10 `stage=flush` captures, `lost_rows` up by
  every row of all 30, and 30 `flush failed` lines, the first 10 with `sent_to_sentry` true and
  the rest false.
- 30 batches in a row, each with one row the database rejects (so no cooldown starts), give 10
  `stage=flush` captures, 30 `flush failed` lines and every good row written. A failed flush and a
  failed split within one window share the key's 10 sends.
- `Router.run` keeps consuming after a throttled exception, as `test_handler_exception_does_not_propagate`
  already pins.

### Phase 2: P3/O4, the rows-stopped watch

Two parts, each its own commit and review, and 2b ships after 2a:

- **2a, the write clock and the rows-stopped watch:** items 1, 2, 3, 5 and 6.
- **2b, the empty-column check:** item 4, built on 2a's watch.

1. **A write clock on every handler.**
   - The base `Handler` gets `last_written_at: datetime | None`. It is set where the handler's own
     flush path sees `_flush` return without raising: `_safe_flush`'s first write, a `_hold_batch`
     retry that lands, and `_flush_split` when the split landed at least one row.
   - **The rows a split landed** are the batch minus `SplitOutcome.dropped` and minus
     `SplitOutcome.unresolved`, compared by identity, since equal rows can repeat in a batch. Not
     `SplitOutcome.written`: it counts a `DO NOTHING` row as 0, so a split whose landed rows all
     conflicted would read as "nothing written" and stop the clock, against the `DO NOTHING` rule
     below.
   - It is **not** set inside `_isolate_bad_rows`. That helper is shared with writes that aren't
     the handler's table rows (`IntervalBAHandler._write_alerts_or_split`'s alert insert, and
     `NightHoldHandler._split_held`'s `_write_rows`), so setting it there would move the clock for
     the wrong write.
   - A flush whose rows all hit `ON CONFLICT DO NOTHING` still returns, so it moves the clock, as
     `FlowAlertsHandler` does today. The clock means "a write landed", not "a new row exists".
   - `FlowAlertsHandler.last_written_at` (`flow_alerts.py`) moves onto it, with the same meaning:
     "moves only on success".
   - `main._flow_alerts_mark` keeps its contract.
2. **Generalize the watch.**
   - `_FlowAlertsWatch` (`rollups.py`) becomes one rows-stopped watch class, parameterized by:
     - the source name;
     - the alarm name;
     - the mark (`last_written_at`);
     - a held-rows reader (`HandlerMetrics.held_rows`), for the message only;
     - N;
     - whether it alarms once per session or once per outage.
   - No instance skips during a hold (owner decision 7).
   - Its clock and window are as today:
     - clock: the later of the newest write and the process start;
     - window: the session's open + `FLOW_ALERTS_WATCH_AFTER_OPEN` (15 min) until its close, the
       early close on a half day.
   - **Once per session** (flow-alerts, as today): `fire_once`.
   - **Once per outage** (the two new sources, owner decision 6):
     - The watch keeps its own state per source, armed or fired: one entry per source, a closed
       set (R1). A new session re-arms every source.
     - It fires when the clock is N or more old and the source is armed. A write that lands after
       the alarm re-arms it, and a line logs that rows resumed.
     - It sends the same event `fire_once` sends (`capture_message` with tags `component=rollups`,
       `alert`, `source`, one template per alarm), but not through `fire_once`, whose key allows
       one per session. Workflow 6507899 emails every such event, so each outage emails.
     - **Alert floor:** at most one event per table per 300 s, shared by `rows_stopped` and
       `column_empty`. An event the floor holds back stays due, as in Phase 3: it goes out at the
       first pass after the floor lifts if the condition still holds, and if rows come back first,
       nothing is sent.
3. **Three instances.**
   - `flow-alerts`: unchanged. The alarm stays `flow_alerts_silent`, N stays `FLOW_ALERTS_SILENT_S`,
     once per session, and it fires during a hold, as today.
   - `off_lit_trades` (`dark_pool_prints`) and `gex_strike_expiry` (`ws_gex_strike_expiry`): alarm
     `rows_stopped`, N from Phase 0, once per outage, firing during a hold too (owner decision 7).
     During a hold no write lands, so the watch fires N after the last write, which is about when
     the hold began. When the hold's retry lands, the write clock moves and the source re-arms.
   - The alarm message carries:
     - the age of the newest frame on the source's channels (`ChannelMetrics.last_message_ts`, the
       newest over its channels). That age is how the owner tells a rename (frames fresh, rows
       stopped) from a silent channel (both stale);
     - the handler's `held_rows`. Above 0, the rows are held by a Neon outage, not lost to a shape
       change.
4. **Empty columns (owner decision 5).**
   - `GexStrikeExpiryHandler` and `OffLitTradesHandler` each name their watched columns: the
     never-empty columns Phase 0 found, by name and by place in the row tuple. A fixed list in the
     handler, so the state can't grow (R1).
   - Each watched column has its own clock, `last_filled_at`: the time of the latest landed write
     with at least one non-NULL value in that column. It moves at the same sites as the write clock
     (item 1), from the rows that write landed. The check stops at the first non-NULL value, so on
     healthy data it costs about one look per column per flush.
   - **A split moves the column clocks from the rows it landed** (item 1's definition). This is
     required, not a rare path: a shape change that the database rejects on some rows splits every
     batch, and a split that left the column clocks alone would have `column_empty` name every
     watched column while the good rows still carry values.
   - The watch judges a column only while rows are landing (the write clock is newer than N). If
     rows have stopped, `rows_stopped` reports it and the column check stays quiet, so one outage
     sends one email.
   - A column's clock is floored at the process start and at the moment rows resumed: the first
     pass that sees the write clock move after it was N or more old. Without that floor, a column
     last filled before an outage would read as empty at the first flush after rows come back.
   - When a column's clock is N or more old, with that table's N, the column is empty. Alarm `column_empty` goes **once per
     outage per column** (owner decision 6), by the item 2 rules: each watched column is armed or
     fired (a closed set: the fixed list), a landed write with a value in that column re-arms it,
     and a new session re-arms every column. One event per pass names every column that newly went
     empty at that pass, with the age of the table's newest write, and the table's floor applies (a
     held column stays due).
   - Not covered: a column empty on some rows only, which is a partial loss (owner decision 2).
5. **Wiring.**
   - `main` builds a mark per source by handler type, as `_flow_alerts_mark` does.
   - A source whose handler isn't joined is left out, as today.
   - `build_passes(net_flow_mark, flow_alerts_mark=None)` keeps both parameters and gains one
     optional keyword for the new watches, so its existing callers and tests stand. `run_rollups`
     passes it through, and the `test_main` pins on `run_rollups`'s arguments change with it.
   - The new watches go beside the flow-alerts watch, before the `net_flow` pass.
     `_schedule_once` reads `now` once per round, so a watch placed after a pass that is slow on a
     slow Neon would judge with a stale `now`.
6. **Routing.** `fire_once` tags `component=rollups`, `alert`, `source`. Workflow 6507899 already
   emails every such event, `column_empty` included, so no new Sentry rule is needed.

**Owner read: no.** The watch computes no number the owner trades on, and moving the write clock
changes no row.

**Files (2a):** `uw-stream/src/handlers/base.py`, `uw-stream/src/handlers/flow_alerts.py`,
`uw-stream/src/rollups.py`, `uw-stream/src/main.py`, `uw-stream/README.md` (the Rollups section and
"Not covered"), plus their tests. 2a wires each watch a reader over its handler, not a bare mark, so
2b can read the column clocks through it without changing `main.py` again.

**Files (2b):** `uw-stream/src/handlers/gex_strike_expiry.py` and
`uw-stream/src/handlers/off_lit_trades.py` (the watched-column lists), `uw-stream/src/handlers/base.py`
(the column clocks, at the write-clock sites), `uw-stream/src/rollups.py`, `uw-stream/README.md`,
plus their tests.

**Tests (2a, R4):**

- No write for N within the window gives one `rows_stopped` event per source, and none on later
  passes while rows stay stopped.
- Re-arm (owner decision 6): rows stop at 10:00 (event at 10:00 + N), a write lands at 10:20,
  rows stop again at 13:00 gives a second event at 13:00 + N.
- The floor: with N = 300 s or 360 s a second stop can't come within 5 minutes of the first event,
  so these tests build the watch with an N under 300 s (for example 60 s). A second stop within
  5 minutes of the first event is held, stays due and goes out once the floor lifts if rows are
  still stopped; if a write lands first, nothing is sent. A new session re-arms.
- The flow-alerts watch still fires at most once per session, re-arm or not.
- Nothing fires before open + 15 min, after the close, or on a non-trading day.
- On a half day, the window closes at the early close.
- A hold (`held_rows > 0`) that lasts N gives one `rows_stopped` event carrying `held_rows`. The
  held retry that lands re-arms the source, so a second hold that day gives a second event.
- A mark read that raises sends `rollup_failed`, as today.
- The flow-alerts watch's existing tests pass unchanged, and a new test pins that it still fires
  during a hold.
- The write clock moves on a landed held retry, on a split that landed rows (including one whose
  landed rows all hit `DO NOTHING`, so `SplitOutcome.written` is 0) and on a flush whose rows all
  hit `DO NOTHING`. It does not move on a failed write, on a split that landed nothing (every row
  dropped or unresolved), or on `IntervalBAHandler`'s alert write.
- `build_passes` puts the new watches before the `net_flow` pass.

**Tests (2b, R4):**

- Empty columns: gex rows keep landing with `call_gamma_oi` NULL on every row for N gives one
  `column_empty` event naming it, and none on later passes while it stays empty. One row with a
  value restarts that column's clock and re-arms it, so a second outage that session gives a
  second event. Two columns empty at the same pass share one event that names both; a third that
  goes empty while those are still fired gives its own event, naming only it (the floor allowing).
- A split moves the column clocks from the rows it landed: a batch where one row is dropped and the
  rest carry `call_gamma_oi` keeps that column filled.
- After rows resume from an outage longer than N, the first flush doesn't trip `column_empty`: the
  column clocks are floored at the pass that saw rows resume.
- With rows stopped, only `rows_stopped` fires, never `column_empty`.
- A column not on the list is never judged. During a hold no rows land, so the column check stays
  quiet and only `rows_stopped` reports the hold.

### Phase 3: T2, the socket watch

1. **Scope.**
   - A shard is in scope when none of its connector's `channels` starts with `option_trades:` (those
     are `stuck_sockets`' trade shards) and it isn't Periscope-only (bound by
     `main._bind_periscope_reconnect`, which heals itself through `periscope_stale`).
   - Today that is the gex and net_flow shards. The rule keys on channel prefixes, so a new
     `WS_CHANNELS` order moves it with the channels.
2. **Where.** It is a new rule in `stuck_sockets.run_stuck_socket_watchdog`'s check, beside the
   stuck-shard and silent-group rules. That loop already holds the connectors, `_force_shard`, the
   per-shard `FORCED_RECONNECT_COOLDOWN_S` (300 s) and an alert floor.
3. **When.**
   - The rule watches from the session's open + 15 min until its close (`session_bounds`).
   - It runs at the loop's `STUCK_CHECK_INTERVAL_S` cadence, and it skips a pass that overran, as
     the other rules do.
4. **Silent: connected, no data frame.**
   - **A data frame** is one `Router.dispatch` passes on: a dict payload that is not a join ack
     (`_is_join_ack`) and has no `error` key. Only data frames count, for the silence and for the
     re-arm below. Every connect brings a burst of up to 45 join acks (`socket_stats`, the comment
     at `TRADE_FRAME_MIN_LEN`), the watch's own forced reconnect included. Counting them would
     re-arm the shard about a second after its one reconnect, and a channel UW has stopped
     publishing would get an email and a reconnect every 6 minutes all session, which owner
     decision 3 rejected. An `{"error": ...}` payload doesn't count either, in case UW answers a
     re-join on a dead channel with one (`unverified`).
   - **The clock.** `ChannelMetrics` gets a new monotonic field, `last_data_at`, which
     `Router.dispatch` sets for each data frame, beside `State.touch` (one monotonic read and one
     assignment on the hot path; `State.touch` already reads the wall clock for every frame).
     `ChannelMetrics.last_message_ts` stays as it is: it also counts `error` payloads, and
     `/metrics` and `/healthz` read it.
   - A shard's clock is the newest `last_data_at` over its connector's `channels`, floored at the
     later of the watch start and `SocketStats.session_started_at`. All three are monotonic. The
     watch start is when `run_stuck_socket_watchdog` began (the process start), not the daily
     window open, so a shard that died before the open is judged at open + 15 min, not 6 minutes
     after it.
     `Connector._connect_once` reads the session start just after `set_connection(True)` and
     passes it to `SocketStats.session_start` before the receive loop, so a reconnect restarts the
     clock. The rule reads no wall-clock field, so it needs no conversion. A stamp is kept per
     channel name, not per socket, so on a socket that also holds a channel no other socket holds,
     a channel that another socket joins too doesn't count toward its clock (`_newest_data`).
   - When the clock is N or more old (one N for every in-scope socket, from Phase 0), in this
     order:
     - first **one forced reconnect** (`Connector.force_reconnect`, a new reason
       `FORCED_REASON_SILENT_SHARD`);
     - then **a Sentry warning** naming the shard, with its channel count and families, the
       seconds since the newest data frame, and `reconnect_forced`: whether this outage's one
       reconnect has acted yet (false when the cooldown or a no-op held it back).
   - **One event per check.** Shards that go silent at the same check share one event, which names
     every one of them. The shard names go in the message text, as in
     `uw-stream socket silent: conn3, conn4`, so Sentry files a different set as its own issue, and
     rule 6345235's five-minute throttle per issue can't swallow a second shard's email. The names
     come from a closed set, never from a payload.
   - Only a call that acted counts as the one. A no-op is tried again at the next check, which is
     `_force_shard`'s rule.
   - After that one reconnect, no more are forced on that shard, and no second email is sent,
     until data frames resume.
   - **Re-arm (owner decision 4).** When a data frame arrives on a shard that was judged silent, a
     line logs that data resumed, and the shard is armed again: its next silence is a new outage,
     with its own email and its own one reconnect. The test is the newest `last_data_at` over the
     shard's channels, **without** the floor, being later than the check that judged it. The
     floored clock must not be used here: `_connect_once` calls `session_start` on every connect,
     the watch's own forced reconnect included, so the floored clock moves at that reconnect with
     no data at all, and re-arming on it would bring back the email and reconnect every 6 minutes.
     Join acks never re-arm it either (above). The existing per-shard
     `FORCED_RECONNECT_COOLDOWN_S` (300 s) and the alert floor still apply, so a socket that flaps
     can send at most one email and force at most one reconnect per 5 minutes.
   - **The reconnect doesn't wait for the email.** It is forced when due, under the per-shard
     cooldown, even while the alert floor holds the email back (item 6).
5. **Down: not connected for N_down.**
   - When `state.connections[name]` has been false for 120 s or more, measured from the first check
     that saw it false, the rule sends **one Sentry warning**, `uw-stream socket down: <shards>`,
     once per outage: it re-arms when the shard is connected again (owner decision 4), under the
     same alert floor. Shards that pass 120 s at the same check share one event, as in the silent
     rule.
   - It forces no reconnect, because the `run` loop is already reconnecting. Its backoff caps at
     60 s, so a healthy reconnect finishes well inside 120 s.
   - This covers the stale `subscribed` flags, which the subscription watchdog can't see past.
6. **Routing.**
   - Tags are `component=stuck_sockets`, with `alert=socket_silent` or `alert=socket_down`.
   - Rule 6345235 already emails every `stuck_sockets` event, at most once per issue per 5 minutes,
     so no new Sentry rule is needed.
   - The once-per-outage limit is the rule's own state per shard: armed or fired, for each of the
     two alerts. The state is one entry per in-scope shard, a closed set, so it can't grow (R1). A
     new session re-arms every shard.
   - **Alert floor.** One floor per shard, shared by the silent and down alerts, in the rule's own
     dict, as `_claim_floor` keeps one for the trade shards: at most one Sentry event per shard per
     `FORCED_RECONNECT_COOLDOWN_S` (300 s).
     - An event the floor holds back **stays due**, as in `_handle_stuck` today. It logs a
       `held back` line once per outage, and goes out at the first later check after the floor
       lifts at which the shard is still silent (or still down). If the shard recovers first,
       nothing is sent.
     - Example: conn2 goes silent, and the email and the forced reconnect go out at 10:00:00. The
       reconnect fails and conn2 stays down from 10:00:02. `socket_down` is due at 10:02:02 but
       held, and goes out at the first check after 10:05:00 if conn2 is still down.
     - **A shared event names only the shards whose floor is clear.** A shard under its floor is
       left out and stays due; it goes out in a later event once its floor lifts, if it is still
       silent. A shard in an event that went out has its floor claimed; a shard left out does not.
7. **Docs.**
   - README: the alarm table, the "Not covered" list, and the stuck-sockets section.
   - `.claude/skills/unusual-whales-websocket/SKILL.md`: fix the line that says the subscription
     watchdog catches channels "that acked but went silent". This is local-only skill history.

**Owner read: no.** The rule forces a reconnect on a socket that has no twin. While a socket is
silent, its data is already lost, and the reconnect takes about 2 s.

**Files:** `uw-stream/src/stuck_sockets.py`, `uw-stream/src/state.py` (the `last_data_at` field),
`uw-stream/src/router.py` (setting it), `uw-stream/src/main.py` (only if the rule needs the shard
list wired in), `uw-stream/README.md`, plus tests.

**Tests (R4):**

- A silent in-scope shard gives one event and one acted `force_reconnect`. If it is still silent
  afterward, there is no second reconnect and no second event.
- **The forced reconnect doesn't re-arm.** The test runs the reconnect through the connect path
  (`SocketStats.session_start` with a new monotonic time), then feeds 45 join acks and one
  `{"error": ...}` payload on the shard's channels and no data frame: N later, and 2N later,
  there is no second event and no second reconnect.
- The silent event goes after the reconnect and carries `reconnect_forced` true; with the cooldown
  still running from an earlier reconnect, it carries false and the reconnect follows at a later
  check.
- A shard dead since before the open (no data frame since the process started) is judged at the
  first check of the window, open + 15 min.
- Re-arm: silent at 10:00 (event, reconnect), data frames at 10:01, silent again at 13:00 gives a
  second event and a second reconnect. The same for `socket_down` after the shard reconnects.
- The floor and the cooldown: with N = 360 s a second silence can't come within 5 minutes of the
  first alert, so these tests build the rule with an N under 300 s (for example 60 s). Silent
  again within 5 minutes of the first alert is then held by the floor and the cooldown.
- Held events stay due: the 10:00 silent then 10:02 down case above sends `socket_down` at the
  first check after 10:05 while the shard is still down, and nothing if it reconnected first.
- Two shards silent at the same check give one event that names both. A third that goes silent at
  a later check gives its own event, with its own message text. If one of two shards silent at the
  same check is under its floor, the event names only the other, and the held one goes out later in
  its own event.
- `Router.dispatch` sets `last_data_at` for a data frame, and not for a join ack, an
  `{"error": ...}` payload or a malformed frame.
- A `force_reconnect` that returns False is retried at the next check. One that raises is logged
  and doesn't kill the loop.
- A shard that is down for 120 s gives one `socket_down` event and no reconnect.
- A shard that is down for 100 s and comes back sends nothing.
- Trade shards and a Periscope-only shard are never judged.
- Nothing fires outside the window.
- A reconnect restarts the clock.
- A new session (the next ET day) re-arms both alerts.
- Shard membership is taken from the channels: the test uses two channel orders and gets the same
  verdicts.

## Review tiers and deploy

| Phase             | Ships     | Owner read | Review tier | Push          |
| ----------------- | --------- | ---------- | ----------- | ------------- |
| 0. Measure        | spec note | no         | none        | with Phase 1a |
| 1a. Guards        | uw-stream | no         | Full        | futures break |
| 1b. Throttle      | uw-stream | no         | Full        | futures break |
| 2a. Rows stopped  | uw-stream | no         | Full        | futures break |
| 2b. Empty columns | uw-stream | no         | Full        | futures break |
| 3. T2             | uw-stream | no         | Full        | futures break |

- No migration, no new env var, no new table and no new Sentry rule in any phase.
- Each push gets the post-deploy check used for P4: the lease handoff, the first flushes, and no new
  warning or error lines. Phase 2 also needs the first session's watch lines. Phase 3 needs the
  first session's check lines, with zero events on a healthy day.

## Not in scope

- Per-reason reject counters. The owner chose the rows-stopped watch (decision 2).
- Clearing `subscribed` flags on a drop, because it collides with the `option_trades:` mirrors.
  Phase 3's down rule covers that gap.
- O1 (dark-pool average-price and derivative-priced prints, a methodology change the owner decides)
  and every Tier 3 item.
- futures_blocks: 1–22 blocks an hour is too sparse for a rows-stopped watch.
- One email per outage across the two watches. A gex socket that goes silent can send both
  `rows_stopped` (after 5 min) and `socket_silent` (after 6 min), about a minute apart, under
  separate floors. Accepted: they name different things (the table and the socket), and folding
  them together would tie the rollups to `stuck_sockets`.

## As measured (Phase 0: 2026-12-24 16:20 CT, completed 2026-12-28 16:26 CT)

Read-only Neon reads, taken early because `ws_gex_strike_expiry` drops 12-24's rows at 06:00 CT on
12-25. Session = open to close in UTC (14:30–21:00; 12-24 a half day, to 18:00).

- `dark_pool_prints`, by `ingested_at`, 12-15 to 12-24 (8 sessions, 13,184 to 35,427 rows each):
  worst gap 34.1 s (12-23); every day 18–34 s. `volume`, `nbbo_bid`, `nbbo_ask`,
  `nbbo_bid_quantity` and `nbbo_ask_quantity` were never NULL. So N = max(300 s, 3 × 34 s) =
  **300 s**, and all 5 columns go on the watch list.
- `ws_gex_strike_expiry`, by `received_at`, 12-24 only (half day; 1,248,678 rows, 85 tickers):
  worst gap 15 s (at the open), p99 4 s. `price` and all 24 Greek columns were never NULL. N from
  this day alone = 300 s; the spec's rule still wants one full session (12-28 on) before it is
  final.
- Phase 3 frame gaps, from the Railway minute lines (the logs hold every day from 12-15): over the
  8 sessions from 12-15 to 12-24, `conn2` to `conn5` (the two gex and two net_flow shards) never had
  a session minute with zero frames. So the longest run is 0 and the worst gap is under 120 s, and
  N = max(300 s, 3 × 120 s) = **360 s (6 minutes)** for every in-scope socket. Outside the session
  the net_flow shards do go quiet: the 14:29 minute had zero frames on `conn4` and `conn5` every
  day, which the open + 15 min start of the window already skips.
- Those minute counts include join acks, and Phase 3 counts data frames only. Checked the same 8
  sessions (12-15 to 12-18 and 12-21 to 12-24): no session minute on `conn2` to `conn5` had under
  100 frames, and a connect brings at most 45 acks per shard. So every session minute carried data
  frames, and N stays 360 s.
- `ws_gex_strike_expiry`, by `received_at`, 12-28, the first full session (read the same day,
  16:25 CT): 758,175 rows over 21 tickers, every row with expiry 12-28. The table keeps 0DTE rows
  only, so the count follows the names with an expiry that day: 12-24, the week's last expiry
  before the holiday, had 85; this Monday had AAPL, AMD, AMZN, AVGO, GOOGL, IBIT, IWM, META, MSFT,
  MU, NDX, NVDA, QQQ, RUT, SLV, SMH, SPX, SPY, TLT, TQQQ and TSLA. Worst gap 42.1 s, at the open
  (14:30:43 to 14:31:25 UTC); p99 2.1 s, p99.9 4.1 s. Inside the watch window (from open + 15
  min) the worst was 34.8 s, ending 14:54:28 UTC. `price` and all 24 Greek columns had zero NULLs.
  **Final: gex N = max(300 s, 3 × 42.1 s = 126 s) = 300 s, and all 25 columns stay on the watch
  list.** Units 2a and 2b need no change.
- `ws_flow_alerts` cross-check, by `received_at`, 12-28 session: 33,255 rows, worst gap 16.1 s
  (ending 15:53:37 UTC), p99 6.1 s, p99.9 10.1 s. That matches the 16–18 s (12-14 to 12-16) noted
  beside `FLOW_ALERTS_SILENT_S`, whose 300 s stays more than 18 times the worst gap.
- Phase 0 is complete (plan Task 0, 2026-12-28).

## Open questions, with the defaults the plan uses

1. If a Phase 0 threshold comes out over 15 minutes: stop and ask (rule above).
2. Phase 3's down threshold: 120 s, fixed (not from Phase 0), because the reconnect backoff caps at
   60 s.
