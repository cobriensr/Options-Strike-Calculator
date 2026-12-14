---
status: Draft
date: 2026-12-14
owner-decision: "yeah" (2026-12-14 00:23 CT) to "If UW changed its timestamp format and every row started failing the guard … do you want that to page you?"
---

# uw-stream: page the owner on a mass timestamp rejection

## Goal

When a uw-stream handler starts dropping rows because their UW timestamp is missing or implausible, the owner gets an email: within about a minute for a busy handler, at most once per handler per day.

## Why

Since 2026-12-14 every handler runs UW stamps through `utils/timestamps.parse_timestamp` and drops a row whose stamp is missing, unparseable, before 2000-01-01 or more than 5 minutes ahead of the clock. Each drop logs one rate-limited WARNING (`rate_limited_log.warning`, kinds such as `missing_executed_at`) and nothing else: `logger_setup` files no Sentry event for a WARNING. So if UW changed a stamp's unit or name, the affected table would stop filling with only log lines to show for it. (futures_blocks is the exception for a rename: its stamps are optional, so an absent one is stored as NULL rather than rejected.)

**Baseline.** The Friday 2026-12-11 session logged no "missing" rejection from any handler (Railway deployment `4739319c`, a search for "missing" over 14:00–21:14 UTC).

- For futures_trades, futures_blocks and periscope that is a measurement of this very window: they have used `parse_timestamp` since before 12-11 (futures since b508cf114, 2026-10-29), and their rejection messages contain "missing". Their rate was zero.
- For the other five handlers the 12-11 code rejected only absent or unparseable stamps, so their rate for the plausibility window (before 2000 or ahead of the clock) is unmeasured. UW does send `executed_at: 0` on some frames: D13 in `docs/superpowers/specs/uw-api-ws-alignment-2026-10-23.md` found 298 `ws_flow_alerts` rows dated 1970. For flow alerts the `end_time` fallback saves those only if their `end_time` is good, which no check has looked at.
- The 2026-12-14 production checks measure the old rate for those five: stamps before 2000 or in the future in `ws_option_trades`, `ws_gex_strike_expiry` and `dark_pool_prints`; `ws_flow_alerts` rows dated 1970 whose `raw_payload` `end_time` is also outside the window, per day; and `ws_net_flow_per_ticker` rows with `ts` before 2000 or more than 5 minutes after `received_at`. `bad_stamps` on `/metrics` measures the live rate after the first session.

## Today's code (read 2026-12-14)

- **Rejection sites.** Each returns None from `_transform` after one `rate_limited_log.warning`:
  - `handlers/option_trades.py`, `OptionTradesHandler._transform`, kind `missing_executed_at`. The Interval B/A handlers (`interval_ba.py`, `option_trades:SPY`, `:SPXW`, `:QQQ`) call it through `super()._transform`, each under its own `self.name`.
  - `handlers/flow_alerts.py`, kind `missing_executed_at`. It is reached only when `executed_at` and `end_time` both fail; a bad `executed_at` with a good `end_time` falls back silently.
  - `handlers/net_flow.py`, kind `missing_time`.
  - `handlers/gex_strike_expiry.py`, kind `missing_timestamp`.
  - `handlers/off_lit_trades.py`, kind `missing_executed_at`.
  - `handlers/futures_trades.py`, kind `bad_executed_at`.
  - `handlers/futures_blocks.py`, `_opt_time` raises `_BadFieldError(field)` for a present but bad stamp (`executed_at`, `reported_at` and `quote_ts` all go through it; an absent one is None, stored as NULL), and `_reject_bad_field` logs `bad_<field>` and sends one Sentry warning per field per process (`tags={"component": "handler", …}`). No workflow filters on that tag.
  - `handlers/periscope.py`, `_reject_frame("bad_timestamp", …)`. This rejects a frame, not a row.
- **Counters.** `state.HandlerMetrics` has per-handler cumulative counters (`drop_count`, `lost_rows`, `filtered`, …), reached through `state.handler(name)` and listed one by one in `health.py`'s `/metrics` body under `handlers`. There is no rejection counter.
- **The per-minute Sentry reporter.** `drop_reporter.run_drop_reporter` wakes every `_REPORT_INTERVAL_S = 60` s. `_report_new` diffs each handler's `drop_count` and `lost_rows` against `_Reported` and sends one `capture_message(…, level="warning", tags={"component": "backpressure", …})` per handler with new drops. It runs one more pass when shutdown cancels it.
- **Routing.** All services report to the one Sentry project `sentry-emerald-desert` (org `no-org-jc`), and alert workflows pick events out by tag (listed 2026-12-14 with `MSYS_NO_PATHCONV=1 sentry api /api/0/organizations/no-org-jc/workflows/`; without the variable Git Bash rewrites the path). Rule 6347141 matches every `component=backpressure` event, and rule 6476937 every event whose `alert` tag starts with `periscope_`. Each workflow also has an action interval, `config.frequency` in minutes (6347141: 5, 6476937: 30, 6345239: 60): once it has emailed for an issue, later events of that issue within the interval send nothing.
- **Grouping.** `sentry_setup.capture_message` groups by message text, or by template when `params` are given; `_before_send` sets a fingerprint only for transient DB errors. Tags do not split an issue. So events that share a message (or a template) share one issue and one throttle, whatever their `handler` tag.
- No workflow filters on `component=handler`, `component=rollups` or any stamp alarm. Workflow 3176627 emails a new or existing high-priority issue of any component except `cron_health`, so an error-level issue Sentry ranks high may reach the owner that way; which priority a given issue got is unchecked.

## Design

1. **Count.** Add `bad_stamps: int = 0` to `HandlerMetrics`: rows (frames, for periscope) a handler dropped because no usable timestamp was left. Each rejection site above does `state.handler(self.name).bad_stamps += 1` beside its warning. In futures_blocks, count when `bad.field` is one of the fields `_opt_time` parses (`executed_at`, `reported_at`, `quote_ts`), not for a bad `price` or `trade_id`. A flow alert saved through the `end_time` fallback is not counted.
   - **The unit is what `_transform` sees, not distinct rows.** UW re-delivers every futures print 2–11 times (the `futures_trades.py` module docstring), and the (contract, trade_id) dedupe runs in `_ingest`, after `_transform` has rejected the stamp: one bad print counts 2–11. Every frame of a Periscope snapshot shares one `timestamp`, and a snapshot is about 17 frames: one bad snapshot counts about 17. The `HandlerMetrics` docstring and the README say so.
2. **Show.** `/metrics` lists `bad_stamps` in each handler's row, after `filtered`.
3. **Alarm.** The reporter keeps, per handler, a record `(day, baseline, alarmed)`. At boot every record is `(the boot pass's ET date, 0, False)`: the counters start at 0 with the process, so rejections before the first pass count toward the boot day. Each pass, per handler, in this order:
   1. **Check the record's day.** If `bad_stamps − baseline` has reached `BAD_STAMP_ALARM_MIN = 10` and `alarmed` is False, send the event below and set `alarmed`.
   2. **Roll.** If the pass's ET date (`America/New_York`) is later than the record's day, the record becomes `(the pass's date, bad_stamps, False)`.

   So the first pass after ET midnight still checks the day before with everything rejected up to that pass (a burst at 23:59:50 ET counts toward the day it happened in), and only then starts the new day from the current total. The event:
   `capture_message(f"uw-stream {name} rejected timestamps", level="warning", tags={"component": "stamp_guard", "handler": name}, context={"day": <record's day, ISO>, "rejected_that_day": <bad_stamps − baseline>, "rejected_since_last_pass": <delta>, "rejected_total": <total>})`
   with no `params`.
   - The handler name is in the message text, so each handler is its own Sentry issue with its own action interval (see Grouping). The names are the closed set built at boot, so the issues and the per-handler record stay bounded (R1).
   - The final pass on cancel checks stamps too. A restart starts the counters at 0 and forgets the day's alarm, so it can send one more.

4. **Route.** A new Sentry workflow, "uw-stream: rejected timestamps (every event)": trigger `every_event`, filter `tagged_event` `component` `eq` `stamp_guard`, action email to user 4340311, detector 6809981 (the issue stream detector rule 6476937 uses), action interval `config.frequency` 0. The code's cap already holds it to one email per handler per day.
5. **Route the rollup alarms too.** A second workflow, "uw-stream: rollup alarms (every event)", filter `tagged_event` `component` `eq` `rollups`, the same action, detector and interval 0. `rollups.fire_once` caps those at one per alarm, source and session, but groups by template, so two sources of one alarm share an issue: a non-zero interval would swallow the second. No pass is on yet, so it stays quiet until Task 8 of `docs/superpowers/plans/2026-12-13-retire-ws-duplicated-crons.md`, which needs this rule.
   - If Sentry refuses interval 0 on an issue-stream workflow, use the smallest interval it accepts and record it. Two stamp handlers still email apart (separate issues). For rollups, give each `fire_once` event a fingerprint of (template, source) in `rollups.py` instead, so each source is its own issue; that becomes a Phase 3 item with its test.

### Why these numbers

- **10 in an ET day.** A total failure of a busy handler passes 10 in its first pass: Periscope sends about 17 frames a minute; flow alerts, net flow, per-strike GEX and option trades send many more (unmeasured). futures_blocks writes 1–22 blocks an hour (`docs/superpowers/specs/2026-12-07-neon-overnight-sleep-design.md`), so a failure there pages within hours, which a per-minute threshold never would.
- **What a trickle means.** In rows, 10 a day is 10 odd option trades, alerts, ticks, GEX rows or dark-pool prints. Because of the unit (Design 1), it is 1–5 odd futures prints, or one odd Periscope snapshot. For those two, and for futures_blocks, the 12-11 rate was zero under this same window (Baseline), so even one is news.
- **Once per handler per day.** A format change persists until a code fix, so repeat emails add nothing. `/metrics` keeps the running count.

### Approaches considered

- **A: counter + the drop reporter's pass, counted per ET day (picked).** It reuses the reporter's 60 s loop, `_Reported` bookkeeping and final pass on shutdown, and its Sentry events are already the per-minute "rows we lost" kind.
- **B: the same, counted per 60 s pass.** It needs no day baseline and ignores a trickle, but futures_blocks can never reach 10 in a minute, so a failure there would never page.
- **C: turn each rejection warning into `rate_limited_log.error`.** That files a Sentry event on the first single bad row per window, with no threshold and no per-handler tag a rule could match. Too noisy, and still unrouted.
- **D: a ratio of rejected to accepted rows.** It would need an accepted-row count per handler that `write_attempted` does not give (futures_trades aggregates prints into bars and holds them at night). With a baseline near zero, the absolute count catches the same failures.

## Phases

Each phase is one commit. The 5-file guideline is soft (owner): Phase 3 is six small files because `uw-stream/tests/test_health.py` pins the handler keys by exact dict equality in two tests, and the site phases carry their tests.

1. **Phase 1, the two Sentry workflows** (first, so their ids can go in the README with the code). Create them with the `sentry` CLI: `MSYS_NO_PATHCONV=1 sentry api /api/0/organizations/no-org-jc/workflows/ --method POST --data …` from Git Bash (or from PowerShell), with the shape of workflow 6476937. Read each back and check its filter, action, detector and interval. They match no event until the code ships. Record the ids in the ledger until Phase 3 writes them down.
2. **Phase 2, the counter and the sites.** It adds `bad_stamps` and counts it; nothing alarms yet.
   - **2a.** `uw-stream/src/state.py` (field + docstring with the unit note), `uw-stream/src/health.py` (`/metrics` row), `uw-stream/tests/test_health.py`, and the option-trade, flow-alert and net-flow sites: `handlers/option_trades.py`, `handlers/flow_alerts.py`, `handlers/net_flow.py`, with tests in their existing files (`test_option_trades.py` or `test_interval_ba.py`, `test_handlers.py`, `test_net_flow.py`). For option_trades, one Interval B/A handler counts under its own name.
   - **2b.** `handlers/gex_strike_expiry.py`, `handlers/off_lit_trades.py`, `handlers/futures_trades.py`, with tests in `test_gex_strike_expiry.py`, `test_off_lit_trades.py`, `test_futures_trades_handler.py`.
   - **2c.** `handlers/futures_blocks.py`, `handlers/periscope.py`, with tests in `test_futures_blocks_handler.py`, `test_periscope.py`. A bad `price` adds 0.
   - Each site test asserts that a rejected stamp adds 1 to `bad_stamps` and a good row adds 0.
3. **Phase 3, the alarm.** `uw-stream/src/drop_reporter.py` (records, constant, docstring), `uw-stream/tests/test_drop_reporter.py`, `uw-stream/README.md` (the `/metrics` field and its unit, the alarm, both workflow ids). If Phase 1 had to fall back from interval 0, also `uw-stream/src/rollups.py` and `uw-stream/tests/test_rollups.py` (the fingerprint, Design 5).
4. **Record.** The plan's Task 8 notes get the rollup workflow id (`docs/`, no redeploy).

**Push.** Every commit that touches `uw-stream/`, the README included, redeploys uw-stream (`watchPatterns = ["uw-stream/**"]` in `uw-stream/railway.toml`), so push Phases 2–3 together, after 15:00 CT and before 07:00 CT the next morning. Periscope's stale alerts start at 07:00 CT (`_STALE_ALERT_START_MIN` in `handlers/periscope.py`) and its Neon writes at 08:00 CT (`_NEON_WINDOW_START_MIN`).

## Tests (acceptance)

- In `test_drop_reporter.py`:
  - at boot the baseline is 0: 10 rejections before the first pass send one event at that pass;
  - 10 new bad stamps on one handler in a day send one event: message `uw-stream <name> rejected timestamps`, no params, and the tags and context above;
  - 9 send none, and 9 then 1 more in a later pass of the same day send one;
  - once a handler has alarmed, more that day send none; the next ET day counts from that day's first pass and sends again at 10;
  - 9 on day D, then 1 more after the last pass of D: the first pass of D+1 sends one event with `day` = D, then starts D+1 from the current total;
  - two handlers reaching 10 in the same pass send one event each, with different messages;
  - drops and stamps on one handler in the same pass send both events;
  - the cancel pass reports a handler that reached 10 since the last pass.
- The site tests in Phase 2.
- `test_health.py`: the `/metrics` body has `bad_stamps` for every handler.

## Out of scope, noted

- A count of flow alerts saved through the `end_time` fallback (Task 3 report: "Fallback is silent").
- A renamed futures_blocks stamp: it is stored as NULL, not rejected, so this alarm can't see it.
- Routing the existing `component=handler` one-shot events. Two of them say a feed will never arrive: "futures_blocks error frame: no block trades will arrive" and "periscope error frame: no snapshots will arrive". Both are error level, so workflow 3176627 may email them if Sentry ranks the issue high priority; that is unchecked. A separate decision for the owner.

## Open questions (default picks)

1. **Day count or per-minute count.** A day count covers futures_blocks, and pages once on a trickle: 10 odd rows in a day, or 1–5 odd futures prints, or one odd Periscope snapshot (Why these numbers). A per-minute count (B above) ignores a trickle but never pages for futures_blocks. Default: the day count. For the owner.
2. **Email target.** Default: user 4340311, the target of rules 6476937 and 6345239, rather than issue owners.
3. **When to turn the stamp alarm on.** Default: with the code, not after a session of `/metrics` readings. A surprise costs at most one email per handler per day, and the 2026-12-14 production checks (Baseline) give the old rate for the five unmeasured handlers first.
