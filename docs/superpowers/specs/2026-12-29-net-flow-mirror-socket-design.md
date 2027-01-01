# Net flow mirror socket for SPX, SPXW, SPY and QQQ

**Goal:** join the `net_flow` channels of the four tickers that feed `flow_data` (SPX, SPXW, SPY,
QQQ) on a second socket too, so a drop of their one socket no longer loses ticks for good.

**Owner decision (2026-12-29, dialog "Back up the 4"):** chosen over "Accept the loss" (it stays
under the repair's 1% floor) and "Repair every differing minute" (rewrite from REST after the
close). Fixes the drops only; the other mismatched minutes are out of scope (see Not in scope).

**Owner decision (2026-12-29, dialog "Shadow first"):** the backup copies are compared, not
written, until clean shadow sessions and the owner's yes to `live` (§3, "Shadow, then live").

## Why

uw-stream joins every `net_flow:` channel once. In production the 87 of them sit on two sockets,
`conn4` (`net_flow:AAOI` … `net_flow:OKLO`) and `conn5` (`net_flow:ORCL` … `net_flow:XOM`, then
`net_flow:SPX`), so all four `flow_data` tickers are on `conn5` (boot line "connecting to WS",
2026-12-29 22:02 UTC). UW replays nothing after a drop. The ticks sent between a drop and the rejoin,
about 1–3 s, never reach `ws_net_flow_per_ticker`. Each tick is a signed delta, so a lost tick can
move a minute's sum either way. The `flow_data` rows `spy_flow` and `qqq_flow` are written from
those ticks today; `spx_flow` is in shadow. The daily repair (`classifyShortMinutes` in
`api/_lib/net-flow-repair.ts`) does not fix such a minute: it is not short, because the outage is
under `SHORT_GAP_S` (10 s).

Checked 2026-12-29 (verifier, against Railway logs and the saved REST and websocket minutes):

| Check                                                           | Result                                                                                                                                 |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `conn5` reconnects in regular hours, 10 sessions 12-15 to 12-29 | 20, each on a minute where the summed SPX + SPXW websocket differs from REST (21 minutes: a reconnect near a minute edge touches both) |
| Base rate of such minutes                                       | 49 of 3,720 (1.3%)                                                                                                                     |
| `conn4` (control, none of the four tickers)                     | 3 of 27, each within about 6 s of a `conn5` reconnect                                                                                  |
| SPY and QQQ, 12-15                                              | exactly 2 differing minutes each, both at that day's `conn5` reconnects                                                                |
| Size                                                            | a reconnect minute moved a day's total by at most 1.0% (SPX calls, 12-28), otherwise 0.75% or less, usually 0.2% or less               |
| `conn8` down within 6 s of a `conn5` reconnect                  | 2 of 20: 12-17 13:01 CT (+2.7 s) and 12-28 09:10 CT (−3.0 s, a drop of every socket)                                                   |

The `conn8` row counts all three logged disconnect lines ("WS connection unavailable", "WS transport
error", "WS closed cleanly, reconnecting after grace"; Railway, `shard=conn8`, same range). The last
two add only two `conn8` clean closes outside regular hours.

So a mirror on `conn8` would have covered at most 18 of the 20 reconnects ("at most": `Connector.run`'s
catch-all path reports a drop to Sentry with no log line, and those weren't counted). The 12-28 09:10 drop, likely
the 1.0% case, is one it can't help. The trade-socket forced reconnect (`stuck_sockets`, live since
2026-11-14) never fired in that range (no "forcing reconnect" line); when it does, it adds some
`conn8` downtime.

## Design

### 1. Which channels

`net_flow:<T>` for each `T` in a new constant `NET_FLOW_MIRROR_TICKERS` in
`uw-stream/src/config.py`: `SPX`, `SPXW`, `SPY`, `QQQ`. A test pins it to the union of the
values of `NET_FLOW_SOURCES` in `uw-stream/src/rollups.py`, so a new `flow_data` source can't be
added without its mirror (config can't import rollups: rollups imports config). Only a channel
that `channels` already holds is mirrored.

### 2. Where they go (`Settings.channel_shards`)

The socket budget is tight. UW allows 10 sockets per token (`UW_MAX_CONNECTIONS`), and production
uses 9. Once the IV feed ships (branch `feat/uw-iv-stream`, planned Thu 2026-12-31 16:00 CT), its
three channels fill `conn5` to 45 (`SNAPSHOT_FAMILIES`, test
`test_iv_channels_fold_onto_conn5_and_move_nothing_else`). That leaves 1 free slot on `conn3`, 4 on
`conn8` and 44 on `conn6`. `conn6` can't take them: the Periscope handler forces reconnects of its
socket and binds only when the shard holds nothing else (`_bind_periscope_reconnect` in
`uw-stream/src/main.py`).

Rule, after the `option_trades` mirror shards are appended:

- The mirror channels go as one group onto the first `option_trades` mirror shard with room for
  all of them. In production that is `conn8`, 41 → 45.
- Otherwise (the `option_trades` mirror is off, or no mirror shard has room) they are left out.
  There is no shard of their own: it would hold only channels that another socket holds too, so
  the silent-socket rule (§4) could judge neither socket by them.
- No change to any other shard, so every other `conn` number and channel set stays as it is.

`channel_shards` is a property that runs several times (at import, in `_validate_shard_count`, in
`main._run`, in `Connector._maybe_alert_storm`), and `Settings()` is built before `init_sentry`.
So it decides without logging. A derived property, `net_flow_mirror_tickers`, gives the tickers
whose `net_flow:` channel the layout put on two shards (empty when the mirror is off or left out).
When the switch is not `off` and that set is smaller than the constant's tickers whose `net_flow:`
channel is in `channels` (so a `WS_CHANNELS` without them, such as the local default
`flow-alerts`, alerts nothing), `main._run`, after `init_sentry`, makes one call to
`sentry_setup.capture_message("uw-stream net_flow mirror skipped", level="error", tags=…)` with the
socket count and the shard sizes. That one call writes the ERROR line and files the event
(`init_sentry` sets `LoggingIntegration(event_level=None)`, so a log line alone files none). Tags:
`component=stuck_sockets`, which Sentry Alert 6345235 emails (README "Who gets the email"), and
`alert=net_flow_mirror_skipped`. The service then starts without the mirror. _My call:_ a missing safeguard must never stop every
feed, which a failed boot does (the uw-iv-capture rollback notes).

Why a mirror shard: a drop there costs nothing by itself, because its primaries still deliver. So
mixing two families on it doesn't break the reason shards are family-contiguous. `socket_stats.twin_map`
pairs sockets by their `option_trades:` channels only, so `conn1`/`conn8` stay twins, and
`net_flow` frames are not trade frames, so the twin-silence and stuck rules see nothing new. When
`stuck_sockets` forces a reconnect of `conn8`, the mirror reconnects with it, while `conn5` still
carries the ticks.

Switch: `ws_redundant_net_flow` (env `WS_REDUNDANT_NET_FLOW`), beside `ws_redundant_option_trades`,
with three values (owner decision 2026-12-29, "Shadow first"):

- `off`: the layout is exactly today's.
- `shadow` (the default): the layout as above, but the mirror's copies are only compared, never
  written (§3, "Shadow, then live").
- `live`: the mirror's copies go through the handler, which keeps one copy of each tick.

Reason for the knob (R7): the mirror is promoted, or undone, by setting a Railway variable with no
code change, if UW handles a channel joined on two sockets differently for `net_flow` than for
`option_trades`. A change restarts uw-stream, so it is made in a uw-stream window. It goes in the
README's variable table. "Switch on" below means `shadow` or `live`. The value is read
case-insensitively; any value but the three reads as `off`, and `main._run` files one error event
(`uw-stream WS_REDUNDANT_NET_FLOW not understood`, tags `component=stuck_sockets`,
`alert=net_flow_mirror_bad_setting`) after `init_sentry`, because a typo must not stop the feeds
from booting.

### 3. Dropping the second copy (`NetFlowHandler.enqueue`)

Each mirrored tick then arrives twice. The flush would already keep one row of an identical copy:
since the same-millisecond fix (`docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md`,
live 2026-12-31), `NetFlowHandler._flush` drops an exact repeat (same ticker, millisecond and four
amounts as the columns store them) and counts it in `same_ms_repeats`, under
`ON CONFLICT (ticker, ts) DO NOTHING` (`_CONFLICT_COLS`, index `ws_net_flow_per_ticker_cov_uq`). The
handler drops the copy before its queue anyway, the way `OptionTradesHandler.enqueue` does, for two
reasons:

- `dupes_dropped` shows that both sockets deliver, and `single_copy` counts ticks only one socket
  delivered, live, with nothing to run by hand. Not every single is a save: a tick `conn8` missed
  while `conn5` delivered it counts too (the `HandlerMetrics` docstring says the same for trades).
- The key is the whole tick: `ticker`; the time `_transform` stores (the first of `_TIME_KEYS`,
  `time`, `tape_time`, `timestamp`, that parses, so a renamed stamp doesn't collapse keys); and
  `net_call_prem`, `net_put_prem`, `net_call_vol`, `net_put_vol`. Only an identical copy is
  dropped. Two different ticks stamped in the same millisecond both reach the flush, which stores
  the second one microseconds later (the same-millisecond fix). So does a `conn8` copy whose
  amounts differ from `conn5`'s: in `live` it would be stored as a second tick and counted twice.
  That is why `live` waits for shadow results showing the copies carry equal amounts ("Shadow,
  then live", below).

Only payloads whose `ticker` is in `settings.net_flow_mirror_tickers` (§2) are keyed: the tickers
the layout actually mirrored, not the switch. Other tickers, or all four when the mirror was left
out, have no second copy, and keying them would count every tick as a single.

**Copy-mismatch alarm.** If UW stamps, batches or coalesces `net_flow` per connection, for every
tick or only some, the differing copies both pass the key and both land under different `ts`, so
`spy_flow` and `qqq_flow` drift up, up to double for the session. Every differing copy counts as
two singles, so the alarm reads `single_copy`. At each dedupe log interval (300 s) the handler
judges the interval only if all of these hold:

- it lies inside the regular session (`market_calendar.session_bounds`, the bounds
  `stuck_sockets` uses): overnight ticks are sparse, and `flow_data` is built from regular hours;
- the keys retired in it number 20 or more;
- every shard holding a mirrored channel (today `conn5` and `conn8`) stayed connected from the
  start of the oldest key generation retired in the interval to its end: connected now in
  `state.connections`, and no shard's `socket_stats` `session_started_at` in that span. Rotation
  is lazy, so a key can retire well over 120 s after it was seen; the span is read from the
  generations, not assumed;
- no frame was dropped for load in it: neither the comparison's queue (shadow) nor the shared
  receive queue (`state.receive_queue_drops`) moved. A primary copy evicted from the receive
  queue would otherwise read as a mismatch.

A judged interval whose singles are 1% or more of its retired keys fires the alarm.

Then it files one event through `sentry_setup.capture_message("uw-stream net_flow copies do not
match", level="error", tags={"component": "stuck_sockets", "alert": "net_flow_mirror_mismatch"})`
with the interval's tick, duplicate and single counts, and in `shadow` the split into `conn5`-only
and `conn8`-only. Alert 6345235 emails it. Nothing more is
filed until a judged interval is under 1%. The all-or-nothing
case (no copy ever matches, or UW delivers to only one socket) is 100% singles, so it is caught too.
It can also fire when the copies are fine. A socket that stays connected but goes quiet for a few
seconds (1% of an interval is about 3 s of one socket's ticks) leaves one-sided singles, and they
retire before `stuck_sockets` judges the socket silent at 360 s. In `live` those singles are the
ticks the mirror saved. In `shadow` the split tells the cases apart: copies that differ raise
`conn5`-only and `conn8`-only about equally, while a delivery gap raises one side. In `live` there
is no split and one event goes out while the share stays up, so the README's triage reads the
`judged` dedupe lines after it. If they stay at 1% or more with no `uw-stream socket silent` or
`uw-stream trade socket stuck` event, it sets `shadow`, whose split tells differing copies from a
delivery gap. _My call:_ the sum rule stays in both modes. A false alarm costs a look; a missed
double count costs rows that can't be cleaned up.

_My call:_ 20 keys and 1%. Evidence: on 2026-12-29 the trade mirror's dedupe logged 0 singles
against 2.6M duplicates across the session with both its sockets up, and the receive queue dropped
nothing in any session 12-15 to 12-29 (`receive_queue_dropped` on the pipeline minute line).

**Shadow, then live.** No probe can settle this before shipping. The 10th socket under
`UW_MAX_CONNECTIONS` is free, but UW drops connections when one token connects from two machines,
so a probe would have to run inside the uw-stream service itself, which is a deploy. And in `live`,
copies that don't match can't be cleaned up after the alarm: the rows carry no socket name, and the
repair rewrites only short minutes. So the mirror ships in `shadow` (owner decision 2026-12-29):

- The mirror shard's connector sends the frames of the mirrored channels (raw text starting
  `["net_flow:<T>"` for a mirrored `T`, spotted the way `socket_stats.on_frame` spots trade frames)
  to the net-flow handler's comparison, never to the receive queue. Nothing `conn8` receives for
  them is written. The receive loop stays a `put_nowait` with no parsing; the comparison parses
  off it. Their join acks and error frames don't reach the router either. In `shadow` the
  mirror connector leaves the four out of the `subscribed` flags: its joins don't reset them, and
  its re-join pass and join report skip them. The comparison counts their acks and logs their
  error frames, and anything it can't parse, rate-limited. So `conn5`'s flags, re-joins and join
  report behave exactly as today. Without this, an ack from `conn8` could mark a join `conn5` lost
  as done (the flag is per channel name), and since `conn8`'s copies aren't written in `shadow`,
  that ticker's rows would stop until `conn5`'s next reconnect. A join `conn8` loses in `shadow` is
  not re-sent; that ticker then shows only `conn5` copies, which the alarm reports.
- The comparison keys `conn5`'s copies (written as today) and `conn8`'s copies with the same key
  and window as the dedupe. It counts copies seen from both sockets, from `conn5` only and from
  `conn8` only, and logs them every 300 s as "net_flow mirror shadow".
- The copy-mismatch alarm runs on these counts: the share is `conn5`-only plus `conn8`-only over
  the interval's retired keys, judged the same way, with the same event, its message ending
  "(shadow)". A frame the comparison's queue had no room for is dropped and counted. The
  "net_flow mirror shadow" line carries the interval's shadow drops, receive-queue drops and
  whether the interval was judged.
- A **clean shadow session**: at least 50 judged intervals in regular hours (25 on a half day),
  every one under 1%, and copies matched in each. Fewer judged intervals means the session
  proves nothing either way: it is neither clean nor a failure. _My call:_ after 3 clean shadow
  sessions, the owner is asked (AskUserQuestion) whether to set `live`. That change is made in a
  uw-stream window.
- **Equal amounts before `live`** (the same-millisecond fix's Rollout, 2026-12-30). In `live` a
  `conn8` copy whose amounts differ from `conn5`'s is stored as a second tick (§3), so the `live`
  question also needs the shadow results to show the copies carry equal amounts. A differing copy
  shows in `shadow` as one `conn5`-only and one `conn8`-only single in the same interval; a
  delivery gap raises one side only. _My call:_ the question carries, for the 3 clean sessions,
  every judged interval with no `conn5` or `conn8` reconnect in which both `primary_only_interval`
  and `mirror_only_interval` are above 0. `live` is recommended only when there are none; with any,
  the owner decides with those intervals in front of them. No count or threshold in code changes.
- In `shadow`, `conn8` never stamps the four channels (its frames for them don't reach the
  router), so §4 matters only once `live` is set. It ships anyway, in Phase B. As built, §4's
  rule applies in `shadow` too (`stuck_sockets._shared_channels` reads each connector's channel
  list), so in `shadow` `conn5`'s silence clock also runs on its 38 other `net_flow` channels
  only. The final review judged them enough.

The two-generation mechanism (`_seen` / `_seen_prev`, `_rotate`, `_DEDUPE_ROTATE_S` 60 s,
`_DEDUPE_LOG_INTERVAL_S` 300 s, the `dupes_dropped` / `single_copy` counters on `HandlerMetrics`,
the interval log line, the `<handler>.dedupe_keys` gauge) moves out of
`uw-stream/src/handlers/option_trades.py` into one class in a new `uw-stream/src/mirror_dedupe.py`.
Both handlers use it. The move changes no behavior for `option_trades` or the Interval B/A
subclasses that inherit its `enqueue`:

- Unchanged: the counters, the log message "option_trades redundant-socket dedupe" and its fields,
  and the gauge names `option_trades.dedupe_keys` and `option_trades:SPXW.dedupe_keys`
  (`test_health.py` and `test_interval_ba.py` pass unchanged).
- May change: `tests/test_option_trades_dedupe.py` patches `mirror_dedupe.monotonic` instead of
  `handlers.option_trades.monotonic`, and reads the generations through the dedupe object instead
  of `handler._seen` / `handler._seen_prev`. Its assertions stay. No clock parameter is added
  for tests (R3).

Net flow logs "net_flow redundant-socket dedupe" with the same fields and registers
`net_flow.dedupe_keys`. The `HandlerMetrics` docstring in `uw-stream/src/state.py`, which says the
two counters stay 0 for every other handler, names net flow too.

### 4. The silent-socket rule (`stuck_sockets._newest_data`)

Tier 2b's shard rule judges a non-trade socket silent when none of its channels has had a data
frame for `SHARD_SILENT_S` (360 s). The stamp it reads, `ChannelMetrics.last_data_at`, is kept per
channel name (`Router.dispatch`), not per socket, and the receive queue carries no socket name.
Its docstring states the premise this change breaks: "only `option_trades:` channels are on two
shards". With the mirror, `conn8`'s copies keep stamping `net_flow:SPY`, `QQQ`, `SPX` and `SPXW`.
If `conn5` stays connected but UW stops sending on it, its clock never ages: no forced reconnect,
no `socket silent: conn5` event, and the other 38 `net_flow` tickers on it stay dark until the
socket drops on its own. The rollups' `net_flow_stale` alarm doesn't catch it either, since the
four stay fresh.

Rule, the same one the IV branch added for `SNAPSHOT_FAMILIES` (commit d990cb128): on a socket
that also holds a channel no other socket holds, a channel joined on another socket too doesn't
count toward its clock. The set of such channels comes from the connectors' channel lists. Today
that set holds only `option_trades:` channels, which sit on trade shards the rule doesn't judge,
so the change does nothing until the mirror ships. The invariant text changes with it: the
`_newest_data` and module docstrings, the README's silent-socket section, and the Tier 2b spec's
Phase 3 item 4 (`docs/superpowers/specs/2026-12-24-uw-stream-tier2b-design.md`).

### 5. README

- `uw-stream/README.md` shard table: the `conn8` row gains "+ the 4 `net_flow` mirrors".
- "Mirror sockets": a paragraph on `net_flow`, shadow and live, the copy-mismatch alarm and the
  variable.
- Variable table: `WS_REDUNDANT_NET_FLOW`.
- Known limits: the `subscribed` flag is per channel name (`Connector._report_join`), so in `live`
  `conn8`'s ack hides a lost join of one of the four on `conn5`, as it does for the trade mirror
  today, where the mirror's copies are written; the subscription watchdog then can't see it. In
  `shadow` the mirror leaves the four's flags alone (§3), so that can't happen, but a join `conn8`
  loses isn't re-sent. The alarm triage (§3) goes beside the copy-mismatch alarm.

## Phases

Phases on one branch, all pushed together in one uw-stream window. A and B change no behavior on
their own.

- **A. Extract the dedupe.** `uw-stream/src/mirror_dedupe.py` (new),
  `uw-stream/src/handlers/option_trades.py`, `uw-stream/tests/test_option_trades_dedupe.py`, a new
  `uw-stream/tests/test_mirror_dedupe.py`.
- **B. The silent-socket rule.** `uw-stream/src/stuck_sockets.py`, `uw-stream/tests/test_stuck_sockets.py`,
  the README's silent-socket section, the Tier 2b spec's invariant line.
- **C1. The layout.** `uw-stream/src/config.py` (constant, switch, `channel_shards`,
  `net_flow_mirror_tickers`), `uw-stream/src/main.py` (the skipped alert),
  `uw-stream/tests/test_channel_shards.py`, `uw-stream/tests/test_main.py`, and the README's
  variable-table row (R7: a new variable is documented in the commit that reads it). The default
  stays `off` here and becomes `shadow` in C2, with the frame routing, so no commit ever writes
  the mirror's copies unchecked. The `_settings` helper in `test_channel_shards.py` sets it `off`
  unless a test asks, so today's exact-layout tests and the IV branch's `TestIvChannelFold` keep
  passing. The `test_main.py` boot tests join no `net_flow:` channel, so the skipped alert stays
  quiet for them.
- **C2. Shadow and live.** `uw-stream/src/handlers/net_flow.py` (dedupe, shadow comparison,
  copy-mismatch alarm), `uw-stream/src/connector.py` (sending the mirror shard's mirrored frames to
  the comparison in `shadow`, and leaving their `subscribed` flags alone), `uw-stream/src/main.py`
  (the shadow wiring), `uw-stream/src/state.py` (the `HandlerMetrics` docstring), the net-flow
  handler, connector and `main` tests. The default
  becomes `shadow` here, in the commit that adds the frame routing, and the README's variable row
  with it.
- **D. README.** `uw-stream/README.md`: shard table, Mirror sockets, known limits, "Who gets the
  email".

Order and window:

- Build it on `origin/main` after the IV stream half and Tier 2b unit 3 are pushed. Both change
  `channel_shards`, `stuck_sockets` or their tests, and §2 and §4 assume their code.
- Push in a uw-stream window, the earliest after Thu 12-31 being **Fri 2027-01-01 16:00 CT**
  (Friday 16:00 to Sunday 16:45 CT). The first session is Mon 01-04.

Review tier: Strict, and an owner read before the push. _My call:_ the change alters what lands in
`ws_net_flow_per_ticker`, which the `spy_flow` and `qqq_flow` rows are summed from.

## After it ships

- Boot "connecting to WS": `conn8` lists the four `net_flow:` channels; 9 sockets; no `net_flow
mirror skipped` event.
- In `shadow` (from the first session after the push): "net_flow mirror shadow" lines show copies matched every interval
  in regular hours, `conn5`-only and `conn8`-only about 0 in intervals with no `conn5` or `conn8`
  reconnect, and no `net_flow copies do not match (shadow)` event. Rows and minutes are unchanged
  from today. After 3 clean shadow sessions, the owner is asked about `live`.
- In `live`: "net_flow redundant-socket dedupe" lines: `dupes_dropped` moves every interval in
  regular hours; `single_copy_interval` stays about 0 in intervals with no `conn5` or `conn8`
  reconnect; no `net_flow copies do not match` event. The checks below start with `live`.
- Minutes that differ from REST with no reconnect stay at or below today's rate (28 of 3,720 SPX
  minutes, 12-15 to 12-29).
- At each `conn5` reconnect in regular hours, `single_copy` rises. The pass bar: every such
  reconnect with no `conn8` drop within 6 s (any of the three disconnect lines) leaves its minute
  matching REST on all four sums (`ncp`, `npp`, net call volume, net put volume) for SPY, QQQ and
  SPX + SPXW, over the first 5 sessions that have one. A miss means the mirror may not be covering
  the drop. First look at `single_copy` at that reconnect: a minute can differ for the unexplained
  reason too (about 0.75% of SPX minutes). Stop and look before calling it done. The daily net-flow
  check-up reads this with the scratch script `docs/tmp/net-flow-repair/reset-minute-check.mjs`
  (`<SPY|QQQ|SPX> <day>…`) in the main checkout (gitignored, not in the worktree), plus the Railway
  disconnect lines for `conn5` and `conn8`. Its baseline run before the mirror, 12-15 to 12-29:
  SPX 0 of 18 eligible reconnects match, SPY 0 of 2 and QQQ 0 of 2 (the saved SPY and QQQ data
  end 12-16).

## Not in scope

- The other 28 of 49 differing SPX minutes, which have no reconnect. One example is 2026-12-29
  14:26 CT, where the websocket shows $2.83M more call premium than REST. The queued test (rows
  attempted vs rows landed) pointed at `ON CONFLICT (ticker, ts)` dropping different
  same-millisecond ticks; that got its own spec,
  `docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md`, live 2026-12-31.
- Mirroring the other 83 `net_flow` tickers. No `flow_data` row is built from them, and a full
  `conn5` mirror needs a 10th socket.
- Drops of every socket at once, and drops where `conn8` is down too.
- A per-socket data stamp. The receive queue carries no socket name; §4's rule is enough while the
  only shared non-trade channels sit on a trade shard.

## Open questions (defaults picked)

1. Mirror only the four, or all of `conn5`? **Default: the four** (socket budget, above).
2. When the group fits on no `option_trades` mirror shard: boot without it and alert, or fail the
   boot? **Default: boot without it.**
3. Ship window. **Default: Fri 01-01 16:00 CT onward,** after the IV stream half lands.
4. Write the backup copies from the first session, or watch them first? **Decided by the owner
   2026-12-29: shadow first** ("Shadow first", chosen over "Live from the start"). See §3, "Shadow,
   then live". In `live` from the start, copies that don't match would have skewed `spy_flow` and
   `qqq_flow` from the open until the alarm and a restart, with no cleanup for the rows written.
