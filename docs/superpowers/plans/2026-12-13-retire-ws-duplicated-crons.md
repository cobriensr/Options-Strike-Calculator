# Retire Four Websocket-Duplicated UW Crons: Implementation Plan

Raw market readings in this document are illustrative; aggregate statistics are real.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Retire `fetch-gex-strike-expiry-etfs`, `fetch-flow-alerts`, `fetch-net-flow` (SPY/QQQ, then SPX if it passes) and `fetch-strike-trade-volume`, with uw-stream rollups keeping `flow_data` and `strike_trade_volume` filled, and fix the websocket ticker-label readers.

**Architecture:** A new uw-stream background task, `run_rollups()`, runs SQL `INSERT … SELECT … ON CONFLICT DO NOTHING` rollups from the `ws_*` tables into the legacy tables on a timer, so no reader changes. The one `flow_alerts` reader moves to `ws_flow_alerts`. Each cron is deleted only after its Phase 0 read-only check passes.

**Tech Stack:** TypeScript (Vercel Functions, vitest, React 19), Python 3 asyncio + asyncpg (uw-stream, pytest), Neon Postgres.

**Spec:** `docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md`. Executors read it with this plan; the plan cites its sections instead of repeating them.

## Global Constraints

- No Neon SQL from 18:00 to 05:00 CT. Phase 0 SQL runs only through the read-only Neon MCP, 05:00–18:00 CT.
- Push uw-stream changes after 15:00 CT. Push each Vercel cron retirement (Tasks 5, 6, 9, 11, 13) after 15:00 CT. Task 1 can go out at any time.
- **Branch flow.** Every task commits on worktree branches, never directly on `main`:
  - `worktree-retire-ws-crons` for most tasks;
  - its own branch for Tasks 2 and 6.
  - The main session cherry-picks a task's commits onto `main` only inside that task's push window, then pushes at once. Another session's push to `main` would otherwise ship a held uw-stream or cron change mid-session.
- **The cron-monitor trim's job table.** Each retirement (Tasks 5, 6, 11, 13) also removes the job from that job table and its tests, if the table has landed by then. Check with `git log --oneline -- api/_lib/ | grep -i "1c\|job table"`, and read the trim spec's status line.
- Owner reads: Tasks 2 and 6 stay on a worktree branch until the owner says yes (spec, "Owner reads and methodology changes"). Task 5 Step 2 is not held: it changes which strikes reach the Battle Map ladder, and with them its concentration label and magnet strike, and the owner chose on 2026-12-13 to ship it with the rest of Task 5. Its owner notice (below) states the change. `api/_lib/zero-gamma-tickers.ts` gets a comment-only edit, which is exempt.
- No migration and no new env var. Task 10 changes the value of `WS_CHANNELS` only.
- No test touches a real database: uw-stream's `conftest.py` blocks asyncpg; api tests use `vi.mock` or pglite.
- Constants, with the spec's values: `SETTLE_S = 5`, `MAX_WAIT_S = 180`, `STALE_TICK_S = 120`, `BEHIND_S = 600`, `ROLLUP_STUCK_S = 900`, `TRADE_VOLUME_STATEMENT_BAR` = 10 s, `TRADE_VOLUME_ROWS_PER_DAY_ASK` = 500,000, `QUIET_STRIKE_DROP_MAX` = 2%.
- Every rollup write is one `INSERT … SELECT … ON CONFLICT (<existing unique key>) DO NOTHING`. There is never a per-row await (R5).
- Every parameter in the rollup SQL carries an explicit cast (`$1::date`, `$3::text`, `$5::timestamptz`, `$6::interval`, `$2::timestamptz[]`, …). No test runs this SQL against Postgres, so the first prepare through asyncpg is in production, and an untyped parameter in a select list depends on type inference. Tasks 8 and 12 each add a test that every `$n` in their SQL is followed by `::`.
- **A REST writer is cut only once its replacement is live.** For Tasks 9, 11 and 13, push the uw-stream half first. Cherry-pick and push the Vercel half only after two checks:
  - Railway lists the deployment of that uw-stream commit as the active one (`list-deployments`);
  - its pipeline minute line shows that pass in `rollup_last_success`.
  - A failed Railway build keeps the old deployment, which has no rollups and no alarms.
- Files past five in a task (Tasks 1, 5, 6, 7b) are comment-only edits or deletions. The five-file rule is soft for this owner.
- Phase gates come from the spec's "Thresholds and constants" table. A near miss goes back to the owner with the numbers, never a quiet threshold change.
- Gate: `npm run review` must pass before every commit. For uw-stream also run `ruff check src/ tests/ conftest.py`, `ruff format --check src/ tests/ conftest.py` and `pytest` from `uw-stream/`.
- One implementer at a time, in task order. The main session runs Phase 0 and the Railway and Sentry steps itself. Task numbers skip 4.
- Before each task that changes numbers the owner sees ships (Tasks 5, 6, 9, 11 and 13), the main session sends the spec's notice for that phase, with the measured size of the change (spec, "Owner reads and methodology changes").

## Review Focus

1. **Half day (e.g. 2026-12-24, close 13:00 ET).** The net-flow label range ends at the 13:00 ET close label, the trade-volume evening pass starts at 13:30 ET, and the alarms stop at 13:00 ET. Task 8 tests this with a date from `EARLY_CLOSE_DATES`.
2. **A tick exactly at `L + $cutoff`** belongs to the next label, never to L. Task 8 tests the boundary.
3. **Overnight and weekend.** The heartbeat watcher must stay silent while no pass is meant to run, such as Saturday 12:00 CT or Tuesday 02:00 CT. Task 7b tests both.
4. **Heatmap scrubbing.** With `at` set on today's SPXW request, the `SPXW → SPX` map still applies. Task 1 tests it.
5. **Friday whale flow.** An SPXW alert on Friday whose expiry is Monday is counted, or not, by the bound 0b picks. Task 6 tests both sides of the bound.

---

### Task 0: Phase 0 read-only checks (main session, no code)

Run each of 0a–0f as the spec's "Phase 0" section describes. Keep the scratch SQL in `docs/tmp/retire-ws-crons/`. Record each result, and the gate it decides, in the spec's Verification log with Edit (a status edit, so no re-review).

- [x] **0b, 0d, 0f.** Run on Monday 2026-12-14 after 09:00 CT. 0f needs the session to be under way.
- [x] **0e.** Run against one whole session: 15:00–18:00 CT on a session day against that day, or 05:00–08:30 CT Tue–Fri against the previous session.
  - Not Monday morning against Friday. `CUTOFF_SQL` deletes rows before ET midnight of today − 2 days, so a session expires at ET midnight three calendar days later (`api/cron/cleanup-ws-option-trades.ts` header). Friday's session is gone at 00:00 ET Monday.
  - The earliest whole session is Mon 12-14, read 15:00–18:00 CT that day or 05:00–08:30 CT Tue 12-15.
- [x] **0a.** Run on Monday 2026-12-14. It sets, for Task 8:
  - `NET_FLOW_CUTOFF`, `NET_FLOW_SESSION_START`, `SETTLE_S` and `MAX_WAIT_S`;
  - `NET_FLOW_FIRST_LABEL`: the earliest label the REST rows carry. The cron's gate opens at 09:25 ET, and its first run writes every earlier window UW returns.
  - Whether the labels before the first live run carry whole-window values, i.e. a cutoff of `L + 5 min`. Measure this on the REST rows.
  - It also gives the write-time difference for the Phase 3 notice.
  - **Limit of the history reference:** `net_flow_per_ticker_history` holds only 08:30–14:59 CT ticks (`isInSessionCT` in `api/cron/fetch-net-flow-history.ts`). So the labels rebuilt from it can't match REST for pre-open labels when `et_midnight` is chosen, nor for the close label. Compare the 08:30–14:55 CT labels only, and record that limit.
- [x] **0c.** Run on three sessions between 15:00 and 18:00 CT (Mon 12-14, Tue 12-15, Wed 12-16 at the earliest). It covers SPY, QQQ and NDX, plus the REST/websocket row pairs.
- [x] **Hand each gate result to the owner.** Pass or fail, with the numbers, before the task it unlocks starts.
- **As built (Task 0, 2026-12-14 to 2026-12-16).** 0a, 0b, 0d, 0e and 0f ran on 12-14; 0c ran on 12-14, 12-15 and 12-16. Result files for 0a, 0b, 0c (one per session) and 0e are in `docs/tmp/retire-ws-crons/` in the main checkout (not tracked). 0d and 0f are rows in the spec's Verification log, and the spec's "Phase 0 results" summarizes every check. On each of the three sessions one QQQ gamma-OI correlation missed 0.99 (the put on sessions 1 and 2, the call on session 3), and NDX couldn't be paired at all. The owner accepted both and retired the ETF cron (18:48 CT 12-16).

### Task 1: Ticker-label and NDX reader fixes (Phase 1a, no gate)

**Files:**

- Modify: `api/_lib/db-greek-heatmap.ts` (`getGreekHeatmapSnapshot`, the comment at its `ws_gex_strike_expiry` NOTE)
- Modify: `api/_lib/db-gex-strike-expiry.ts` (`resolveStoredExpiry`, delete `resolveStoredTicker`)
- Modify: `api/_lib/zero-gamma-tickers.ts` (header comment only). Drop only the `db-gex-strike-expiry` caller: the etfs cron still calls `getPrimaryExpiry('NDX', …)` until Task 5.
- Modify (comments only): `api/_lib/rollup-ws-gex-strike-expiry.ts` (the "Mirrors `resolveStoredTicker`" line)
- Modify: `scripts/backfill-gex-strike-expiry.mjs`. Flip its footgun guard. Today it refuses `TICKERS=SPX` and sends the user to `SPXW`, because the reader aliased SPX → SPXW. After this task the readers use `SPX`, so `SPXW`-labeled backfill rows would be invisible.
  - The guard now refuses `SPXW` and says to use `SPX`. Reword its comment and error message to match.
  - The script writes `ticker` as given, both to the UW URL and to the row. UW's REST takes `SPX` (`api/cron/fetch-strike-exposure.ts` calls it with `SPX`).
  - No test covers this script (`grep -rl backfill-gex-strike-expiry scripts --include=*.test.*` is empty), and the guard is top-level code that calls `process.exit`. The reviewer reads the diff.
- Test: `api/__tests__/greek-heatmap.test.ts`, `api/__tests__/endpoint-gex-strike-expiry.test.ts`

**Interfaces:**

- Produces, module-private in `db-greek-heatmap.ts`:
  - `const GEX_STORED_TICKER: Readonly<Record<string, string>> = { SPXW: 'SPX' }` and `function storedGexTicker(ticker: string): string` (`GEX_STORED_TICKER[ticker] ?? ticker`), for `ws_gex_strike_expiry` only.
  - Task 14 adds NDXP and RUTW entries from 0f. It also adds a separate map for `ws_net_flow_per_ticker` from 0d, if needed: the two tables' labels are measured apart.

- [x] **Step 1: Write the failing tests.** In `greek-heatmap.test.ts`, following the `FROM ${table}` / `values` pattern of the existing SPY param tests:
  - `it('reads SPXW today from ws_gex_strike_expiry under the stored label SPX')`: the `ws_gex_strike_expiry` calls bind `'SPX'` in both the per-strike query and the range probe;
  - `it('keeps SPXW for the strike_exposures history branch')`: a past date binds `'SPXW'`;
  - `it('applies the SPX label when scrubbing today with at')`: with `at` set, the today query binds `'SPX'` (Review Focus 4).

  In `endpoint-gex-strike-expiry.test.ts`:
  - change `'aliases SPX → SPXW for ws_gex_strike_expiry lookups'` into `'reads SPX under its stored label SPX'`, expecting both calls' params to contain `'SPX'` and not `'SPXW'`;
  - add `it('reads NDX on the requested expiry, not the front monthly')`: for `{ ticker: 'NDX', expiry: '2026-12-11' }` the bound params contain `'2026-12-11'` and not `'2026-12-18'`.

- [x] **Step 2: Run the tests and confirm they fail.** Run `npx vitest run api/__tests__/greek-heatmap.test.ts api/__tests__/endpoint-gex-strike-expiry.test.ts`. Expected: the new and changed tests FAIL.
- [x] **Step 3: Implement.**
  - Apply `storedGexTicker(ticker)` to the two today-branch queries in `getGreekHeatmapSnapshot` only. `getGreekHeatmapNetFlow` waits for 0d.
  - Replace the NOTE comment with one line on the stored label.
  - Make `resolveStoredExpiry` return `requestedExpiry` for every ticker, or inline it. Drop the now-unused `getPrimaryExpiry` import if nothing else in the file uses it.
  - Delete `resolveStoredTicker` and bind `ticker` directly. The `ws_series` projection `${ticker}::text AS ticker` stays.
  - Update the header comment of `zero-gamma-tickers.ts` and the `rollup-ws-gex-strike-expiry.ts` comment that points at `resolveStoredTicker`, and flip the backfill script's guard.
- [x] **Step 4: Run the tests and confirm they pass.** Same command. Expected: PASS.
- [x] **Step 5: Verify, review and commit.** Run `npm run review`; review tier Full. Commit `fix(gex): Read websocket rows under UW's stored ticker label`, with footer `Spec: …retire-ws-duplicated-crons-design.md (Phase 1a)`.
  - The main session cherry-picks it to `main` and pushes.
  - Then it tells the owner in one line that the SPXW heatmap's today view now shows data.
- **As built (Task 1, 2026-12-13).** Commits `2d813fa87..f1678d575`, on main as `82f0c31ac`, `d29c01fa4` and `b288df023`, pushed 21:39 CT 2026-12-13. Review tier Full, with 2 minor findings fixed in `f1678d575`.

### Task 2: Strike Battle Map spot from the newest row (Phase 1a, owner read)

**Files:**

- Modify: `src/components/StrikeBattleMap/index.tsx` (`buildTickerView`, the spot line and its comment)
- Test: `src/__tests__/components/StrikeBattleMap.test.tsx`

Work in a worktree branch, `worktree-battle-map-spot`, off `origin/main`.

- [x] **Step 1: Write the failing test.** `it('takes spot from the row with the newest ts_minute')`:
  - the mocked `useGexStrikeExpiry` returns SPY rows in strike-ascending order;
  - the lowest strike's row is 20 minutes older and has `price: 700.10`;
  - the newest row has `price: 702.40`;
  - the rendered header shows `spot 702.40`.
- [x] **Step 2: Run the test and confirm it fails.** Run `npx vitest run src/__tests__/components/StrikeBattleMap.test.tsx`. Expected: FAIL, showing `spot 700.10`.
- [x] **Step 3: Implement.** Spot becomes the `price` of the non-null-price row with the greatest `ts_minute`. Fix the comment to match. Rows with an equal `ts_minute` keep the first one.
- [x] **Step 4: Run the test and confirm it passes.** Same command. Expected: PASS.
- [x] **Step 5: Verify, review, commit on the branch, and hold.**
  - Run `npm run review`. Review tier Strict, on Sonnet, re-reviewed until `pass`.
  - Commit on the branch.
  - The main session sends the owner the owner-read message: today vs after, one example, what goes wrong if it's mistaken, and the diff. Cherry-pick to `main` only after the owner's yes.
- **As built (Task 2, 2026-12-13).** Commits `cf089c200..af492c88e` on `worktree-battle-map-spot`, with a Strict re-review `pass`. The owner-read message went out at 22:08 CT and the owner said yes at 23:00 CT. On main as `603d3da70` and `facc8266e`, pushed 23:02 CT 2026-12-13.

### Task 3: uw-stream timestamp guard (Phase 2a)

**Files:**

- Modify: `uw-stream/src/handlers/flow_alerts.py` (`FlowAlertsHandler._transform`; delete `_ms_epoch_to_dt`)
- Modify: `uw-stream/src/handlers/net_flow.py` (`NetFlowHandler._transform`; delete `_ms_epoch_to_dt`)
- Test: the existing handler tests for both (find them with `grep -l "FlowAlertsHandler\|NetFlowHandler" uw-stream/tests`). Two existing tests in `uw-stream/tests/test_handlers.py` change:
  - `test_ms_epoch_to_dt` imports the deleted `_ms_epoch_to_dt`. Remove the test and the import. `parse_timestamp`'s own tests already cover its cases.
  - `test_missing_executed_at_returns_none` deletes only `executed_at`, and `tests/fixtures/flow_alerts_sample.json` carries `end_time`. Under the new fallback that alert gets `created_at = end_time` instead of being rejected. Make the test delete `end_time` too. A missing `executed_at` falling back to `end_time` is intended: the spec's rule is "`executed_at`, else `end_time`".

**Interfaces:**

- Consumes: `parse_timestamp(v: Any) -> datetime | None` from `uw-stream/src/utils/timestamps.py`. It returns None outside `[MIN_PLAUSIBLE_MS, now + MAX_FUTURE_SKEW_MS]`, and for `None`, bools, `""` and non-finite values.

- [x] **Step 1: Write the failing tests.** Parametrize `executed_at` over `0`, `"0"`, `0.0`, `-1`, `946684799999` (one ms before 2000-01-01), `float("inf")` and `"Infinity"`:
  - `test_flow_alert_implausible_executed_at_falls_back_to_end_time`: with a valid `end_time`, the row's `created_at` equals `end_time`;
  - `test_flow_alert_implausible_executed_at_and_end_time_is_rejected`: `_transform` returns None, and `rate_limited_log` records `kind="missing_executed_at"`;
  - `test_flow_alert_out_of_window_start_and_end_time_become_null`;
  - `test_net_flow_implausible_time_is_rejected`: for `time` = `0` and `"Infinity"`, `_transform` returns None with `kind="missing_time"` and raises nothing.
- [x] **Step 2: Run the tests and confirm they fail.** From `uw-stream/`, run `.venv/Scripts/python -m pytest tests -k "implausible or out_of_window" -q`. Expected: FAIL, with 1970 datetimes or an `OverflowError`.
- [x] **Step 3: Implement.** Both handlers parse every epoch field through `parse_timestamp`. `created_at = parse_timestamp(executed_at) or parse_timestamp(end_time)`, and only then the existing `missing_executed_at` rejection. Remove both `_ms_epoch_to_dt` copies.
  - `parse_timestamp` rejects `Decimal`. If the existing tests feed `Decimal`, convert the input with `str(v)` first.
  - This narrows what the handlers accept: an int, a finite float, or a string of digits. A fractional string such as `"1726670327692.5"` is now rejected, and the row falls back to `end_time` or is dropped. UW sends integer milliseconds, so this is the intended reading; add one test that pins it.
- [x] **Step 4: Run the tests and confirm they pass.** Run the full `pytest` from `uw-stream/`. Expected: PASS.
- [x] **Step 5: Verify, review and commit.** Run `npm run review` plus ruff; review tier Full. Commit `fix(uw-stream): Reject implausible epoch timestamps on flow alerts and net flow`. Push after 15:00 CT.
- [x] **Step 6: Backfill.** If 0b found 1970 `created_at` rows, the owner runs the one-off UPDATE from the spec, setting `created_at` from `raw_payload` `end_time`. Hand-check two rows first (memory `feedback_spot_check_backfill_output`).
  - The owner approved it 2026-12-16 23:17 CT ("let's fix the stuff that needs to be fixed that you called out"). The runner is `docs/tmp/retire-ws-crons/run-1970-backfill.mjs` in the main checkout; it runs the UPDATE from `flow-alerts-1970-backfill.sql` as one guarded statement, all rows or none.
  - **As built (2026-12-17, 05:07–05:10 CT).** The dry run found 408 rows dated 1970, all 408 fixable. Both spot rows matched the hand check from 12-14: BMY id 3452731 at 12:31:51 CT, and HOOD id 3457352 at 13:26:42 CT, each about 10 s before `received_at`. `--apply` updated 408 rows and left 0 dated 1970. Read back afterwards, both spot rows held those times, and no December row is stamped more than 5 minutes after `received_at`.
- **As built (Task 3, 2026-12-13).** Commits `e520f8261..d55c1003d`, on main as `0e8db4a55`, `59cadff93` and `72b508ece`, pushed 22:25 CT 2026-12-13. Review tier Full, with one fix round for minor findings only.

### Task 5: Delete `fetch-gex-strike-expiry-etfs` (Phase 1b; gate: 0c passes)

**Files:**

- Delete: `api/cron/fetch-gex-strike-expiry-etfs.ts`, `api/__tests__/fetch-gex-strike-expiry-etfs.test.ts`
- Modify: `vercel.json` (the `crons` entry near `/api/cron/fetch-gex-strike-expiry-etfs`, and `"api/cron/fetch-gex-strike-expiry-etfs.ts": { "maxDuration": 60 }`)
- Modify: `api/_lib/cron-schedules.ts` (`SCHEDULE_MAP['fetch-gex-strike-expiry-etfs']`)
- Modify: `api/__tests__/cron-schedules.test.ts`:
  - the `isFuturesRthCt` import;
  - its `NAMED_GATES` entry;
  - the `'fetch-gex-strike-expiry-etfs', // timeCheck: isFuturesRthCt` element of the DST gated list.
- Modify: `api/_lib/cron-helpers.ts`:
  - delete `isFuturesRthCt` and its doc comment;
  - reword the two comments comparing against it, in the `isGexbotLiveCt` and `isTradingDayET` docs.
- Modify: `api/__tests__/api-helpers.test.ts` (the import, plus the `describe('isFuturesRthCt')` block and its banner comment)
- Modify (comments only):
  - `api/__tests__/cron-helpers-gexbot-live.test.ts` (its header line);
  - `api/_lib/cron-instrumentation.ts`;
  - `uw-stream/src/handlers/gex_strike_expiry.py`;
  - `uw-stream/tests/test_gex_strike_expiry.py`;
  - `docs/ARCHITECTURE.md`;
  - `api/_lib/zero-gamma-tickers.ts` header: the etfs cron no longer calls `getPrimaryExpiry('NDX', …)`, so NDX now has no caller. Say so; the type and the code stay.
- Modify: `docs/superpowers/specs/2026-12-12-cron-monitor-trim.md` (append to the status line that its counts predate these removals)
- Modify, if it has landed: the cron-monitor trim's job table (Global Constraints)

- [x] **Step 1: Delete and edit as listed.** Then confirm nothing still names the job or the gate: `grep -rn "fetch-gex-strike-expiry-etfs\|isFuturesRthCt" api src uw-stream scripts docs/ARCHITECTURE.md vercel.json` should return no hits. The file lists come from a grep on 2026-12-13, so trust a fresh grep over them.
- [x] **Step 2 (only if 0c's quiet-strike share is over 2%): widen the window.** In `getLatestGexPerStrikeWithDeltas`, the latest-row window becomes the session, and the LAG window keeps 35 min.
  - Write the failing pglite test first: `it('keeps a strike whose last row is 50 minutes old')`. Its setup applies the migration that creates `gex_strike_0dte` as well as #111: the `rest_series` CTE reads `gex_strike_0dte` even when it is gated off. Run it, implement, and run it again.
  - This step ships with the rest of Task 5 (owner's choice, 2026-12-13). Give it its own commit, so it can be reverted alone. Task 5's owner notice says the ladder may now keep strikes whose last update is older than 35 minutes, with 0c's quiet-strike share.
- [x] **Step 3: Run the cron and helper tests.** Run `npx vitest run api/__tests__/cron-schedules.test.ts api/__tests__/api-helpers.test.ts`. Expected: PASS.
- [x] **Step 4: Verify, review and commit.** Run `npm run review`; review tier Full. Commit `chore(cron): Retire fetch-gex-strike-expiry-etfs; uw-stream writes the same rows`. Push after 15:00 CT.
- [x] **Step 5: Delete the Sentry monitor (main session).** Delete `fetch-gex-strike-expiry-etfs` the same evening with `sentry-cli`. If the CLI isn't authorized, ask the owner to delete it in the Sentry UI.

- **As built (Task 5, 2026-12-16).**
  - **Gate:** the owner said yes at 18:48 CT 2026-12-16 and accepted 0c as it stood. QQQ missed the 0.99 gamma-OI bar in all three sessions. NDX can't be paired: REST held the monthly expiry, WS the same-day one. SPY passed. The owner then asked to ship that night, and allowed the production EXPLAIN outside the 18:00–05:00 CT no-Neon-SQL window.
  - **Step 2 query (Ruling 30):** a recursive skip-scan over the UNIQUE `(ticker, expiry, strike, ts_minute)` index, plus one LATERAL latest-row probe per strike. The first draft's `GROUP BY strike` used a bitmap heap scan over the whole session, 35K blocks and 2.06 s for NDX.
  - **Production EXPLAIN of the final text:** NDX for the 2026-12-16 session ran 658 ms on a partly cold cache, 3,720 buffers, index paths only. That is 412 strikes, 150 of them quiet; SPY goes from 158 strikes to 175.
  - **Fix rounds:**
    - Ruling 34 kept the SPX REST fallback. `ws_count` counts only rows inside the window, and the window is `GREATEST(at − 35 min, ET midnight)`. While SPX falls back, the WS quiet strikes are left out.
    - The other rounds were review minors: the Δ% comments now say no panel reads Δ%, and the pglite header was corrected.
  - **Commits:** on main as `7a04c1ac5`, `361292630`, `ae43899fe`, `a274c0cfe`, `ac1e26eca`, `1f5af1c68`, `ba3d432d6`, `4dc721894` and `562917cad`, cherry-picked over `be4197ced`. Pushed 21:03:39 CT. Railway `cea397ec` came up with all nine shards acked (352 channels).
  - **CI:** App Tests 1/4 lost a worker ("Worker exited unexpectedly") with every test green. The rerun passed.
  - **Vercel:** Vercel never processed the 562917cad push: no commit status and no deployment. The next push, `8f91253db` (this note), built against the last deployed SHA `be4197ced`, so it carried Task 5. Vercel `dpl_BPGhqV6G` was READY at 21:42 CT. The `fetch-gex-strike-expiry-etfs` Sentry monitor was deleted at 21:43 CT (`pending_deletion`).
  - **Revert units (Ruling 35):**
    - Step 2 alone = `7a04c1ac5` + `ba3d432d6` + `4dc721894` + `562917cad`, plus the `docs/ARCHITECTURE.md` clause "reads each strike's latest row from the whole ET session, with Δ% over the last 35 minutes only" from `ac1e26eca`.
    - The retirement = `361292630` + `ae43899fe` + `a274c0cfe` + `ac1e26eca` + `1f5af1c68`.
  - **First full session (2026-12-17, checked about 14:40 CT): pass.**
    - `ws_gex_strike_expiry` held SPY 43,681 rows over 170 strikes and QQQ 69,165 over 179, all for that day's expiry, 05:38–14:37 CT.
    - None of them were REST-shaped rows (marker: the REST rows' `call_gamma_ask` payload key; the websocket sends `call_gamma_ask_vol`).
    - Sentry showed no `gex-strike-expiry` or timeout event in 24 h.
    - A production `EXPLAIN (ANALYZE, BUFFERS)` of the shipped `getLatestGexPerStrikeWithDeltas` text, live mode: SPY 17.4 ms and 2,654 buffers, QQQ 26.8 ms and 3,412 buffers, index paths only.

### Task 6: Whale flow from `ws_flow_alerts`; delete `fetch-flow-alerts` (Phase 2b; gate: 0b passes, at least one session after Task 3; owner read)

**Files:**

- Modify: `api/_lib/uw-deltas.ts` (`computeWhaleFlowPositioning`, its docstring, and the header mention)
- Modify: `api/__tests__/uw-deltas.test.ts`:
  - `classify()` routes `FROM ws_flow_alerts` to `'whale_flow'`;
  - `installWhaleTable` and the pglite fixtures, if they build `flow_alerts`. `installWhaleTable` reads its parameters by position (`(_strings, open, nowIso)`), so the new ticker and expiry-bound parameters shift them. Find `open` and `nowIso` by value or by their new positions, and keep a test that fails if they're swapped.
- Modify: `api/_lib/analyze-context.ts` (in the "UW Deltas" header text, `flow_alerts` → `ws_flow_alerts`)
- Modify: `api/journal/status.ts` (add `'ws_flow_alerts',` beside `'flow_alerts',` in `DIAGNOSTIC_TABLE_ALLOWLIST`)
- Delete: `api/cron/fetch-flow-alerts.ts`, `api/__tests__/fetch-flow-alerts.test.ts`
- Modify: `vercel.json` (its `crons` entry; it has no `functions` entry) and `api/_lib/cron-schedules.ts` (`SCHEDULE_MAP['fetch-flow-alerts']`)
- Modify (comments only): `api/_lib/uw-rate-limit.ts`, the `api/_lib/flow-alert-derive.ts` header, `uw-stream/src/utils/ticker_classify.py` (its docstring names `fetch-flow-alerts.ts`), `uw-stream/README.md`, `docs/ARCHITECTURE.md`
- Modify, if it has landed: the cron-monitor trim's job table (Global Constraints)
- Create: `api/__tests__/uw-deltas-whale-flow-pglite.test.ts`, on the pattern of `uw-deltas-etf-tide-pglite.test.ts`: `applyMigration(pg, 108)` builds `ws_flow_alerts`, and `getDb` is mocked to `neonOverPglite(pg)`. The bound tests need real SQL: `installWhaleTable` in `uw-deltas.test.ts` is a positional mock, so it returns sums the SQL never computed.

**Interfaces:**

- Consumes from 0b: the stored `ticker` value on SPXW-chain rows (`SPXW_ALERT_TICKER`), whether the `option_chain LIKE 'SPXW%'` filter is needed, and the expiry bound ("≤ ET date + 1 day" or "≤ next trading day").
- If 0b picks "≤ next trading day", the bound is computed in TS and bound as a date parameter. SQL has no market calendar.
- `computeWhaleFlowPositioning(now: Date): Promise<WhaleFlowPositioning | null>` keeps its signature and its return shape.

Work in a worktree branch, `worktree-whale-flow-ws`.

- [x] **Step 1: Write the failing tests.**
  - `it('sums call and put premium from ws_flow_alerts by option_type C/P')`: the SQL text contains `FROM ws_flow_alerts` and `option_type`, and the bound params include `SPXW_ALERT_TICKER`.
  - In the pglite file, `it('returns null when every row carries a different ticker label')`: rows inserted under the wrong label give null. A mock can't catch a wrong label, so this one needs real SQL.
  - In the new pglite file, against rows inserted into `ws_flow_alerts`:
    - `it('counts a Monday-expiry alert on Friday')` and `it('excludes an alert past the expiry bound')` (Review Focus 5);
    - `it('sums C into call premium and P into put premium')`;
    - `it('ignores rows outside the session window')`.
    - Set the session to `America/Chicago`, as the precedent does, so nothing depends on Neon's UTC.
  - Keep the existing classification tests as they are.
- [x] **Step 2: Run the tests and confirm they fail.** Run `npx vitest run api/__tests__/uw-deltas.test.ts api/__tests__/uw-deltas-whale-flow-pglite.test.ts`. Expected: FAIL.
- [x] **Step 3: Implement.** The query follows the spec's "Flow alerts reader (Phase 2)" section. Check its plan with `EXPLAIN` through the read-only MCP, 05:00–18:00 CT. Then make the deletions and edits in the Files list.
- [x] **Step 4: Run the tests and confirm they pass.** Run `npx vitest run api/__tests__/uw-deltas.test.ts api/__tests__/uw-deltas-whale-flow-pglite.test.ts api/__tests__/analyze-context.test.ts api/__tests__/cron-schedules.test.ts`. Expected: PASS.
- [x] **Step 5: Verify, review, commit on the branch, and hold.**
  - Run `npm run review`. Review tier Strict, re-reviewed until `pass`.
  - The main session sends the owner-read message. It includes the measured change in the whale-flow numbers from 0b.
  - After the owner's yes, cherry-pick to `main` and push after 15:00 CT. Delete the `fetch-flow-alerts` Sentry monitor that evening.
- **As built (Task 6, 2026-12-15).** Built on `worktree-whale-flow-ws` as `ca4494215..3f95b129b`; Strict review and the `analyze-prompt-reviewer` both passed. The reader's `EXPLAIN` ran 247 ms on 2026-12-15 (a BitmapAnd of `ticker_created_idx` and `expiry_strike_idx`). Ruling 17 took 0b's bound, "≤ ET date + 1 calendar day", so a Monday-expiry alert on a Friday is excluded, not counted. The owner said yes on 2026-12-15 and asked to ship that night. The six commits were rebased onto main (`418877c85..1bee7f560`). The only conflict was the `docs/ARCHITECTURE.md` cron-intro sentence, where Task 9's net-flow sentence and this task's flow-alerts sentence now both stand. The full gate passed on the rebased tree, and every non-doc file matched `3f95b129b`. Pushed 21:03:33 CT, timed to Ruling 14 for the uw-stream redeploy: Railway `fb278c54` came up with all nine shards acked, and Vercel `dpl_GUah8CvU` was READY at 21:16 CT. The `fetch-flow-alerts` Sentry monitor was deleted at 21:20 CT. 2026-12-16 is the first session in which nothing writes `flow_alerts`; that table is now frozen history.

### Task 7a: Calendar session bounds and the net-flow write mark (uw-stream)

**Files:**

- Modify: `uw-stream/src/market_calendar.py`; Test: `uw-stream/tests/test_market_calendar.py`
- Modify: `uw-stream/src/handlers/net_flow.py` (`NetFlowHandler.__init__` and `_flush`); Test: the existing net-flow handler tests (`grep -l "NetFlowHandler" uw-stream/tests`)

**Interfaces:**

- Produces: `def session_bounds(day: date) -> tuple[datetime, datetime] | None`, UTC-aware. It returns (09:30 ET open, close), where close is 16:00 ET, or 13:00 ET on a date in `EARLY_CLOSE_DATES`. It returns None on weekends and `MARKET_CLOSED_DATES`.
- Produces: `NetFlowHandler.flushed_through: datetime | None`, None at start. `_flush` raises it to the newest `ts` in `rows` after `db.bulk_insert_ignore_conflict` returns, and never lowers it. A flush that raises leaves it unchanged. It is one value, not per ticker, so it stays bounded (R1). The spec's readiness rule (b) explains why it replaces an idle check.

- [x] **Step 1: Write the failing tests.**
  - `test_session_bounds_full_day`: 2026-12-11 gives 14:30Z–21:00Z.
  - `test_session_bounds_early_close`: 2026-12-24 closes at 18:00Z.
  - `test_session_bounds_holiday_and_weekend_none`: 2026-12-25 and 2026-12-12.
  - `test_flushed_through_is_none_before_any_flush`.
  - `test_flushed_through_takes_newest_ts_after_a_successful_flush`: rows stamped 14:31:02Z and 14:30:58Z give 14:31:02Z.
  - `test_flushed_through_never_moves_back`: a later flush of older rows leaves it at 14:31:02Z.
  - `test_flushed_through_unchanged_when_the_flush_raises`.
- [x] **Step 2: Run the tests and confirm they fail.** Run `pytest tests -k "session_bounds or flushed_through" -q`. Expected: FAIL.
- [x] **Step 3: Implement both.** The existing parity test against `src/data/marketHours.ts` must still pass. `ts` is the second element of a `NetFlowHandler` row (`_COLUMNS`); read its index from `_COLUMNS`, not a literal.
- [x] **Step 4: Run the tests and confirm they pass.** Run the full `pytest`. Expected: PASS.
- [x] **Step 5: Verify, review and commit.** Run the gate plus ruff; review tier Full. Commit `feat(uw-stream): Add session bounds and the net-flow write mark`. It can go out with Task 7b.
- **As built (Task 7a, 2026-12-13).** Commits `72b508ece..b81163885`, review clean after 2 fix rounds (comment edits only). It shipped with Task 7b in the overnight uw-stream batch: main `0c47d7c62..5405bec5c`, pushed 00:16 CT 2026-12-14.

### Task 7b: The `run_rollups` task, with no passes yet (uw-stream)

**Files:**

- Create: `uw-stream/src/rollups.py`; Test: `uw-stream/tests/test_rollups.py`
- Modify: `uw-stream/src/main.py`:
  - import `run_rollups` and `NetFlowHandler`;
  - append `asyncio.create_task(run_rollups(net_flow_mark), name="rollups")` to `background_tasks`.
  - `net_flow_mark` is `lambda: h.flushed_through` for the one `h` in `handlers.values()` that is an instance of `NetFlowHandler`, or `None` if there is none. `handlers` is keyed by channel name (`net_flow:SPY`, …), so `"net_flow" in handlers` is never true; find it by type. Every `net_flow:` channel shares one instance.
- Modify: `uw-stream/src/state.py`: `State` gains `rollup_last_success: dict[str, datetime]`, with `field(default_factory=dict)`. One key per pass name, so it stays bounded.
- Modify: `uw-stream/tests/test_main.py`:
  - `_stub_pipeline` sets `main.run_rollups` to `lambda *_a, **_k: _forever_bg()`, since `_forever_bg` takes no arguments;
  - `_pipeline_leak_guard` also wraps `main.run_rollups`, so a test that skips `_stub_pipeline` fails.
- Modify: `uw-stream/src/health.py` (`metrics` body: key `"rollups": {pass_name: _iso(ts)}` from `state.rollup_last_success`). The spec's "`/health`" means this `/metrics` body: `/healthz` returns only a status. Test: the existing `/metrics` body test file.
- Modify: `uw-stream/src/pipeline_stats.py` (`_report` adds `rollup_last_success` to the minute line's `extra`). Test: `uw-stream/tests/test_pipeline_stats.py`.

**Interfaces:**

- Produces in `rollups.py`:
  - `@dataclass(frozen=True) class RollupPass` with fields:
    - `name: str`;
    - `is_active: Callable[[datetime], bool]`;
    - `run: Callable[[datetime], Awaitable[None]]`;
    - `next_wake: Callable[[datetime], datetime]`.
  - `def build_passes(net_flow_mark: Callable[[], datetime | None] | None) -> list[RollupPass]`, which returns `[]` in this task. Task 8 adds the net-flow pass, built as a closure over `net_flow_mark` and only when it isn't None. Task 12 adds the two trade-volume passes, always.
    - `run_rollups` calls it once at start, and the scheduler and `_heartbeat_watch` both iterate that one list. So a pass that's off is in neither loop, and the heartbeat can't alarm on it.
    - There is no module-level `PASSES` list.
  - Success times go in `state.rollup_last_success[name]`, not a module-level dict, so `/metrics` and the minute line read them without importing `rollups`.
  - `def fire_once(alarm: str, source: str, session: date, template: str, *params: object) -> None`. It calls `capture_message(template, level="warning", params=params)` at most once per `(alarm, source, session)`.
    - The fired set is evicted, not cleared on a session change. The trade-volume passes work on D and D−1 in the same minute, so clearing on change would flip-flop and fire again.
    - Each call drops keys whose session is older than today ET − 3 days, so the set stays bounded (R1).
  - `async def run_rollups(net_flow_mark: Callable[[], datetime | None] | None) -> None`. It never returns: a `TaskGroup` of the scheduler loop and `_heartbeat_watch`.
    - With `net_flow_mark` None (no `net_flow:` channel joined), `build_passes` leaves the net-flow pass out, and `run_rollups` logs that once at start. The other passes still run.
- Scheduler loop:
  - It wakes at the minimum of each active pass's `next_wake(now)` and the next UTC minute boundary, using module-level `asyncio.sleep` and `datetime.now(UTC)`, so tests can script both as `test_pipeline_stats.py` does.
  - Each active pass's `run` sits in a try/except. On failure it logs and calls `fire_once("rollup_failed", pass_name, session, "rollup pass %s failed: %s", pass_name, exc)`. On success it sets `state.rollup_last_success[name] = now`.
  - The whole iteration (choosing passes, computing the wake time, sleeping) also sits in a try/except `Exception`, which logs, calls `fire_once("rollup_loop_failed", "scheduler", today_ET, …)`, sleeps 60 s and goes on. A bug in a pass's `is_active` or `next_wake` must not end the task: `_run` treats a finished background task as a crash and exits uw-stream, and Railway restarts it into the same bug. `CancelledError` is not caught.
- `_heartbeat_watch`:
  - Each minute, for each pass that is active now and has been active for the last `ROLLUP_STUCK_S`, if `now − state.rollup_last_success.get(name, active_since) > ROLLUP_STUCK_S`, it calls `fire_once("rollup_stuck", …)`.
  - `active_since` is the later of the start of the pass's current active window and the moment `run_rollups` started. A uw-stream deploy at 15:10 CT then gets `ROLLUP_STUCK_S` to land its first success, instead of looking six hours late.
  - It is silent while no pass is active.
  - Each iteration sits in a try/except `Exception`, like the scheduler's, which logs, calls `fire_once("rollup_loop_failed", "heartbeat", today_ET, …)` and goes on to the next minute. It calls every pass's `is_active` each minute, so a raising `is_active` would otherwise end the `TaskGroup` and exit uw-stream. Railway's `restartPolicyMaxRetries = 10` would then restart it into the same bug, with every websocket feed down. The same pattern is `pipeline_stats._run_sampler` and `_run_reporter`. `CancelledError` is not caught.
- **As built (Task 7b, 2026-12-14).** Where `uw-stream/src/rollups.py` differs from the bullets above:
  - `fire_once` tags each event `component=rollups`, `alert=<alarm>` and `source=<source>`. Sentry workflow 6507899 ("uw-stream: rollup alarms (every event)", created 2026-12-14 under the stamp-alarm spec's Phase 1) emails the owner on every `component eq rollups` event, with action interval 0, so Task 8's prerequisite is met.
  - `fire_once` keeps a session's alarms for `_FIRED_KEEP_DAYS = 5` days, not 3. Five covers the Friday session on the Tuesday after a Monday holiday, the D−1 the trade-volume passes work on (`test_fire_once_evicts_sessions_older_than_five_days`, `test_fire_once_keeps_the_friday_session_on_the_tuesday_after_a_monday_holiday`).
  - A wake a pass asks for is floored at `_MIN_WAKE_S = 1` s after now (the next UTC minute boundary has no floor), and every scheduler iteration ends in `asyncio.sleep(0)`. Without both, a `next_wake` that isn't ahead of the clock spun the loop about 2000 times before a sibling task ran.
  - `rollup_loop_failed` is filed per loop and pass: its source is `scheduler:<pass>` or `heartbeat:<pass>` when one pass's `is_active` or `next_wake` raised (`_report_loop_failure`), and the bare loop name when the whole iteration failed. The first pass to raise doesn't hide the next one for the rest of the session.

- [x] **Step 1: Write the failing tests.**
  - `test_run_rollups_runs_active_pass_and_records_success`.
  - `test_failed_pass_alarms_once_per_session_and_loop_continues`.
  - `test_fire_once_alternating_sessions_fires_once_each`: calls for D, D−1, D, D−1 send two events.
  - `test_fire_once_evicts_sessions_older_than_three_days`.
  - `test_scheduler_survives_a_raising_next_wake`: a pass whose `next_wake` raises gets one alarm, and the task is still running a minute later.
  - `test_heartbeat_survives_a_raising_is_active`: the same for the heartbeat, with `is_active` raising.
  - `test_scheduler_and_heartbeat_read_one_pass_list`: with `build_passes` monkeypatched to return one fake pass, both loops see it, and `build_passes` is called once.
  - `test_heartbeat_warns_after_rollup_stuck_s`.
  - `test_heartbeat_quiet_after_a_mid_window_start`: `run_rollups` starts at 15:10 CT with a pass active since 08:30 CT; no warning until 15:25 CT.
  - `test_heartbeat_silent_when_no_pass_active`, at Saturday 2026-12-12 12:00 CT and Tuesday 2026-12-15 02:00 CT (Review Focus 3).
  - `test_run_rollups_unwinds_on_cancel`: cancelling the task ends it promptly.
  - In `test_main.py`:
    - `test_rollups_task_crash_exits_like_other_background_tasks`, following the existing `run_drop_reporter` crash test;
    - `test_rollups_gets_the_net_flow_mark_when_net_flow_is_joined`, and `None` when it isn't.
  - `test_metrics_body_has_rollups_key`, and in `test_pipeline_stats.py`, `test_minute_line_has_rollup_last_success`.
- [x] **Step 2: Run the tests and confirm they fail.** Run `pytest tests/test_rollups.py tests/test_main.py -q`. Expected: FAIL (`ModuleNotFoundError: rollups`).
- [x] **Step 3: Implement** to the interfaces above.
- [x] **Step 4: Run the tests and confirm they pass.** Run the full `pytest`. Expected: PASS.
- [x] **Step 5: Verify, review and commit.** Run the gate plus ruff; review tier Full. Commit `feat(uw-stream): Add the rollups background task`. Push after 15:00 CT. With `build_passes` returning `[]`, it does nothing.
- **Shipped (Task 7b).** Commits `e80e8df62`, `cd69b1965`, `427f7f460`, `d0154308d` and `117cf8330`, review clean after 2 fix rounds. It went out with Task 7a in main `0c47d7c62..5405bec5c`, pushed 00:16 CT 2026-12-14.

### Task 8: Net-flow pass into `flow_data` (Phase 3a; gate: 0a passes)

**Files:**

- Modify: `uw-stream/src/rollups.py`; Test: `uw-stream/tests/test_rollups.py`
- Modify: `uw-stream/README.md` (a "Rollups" section, and the background-task list)

**Interfaces:**

- Consumes: `session_bounds` and `NetFlowHandler.flushed_through` (Task 7a), the `net_flow_mark` callable (Task 7b), `db.fetch(label, sql, *args)` and `db.execute(label, sql, *args)`.
- Produces:
  - `NET_FLOW_SOURCES: dict[str, str] = {"SPY": "spy_flow", "QQQ": "qqq_flow"}`; Task 11 adds `"SPX": "spx_flow"`.
  - `NET_FLOW_CUTOFF: timedelta` and `NET_FLOW_SESSION_START: Literal["et_midnight", "rth_open"]`, with values from 0a: `NET_FLOW_CUTOFF = timedelta(seconds=90)` (the owner's pick on 2026-12-14; see the spec's Phase 0 results) and `NET_FLOW_SESSION_START = "et_midnight"`.
  - `NET_FLOW_FIRST_LABEL: time` (ET), from 0a. `NET_FLOW_FIRST_LIVE_RUN = time(9, 26)` (ET), the cron's first run.
  - `NET_FLOW_FINAL_SWEEP_CT = time(17, 0)`: from then on, rule (b) needs only the wall clock.
  - `NET_FLOW_INSERT_SQL`: the spec's statement with params `$1 date, $2 labels timestamptz[], $3 source, $4 ticker, $5 session_start, $6 cutoff interval`.
  - `def due_labels(day: date, now: datetime) -> list[tuple[datetime, timedelta]]`: (label, cutoff) pairs from `NET_FLOW_FIRST_LABEL` through the close label, with `L + cutoff <= now`.
    - The cutoff is `5 min` for a label with `L + 5 min <= NET_FLOW_FIRST_LIVE_RUN` (a whole pre-open window), and `NET_FLOW_CUTOFF` otherwise.
    - If 0a finds the pre-open REST rows don't hold whole windows, every label uses `NET_FLOW_CUTOFF`, and the spec records that.
  - `def ready(label: datetime, cutoff: timedelta, newest_tick: datetime | None, now: datetime, mark: datetime | None) -> bool`: the spec's rules.
    - (a) `newest_tick >= label + cutoff + SETTLE_S`;
    - (b) `now >= label + cutoff + MAX_WAIT_S`, and either `mark >= label + cutoff` or `now` is at or past `NET_FLOW_FINAL_SWEEP_CT`.
  - The pass runs one `NET_FLOW_INSERT_SQL` per (source, cutoff) group of ready missing labels, so at most two statements per source per run.
  - A session-done set of `(source, date)`, in process. A source is done once its close label is present. The labels are cumulative and each run writes every ready missing label in one statement, so earlier labels were settled by then. After that the pass stops querying the source until the next session, so it doesn't wake Neon every 5 s until 17:30 CT. Evict dates older than today ET (R1).
  - An empty set of `(source, date, label)`, in process. A label that was ready but wrote no row has no ticks in its window. The INSERT's inner join writes nothing for it, and no replay will bring ticks. Mark it empty, and stop retrying it.
    - Example: uw-stream rejoins at 09:31:40 ET, and SPY's 09:25 and 09:30 labels hold nothing. Without the mark, the pass would rerun those INSERTs every 5 s until 17:30 CT.
    - Evict it with the done set.
  - Order within one run, per source:
    1. read the present labels and the newest tick;
    2. write the ready missing labels, and mark the empty ones;
    3. judge the alarms.
  - The falling-behind alarm compares the newest resolved label (present or marked empty) against the latest label whose `L + cutoff + MAX_WAIT_S` has passed. With nothing resolved yet, the newest resolved label counts as `NET_FLOW_FIRST_LABEL` − 5 min. So a pre-open `NET_FLOW_FIRST_LABEL` doesn't fire the alarm at every open, before the first run's write.

- **As built (Task 8, 2026-12-15).** Commits `b4b6cb2e7` and `729031c37`, on main as `bf9ecf248` and `d7008ffef`, pushed 17:03 CT 2026-12-15. Where `uw-stream/src/rollups.py` differs from the bullets above:
  - `NET_FLOW_FIRST_LABEL = 07:30 ET`, because 0a found the first REST label at 06:30 CT every session. The pre-open REST rows hold whole windows, so the 5-minute cutoff path applies to them.
  - A source is done once every grid label is resolved (written or marked empty), not once its close label is present. With the close-label rule, a cutover-evening gap earlier in the session would never be filled. The review judged it correct and safe.
  - Rule (a) caps the newest tick at the pass's own clock, `min(newest, now)` in Python, as the handler caps its mark (Ruling 19). A tick stamped up to 5 minutes ahead no longer readies a label early, and with the cap every ready label is also due.
  - `due_labels` is the live path: `_roll` builds its candidates from it and `next_wake` asks it which labels are due.
  - A third alarm, `net_flow_gap`, goes through `fire_once` once per source and session (Ruling 20). Within one statement a later label's cumulative window holds the earlier label's ticks, so an empty label after a written one means the statement is wrong. A statement that writes nothing looks like a quiet ticker and doesn't raise it.
  - Before and after a write, the pass reads which labels are present. A label another writer stored first is skipped, not marked empty. On the push evening the pass found all 103 SPY and QQQ labels the cron had written, wrote nothing, and recorded `net_flow` in `rollup_last_success` at 17:04 CT.
  - Checked against production before the push (read-only, 2026-12-15): the SELECT body for four SPY labels against the REST rows. 10:00, 12:00 and 14:55 CT were within 0.02–0.5%, net volume was equal and `created_at` was within 0.3 s. 08:30 CT carries the opening-burst gap 0a measured. A 103-label late fill ran in 404 ms on an index-only scan.

- [x] **Step 1: Write the failing tests.** Fake `db.fetch` and `db.execute` with `monkeypatch`, recording the SQL and args.
  - `test_label_ready_by_stream_progress`.
  - `test_label_ready_by_max_wait_once_the_writer_is_past_the_cutoff`, plus `test_not_ready_by_max_wait_while_the_mark_is_behind` (a backlog).
  - `test_final_sweep_ignores_the_mark_after_1700_ct`.
  - `test_pre_open_labels_use_the_whole_window`: a 09:15 ET label gets a 5-minute cutoff, and 09:25 ET gets `NET_FLOW_CUTOFF`; two statements, each with its own `$6`.
  - `test_first_label_is_net_flow_first_label`.
  - `test_session_done_once_the_close_label_is_present`: later runs that session make no `db` call for that source.
  - `test_empty_ready_label_is_not_retried`: first stored tick at 09:31:40 ET; the 09:25 and 09:30 labels are tried once, then never again.
  - `test_no_behind_alarm_on_the_first_run_at_the_open`, with a pre-open `NET_FLOW_FIRST_LABEL`.
  - `test_net_flow_off_when_no_mark`: `build_passes(None)` has no `net_flow` pass, and the heartbeat never checks one.
  - `test_every_sql_param_is_cast`: every `$n` in `NET_FLOW_INSERT_SQL` and the pass's read queries is followed by `::` (Global Constraints).
  - `test_tick_at_cutoff_excluded`: the `$6` cutoff and strict `<` in the SQL text (Review Focus 2).
  - `test_many_labels_one_statement_with_created_at_label_plus_cutoff`: one `execute` call; `$2` holds every missing label; the SQL contains `l.label + $6` in the `created_at` position.
  - `test_late_fill_after_restart` and `test_missing_close_label_filled_after_close`.
  - `test_insert_is_on_conflict_do_nothing`.
  - `test_stale_alarm_silent_until_open_plus_stale_tick_s`, then it fires once per source.
  - `test_behind_alarm_silent_until_first_label_due`, then it fires once per source.
  - `test_no_alarm_after_close`.
  - `test_half_day_labels_end_at_early_close` (Review Focus 1).
  - `test_no_pass_on_holiday_or_after_1730_ct`.
  - `test_next_wake_every_5s_while_a_label_waits`.
- [x] **Step 2: Run the tests and confirm they fail.** Run `pytest tests/test_rollups.py -q`. Expected: FAIL.
- [x] **Step 3: Implement** the pass, and add `RollupPass("net_flow", …)` to what `build_passes` returns when `net_flow_mark` isn't None. It is active on trading days from the open until 17:30 CT. The builder chooses its inner queries: the newest tick per ticker, and the labels already present for (date, source), both served by existing indexes.
- [x] **Step 4: Run the tests and confirm they pass.** Run the full `pytest`. Expected: PASS.
- [x] **Step 5: Verify, review and commit.** Run the gate plus ruff; review tier Full. Commit `feat(uw-stream): Roll websocket net flow into flow_data for SPY and QQQ`. Push it after 15:06 CT on Task 9's evening, ahead of Task 9 (Global Constraints, "A REST writer is cut only once its replacement is live").

### Task 9: Cut `fetch-net-flow` to SPX; fence the backfill (Phase 3b; gate: 0a passes)

**Files:**

- Modify: `api/cron/fetch-net-flow.ts` (`TICKERS` → SPX only, plus the header and comments that say three tickers)
- Modify: `api/__tests__/fetch-net-flow.test.ts`. Rewrite the three-ticker tests for one ticker. "Partial" can't happen with one source, so those tests become a success case and an error case.
- Modify: `scripts/_lib/flow-data-backfill.mjs` (export `WS_ROLLUP_CUTOVER`; `ingestItem` skips a fenced source on or after its date), `scripts/backfill-netflow.mjs` (header)
- Modify (docs): the SPY and QQQ net-flow rows in `docs/ARCHITECTURE.md` and `ml/docs/ROADMAP.md` now name the uw-stream rollup. Task 11 changes only the SPX row, so these stay right if 4b fails.
- Test: `scripts/_lib/flow-data-backfill.test.mjs`

**Interfaces:**

- Produces: `export const WS_ROLLUP_CUTOVER = Object.freeze({ spy_flow: '<first session after the push>', qqq_flow: '<same>' })`. Task 11 adds `spx_flow`.

- **As built (Task 9, 2026-12-15).** Commits `854d97550`, `7445f62eb` and fix `19285cb01`, on main as `f8482ff82`, `2b851d5c3` and `2484fdadd`, pushed about 17:31 CT 2026-12-15 after Task 8's checks.
  - `WS_ROLLUP_CUTOVER` is `'2026-12-16'` for `spy_flow` and `qqq_flow` (Ruling 21).
  - The fence sits in `processFlowDay`, not `ingestItem`. A fenced item is left out before the fan-out, logged, and counted only in `fenced`, so a failed SPX fetch on a fenced day reads "1 of 1 tickers failed".
  - The cron's all-zero `checkDataQuality` no longer covers `spy_flow` and `qqq_flow`. The spec replaces it with the rollup's stale-source alarm.
  - The `uw-stream` rollup row in `docs/ARCHITECTURE.md` sits in the live-ingest table, not the cron table.
  - Ruling 22: the cron still treats an empty SPX payload in market hours as a clean success, with no metric. That behavior predates this task, and Task 11 deletes the cron if SPX passes.
  - Task 11 note: once `spx_flow` is fenced, a post-cutover backfill day fetches nothing, and the shared summary lists it as an empty day. Give an all-fenced day its own message.

- [x] **Step 1: Write the failing tests.**
  - `it('skips spy_flow and qqq_flow on and after the cutover, and still writes spx_flow')`: a run over the cutover date makes no UW request for SPY or QQQ on that date, and logs the skip.
  - `it('backfills spy_flow before the cutover')`.
  - In `fetch-net-flow.test.ts`: `it('fetches only SPX and stores spx_flow')`.
- [x] **Step 2: Run the tests and confirm they fail.** Run `npm run test:scripts -- scripts/_lib/flow-data-backfill.test.mjs` and `npx vitest run api/__tests__/fetch-net-flow.test.ts`. Expected: FAIL.
- [x] **Step 3: Implement** to the interface above.
- [x] **Step 4: Run the tests and confirm they pass.** Same commands. Expected: PASS.
- [x] **Step 5: Verify, review and commit.**
  - Run `npm run review`; review tier Full. Commit `feat(net-flow): Hand SPY and QQQ flow_data to the uw-stream rollup`.
  - Push order, the same evening (Global Constraints, "A REST writer is cut only once its replacement is live"):
    1. After 15:06 CT, cherry-pick and push Task 8. That lets the cron's 15:01 CT close-label run land first.
    2. Wait for the Railway build. Its pipeline minute line must show `net_flow` in `rollup_last_success`: the pass finds that day's labels present and succeeds.
    3. Only then cherry-pick and push Task 9. If the Railway build failed, Task 9 waits, and the cron keeps writing SPY and QQQ.
  - `scripts/` is not in the nightly watch paths (`nightly/README.md`).
- [x] **Step 5b: Morning check on the first session (main session), about 08:45 CT.** `spy_flow` and `qqq_flow` rows exist for today, through the 08:35 CT label. If they don't, revert Task 9 at once, so the cron writes them again, and tell the owner. The analyze prompt and the features read these rows all session.
  - Done late, at 17:05 CT on 2026-12-16, and passed: 103 labels each for `spy_flow` and `qqq_flow`, 06:30–15:00 CT, none all-zero. `created_at` is the label plus 90 s in market hours and plus 300 s before 08:25 CT, which is what the rollup sets (`NET_FLOW_CUTOFF`, and one label step for whole-window labels). On 2026-12-15 the cron's pre-market rows landed 690–7,290 s after their labels.
- [x] **Step 6: First two sessions (main session), 15:00–18:00 CT.** Compare the live rows with the labels rebuilt from `net_flow_per_ticker_history`.
  - Compare the 08:30–14:55 CT labels only. The history table holds 08:30–14:59 CT ticks, so the labels before 08:30 CT and the close label have no reference (Task 0, 0a).
  - Judge against the 0a gate if the rebuilt labels passed it in 0a. If they didn't, use the gap 0a measured between them and the REST rows as the allowance (spec, Phase 0a "Build the reference that outlives the cutover"), and show the owner both numbers.
  - Report to the owner with the write-time difference.
  - **As built (2026-12-16 and 2026-12-17).** 0a's rebuild failed its own gate, so both sessions were judged against 0a's history-vs-REST gap. Result files: `docs/tmp/retire-ws-crons/task9-step6-session1-2026-12-16.md` and `…-session2-2026-12-17.md` (not tracked).
    - Both sessions: the live rows equal a rebuild from `ws_net_flow_per_ticker` at the 90 s cutoff on 156 of 156 labels, in all three fields. Signs pass.
    - Session 1 failed only SPY npp, from one label (13:45). Session 2 failed five of six fields against that allowance:
      - QQQ ncp: median 3.50M vs 2.34M allowed.
      - QQQ net volume: max 16,025 vs 14,009.
      - SPY ncp: median 4.39M vs 2.03M, max 27.9M vs 6.14M.
      - SPY npp: correlation 0.99302 vs 0.99381.
      - SPY net volume: max 122,312 vs 105,229.
    - Every miss traces to what the history can't see:
      - Pre-open flow: the history starts at 08:30 CT. On 12-17 the pre-open net call premium was QQQ 3.20M and SPY 3.80M, against at most 2.4M in 0a. The old REST rows carried pre-open flow too.
      - Bursts between 60 and 90 s after a label: the live row includes them and the per-minute history can't. The largest was SPY +18.0M call premium from 14:46:00 to 14:46:30 CT, checked on Neon.
    - Rulings 27 and 38: both sessions pass on everything the reference can see.
    - A fixed allowance doesn't scale with the day's pre-open flow; a later compare should net that out first.
    - Write time: label + 90 s, where the REST cron wrote at about + 89.5 s. Pre-open labels now land from 06:35 CT onward instead of in one batch at 08:31:29.

### Task 10: Join `net_flow:SPX` (Phase 4a; gate: 0d shows SPXW ticks are not stored as `SPX`)

**Files:**

- Modify: `uw-stream/tests/test_channel_shards.py`:
  - `PRODUCTION` gains `net_flow:SPX` after `net_flow_lottery`;
  - in `test_off_gives_todays_six_shards_exactly`, the pinned shard lengths `[45, 45, 45, 43, 45, 41]` → `[45, 45, 45, 43, 45, 42]`, and its comment's "net_flow 45 + 41" → "45 + 42";
  - leave the `[45, 41]` in `test_on_appends_two_mirrors_after_the_unchanged_six` alone. It counts the option_trades mirror shards, which don't change.
- Modify: `uw-stream/README.md` (the production list, the conn5 row 41 → 42, and "86 net_flow" → 87)

- [x] **Step 1: Add `net_flow:SPX` to `PRODUCTION` only. Run the test and confirm it fails.** Run `pytest tests/test_channel_shards.py -q`. Expected: FAIL in `test_off_gives_todays_six_shards_exactly`, with 42 against the pinned 41.
- [x] **Step 2: Update the pin and its comment. Run the test and confirm it passes.** Same command. Expected: PASS. Then make the README match. No code changes in this task: the test pins the production layout that the new variable will produce.
- [x] **Step 3: Verify, review and commit.** Run the gate plus ruff; review tier Light. Commit `chore(uw-stream): Join net_flow:SPX`.
- [x] **Step 4: Set the variable and push (main session, after 15:00 CT).**
  - Set Railway `WS_CHANNELS` through the CLI with stdin, never printing the value (memory `feedback_railway_cli_sets_secrets`). Push the commit the same evening.
  - First check `railway variable set --help` for whether setting a variable redeploys by itself and how to skip that. Set it without a redeploy, then push, so the push's redeploy is the only drop of the feed. If the CLI can't skip it, set the variable after 15:00 CT and accept two redeploys.
  - The `net_flow` handler is already registered, so the variable-before-handler order (memory `project_uw_stream_ws_channels_deploy_order`) doesn't bind here.
  - Next session, confirm the join ack and `SPX` rows in `ws_net_flow_per_ticker`.
  - Tell the owner that conn5 is now at 42 of 45, and that the IV-capture spec's +3 would make it 45/45.
- **As built (Task 10, 2026-12-14).** Review `pass` (Light). On main as `ad04b9cd6`. `WS_CHANNELS` was set through stdin with `--skip-deploys`, then pushed 16:42 CT 2026-12-14. Railway deploy `fab51578` joined all 9 sockets, and conn5 acked 42 of 42, so UW accepted `net_flow:SPX`. On 12-15 `ws_net_flow_per_ticker` held 14,128 `SPX` rows (14:30Z–21:59Z) next to 26,064 `SPXW`.

### Task 11: SPX net flow (Phase 4b; after 5 sessions of SPX ticks; owner sign-off)

- [x] **Step 1: Run the comparison (main session).** Run 0a's comparison against `spx_flow`, refitting `$cutoff` and `$session_start` for SPX. Hand the numbers to the owner. On a fail, or if UW refused the channel, record the result in the spec and stop here: `fetch-net-flow` stays, SPX only.
  - _As found (2026-12-21):_ passed, but on `SPX` + `SPXW` summed, not `SPX` alone. The cutoff (90 s), session start (ET midnight), `SETTLE_S` and `MAX_WAIT_S` all stay SPY's. Numbers: the spec's Phase 4b result.
- [ ] **Step 2: Implement.** The owner signed off on 2026-12-21 at 16:29 CT on three things: `spx_flow` is the sum of the two tickers, the cron is deleted, and the 15:05–15:55 CT post-close labels stop. Commit A first; commit B1 (the repair follows) a session later. On 2026-12-21 the owner also chose "SPX joins the repair".
  - _Owner, 2026-12-21 17:40 CT ("Keep it until repair can"):_ commit B2 (the cron goes) waits until the net-flow repair can rewrite `spx_flow` rows: its Phase 0 replay has passed on SPX's sessions, and the owner has said yes to its write phase for `spx_flow`. Until then both writers run, and the cron writes each label first. Why: once the cron is gone, nothing could refill an `spx_flow` session the websocket lost part of.
  - **Commit A: uw-stream, the shared fixture and its TypeScript twins.**
    - `uw-stream/src/rollups.py`:
      - `NET_FLOW_SOURCES: dict[str, tuple[str, ...]]`, keyed by source: `{"spy_flow": ("SPY",), "qqq_flow": ("QQQ",), "spx_flow": ("SPX", "SPXW")}`. Every user of the map follows: `run`, `next_wake`, `_roll`, `_write`.
      - `NET_FLOW_INSERT_SQL`: `$4` becomes `text[]`, joined on `t.ticker = ANY($4::text[])`.
      - A source's newest tick is the oldest of its tickers' newest ticks, each capped at `now`. It is None when any of its tickers has no tick. Read one row per ticker in one statement per source: `unnest($1::text[]) AS k(ticker) LEFT JOIN LATERAL (… WHERE t.ticker = k.ticker ORDER BY t.ts DESC LIMIT 1) n ON true`, so each ticker keeps the backward scan on `ws_net_flow_per_ticker_cov_uq` and a ticker with no tick still returns its row, with NULL. A missing row or a NULL is None. Take the minimum in Python, not with SQL `MIN`, which skips NULLs and would lose the None case. Pass the tickers as a list.
      - _Checked on production, read-only (2026-12-21, 17:30 CT):_ the insert's SELECT body over all 103 labels of 12-21 took 1.9 s for `{SPX, SPXW}` and 0.8 s for `{SPY}`, on an index-only scan of `ws_net_flow_per_ticker_cov_uq` with `ticker = ANY(…)`; a live pass writes one label. The newest-tick read took under 0.1 ms per call, and returned `(NO_SUCH_TICKER, NULL)` for a ticker with no tick. The `{SPX, SPXW}` values matched the cron's 79 `spx_flow` rows of 12-21, with no `ncp` sign miss and a largest `ncp` gap of 1.5% of the session's largest `|ncp|`. Script: `scratchpad spx-check/explain.mjs` (not kept).
      - Rule (a) and the stale alarm both use that newest tick. So a label waits for the slower ticker (Step 1: a median 7.6 s and at most 30.7 s past the cutoff). A stalled `SPX` channel raises the stale alarm even while `SPXW` still ticks.
      - `NET_FLOW_CUTOFF`, `NET_FLOW_SESSION_START`, `NET_FLOW_FIRST_LABEL` and the grid stay shared. SPX's 06:30–08:25 CT labels hold no ticks; they resolve as empty through rule (b) and raise no alarm.
      - Rule (b) needs the handler's mark, and SPX's pre-open labels can resolve only through rule (b): their newest tick is the previous session's. So a uw-stream restart before 08:30 CT, with no mark yet, would leave all 24 unresolved and fire `net_flow_behind` for `spx_flow`. The falling-behind alarm therefore waits while the handler has no mark. Nothing can resolve through rule (b) then, and a handler that never writes is the stale alarm's case.
      - The comment above `NET_FLOW_SOURCES` and the README's "Rollups" section say that `spx_flow` sums two tickers, and why: REST's `SPX` is both chains.
      - Comments that go stale: the `_session_start` comment (Task 11 "may pick" `rth_open`: it didn't), the `ready` docstring and the `SETTLE_S` comment ("the ticker's newest stored tick" becomes the source's).
    - Tests in `uw-stream/tests/test_rollups.py`. `test_every_sql_param_is_cast` covers the new read. Existing tests that change, and how (review 2):
      - The falling-behind tests give the pass a mark (for example `lambda: now`), so they keep testing the alarm and not the new early return: `test_behind_alarm_silent_until_first_label_due`, `test_behind_alarm_compares_with_the_newest_written_label`, `test_each_alarm_fires_again_on_the_next_session`, `test_no_alarm_after_close`. Likewise `test_no_behind_alarm_on_the_first_run_at_the_open` and `test_no_behind_alarm_while_no_label_is_due_yet`, which would otherwise pass whatever the code does.
      - The map's new key and third source: `_stream` (it loops over the map's keys to store ticks), the two-source lists `["qqq_flow", "spy_flow"]` in the behind and stale tests, `test_net_flow_constants_are_the_owners_picks`, the `"$4::text"` cast check, `spy_calls[1][2] == ("SPY",)`, and `test_missing_close_label_filled_after_close` (its count of writes).
      - `test_spx_flow_sums_spx_and_spxw`: the `spx_flow` insert gets `$4 == ["SPX", "SPXW"]`, and the SQL joins on `ANY($4::text[])`.
      - `test_label_waits_for_the_slower_ticker`: with `SPXW` past cutoff + `SETTLE_S` and `SPX` short of it, rule (a) doesn't ready the label. Once both are past, it does.
      - `test_newest_is_none_when_one_ticker_has_no_tick`.
      - `test_stale_alarm_when_one_ticker_is_stale`.
      - `test_spx_pre_open_labels_resolve_empty_without_alarm`: the first `SPX` and `SPXW` ticks come at 08:30:02 CT. The 06:30–08:25 CT labels are marked empty, and 08:30 CT onward are written. No `net_flow_gap`, stale or falling-behind alarm fires.
      - `test_no_behind_alarm_before_the_handler_has_a_mark`: uw-stream restarts at 08:29:58 CT, and the 08:30 CT run finds no mark. No `net_flow_behind` fires for `spx_flow`. Once the mark exists, the pre-open labels resolve empty.
    - The shared label-grid fixture. The net-flow repair follows `spx_flow` in commit B1 below (the repair spec's Parity section; the owner confirmed on 2026-12-21: "SPX joins the repair"). Until B1, the fixture says the repair doesn't carry it yet.
      - `api/__tests__/fixtures/net-flow-label-grid.json` gains `spx_flow`, with the same six days on SPY's grid. Each source gains `wsTickers` (`["SPY"]`, `["QQQ"]`, `["SPX", "SPXW"]`) and `repaired` (true, true, false). `ticker` stays the REST ticker (`SPX` for `spx_flow`). The `_comment` says which side reads which key.
      - `uw-stream/tests/test_net_flow_grid_parity.py` compares `{source: tuple(entry["wsTickers"])}` over every source with `rollups.NET_FLOW_SOURCES`. Its grid test runs for `spx_flow` too.
      - `api/__tests__/net-flow-labels.test.ts` compares `NET_FLOW_SOURCES` in `api/_lib/net-flow-labels.ts` (unchanged in A: SPY and QQQ) with the fixture's `repaired` sources only. It checks the TypeScript grid against every source's days, `spx_flow` included. The header comment of `net-flow-labels.ts` says `spx_flow` is rolled, and that the repair takes it on in B1.
    - Seven files, past the five-file limit in Global Constraints. The fixture ties the Python and TypeScript sides, so they can't land apart; the owner treats the limit as soft.
    - Review tier Full. The gate only seals a uw-stream tree, so also run uw-stream's ruff and pytest by hand.
    - Push after 15:06 CT. It redeploys uw-stream and Vercel. Until commit B2, both writers run. Both use `ON CONFLICT DO NOTHING`, and the cron writes each live label at about L + 89 s, before the rollup can (L + 95 s at the earliest). So the rollup mostly finds them present, while its reads, the empty pre-open labels and its alarms run live.
  - **Morning after A (main session, about 08:45 CT).** A's SQL first runs for real at the pre-open labels. Check that `spy_flow` and `qqq_flow` have today's rows through the 08:35 CT label, that SPX's 06:30–08:25 CT labels were resolved empty with no alarm (Railway `warn`/`error` logs), and that `spx_flow` has the cron's 08:30 and 08:35 CT rows. If SPY or QQQ is missing, revert A at once (after telling the owner; it redeploys uw-stream mid-session, so a quick look at what failed comes first).
  - **Check before commits B1 and B2 (main session, the first session after A, after the cron's 15:01 CT run and before 17:45 CT).**
    - Railway shows commit A's deployment active, the minute line shows `net_flow` in `rollup_last_success`, and no net-flow alarm fired that session.
    - Read-only: run the rollup's SELECT body from `NET_FLOW_INSERT_SQL` (`$4` = `{SPX, SPXW}`, 90 s, ET midnight) for every label of that session. Judge it against the cron's `spx_flow` rows by the net-flow gate. Run it under `EXPLAIN (ANALYZE, BUFFERS)` as well, and record the plan and the time; Tasks 8 and 12 did the same before their pushes.
    - On a miss, B1 and B2 wait, and the owner sees the numbers.
  - **Commit B1: the net-flow repair follows `spx_flow` (Vercel).** The repair spec's Parity section; owner, 2026-12-21: "SPX joins the repair".
    - The TypeScript map carries each source's REST ticker and its websocket tickers: `spx_flow` ← REST `SPX`, websocket `SPX` and `SPXW`; SPY and QQQ one each. The builder picks the shape. Every user of `NET_FLOW_SOURCES` in `api/` follows: `runRepair` and `evaluate` in `api/cron/fetch-net-flow-history.ts`.
    - The repair's websocket read takes the source's tickers: `readWsNetFlow(tickers: string[], …)`, with `WS_NET_FLOW_SQL` in `api/_lib/net-flow-repair-store.ts` on `ticker = ANY($1::text[])`. Its buckets and gaps then cover both tickers together (combined largest gap 2.5–8.0 s, against `SHORT_GAP_S` = 10). Add a pglite test of a two-ticker read and its gaps.
    - `api/cron/fetch-net-flow-history.ts`: add `SPX` to `TICKERS` (the Lottery set holds `SPXW`, not `SPX`), because today's repair check takes its REST ticks from that fetch. Every reader of `net_flow_per_ticker_history` filters by ticker, so the new `SPX` rows join no other ticker's sums. Two endpoints, `api/net-flow-history.ts` and `api/ticker-net-flow-current.ts`, accept `?ticker=SPX`; both read the websocket table first, and `ws_net_flow_per_ticker` has `SPX` rows every session since 2026-12-15. REST `SPX` is both chains, so on a session the websocket lost entirely, `?ticker=SPX` would show REST's both-chains series (display only). Pulling `SPX` history back to earlier dates would also fill the charts of the old Silent Boom `SPX` rows (about 250, per the brief), so do that only knowingly.
    - Until `spx_flow`'s rollup cutover (the day after B2's push) the repair checks it in shadow, not silently skipped (owner, 2026-12-22: live SPX checks before the write question). Its stored rows are still the cron's REST values, and comparing them with websocket sums trips on the normal gap between the two series, so a shadow day compares REST with the websocket-only rebuild instead: the full check runs (REST summary, `readWsNetFlow` over `SPX` and `SPXW`, short minutes, replacement values, `decideRepair`), but the stored side is the plain websocket recompute, not `flow_data`. The report carries `shadow: true`, and the alert text and Sentry tag say shadow (the per-run `net_flow_repair_unchecked` message marks it in its text only, as `spx_flow (shadow)`, and carries no shadow tag). Nothing is read from or written to `flow_data` on a shadow day. From the cutover date on, `spx_flow` is checked against its stored rows like SPY and QQQ. In a shadow check the stored side equals the plain recompute, so a late-arriving tick (`changedWithoutShort`) cannot show; B2's close check covers that. The date is `checkFrom` on `NET_FLOW_SOURCES`: `'always'` for SPY and QQQ, `'not_yet'` for `spx_flow` until B2 sets it.
    - Fixture: `spx_flow`'s `repaired` key goes away (the repair's map now holds all three sources); the vitest asserts the REST ticker and the websocket tickers over every source in the map.
    - Writes stay off: Phase 3 of the repair is not shipped. Its rule was measured on SPY and QQQ only, so in `docs/superpowers/plans/2026-12-17-net-flow-repair.md` Phase 3 gains a line: `spx_flow` repairs are written only after the repair's Phase 0 replay has been run on SPX's sessions and the owner has said yes. Until then its dry-run results are reported beside SPY's and QQQ's, outside Phase 2's count of clean runs.
    - Review tier Full. Push after the check above passes, ahead of B2 (ledger Ruling 42). Its `SPX` fetch starts the REST `SPX` history that the repair's Phase 0 replay on SPX's sessions needs. Until B2 it checks every `spx_flow` day in shadow, because its stored-rows check starts at the rollup cutover.
  - **Commit B2: Vercel.** Waits for the repair to be able to write `spx_flow` (Step 2's owner note above).
    - Delete `api/cron/fetch-net-flow.ts`, `api/__tests__/fetch-net-flow.test.ts`, its `vercel.json` entry and `SCHEDULE_MAP['fetch-net-flow']`. Remove it from the cron-monitor trim's job table if that has landed (Global Constraints). Lower the pinned cron counts by one: `api/__tests__/cron-jobs.test.ts` (80) and `api/__tests__/crontab.test.ts` (88), as Task 13 did.
    - `scripts/_lib/flow-data-backfill.mjs`: `WS_ROLLUP_CUTOVER` gains `spx_flow`, set to the session after B2's push, plus a test. Give an all-fenced day its own message (Task 9's note), plus a test. Its comments that cite `fetch-net-flow.ts` as what they mirror say what they mirror now. Update the header of `scripts/backfill-netflow.mjs` and the `uw-stream/README.md` mentions of the cron.
    - `uw-stream/tests/test_net_flow_grid_parity.py`: reword the module docstring (the sentences saying the TypeScript repair does not carry `spx_flow` yet, and that the fixture's `repaired` key says so) and the comment above the `wsTickers` assertion (it names `repaired` as a key of the TypeScript side). B1 dropped the key, and the repair's map holds all three sources. B1 left the file alone because uw-stream's Railway watch paths are set in the dashboard, so a test edit may redeploy it; B2's push touches `uw-stream/README.md` anyway and waits for after 15:00 CT.
    - `api/_lib/net-flow-labels.ts`: set `spx_flow`'s `checkFrom` in `NET_FLOW_SOURCES` to the same date as its new `WS_ROLLUP_CUTOVER` entry (the session after B2's push), and change the `'not_yet'` pin in `api/__tests__/net-flow-labels.test.ts` to that date. Without it every B2 gate passes, and the repair keeps checking `spx_flow` against its own websocket rebuild for good while `flow_data` holds the rollup's rows, unchecked.
    - About ten files, past the five-file limit; most are deletions, pinned counts and comments. B1 is separate so the repair change reviews on its own.
    - Fix the SPX mentions in `docs/ARCHITECTURE.md` and `ml/docs/ROADMAP.md`.
    - Review tier Full. Push after 15:06 CT, once the check passes and the repair can write `spx_flow`. Delete the cron's Sentry monitor that evening, if it still exists. That session's post-close labels are never written, because the cron is gone before the next morning's 08:26 CT run. The owner accepted that.
  - **First session after B2 (main session, about 08:45 CT).** Run Task 9's morning check for `spx_flow`: today's rows through the 08:35 CT label (none before 08:30 CT), none all-zero. If it fails, revert commit B2 so the cron writes again, and tell the owner. A revert fills only missing labels, because the cron inserts with `ON CONFLICT … DO NOTHING`. Rows the rollup wrote wrong stay until the owner approves deleting them; the cron or the backfill then refills them. `spx_flow` feeds the Take-It input `spx_flow_diff`, so a gap there is worse than one in SPY or QQQ.
  - **That session's close (main session, after 15:05 CT and before 17:45 CT).** Read-only: every stored `spx_flow` row of the day equals a rebuild from `ws_net_flow_per_ticker` (`SPX` and `SPXW`, 90 s, ET midnight), on `ncp`, `npp`, `net_volume` and `created_at`. A label written before its slower ticker had settled would show here and in no earlier check. Report it to the owner. On a mismatch, say which labels and by how much.
  - **The first half day after B2 (2026-12-24, close 12:00 CT).** Repeat the close check, and look for a stale or falling-behind alarm. Step 1 measured how sparse `SPX` ticks are on full sessions only.

### Task 12: Trade-volume passes (Phase 5a; gate: 0e under 10 s, and the owner accepts the row count if it is over 500,000)

**Files:**

- Modify: `uw-stream/src/rollups.py`; Test: `uw-stream/tests/test_rollups.py`
- Modify: `uw-stream/src/db.py`; Test: `uw-stream/tests/test_db.py`
- Modify: `uw-stream/README.md`

**Interfaces:**

- Produces in `db.py`: `async def execute_in_transaction(label: str, statements: Sequence[tuple[str, Sequence[object]]]) -> None`. It runs all statements on one acquired connection inside `conn.transaction()`, with the whole closure retried through `_with_db_retry`.
- Produces in `rollups.py`:
  - `STRIKE_TRADE_VOLUME_ROOTS: dict[str, frozenset[str]]`: the 17 `STRIKE_IV_TICKERS` labels, with `SPXW → {SPX, SPXW}`, `NDXP → {NDX, NDXP}`, `RUTW → {RUT, RUTW}`, and each other ticker → itself. `$underlyings` and `$roots` both use this set.
  - `WS_OPTION_TRADES_RETENTION_DAYS = 2`.
  - `TRADE_VOLUME_INSERT_SQL`: the spec's statement, with `$1 label_ticker, $2 underlyings text[], $3 open, $4 close, $5 roots text[]`.
  - `def eligible_sessions(now: datetime) -> list[date]`: trading days D with `D >= today_ET − WS_OPTION_TRADES_RETENTION_DAYS` and `close(D) + 30 min <= now`.
  - Two `RollupPass` entries:
    - `trade_volume_evening`: trading days, from close + 30 min every 5 min until 17:30 CT;
    - `trade_volume_catchup`: every day 07:00–07:30 CT, every 5 min.
  - A done set of `(pass, date)`, in process, the same shape as Task 8's. Once a date has rows (written, or found already present), neither pass queries it again. So a normal evening costs one query after the write, not one every 5 min until 17:30 CT. Evict dates older than today ET − `WS_OPTION_TRADES_RETENTION_DAYS` (R1).

- [x] **Step 1: Write the failing tests.**
  - `test_roots_drift_matches_strike_iv_tickers` and `test_retention_days_matches_ts`. Read `api/_lib/constants.ts` with a regex, skipping when `api/` is absent, as `test_interval_ba.py::test_multi_leg_codes_match_the_ts_list` does.
  - `test_root_folding_and_underlyings_params`.
  - `test_eligible_sessions_friday_read_sat_sun_mon`: Friday 12-11 is eligible on Saturday and Sunday and not on Monday, matching `CUTOFF_SQL`.
  - `test_catchup_never_writes_todays_session`, run at 07:00 CT and at 10:00 CT.
  - `test_date_with_any_row_is_skipped_whole`.
  - `test_one_transaction_per_date_with_17_statements`.
  - `test_evening_retries_until_1730_ct`.
  - `test_done_date_is_not_queried_again`: after one successful write, later runs that evening make no `db` call for that date.
  - `test_failed_pass_alarms`.
  - `test_insert_has_canceled_false_and_on_conflict_do_nothing`.
  - `test_execute_in_transaction_rolls_back_on_error`, with the `test_db.py` fake pool.
  - `test_every_sql_param_is_cast`, as in Task 8.
- [x] **Step 2: Run the tests and confirm they fail.** Run `pytest tests/test_rollups.py tests/test_db.py -q`. Expected: FAIL.
- [x] **Step 3: Implement** to the interfaces above.
- [x] **Step 4: Run the tests and confirm they pass.** Run the full `pytest`. Expected: PASS.
- [x] **Step 5: Verify, review and commit.** Run the gate plus ruff; review tier Full. Commit `feat(uw-stream): Fill strike_trade_volume from ws_option_trades after each close`. Hold the push for Task 13's evening.
- **As built (Task 12, 2026-12-16).** Commits `725232cef`, fix `4f8bce065` and fix `c1f0ddcd8`, on main as `4c31dfa27`, `493d806fd` and `d70251314`, pushed 17:07 CT 2026-12-16. Where it differs from the interfaces above:
  - `execute_in_transaction` returns `list[str]`, the status tags of the attempt that committed, not `None`. The review found that a label writing 0 rows would otherwise pass as a clean success, and nothing else watches `strike_trade_volume` once Task 13 lands (R4).
  - Labels whose INSERT wrote 0 rows get one follow-up query, `TRADE_VOLUME_LABELS_WITH_ROWS_SQL`. Any label still without rows raises one `trade_volume_empty_labels` alarm per pass and session date that lists them all. The date is marked done either way, because a rerun can't fill an empty tape.
  - A failed pass raises `trade_volume_failed`, keyed on the session date it was writing, so a catch-up failure and an evening failure don't share a key.
  - The presence check is one `ticker = ANY(…)` query over the 17 labels (`TRADE_VOLUME_PRESENT_SQL`), not one per label.
  - `build_passes` adds both passes whether or not `net_flow_mark` is set; they don't read it.
  - `db._parse_insert_status` became the public `parse_insert_status`.
  - Pre-push EXPLAIN on production, 2026-12-15's session: the presence query is an Index Only Scan on `idx_strike_trade_volume_ticker_ts` (2.6 ms), the follow-up query uses the same index for each label (25 ms), and the INSERT plans with no type error.
  - Deploy `f06d0563`: all 9 shards rejoined (352 channels). The evening pass found 2026-12-16's cron rows, logged `trade volume already present`, and appeared in `rollup_last_success` at 17:09 CT.

### Task 13: Delete `fetch-strike-trade-volume` (Phase 5b)

**Files:**

- Delete: `api/cron/fetch-strike-trade-volume.ts`, `api/__tests__/cron-fetch-strike-trade-volume.test.ts`
- Modify: `vercel.json` (its `crons` entry), `api/_lib/cron-schedules.ts` (`SCHEDULE_MAP['fetch-strike-trade-volume']`)
- Modify: `api/strike-trade-volume.ts`. Its docstring names the uw-stream rollup as the source, and the 4–6× rise in totals from the cutover date.
- Modify (comments): `api/_lib/uw-rate-limit.ts`, `docs/ARCHITECTURE.md`
- Modify, if it has landed: the cron-monitor trim's job table (Global Constraints)

- [x] **Step 1: Make the edits.** Run `npx vitest run api/__tests__/cron-schedules.test.ts api/__tests__/endpoint-strike-trade-volume.test.ts`. Expected: PASS.
- [x] **Step 2: Verify, review, commit and push.** Run `npm run review`; review tier Full. Commit `chore(cron): Retire fetch-strike-trade-volume; uw-stream rolls up the tape`.
  - Push Task 12 after 15:00 CT. Push Task 13 only once the Railway minute line shows `trade_volume_evening` in `rollup_last_success`. On the push evening the pass finds that day's rows present (the cron wrote them) and succeeds.
  - Delete the monitor that evening.
- [x] **Step 3: First-day check (main session), on the first session after the push, 15:30–18:00 CT.**
  - The push evening has no rollup rows to check yet: the cron wrote that day, and the evening pass only fills a date with no rows. The first rollup-written date is the next session, from its close + 30 min.
  - Compare row counts per label ticker with 0e's, within ±25%, and spot-check one strike-minute against `ws_option_trades`.
  - If the rollup is wrong, revert Task 13 and tell the owner.
  - **As built (2026-12-17, read-only SQL 15:46–15:48 CT): pass.** Result file `docs/tmp/retire-ws-crons/task13-step3-2026-12-17.md` (not tracked).
    - **Writer:** `strike_trade_volume` held 511,652 rows for 12-17 across 17 labels, 14:30–20:59 UTC. All of them share one `ingested_at`, 15:30:30 CT, so the evening pass wrote them in one transaction 30 s after close + settle, and the REST cron wrote none. Checked again on Neon.
    - **Counts:** every label was within ±25% of 0e; the total was 511,652 against 496,242 (+3.1%). Closest to the edge: SMH +24.8%, TSM +24.5%, SNDK +23.0%, NDXP −18.7%. Trade counts moved the same way, except NDXP, whose trades were flat while they landed on fewer strike-minutes.
    - **Spot check:** SPY 716 call, 11:30 CT, matched the rollup's own SQL over `ws_option_trades` exactly: bid 4,775, ask 4,577, mid 185, total 9,537, from 1,485 trades across 10 expiries.
- **As built (Task 13, 2026-12-16).** Commits `3fee7d3c6`, `660204175`, `98145dd21` and fix `d6b986111`, on main as `b61cd9ac2`, `1ec67b32f`, `e53d77b25` and `dcffdbdc2`. They were pushed at 17:10 CT 2026-12-16, a minute after Task 12's pass showed in `rollup_last_success`. Vercel production was READY at 17:29 CT, and the `fetch-strike-trade-volume` Sentry monitor was deleted at 17:30 CT.
  - `api/_lib/cron-jobs.ts` derives its list from `vercel.json`, so it needed no edit. The pins moved instead: `cron-jobs.test.ts` from 82 to 81 jobs, and `crontab.test.ts` from 90 to 89.
  - The cron-monitor trim's job table hasn't landed, so it needed no edit.
  - The `api/strike-trade-volume.ts` docstring gives 0e's measured figures: totals rise about 7–8× overall, not the 4–6× this task's file list expected, and the table holds about 12× the rows. It names 2026-12-17 as the first session the rollup writes.
  - The fix commit only reworded comments: it dropped "near-the-money", cited the spec for 0e, and said the table has no `expiry` column.
  - The revert unit is `1ec67b32f` plus `b61cd9ac2`.

### Task 14: NDXP and RUTW heatmap labels (after 0f)

Each table gets its own map, because 0f measures `ws_gex_strike_expiry`'s labels and 0d measures `ws_net_flow_per_ticker`'s, and they need not agree.

- [x] **Step 1: Decide from the census.** If 0f shows `NDX`/`RUT` rows and no `NDXP`/`RUTW` rows in `ws_gex_strike_expiry`, add `NDXP: 'NDX'` and `RUTW: 'RUT'` to `GEX_STORED_TICKER`, with one test each in `greek-heatmap.test.ts`. If 0f shows the labels are stored as-is, record that in the spec and make no code change.
- [x] **Step 2: Apply 0d to every `ws_net_flow_per_ticker` reader.** If 0d shows SPXW ticks stored as `SPX`:
  - add `NET_FLOW_STORED_TICKER: Readonly<Record<string, string>> = { SPXW: 'SPX' }` and `storedNetFlowTicker(ticker)` in a shared module both `api/` and `db-greek-heatmap.ts` import. Don't reuse `GEX_STORED_TICKER`.
  - Apply it in each reader that binds a requested ticker into the table, with a test each. `grep -rln "ws_net_flow_per_ticker" api --include=*.ts` on 2026-12-13 gave:
    - `getGreekHeatmapNetFlow`'s today branch;
    - `api/net-flow-history.ts`;
    - `api/ticker-net-flow-current.ts`;
    - `api/silent-boom-feed.ts`;
    - `api/_lib/ticker-flow-snapshot.ts` (`cum_ncp_at_fire` for SPXW fires).
  - Trust a fresh grep over this list.
  - A change that moves a fire's number (`silent-boom-feed.ts`, `ticker-flow-snapshot.ts`) is an owner read: hold it on a branch as in Task 2.
- [x] **Step 3: Verify, review and commit.** Run `npm run review`; review tier Full. Commit `fix(gex): Map NDXP and RUTW to their stored websocket labels`, and push.
- **As built (Task 14, 2026-12-14).** 0f found `NDX` and no `NDXP`, `RUTW` or `RUT` rows in `ws_gex_strike_expiry`, and the same in `strike_exposures`. Ruling 16 widened Step 1 to both heatmap branches:
  - `GEX_STORED_TICKER` gained `NDXP: 'NDX'` for the today branch;
  - a separate `STRIKE_EXPOSURES_STORED_TICKER = { NDXP: 'NDX' }` feeds both history queries. SPXW needs none there, because the rollup relabels `SPX` to `SPXW`.
  - RUTW has no GEX rows under any label, so it gets no entry and stays open.
  - 0d found `SPXW`, `NDXP` and `RUTW` stored as-is in `ws_net_flow_per_ticker`, and `net_flow_per_ticker_history` holds the same labels, so Step 2 changed nothing.
  - Commits `031a3349c` (`fix(gex): Read the NDXP heatmap from its stored NDX label`) and `e9eab9bfb` (comment fix from the Full review, which passed with one minor).

### Task 15: Join `gex_strike_expiry:RUT`; read RUTW under `RUT` (owner yes, 2026-12-16 23:36 CT)

**Why.** `ws_gex_strike_expiry` has never held a row under `RUTW` or `RUT`, although `gex_strike_expiry:RUTW` is joined (lottery expansion) and acked.

- `GexStrikeExpiryHandler._transform` stores the payload's `ticker`, not the channel suffix.
- UW's docs (`docs/unusual-whales-openapi.yaml`, the `greeks` channel) fold index weeklies into the root: SPXW under SPX, NDXP under NDX, RUTW under RUT.
- SPX and NDX rows exist only because `gex_strike_expiry:SPX` and `:NDX` are joined by name. Nothing joins `:RUT`.

**Files:**

- Modify: `uw-stream/tests/test_channel_shards.py`.
  - `PRODUCTION` gains `gex_strike_expiry:RUT` right after `gex_strike_expiry:NDX`.
  - `test_off_gives_todays_six_shards_exactly` pins `[45, 45, 45, 44, 45, 42]`, and its comment's "gex 45 + 43" becomes "45 + 44".
  - Check every other pinned length in the file against the new list.
- Modify: `uw-stream/README.md`: the production `WS_CHANNELS` list, the conn3 row (43 → 44) and the `gex_strike_expiry` channel count.
- Modify: `api/_lib/db-greek-heatmap.ts`.
  - `RUTW: 'RUT'` goes into both `GEX_STORED_TICKER` and `STRIKE_EXPOSURES_STORED_TICKER`. The rollup copies labels as stored and relabels only `SPX`, so archive rows will be `RUT` too.
  - Replace the "RUTW has no entry" comment with the root-folding reason.
- Test: `api/__tests__/greek-heatmap.test.ts`. The `it.each` 'passes RUTW through unchanged on the %s branch' becomes 'reads RUTW under its stored label RUT on the %s branch', expecting `'RUT'`.

- [x] **Step 1: Change the pin and the heatmap test. Run them and confirm they fail.** Run `.venv/Scripts/python -m pytest tests/test_channel_shards.py -q` from `uw-stream/`, and `npx vitest run api/__tests__/greek-heatmap.test.ts`. Expected: FAIL.
- [x] **Step 2: Implement.** Add the two map entries and the comment, and make the README match. uw-stream code doesn't change: the channel list is the Railway variable, and the test pins it. Run both commands. Expected: PASS.
- [x] **Step 3: Verify, review and commit.** Run `npm run review` plus ruff; review tier Full. Make two commits:
  - `chore(uw-stream): Join gex_strike_expiry:RUT` (test and README);
  - `fix(gex): Read the RUTW heatmap from its stored RUT label` (api).
- [x] **Step 4: Set the variable and push (main session).**
  - Set Railway `WS_CHANNELS` through stdin with `--skip-deploys` to the new `PRODUCTION` plus `,periscope:SPX` (Task 10's method).
  - Push at HH:03:30 CT after 18:00, or after 15:00 CT.
  - Check the deploy: shard sizes `[45,45,45,44,45,42,1,45,41]`, every shard acked, and `gex_strike_expiry:RUT` in the startup channel list.
- [x] **Step 5: First session after the push (main session, read-only SQL, after 09:30 CT).**
  - Confirm `ws_gex_strike_expiry` has rows under `RUT` for today's expiry.
  - The handler keeps only `expiry == today ET`. Before calling the RUT channel silent, check that `ws_option_trades` has RUTW trades expiring today: with no same-day RUT expiry, an empty table is expected.
  - If RUT trades today but no RUT GEX rows land, UW's root channel is silent too: report it to the owner.
  - The api commit can't hide rows, because nothing is stored under `RUTW`.
- **As built (2026-12-16 23:55 CT to 2026-12-17 09:41 CT).** Commits `2ea38dbf5` (uw-stream test and README) and `50da45a7a` (heatmap map and test), pushed at 01:03:35 CT. Railway deploy `dd242015` started at 01:04:20 CT with shard sizes `[45,45,45,44,45,42,1,45,41]`, every shard acked, and `gex_strike_expiry:RUT` on conn2. First session (read-only SQL, 09:41 CT): `ws_gex_strike_expiry` held 24,030 rows under `RUT` from 05:39 to 09:40 CT, all for today's expiry (2026-12-17), across 121 strikes. `ws_option_trades` held 1,282 RUTW trades (3,664 contracts) expiring today, across 59 strikes, from 08:30 to 09:40 CT. So UW does serve RUTW under its root, and the RUTW heatmap now has data. Fri 12-18 (third Friday, AM RUT monthly and PM RUTW on one date) is checked by the 15:12 CT wake.
