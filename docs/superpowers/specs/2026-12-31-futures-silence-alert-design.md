# Futures-silence alert in uw-stream

**Status:** draft, 2026-12-31 ~21:10 CT. The owner asked for it at ~20:30 CT (AskUserQuestion
"Build it": a short spec first, then code, tests and review, shipped in a futures break).
Review 1 (spec-reviewer, 21:09 CT): revise, 12 findings, all settled by the author (changes
listed under "Review log").

**Goal:** email the owner when uw-stream stops getting futures trades for one of the six roots
(ES, NQ, RTY, ZN, CL, GC) for longer than that root's normal quiet, while the CME session is
open.

## Why

uw-stream is the only live source of futures bars (CLAUDE.md, Architecture). Today a socket
that stays connected but stops carrying futures trades is caught late or never:

- `isFeedStale` in `api/cron/fetch-futures-snapshot.ts` is the only check on futures data. It
  checks ES and NQ only, and only while `isMarketOpen()` (the NYSE cash session). Its email
  needs three failed runs, so a feed that dies at 17:00 CT on a weekday is first reported
  around 08:40 CT the next NYSE day. RTY, ZN, CL and GC are never checked.
- The reconnect-storm alert (`_maybe_alert_storm` in `uw-stream/src/connector.py`) fires only
  on reconnects. A connected but silent socket makes none.
- The silent-shard rule in `uw-stream/src/stuck_sockets.py` leaves the futures socket out:
  `_in_scope` is False for any connector with an `option_trades:` channel, and `conn1` holds
  `futures_trades` plus 41 `option_trades` channels (`Settings.channel_shards`). The trade
  rules see `conn1` only through its option channels, which are quiet outside the cash
  session.
- Rows can't be the signal. From 18:00 to 05:00 CT bars are held and written once an hour
  (`night_window.is_night`, `NightHoldHandler`), and a bar is written only after a later
  minute's print arrives. A check on `futures_bars` would fire every night, and it would wake
  Neon.

## Approaches

1. **A new watcher module over per-root frame stamps (picked).** The futures handler records
   the monotonic time of the last frame per root as frames arrive. A small loop compares
   each root's silence to its limit while `feed_window_start` says a session is on. It needs
   no database, so Neon stays asleep overnight. It stays out of the way of the unpushed
   `feat/net-flow-mirror` branch, which rewrites the silence clock in `stuck_sockets.py`.
2. **Bring `conn1` into the silent-shard rule.** Rejected. That rule judges a whole socket, not
   a root. It runs only in cash hours. It is the code the net_flow mirror branch is changing.
3. **A Vercel cron over `futures_bars`.** Rejected. It wakes Neon all night, it reads hourly
   night writes, and it adds a cron the websocket-over-REST rule argues against.

## Design

### Stamps

- `FuturesTradesHandler.enqueue` (`uw-stream/src/handlers/futures_trades.py`) records
  `time.monotonic()` for the payload's `product` right after the `_TARGET_PRODUCTS` check and
  before `super().enqueue`. The handler keeps a `dict[str, float]` with at most six keys.
- Every frame of a target root counts: outrights of any month, spreads and blocks. The
  evidence below is front-month outright bars only, so counting more frames can only make
  silences shorter. That keeps the limits conservative, and roll week, when the stored
  contract thins out, can't cause a false alarm.
- The stamp is taken before the queue, so a slow flush to Neon can't make a root look silent.
  Queue drops and handler stalls are other alerts' job (Non-goals).

### When it watches

- Only while `market_calendar.feed_window_start(now)` returns an open. That is 17:00 CT on
  D - 1 up to 16:00 CT on trade date D, or 12:15 CT when D is in `EARLY_CLOSE_DATES`. It
  returns None in the daily break, on weekends and for dates in `MARKET_CLOSED_DATES`. The
  module is used as is, with no change.
- A root's silence is `now - max(last frame, window open, watcher start, the root's floor)`.
  Reopening at 17:00 and a redeploy each give every root its full limit before it can alert.
  The floor is set when an alert closes ("The check").
- **Two clocks.** Stamps, the watcher start and floors are `time.monotonic()` seconds.
  `feed_window_start` gives a UTC datetime. Each pass reads both clocks once and moves the
  open onto the monotonic clock:
  `window_open_mono = now_mono - (now_wall - window_open).total_seconds()`.
  `silent_roots` takes `now_mono` and `now_wall` as arguments. Never compare a monotonic
  stamp with `window_open.timestamp()`. `stuck_sockets` keeps the two clocks apart the same
  way.
- NYSE holidays aren't watched. CME runs short sessions on some of them, halting at 12:00 CT
  for most roots. Leaving those sessions out is a blind spot, and it is safe: no false alarm.
  The December cleanup spec accepted the same gap. `CME_FULL_CLOSURE_DATES`
  (`api/_lib/futures-contracts.ts`) is a subset of `MARKET_CLOSED_DATES` by construction, so
  no CME-only closure falls inside a window.
- **Half days.** The window ends at 12:15 CT, and the watcher stops earlier, at 12:00 CT, on a
  trade date in `EARLY_CLOSE_DATES`. The trade date is the open's CT date plus one day.
  - ES's last bar was at 12:14 CT on 2025-11-28 and 2025-12-24 (Databento).
  - ZN may halt at 12:00 CT (unverified). Stopping at 12:00 means a ZN halt can't add to its
    silence.
  - CL and GC trade past 12:00 CT, so their late trading goes unwatched.
  - The cost is 15 minutes unwatched on two days a year.

### Limits

**Rule:** limit ≥ 1.5 × (longest empty run + 2 minutes), rounded up to 5 minutes. An empty
run of N minutes means the real gap between prints was under N + 2 minutes.

**Evidence:** front-month 1-minute bars for all six roots, 07-29 to 11-11-2026, 75 normal
sessions with Labor Day left out. They were measured locally on 12-31 from the front-month
repair file `docs/tmp/futures-repair-0728/front-month-repair-2026-11-13T05-10-59Z.jsonl`.
Those are REST-repaired bars, so they show market quiet, not our own outages.

| Root | Longest empty run (min) | Runs ≥ 5 min | Worst time (CT) | Limit |
|---|---|---|---|---|
| ES | 1 | 0 | — | 5 min |
| NQ | 1 | 0 | — | 5 min |
| GC | 4 | 0 | — | 10 min |
| CL | 5 | 1 | 18:47 (08-26) | 15 min |
| RTY | 9 | 6 | 22:39 (08-11) | 20 min |
| ZN | 17 | 106 | 17:37 (08-18) | 30 min |

- **Databento, ES and NQ.** Over 263 sessions (2025-04-01 to 2026-04-17,
  `ml/data/archive/ohlcv_1m/`), the longest empty run was 1 minute for ES and 2 minutes for
  NQ. A fully dead feed is therefore caught in 5 minutes.
  - NQ's 2-minute run starts at the 17:00 CT open on 2025-04-02. The window-open floor counts
    it as 2 minutes of silence, not 4, so it doesn't raise NQ's limit.
  - The sample also holds a 645-minute run from 2025-11-27 20:45 CT: the CME outage of that
    night. The figures above leave it out.
- **Exchange halts fire this alert.** A CME outage or a circuit-breaker halt is real silence,
  so the email and the README say that silence can be on the exchange's side.
- In all 75 sessions, every root had a bar in the 17:00 CT minute, both Sunday and after the
  daily break. So the exchange side has no slow open.
- **Not covered by the evidence:** late November and December, holiday weeks included.
  Phase 0 checks them.

### The check

- **The loop.**
  - It runs every 30 s.
  - A pass that raises is logged through `rate_limited_log.error` with
    `scope="futures_silence"`, at most one Sentry event a minute, and the loop goes on. That
    scope isn't `stuck_sockets`, so a broken watcher doesn't email through rule 6345235 every
    minute; a new issue still emails once through rule 3176627.
  - It doesn't skip passes after loop lag, unlike `run_stuck_socket_watchdog`. The limits are
    minutes, so a few seconds of lag can't cause a false alarm. A skip would blind the watcher
    while lag lasts.
- **One email per outage.** Each email is an alert, open until every root it named has had a
  frame since it was sent. A root's silence begins at the `max(...)` above. A root that passes
  its limit is in one of two cases:
  - **Its silence began before an open alert was sent:** it belongs to that alert's outage.
    It is held in that alert and logged once at warning, with no email. If two open alerts
    qualify, it is held in the earlier one.
  - **Otherwise:** it is a new outage. The roots in this case at one pass go out in one
    email, which becomes a new open alert.
- **When an alert closes:**
  - A held root that traded meanwhile needs nothing.
  - A held root still quiet gets its floor set to the close. It is watched afresh for a full
    limit, and emailed only if it stays quiet that long.
  - A root named in the email is armed again by its first frame after the send. If it goes
    quiet again, that is a new outage.
- **Examples:**
  1. The whole feed dies at 02:00 CT. ES and NQ email at 02:05 ("ES, NQ"). GC, CL, RTY and ZN
     went quiet before 02:05, so they are held and logged. The feed returns at 02:40 and the
     alert closes. ZN hasn't printed by 02:40, an ordinary ZN quiet: its floor becomes 02:40,
     and it emails only if it's still quiet at 03:10.
  2. UW stops sending ZN at 01:00: email "ZN" at 01:30. The socket then goes silent at 03:00.
     ES and NQ went quiet after the 01:30 email, so they are a new outage: email "ES, NQ" at
     03:05.
- **When the window closes** with alerts open, it logs at info and resets every alert and
  floor. Each session starts clean.
- **At shutdown:** the task sits in `background_tasks`, so `_shutdown` cancels it with the
  other background tasks. It needs no early stop like `stuck_watchdog`'s and no change to
  `_shutdown`'s signature. The drain takes about 35 s, under every limit, so frozen stamps
  can't alert during it.

### What the email says

```python
capture_message(
    "uw-stream futures feed silent: CL, GC",   # the roots, sorted
    level="error",
    tags={"component": "stuck_sockets", "alert": "futures_silent"},
    context={
        "silent_s": {"CL": 912.4, "GC": 655.0},   # per root named
        "limits_s": {"CL": 900, "GC": 600},
        "socket": "conn1",
        "connected": True,               # state.connections[socket]
        "window_open": "2027-01-03T23:00:00+00:00",
        "uptime_s": 5123.0,
        "note": "silence can be on the exchange's side (a CME halt)",
    },
)
```

- **Routing:** Sentry rule 6345235 emails every event tagged `component=stuck_sockets`. It
  was read live on 12-31: trigger `every_event`, filter tag `component eq stuck_sockets`,
  email to issue owners with fallback to active members. It has never fired
  (`lastTriggered: null`), so the email path is unproven (Open question 2).
- Rule 3176627 (new or escalating high-priority issues) may send a second email for a new
  root set. Every `stuck_sockets` alert works that way today.
- Each root set is its own Sentry issue, because the message differs.

### Socket-level overlap

- The watcher doesn't stay quiet while the socket is down. The storm alert needs 5 reconnects
  per shard in the hour, and one down shard backs off to 60 s, so it can take tens of minutes
  or never fire.
- The email carries `connected`, so a down socket reads plainly. A hard outage can send both
  this alert and the storm alert: two emails from two rules, at most.
- In cash hours a stalled `conn1` can also trip the stuck-shard or group rules. Those are
  about the option channels; this one is about futures.

### A log line to verify by

Once per session, when every root has had a frame since the open, it logs at info:
`futures silence watch: every root seen`, with the seconds after the open for each. The
verify-after reads this line.

## Constants

- `FUTURES_SILENCE_LIMIT_S = {"ES": 300, "NQ": 300, "GC": 600, "CL": 900, "RTY": 1200, "ZN": 1800}`
- `FUTURES_SILENCE_CHECK_S = 30.0`
- `FUTURES_SILENCE_HALF_DAY_STOP_CT = time(12, 0)`

All are code constants, not env vars (R7). A test holds the limit keys equal to
`_TARGET_PRODUCTS`.

## Files by phase

**Phase 0: confirm the limits on recent sessions.** Read-only, no code. It runs from 05:00 CT
on 01-01; the blocker until then is no Neon SQL from 18:00 to 05:00 CT.

- Run the SQL in the appendix against Neon. It reads the last 30 normal sessions, trade dates
  about 11-18 to 12-31, with both 2026 half days. It lists each root's five longest empty
  runs of 3 minutes or more, in two groups by `outage`.
- **Outages.** `outage` is true when neither ES nor NQ has a bar anywhere in the run. For an
  ES run that means NQ was empty too, and the other way round. Those runs are our feed, not
  the market, and don't count.
- **Runs that do count, though they may not be market quiet:**
  - A root-specific gap, such as a roll session where the stored contract lags, or a missing
    front month. These can only push limits up, the safe way.
  - ZN on 11-27 or 12-24 with a run at 12:00 CT. That is a ZN halt, and the watcher stops at
    12:00 on half days, so leave it out. Record whether it happened: it settles the
    "ZN halts at 12:00" claim.
- Raise any root whose longest counted run breaks the rule. Record the numbers here.
- A run starting at the 17:00 CT open counts as its length, not length + 2, because the
  window-open floor starts the clock there.
- The push waits for this phase. The code does not.

**Phase 1: the alert.** Branch `feat/futures-silence-alert`, worktree
`.worktrees/futures-silence-alert`.

- Create:
  - `uw-stream/src/futures_silence.py`, holding:
    - a pure `silent_roots(...)`, with now, stamps, window open and watcher start passed in;
    - the alert state;
    - `run_futures_silence_watch(handler, socket_name)`.
  - `uw-stream/tests/test_futures_silence.py`.
- Modify:
  - `uw-stream/src/handlers/futures_trades.py`: the stamp, with its test in
    `uw-stream/tests/test_futures_trades_handler.py`.
  - `uw-stream/src/main.py`: start the loop when `handlers` has a `futures_trades` entry,
    next to `stuck_watchdog` in `background_tasks`, with its test in
    `uw-stream/tests/test_main.py`. The socket name is the connector whose `channels` hold
    `futures_trades`.
  - `uw-stream/README.md`: a section on the alert, and its line in "Not covered".

**Phase 2: ship and verify.**

- Push in a futures break: Fri 01-01 16:00 CT to Sun 01-03 16:45 CT.
- The verify-after is a follow-up file, from Mon 01-04 08:00 CT. That leaves the first
  session a whole night, long past ZN's 30 minutes after the open. It checks:
  - the Sunday "every root seen" line in the Railway logs, with seconds after the open per
    root;
  - no `futures_silent` event since the deploy, or each one explained.

**Data dependencies:** none. No table, migration, env var or API.

**Merge order:** `feat/net-flow-mirror` (unpushed) changes `main.py`, `state.py`,
`connector.py`, `stuck_sockets.py`, `uw-stream/README.md` and `tests/test_main.py`.
- Its session expects to push no earlier than Mon 01-04 16:00 CT, and will rebase onto this
  branch if this one lands first.
- This branch shares three of those files:
  - `main.py`: one task start in `background_tasks`, below that branch's new producer block;
  - `README.md`: a new section;
  - `test_main.py`: new tests.

  Expect small, textual conflicts.

**Phase size:** Phase 1 touches 7 files, over CLAUDE.md's 5 a phase, which memory treats as
soft. Three of the seven are tests, and the change is one feature, reviewed once.

## Tests

- **`silent_roots`:**
  - each root at, just under and just over its limit;
  - the floors: window open, and watcher start after a redeploy;
  - no check outside the window: break, weekend, closed date.
- **`silent_roots`, the clocks:** the wall clock and the monotonic clock far apart, as in
  production (epoch against uptime), with the open converted correctly.
- **`silent_roots`, the half-day stop:** 11:59:30 CT watched, 12:00 CT not.
- **The alert state, one test for each:**
  - Example 1: one email for a dead feed; the thin roots held; ES and NQ resume, but ZN
    doesn't print in that pass; no second email; ZN emails only after a further 30 minutes.
  - Example 2: ZN first, then ES and NQ die; two emails.
  - A named root resumes and goes quiet again while its alert is still open: a new email.
  - Every alert and floor resets when the window closes.
- **A raising pass:** logged with `scope="futures_silence"`; the loop goes on.
- **The capture, asserted by name:** message, level, both tags, the context keys, and
  `connected` false when the socket is down.
- **The stamp:**
  - set for a target root;
  - not set for `MES` or a non-string product;
  - set before the queue, even when the queue is full.
- **`main.py`:** the task starts when `futures_trades` is configured and not otherwise.
- **The info line:** logged once per session, when the sixth root arrives.

## Open questions (with default picks)

1. **Should silence on every root, with the socket connected, force one reconnect of the
   futures socket?** Default: **no**, alert only. A reconnect also drops `flow-alerts`,
   `off_lit_trades` and `futures_blocks` for about 2 s. We have no record of this failure
   happening, and the first real event's `connected` value will show whether a reconnect
   would have helped.
2. **Prove the email path?** Rule 6345235 has never fired. Default: **the owner presses "Send
   Test Notification" on rule 6345235 once**, about 30 seconds. We can't trigger a real event
   from here without a prod `railway run`, which needs the owner's go.

## Non-goals

- Rows reaching Neon: queue drops, handler stalls and flush failures have their own counters
  and alerts.
- Per-root session hours, and CME holiday sessions.
- Showing per-root silence on `/metrics`.
- Retiring `isFeedStale`. It still checks the bars the app reads.

**Not covered:**
- **A wire-format change.** If UW changes its frames so that every one is rejected later (a
  new `sym` shape, for example), the stamps stay fresh while bars stop. Those rejections log
  at warning only. The stamp stays before the queue anyway, so a slow flush can't fake
  silence. The README's "Not covered" list names this.
- **A router backlog.** Stamps are taken when the router dispatches a frame. A receive-queue
  backlog delays them by its length, and the pipeline stats already report that queue.

## Review log

**Review 1** (spec-reviewer, opus, 21:09 CT): revise, 12 findings, all `author`. Changes:

1. **Fixed: an open alert hid later outages.** A root is held in an open alert only if it went
   quiet before that alert was sent. One that goes quiet later is a new outage with its own
   email, so a dead ES/NQ feed can't hide behind an earlier ZN email.
2. **Fixed: a spurious second email after the feed returned.** A held root that is still quiet
   when its alert closes gets a fresh full limit from the close.
3. **Stated: how the two clocks join.** Monotonic stamps against a UTC window open; the
   conversion is written out and tested.
4. **Fixed: Phase 0's outage rule threw out ES's own runs.** A run is now an outage only when
   ES and NQ are both empty across it. The SQL was rewritten to flag that per run.
5. **Noted: two gaps in the Databento evidence.** NQ's 2-minute run sits at the open, so the
   floor caps it. The 2025-11-27 CME outage is left out of the figures. Exchange halts fire
   the alert, and the email says so.
6. **Changed: the half-day stop.** The watcher stops at 12:00 CT, not 12:15 CT, so a ZN halt
   can't add to its silence.
7. **Moved: the verify-after.** It is now Mon 01-04 08:00 CT, a whole night after the first
   open.
8. **Set: the Sentry scope of a failing pass.** It is `futures_silence`, not `stuck_sockets`,
   so a broken watcher doesn't email every minute.
9. **Stated: shutdown.** The watcher stays in `background_tasks` with no change to
   `_shutdown`.
10. **Added to "Not covered": a wire-format change.**
11. **Widened: the merge overlap.** It now names `README.md` and `test_main.py`; the phase-size
    note was added.
12. **Corrected: the Why bullet** on which hours the trade rules cover `conn1`.

Also decided: no loop-lag skip, because a skip would blind the watcher while lag lasts.

## Appendix: Phase 0 SQL

Read-only. Written by the 12-31 investigation; the sessions, minutes and missing parts were
checked on synthetic rows in PGlite, not on Neon. It lists each root's longest empty runs,
flagged by `outage`.

```sql
WITH closed(d) AS (
  VALUES (DATE '2026-01-01'), (DATE '2026-01-19'), (DATE '2026-02-16'), (DATE '2026-04-03'),
         (DATE '2026-05-25'), (DATE '2026-06-19'), (DATE '2026-07-03'), (DATE '2026-09-07'),
         (DATE '2026-11-26'), (DATE '2026-12-25'), (DATE '2027-01-01')
),
early(d) AS (VALUES (DATE '2026-11-27'), (DATE '2026-12-24')),
days AS (
  SELECT g::date AS trade_date
  FROM generate_series(DATE '2026-10-01', (now() AT TIME ZONE 'America/Chicago')::date, INTERVAL '1 day') AS g
),
sessions AS (
  SELECT trade_date, open_ts, close_ts
  FROM (
    SELECT trade_date,
           ((trade_date - 1) + TIME '17:00') AT TIME ZONE 'America/Chicago' AS open_ts,
           (trade_date + CASE WHEN trade_date IN (SELECT d FROM early) THEN TIME '12:15' ELSE TIME '16:00' END)
             AT TIME ZONE 'America/Chicago' AS close_ts
    FROM days
    WHERE EXTRACT(ISODOW FROM trade_date) < 6
      AND trade_date NOT IN (SELECT d FROM closed)
  ) s
  WHERE close_ts <= now()
  ORDER BY trade_date DESC
  LIMIT 30
),
roots(symbol) AS (VALUES ('ES'), ('NQ'), ('RTY'), ('ZN'), ('CL'), ('GC')),
minutes AS (
  SELECT r.symbol, s.trade_date, s.open_ts, m.ts
  FROM sessions s
  CROSS JOIN roots r
  CROSS JOIN LATERAL generate_series(s.open_ts, s.close_ts - INTERVAL '1 minute', INTERVAL '1 minute') AS m(ts)
),
missing AS (
  SELECT m.symbol, m.trade_date, m.open_ts, m.ts,
         m.ts - ROW_NUMBER() OVER (PARTITION BY m.symbol, m.trade_date ORDER BY m.ts) * INTERVAL '1 minute' AS grp
  FROM minutes m
  LEFT JOIN futures_bars b ON b.symbol = m.symbol AND b.ts = m.ts
  WHERE b.ts IS NULL
),
runs AS (
  SELECT symbol, trade_date, MIN(ts) AS run_start, MAX(ts) AS run_end, COUNT(*)::int AS len
  FROM missing
  GROUP BY symbol, trade_date, grp
  HAVING COUNT(*) >= 3
),
flagged AS (
  -- An outage: neither ES nor NQ has a bar anywhere in the run. For an ES run the ES bars
  -- are missing by definition, so this asks whether NQ was empty too, and the other way round.
  SELECT r.*,
         NOT EXISTS (
           SELECT 1 FROM futures_bars b
           WHERE b.symbol IN ('ES', 'NQ')
             AND b.ts BETWEEN r.run_start AND r.run_end
         ) AS outage
  FROM runs r
),
ranked AS (
  SELECT f.*,
         ROW_NUMBER() OVER (PARTITION BY symbol, outage ORDER BY len DESC, run_start) AS rank
  FROM flagged f
)
SELECT symbol, outage, rank, trade_date,
       run_start AT TIME ZONE 'America/Chicago' AS start_ct,
       len,
       (SELECT COUNT(*) FROM sessions)        AS sessions,
       (SELECT MIN(trade_date) FROM sessions) AS first_date,
       (SELECT MAX(trade_date) FROM sessions) AS last_date
FROM ranked
WHERE rank <= 5
ORDER BY symbol, outage, rank;
```

- **Reading it:** up to five rows per root and `outage` value. A root missing from the output
  had no empty run of 3 minutes or more.
- **Changed after review 1:** this version was rewritten to list runs with the outage flag.
  The earlier version grouped by session hour. The `sessions`, `minutes` and `missing` parts
  are unchanged from the one checked on PGlite; the new parts haven't run yet.
