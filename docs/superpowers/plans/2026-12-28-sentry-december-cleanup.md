# Sentry December cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a Sentry email mean "act on this": stop December's false and flooding alerts, and
fix the real problems the triage found, without losing a signal the owner acts on.

**Architecture:** Each task fixes one email source at its cause, in the service that raises it:
Vercel crons (Tasks 1, 2, 3, 5), one Sentry rule (Task 4), a data rebuild (Task 6), uw-stream
(Task 7) and nightly (Tasks 8, 9). Tasks 10 and 11 are read-only and end in a proposal. Every task
ships on its own.

**Tech Stack:** TypeScript (Vercel Functions, Vitest), Python 3.12 (uw-stream, nightly; pytest),
Sentry workflow API, Neon (read-only SQL plus one cron endpoint), Upstash Redis.

**Spec:** `docs/superpowers/specs/2026-12-28-sentry-december-cleanup-design.md` (approved by the
owner 12-28). Executors read both.

## Global Constraints

- One implementer at a time, in this order: Tasks 1, 2, 3, 5, 8, 9, then 7a and 7b. Tasks 4 and 6
  are the main session's; 10 and 11 are read-only and may run beside an implementer.
- **Branches.** `git push origin <sha>:main` sends every ancestor, so a commit that has to wait
  must never sit under one that ships sooner.
  - Tasks 1, 2, 3, 5, 8 and 9 run in `.worktrees/sentry-december-cleanup` on
    `fix/sentry-december-cleanup`, cut from `origin/main`. Each is its own commit, pushed once
    reviewed, inside its window. A nightly push (8, 9) carries the Vercel commits under it, which
    is fine: Vercel has no window.
  - Task 7 runs on its own branch `fix/uw-stream-storm-window`, cut from `origin/main` only after
    tier2b's Wed 12-30 push has landed. tier2b also edits `uw-stream/src/state.py` and
    `uw-stream/README.md`, so building on top of it avoids a conflicting rebase.
- **Push windows** (CT):
  - Vercel: any time.
  - nightly watch paths: after 15:00 and outside 01:15–06:30 CT (07:15–12:30 UTC).
  - uw-stream: weekdays 16:00–16:45, or from Friday 16:00 to Sunday 16:45. Only after the other
    session's `fix/uw-stream-tier2b` pushes (Tue 12-29, Wed 12-30) are on `main`.
- **Owner reads:** no task here touches one, except Tasks 10 and 11, which only propose. If a
  task's diff reaches an owner-read path (CLAUDE.md "Owner reads"), stop and ask.
- No env var, flag or single-use constant (R7). Relative imports in `api/` end in `.js`. No test
  touches a real database, Redis or host.
- Neon SQL only between 05:00 and 18:00 CT.
- A Sentry rule write needs the owner's one-line go at the time of the write.
- Review tiers: Full for Tasks 1, 2, 3, 5, 7, 8, 9 (code-reviewer). Task 4 and Task 6 are checked
  by their read-back steps.

## Review Focus

1. **A gap that spans a closure and real sessions** (12-24 11:00 CT to 12-28 09:00 CT). The 12-24
   and 12-28 trade dates must still be repaired; only 12-25 drops out. Test in Task 1.
2. **A DST change day for the feed window.** Sunday 2027-03-14 at 17:30 CT is expected, and 16:30
   CT that day is not. A fixed UTC offset would get one of them wrong. Test in Task 7.
3. **Two symbols malformed in the same session.** SPX and NDX each capture once; neither
   suppresses the other. Test in Task 3.
4. **A parse failure on a parallel plot, not just the first.** Plots after the first run under
   `Promise.allSettled`, and that capture site also needs the plot tag and the retry. Test in
   Task 5.
5. **A half-day tape under the scaled bar.** 2,000,000 rows against a 10M median must still warn
   on an early-close day. Test in Task 9.

---

### Task 1: The futures gap scan skips CME full-closure days (spec Phase 4b; ship by Thu 12-31)

**Files:**
- Modify: `api/_lib/futures-contracts.ts` (next to `cmeTradeDate`)
- Modify: `api/cron/backfill-futures-gaps.ts` (`scanOpenMinutes`)
- Test: `api/__tests__/futures-contracts.test.ts`, `api/__tests__/backfill-futures-gaps.test.ts`

**Interfaces:**
- Produces: `export const CME_FULL_CLOSURE_DATES: ReadonlySet<string>` in
  `api/_lib/futures-contracts.ts`. It holds `'2025-04-18'`, `'2025-12-25'`, `'2026-01-01'`,
  `'2026-12-25'`, `'2027-01-01'`, `'2027-03-26'`, `'2027-12-24'`, `'2028-04-14'` and
  `'2028-12-25'`: the Christmas, New Year's Day and Good Friday entries of `MARKET_CLOSED_DATES`,
  except `'2026-04-03'`.
  - Its comment says:
    - `2026-04-03` is left out because it was a jobs-report Good Friday, and CME traded a short
      morning session (`unverified` against CME's notice).
    - A Good Friday that falls on a jobs-report day comes off the list.
    - Observed or future dates (`2027-03-26`, `2027-12-24`, `2028-04-14`) follow NYSE: check
      them against CME's calendar when CME publishes it.
    - Thanksgiving and the other NYSE holidays have CME sessions, so they aren't on it.

- [ ] **Step 1: Write the failing tests**
  - `futures-contracts.test.ts`:
    - `'every CME full-closure date is an NYSE closure'`. Each entry is in `MARKET_CLOSED_DATES`
      (import from `../../src/data/marketHours.js`).
    - `'leaves out the jobs-report Good Friday'`. `'2026-04-03'` isn't in the set.
  - `backfill-futures-gaps.test.ts`, following `'reads the schedule from the CME trade dates of the
    root's gap minutes, oldest first, with source 'cron''`:
    - `'asks the schedule for no Christmas trade date'`: `vi.setSystemTime('2026-12-25T06:00:00Z')`,
      plus a gap row for ES from `'2026-12-24T18:15:00Z'` to `'2026-12-27T23:01:00Z'`. Expect no
      `mockFetchSchedule` call whose dates include `'2026-12-25'`.
    - `'repairs the real sessions on either side of a closure'`: a gap from
      `'2026-12-24T17:00:00Z'` to `'2026-12-28T15:00:00Z'`, with the clock at
      `'2026-12-28T16:00:00Z'`. Expect `('ES', ['2026-12-24', '2026-12-28'], 'cron')`.
    - `'the short-bar pass asks for no New Year's Day trade date'`: `shortBarRoots.push('ES')` and
      `vi.setSystemTime('2027-01-01T06:00:00Z')`, as in `'a Saturday 06:00 UTC run asks the schedule
      for no trade date after Friday's session'`. Expect no call that includes `'2027-01-01'`.
    - `'Thanksgiving morning still counts'`: a gap across `'2026-11-26T15:00:00Z'` yields
      `'2026-11-26'`.
- [ ] **Step 2: Run them and see the cron tests fail**
  Run: `npx vitest run api/__tests__/backfill-futures-gaps.test.ts api/__tests__/futures-contracts.test.ts`
  Expected: FAIL. The Christmas and New Year cases receive the closed date.
- [ ] **Step 3: Implement**
  - Add `CME_FULL_CLOSURE_DATES` to `futures-contracts.ts`.
  - In `scanOpenMinutes`, compute `cmeTradeDate(minute.toISOString())` for each open minute and
    `continue` when the date is in the set, so the minute is neither counted nor dated.
  - Extend the `scanOpenMinutes` doc comment: "A CME full-closure day is no session's either."
  - `repairFlow` (`fetchNullFlowBars`) needs no change. A closed day has no prints, so it has no
    stored bars to flag; no query has checked this.
- [ ] **Step 4: Run the tests, then the gate**
  Run: the vitest command above, then `npm run review`. Expected: PASS.
- [ ] **Step 5: Commit**
  `git add api/_lib/futures-contracts.ts api/cron/backfill-futures-gaps.ts api/__tests__/futures-contracts.test.ts api/__tests__/backfill-futures-gaps.test.ts && git commit -m "fix(futures): Skip CME full-closure days in the gap scan"`

### Task 2: The Take-It health audit skips market holidays (spec Phase 1)

**Files:**
- Modify: `api/cron/audit-takeit-health.ts` (`applyAlerts`, `isWeekday`, the header comment)
- Test: `api/__tests__/audit-takeit-health.test.ts`

**Interfaces:**
- Consumes: `isTradingDay(date: string): boolean` from `../../src/data/marketHours.js`. Import it
  as `audit-gexbot-eod.ts` does.

- [ ] **Step 1: Write the failing tests.** Follow `'emits an empty-trading-day warning when one
  feed has 0 rows on a weekday'` (fake timers, a healthy lottery row, then a silent_boom row with
  `rows_scored: '0'`):
  - `'raises no empty-day warning for a market holiday'`: the clock at `'2026-12-26T23:30:00Z'`
    judges 12-25. Expect no `captureMessage` containing `rows_scored=0`.
  - `'still warns for an empty half day'`: the clock at `'2026-12-25T12:00:00Z'` judges 12-24, a
    trading day. Expect the warning.
  - `'raises no empty-day warning for a Saturday'`: the clock at `'2026-12-27T12:00:00Z'` judges
    12-26.
- [ ] **Step 2: Run and see the holiday test fail.**
  Run: `npx vitest run api/__tests__/audit-takeit-health.test.ts`
- [ ] **Step 3: Implement.**
  - Replace `isWeekday(dateStr)` with `isTradingDay(dateStr)` and delete `isWeekday`.
  - Change the alert text to `'rows_scored=0 on a trading day (possible scoring outage)'`.
  - Rewrite the header line and the docblock that accept "~9 false positives a year".
  - Update the existing test's expected text.
- [ ] **Step 4: Run the tests and `npm run review`.** Expected: PASS.
- [ ] **Step 5: Commit.** `fix(takeit): Skip market holidays in the Take-It health audit`

### Task 3: Report a malformed UW candle once per symbol per session (spec Phase 3)

**Files:**
- Modify: `api/_lib/index-candle-alerts.ts`
- Modify: `api/cron/fetch-spx-candles-1m.ts` (`closedEtfBars`, `toEtfBar`, `ingestSymbol`, the
  report block in the handler loop)
- Test: `api/__tests__/index-candle-alerts.test.ts`, `api/__tests__/fetch-spx-candles-1m.test.ts`

**Interfaces:**
- Produces:
  - `IndexAlertKind` gains `'malformed_uw_candle'`, with `ALERT_TTL_SEC.malformed_uw_candle =
    172_800`.
  - New `export const ALERT_LEVEL: Record<IndexAlertKind, 'error' | 'warning'>`: every existing
    kind is `'error'`, and `malformed_uw_candle` is `'warning'`.
  - `alertOncePerSession` sends at `ALERT_LEVEL[kind]`. It adds `component: 'index_candles'` to
    the tags only for an `'error'` kind. The comment says why: rule 6474579 emails every event
    with that tag.
  - Update the docblock that says the helper sends "as an error".
- Produces: in `fetch-spx-candles-1m.ts`, `SymbolReport` gains
  `malformedFields: { startTime: number; price: number; volume: number }`, set in `ingestSymbol`
  next to `report.malformed = etf.malformed`. `report.malformed` stays the total for the log line
  and the metric. The new field also lands in the response body and in the Axiom payload under
  `spx`/`ndx`. That puts it in `meta`, which is fine; it adds no top-level key.

- [ ] **Step 1: Write the failing tests.**
  - `index-candle-alerts.test.ts`: `'sends a malformed_uw_candle alert as a warning without the
    index_candles tag'`.
    - `mockSet` resolves `'OK'`. `captureMessage` gets `level: 'warning'` and tags
      `{ cron, kind: 'malformed_uw_candle', symbol }`, with no `component`.
    - `mockSet` was called with `{ nx: true, ex: 172_800 }`.
    - The existing `'sends once when the marker is new'` still asserts `'error'` and the tag.
  - `fetch-spx-candles-1m.test.ts`: rework `'drops malformed UW candles, counts them and raises
    one Sentry warning per symbol'`, keeping the same five bad candles.
    - `mockAlert` is called once with `kind: 'malformed_uw_candle'`, `symbol: 'SPX'`, `date` equal
      to the session date and `extra` containing
      `{ malformed: 5, startTime: 1, price: 2, volume: 2 }`.
    - `Sentry.captureMessage` is not called for it.
    - `logger.warn` and `metrics.increment('fetch_spx_candles_1m.malformed')` still fire.
  - New: `'raises the malformed alert for each symbol in the same session'`. Both SPY and QQQ get
    bad candles, so `mockAlert` is called for `'SPX'` and for `'NDX'`.
  - New: `'a malformed alert that throws is reported but fails neither the symbol nor the run'`.
    `mockAlert.mockRejectedValueOnce(new Error('boom'))` for SPX's malformed alert. NDX is still
    ingested, the run's status isn't `error`, and the rejection goes to the file's existing
    monitoring capture (`step: 'monitoring'`).
- [ ] **Step 2: Run them and see them fail.**
  Run: `npx vitest run api/__tests__/index-candle-alerts.test.ts api/__tests__/fetch-spx-candles-1m.test.ts`
- [ ] **Step 3: Implement.**
  - The level table and the conditional tag go in `index-candle-alerts.ts`.
  - `toEtfBar` reports which check failed, `'price'` or `'volume'`, and `closedEtfBars` counts
    each field.
  - The handler block calls `await alertOncePerSession({ cron: JOB, kind: 'malformed_uw_candle',
    symbol, date: today, message: 'fetch-spx-candles-1m: malformed UW candles dropped', extra: {
    symbol, etf: cfg.etf, ...report.malformedFields, malformed: report.malformed } })` in place of
    `Sentry.captureMessage`.
  - Wrap that call in the same monitoring catch the file uses for its other alerts
    (`step: 'monitoring'`), so a rejection is reported without failing the symbol or the run. The
    block sits outside the per-symbol try/catch. The helper's own fail-open covers only a Redis
    error.
  - Also update `fetch-spx-candles-1m-prior-session-pglite.test.ts` if its helper mock needs the
    new kind.
- [ ] **Step 4: Run the tests and `npm run review`.** Expected: PASS.
- [ ] **Step 5: Commit.** `fix(candles): Report a malformed UW candle once per symbol per session`

### Task 4: The volume-spike rule leaves out cron failures (spec Phase 2a; main session)

No code. The main session runs this after the owner's one-line go at the time of the write.

- [ ] **Step 1: Back up the rule.** Save the JSON of
  `GET /api/0/organizations/no-org-jc/workflows/3396289/` to
  `docs/tmp/sentry-cleanup/rule-3396289-backup-<date>.json`. It must show one `actionFilters`
  group, `7915943`, with `logicType: all`, no conditions, and email action `10959757` (user
  `4340311`).
- [ ] **Step 2: Write the change.** `PUT` the same workflow with the
  `mcp__plugin_sentry_sentry__update_alert_rule` tool or `sentry api -X PUT`. Group `7915943`
  becomes:
  - `logicType: "none"`
  - `conditions`:
    - `{ type: "tagged_event", comparison: { key: "component", match: "eq", value: "cron_health" } }`
    - `{ type: "issue_type", comparison: { value: "monitor_check_in_failure", include: true } }`
  - `actions`: action `10959757`, unchanged.

  Send the full workflow body, not only the group: `name`, `enabled`, `environment: null`,
  `config: { frequency: 30 }`, the `triggers` group (`event_frequency_count`, 50 per 1 h), and
  `detectorIds: ["6809981"]`, the project's issue stream. Everything but group `7915943` is copied
  from the backup.
- [ ] **Step 3: Read back and compare.** `get_alert_rule 3396289` with `fresh: true`. Only the
  filter group's `logicType` and `conditions` may differ from the backup, and the email action
  must be present and `active`. **If anything else differs, or the action is missing, PUT the
  backup back, read it back again, and stop and tell the owner.**
- [ ] **Step 4: Record it.** Add an "As built" line to the spec's Phase 2a, using Edit.

### Task 5: Plot analysis retries once on bad JSON and names the plot (spec Phase 6b)

**Files:**
- Modify: `api/ml/analyze-plots.ts` (`analyzePlot`, `handler`, the stale "batches of 3" comment)
- Test: `api/__tests__/analyze-plots.test.ts`

**Interfaces:**
- Produces: `analyzePlot(plotName, findings, systemPrompt, deadlineMs: number)`. `deadlineMs` is
  the handler's `startTime + 780_000`, matching `maxDuration`.
- On a `SyntaxError` from `JSON.parse(extractJson(text))`, the only parse failure (`extractJson`
  never throws):
  - **A parallel plot** retries the stream call once, inline, if `deadlineMs - Date.now() >=
    lastCallMs + 60_000`, where `lastCallMs` is the failed call's measured duration. Otherwise,
    or on a second failure, it throws.
  - **The first plot** runs alone and every other plot waits for it, so it never retries inline.
    A retry there would push the whole batch later and could lose it at 780 s. Its parse failure
    queues one retry of that plot into the `Promise.allSettled` batch, after the remaining plots,
    under the same time check. Its prompt cache was already written by the first call.
- Only the parse error retries. SDK errors keep the client's own `maxRetries: 2`.
- Both capture sites, the first plot and each rejected `allSettled` result, send
  `Sentry.captureException(err, { tags: { plot: plotName } })`. The `failed[]` strings include
  the plot name.

- [ ] **Step 1: Write the failing tests.** Use the `runOnePlot` setup.
  - `'retries once when the first reply is not JSON, then saves the plot'`: one plot; `mockStream`
    returns a bad reply, then a good one. There's one upsert and no capture.
  - `'retries the first plot inside the batch, not before it'`: two plots, and the first plot's
    first reply is bad. `mockStream.mock.calls[1]` is the second plot's request, and
    `mock.calls[2]` is the first plot's retry. Both plots are saved.
  - `'captures once with the plot name when both replies are bad'`: `captureException` is called
    once, with `{ tags: { plot: <name> } }`.
  - `'does not retry when too little time is left'`: the first `finalMessage` advances fake time
    by 700 s, then resolves a bad reply. `mockStream` was called once, and there's a capture.
  - `'retries and tags a failure on a parallel plot'`: two plots, where the second's first reply
    is bad.
  - Update the existing parse-failure cases so each queues two bad replies, and give the
    one-argument `captureException` assertions their tags argument.
- [ ] **Step 2: Run and see them fail.** Run: `npx vitest run api/__tests__/analyze-plots.test.ts`
- [ ] **Step 3: Implement**, as the Interfaces block says.
- [ ] **Step 4: Run the tests and `npm run review`.** Expected: PASS.
- [ ] **Step 5: Commit.** `fix(ml): Retry plot analysis once on bad JSON and tag the plot`

### Task 6: Rebuild NE's two training days (spec Phase 6a; main session, Tue 12-29 05:00–18:00 CT)

- [ ] **Step 1: Read the snapshots.** Use read-only SQL: every `market_snapshots` row for
  `'2026-12-16'` and `'2026-12-23'`, with the columns `SNAPSHOT_TRUST_COLUMNS_SQL` derives
  (`api/cron/build-features.ts`).
- [ ] **Step 2: Judge each row by `judgeSnapshot`'s rules.**
  - The slot is within 60 minutes of 10:00 CT and not after it.
  - A reliable backtest (`is_backtest` and `created_at` ≥ 2026-10-28 CT) skips the saved-time
    tests.
  - SPX, low and high are present, and SPX is inside the range.
  - `cluster_mult` is not null, and `rv_annualized` is not null when the row was saved on or
    after 11-25.
  - It isn't `stale-tab`: saved on a later day within `STALE_TAB_MINUTES` (10) of the slot's clock
    time. Reliable backtests are **not** exempt from this one.
  - SPX range checks use `SPX_RANGE_TOLERANCE`.

  This hand judgement only picks which day to try. Step 4's read-back is the real check.

  Note `saveSnapshot`'s trap: a backtest save never replaces a live row at the same
  `(date, entry_time)`.
- [ ] **Step 3a: If a row passes for a day:** confirm `GET https://theta-options.com/api/health`
  answers. Then call `GET /api/cron/build-features?date=<day>` with
  `Authorization: Bearer $CRON_SECRET`, loaded from `.env.local` and never printed. Expect 200; a
  401 means the local secret isn't production's, so stop and tell the owner.
- [ ] **Step 3b: If no row passes:** tell the owner the day stays out of training, and why.
- [ ] **Step 4: Read back** `training_features.feature_completeness` for the day: it should be
  above 0. Hand-check one rebuilt row's snapshot-derived values against the picked snapshot.

### Task 7: uw-stream storm alerts only while a feed is expected (spec Phase 4)

Run it last, on its own branch `fix/uw-stream-storm-window`, cut from `origin/main` after tier2b's
Wed 12-30 push has landed (Global Constraints). It's two commits, 7a and 7b, pushed together in one
uw-stream window. After the cut, the earliest windows are Thu 12-31 16:00–16:45 CT, or Fri 01-01
16:00 to Sun 01-03 16:45 CT.

**Files:**
- 7a: Modify `uw-stream/src/market_calendar.py`; test `uw-stream/tests/test_market_calendar.py`.
- 7b:
  - Modify `uw-stream/src/state.py`, `uw-stream/src/connector.py` (`_maybe_alert_storm` and the
    "Storm alert window" comment) and `uw-stream/README.md` (the storm-alert passages).
  - Modify any docstring tier2b added that describes the storm alert, such as
    `uw-stream/src/stuck_sockets.py`'s "fires at 5 per shard"; grep `storm` after the cut.
  - Test: `uw-stream/tests/test_connector.py`.

**Interfaces:**
- Produces: `feed_window_start(now_utc: datetime) -> datetime | None` in `market_calendar.py`,
  standard library only.
  - Raise `ValueError` on a naive datetime.
  - `D = _trade_date(now_utc)`, where the private `_trade_date(now_utc: datetime) -> date` is
    `(now_utc.astimezone(UTC) + timedelta(hours=7)).astimezone(ZoneInfo("America/Chicago")).date()`.
  - Return `None` when `D` is a Saturday or Sunday, or `D.isoformat()` is in `MARKET_CLOSED_DATES`.
  - The window opens at 17:00 CT on `D − 1 day` and ends at 16:00 CT on `D`, or 12:15 CT when `D`
    is in `EARLY_CLOSE_DATES`. Build both with `ZoneInfo`, never a fixed offset.
  - Return the open time (aware, UTC) when `open ≤ now_utc < end`, else `None`.
- Produces: `State.reconnects_since(self, cutoff: datetime) -> int`. Keep `reconnects_last_hour`,
  which `/metrics` uses.
- `_maybe_alert_storm`:
  - Takes `now_utc = datetime.now(UTC)` and `start = feed_window_start(now_utc)`.
  - **When `start is None`:** if `reconnects_last_hour()` reaches the threshold, call
    `rate_limited_log.warning(scope="connector", kind="reconnect_storm_off_hours", message=...,
    extra={count, threshold})`. Return without stamping `storm_alerted_at`.
  - **Otherwise:** `count = state.reconnects_since(max(now_utc - RECONNECT_HORIZON, start))`,
    then the existing threshold, throttle and `capture_message` path.

- [ ] **Step 1: Write the failing tests.**
  - `test_market_calendar.py`, `feed_window_start`. Times are CT, converted to UTC in the test.
    - Not expected:
      - Saturday 2026-12-26 12:00
      - Tuesday 2026-12-29 16:30 (the break)
      - Thursday 2026-12-31 20:00 (trade date 01-01 is closed)
      - Friday 2027-01-08 16:30
      - 2026-12-24 14:00 (half day)
      - 2027-03-14 16:30 (the DST Sunday)
    - Expected: Sunday 2027-01-03 17:30 returns 17:00 that day; Tuesday 2026-12-29 10:00; 2027-03-14
      17:30 (the DST Sunday) returns 17:00 CDT.
    - A naive datetime raises `ValueError`.
    - Agreement: over every hour from 2026-12-20 to 2027-01-10, and on 2027-03-14, `_trade_date`
      equals `futures_front_month.trade_date`.
  - `test_connector.py`: the `storm` fixture, and every other test that expects a storm alert,
    patch `connector_mod.feed_window_start` with `lambda now: now - timedelta(days=1)`. Without
    that, they depend on the wall clock.
  - New `test_connector.py` cases:
    - Off hours: patched to `None`, the threshold reached. No capture, one off-hours warning line,
      and `state.storm_alerted_at is None`.
    - Reopen: patched to `now - timedelta(minutes=5)`. A threshold's worth of stamps between 15 and
      6 minutes ago, plus one a minute ago: no capture. Then a threshold's worth more in the last 5
      minutes: one capture. The threshold is 5 with the fixture's single shard; it's 45 only in
      production, with 9 shards.
- [ ] **Step 2: Run and see them fail.** In `uw-stream/`, run
  `python -m pytest tests/test_market_calendar.py tests/test_connector.py`, using the service's
  own environment (`uw-stream/README.md`).
- [ ] **Step 3 (7a): Implement `feed_window_start` and `_trade_date`.** Run uw-stream's whole
  pytest suite, then commit `feat(uw-stream): Add the futures feed window to the market
  calendar`.
- [ ] **Step 4 (7b): Implement the state and connector changes.** Update the "Storm alert window"
  comment, the README's storm passages and any tier2b storm docstring, so they describe the feed
  window and the since-open count.
- [ ] **Step 5: Run uw-stream's whole pytest suite.** It must pass. Then run `npm run review`, for
  the seal, if the commit holds a file in `scripts/_lib/gate-plan.mjs`'s `guarded` list.
- [ ] **Step 6: Commit 7b**, `fix(uw-stream): Raise reconnect storms only while a feed is
  expected`. Push both commits together in a uw-stream window (Global Constraints).

### Task 8: nightly gets the early-close calendar (spec Phase 5, commit 1)

**Files:**
- Modify: `nightly/src/calendar_nyse.py`
- Modify: `.github/workflows/ci.yml` (the `nightly` paths filter gains `'src/data/marketHours.ts'`)
- Modify: `src/data/marketHours.ts` (header comment only: it also names the nightly copy)
- Test: `nightly/tests/test_calendar_nyse.py`

**Interfaces:**
- Produces: `EARLY_CLOSE_DATES: Mapping[str, int]` in `calendar_nyse.py`, a `MappingProxyType`
  from ISO date to NYSE close hour in ET. It holds the same eight entries, all 13, as
  `src/data/marketHours.ts`, in the shape of uw-stream's copy.

- [ ] **Step 1: Write the failing test.** `test_early_close_dates_match_market_hours_ts` reads
  `Path(__file__).resolve().parents[2] / "src" / "data" / "marketHours.ts"`. It parses
  `EARLY_CLOSE_DATES` with the same `_block` and pair regexes as
  `uw-stream/tests/test_market_calendar.py`, and asserts equality. A missing file fails rather
  than skips.
- [ ] **Step 2: Run and see it fail.** In `nightly/`: `python -m pytest tests/test_calendar_nyse.py`
- [ ] **Step 3: Implement** the mapping, the `ci.yml` filter line and the header comment.
- [ ] **Step 4: Run nightly's pytest suite, then `npm run review`.** `ci.yml` is guarded, so the
  commit needs the seal. Expected: PASS.
- [ ] **Step 5: Commit**, pushing in the nightly window.
  `feat(nightly): Copy the early-close calendar with a sync test`

### Task 9: A half-day tape is judged against a scaled bar (spec Phase 5, commit 2)

**Files:**
- Modify: `nightly/src/tape_convert.py` (`plausibility_warnings`), `nightly/src/constants.py` (the
  half-day comment), `nightly/README.md` ("Row and day checks": the Row ratio bullet and the
  half-day passage)
- Test: `nightly/tests/test_tape_convert.py`

**Interfaces:**
- Consumes: `EARLY_CLOSE_DATES` from Task 8.
- Behaviour:
  - When `session.isoformat()` is in `EARLY_CLOSE_DATES`, the ratio becomes
    `PLAUSIBLE_MIN_ROW_RATIO × (close_hour × 60 − 570) / (16 × 60 − 570)`: open 09:30 ET, a
    regular close at 16:00 ET. For a 13:00 close that is 210/390, so 0.35.
  - The warning prints the ratio used, with `:.2f`, so an ordinary day still reads `0.65 x`.
  - The signature doesn't change (`test_tape_job.py` pins it). The baseline is still the 20
    nearest landed days (`tape_job._baseline_rows`).

- [ ] **Step 1: Write the failing tests.** Use `BASELINE` (median 1,000,000) and session-window
  timestamps for 2026-12-24.
  - `test_plausibility_half_day_scaled_bar_passes`: 500,000 rows on 2026-12-24 gives no warning.
  - `test_plausibility_half_day_truncated_tape_warns`: 200,000 rows gives
    `["rows 200,000 below 0.35 x the baseline median 1,000,000 of 10 day(s)"]`.
  - `test_plausibility_ratio`, which already exists, still expects `0.65 x` on 2026-06-15.
- [ ] **Step 2: Run and see them fail.** In `nightly/`: `python -m pytest tests/test_tape_convert.py`
- [ ] **Step 3: Implement**, and update the comment and README text. The README must stop saying
  the half-day warning is expected.
- [ ] **Step 4: Run nightly's pytest suite, then `npm run review`.** `nightly/src/constants.py`
  is on `gate-plan.mjs`'s `guarded` list, so the commit needs the seal. Expected: PASS.
- [ ] **Step 5: Commit**, pushing in the nightly window.
  `fix(nightly): Scale the row-ratio bar on half days`

### Task 10: JN, why the 08:25 Take-It prefetch misses (spec Phase 6c; read-only)

A read-only agent, which may run beside an implementer.
- **What's known:** the run's fires get `takeit_prob` NULL. Inserts are `ON CONFLICT DO NOTHING`,
  so no later tick fills them in. The prefetch is three queries under
  `withDeadline(..., PREFETCH_DEADLINE_MS = 5_000)`.
- **Answer these:**
  1. How many fires the 08:25 runs on 12-21, 22, 23, 24 and 28 wrote with `takeit_prob` NULL.
  2. Which of the three queries is slow, from Sentry spans or `EXPLAIN` (Neon 05:00–18:00 CT).
  3. What changed on 12-21.
- **Output:** a short proposal. Any change to `takeit-detect.ts`, and any backfill of the NULL
  scores, is an owner read.

### Task 11: evaluate-round-trip's deferrals (spec Phase 6d; read-only)

A read-only agent.
- **What's known:** each chunk of 100 is one read (`aggregateChunk`, a LATERAL over
  `ws_option_trades`), then one write (`writeChunk`), in sequence. The chunks are disjoint, and
  `RUN_BUDGET_MS = 20_000`.
- **Answer these:**
  1. How often it deferred in December (JD events).
  2. Whether running two or three chunks at once would clear the backlog inside the budget,
     measured from its Sentry spans.
  3. What that would cost Neon.
- **Output:** a proposal. Check the speed claim against the existing numbers first. The opening-
  flow evaluator stays as it is: that is open question 9's default, accepted when the owner
  approved the spec on 12-28.
