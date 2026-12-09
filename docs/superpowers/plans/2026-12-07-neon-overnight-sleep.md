# Neon Overnight Sleep Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the Neon compute suspend on weeknights by writing futures data hourly (at minute 3) from 18:00 to 05:00 CT, gating the snapshot cron to the same wake, and repairing a night crash's hole with a 12:00 UTC morning run.

**Architecture:**
- **Vercel:**
  - A new `api/_lib/futures-night.ts` holds the cron side of the night window. `fetch-futures-snapshot` skips every night run outside CT minutes [5, 10) before `getDb()`.
  - `backfill-futures-gaps` gains a 12:00 UTC run whose window is 00:00 UTC to 05:00 CT, and which ages nothing out.
- **uw-stream:**
  - A new `night_window.py` holds the uw-stream side of the window.
  - A new `NightHoldHandler(Handler)` holds rows at night, writes them when due through the shared `_on_tick` hook, splits failures into transient and non-transient, and writes everything at shutdown with a connection-only retry.
  - `futures_trades` and `futures_blocks` move onto it.

**Tech Stack:**
- TypeScript (Vercel Functions, vitest).
- Python 3.12 asyncio and asyncpg (uw-stream; pytest with `asyncio_mode = "auto"`; ruff, line length 100).

**Spec:** `docs/superpowers/specs/2026-12-07-neon-overnight-sleep-design.md`. Read it whole; section names below refer to it.

## Global Constraints

- **Where to work:** the worktree `f:\dev\strike-calculator\.worktrees\neon-night-sleep`, branch `neon-night-sleep`, off `origin/main`. Never push; the main session pushes.
- **Hook dependency:** uw-stream Tasks 3–6 consume `Handler._on_tick`, which the Periscope plan's Task 2 adds (`docs/superpowers/plans/2026-12-07-uw-periscope-capture-phase1.md`, "Task 2: Idle tick and UW error frames"). Before Task 3, run `git fetch` and `git grep -n "_on_tick" origin/main -- uw-stream/src/handlers/base.py`.
  - If the grep finds it, rebase the worktree onto `origin/main`.
  - If it doesn't, stop and report to the main session. Don't add a second copy of the hook.
- **uw-stream night window:** `18:00 <= CT time < 05:00`, America/Chicago, DST-aware.
- **Snapshot-cron night window:** `18:00 <= CT time < 05:05`.
- **Snapshot night slot:** CT minute in [5, 10).
- **Hourly write:** the first tick at or after minute 3 of each CT hour (CT and UTC hour boundaries coincide).
- **Retry and warning timings:**
  - A transient retry comes 60 s after a failed held write.
  - If rows are still held 30 min after they first came due, one Sentry warning is sent.
- **Morning repair run:** `vercel.json` and `SCHEDULE_MAP` schedule `0 6,12 * * 1-6`. A run at or after 12:00 UTC uses the window `[00:00 UTC today, 05:00 CT today)`.
- **No new deployment config:** no migration, no env var, no new table (R7).
- **The option-trade path stays unchanged:** no behaviour or test change for handlers that don't subclass `NightHoldHandler`.
- **No test touches a database or the network.** uw-stream's conftest blocks asyncpg connects.
- **Gates:**
  - TypeScript: `npm run review`, from PowerShell at `F:\dev\strike-calculator\.worktrees\neon-night-sleep` (memory `gate-lowercase-drive-coverage`).
  - uw-stream, run from the worktree's `uw-stream/` directory with the main folder's venv:
    - `F:\dev\strike-calculator\uw-stream\.venv\Scripts\python.exe -m pytest`
    - `... -m ruff check src/ tests/ conftest.py`
    - `... -m ruff format --check src/ tests/ conftest.py`
- **Commits:** conventional (`type(scope): Capitalized subject`), staged by explicit path, ending with the `Co-Authored-By` line.

## Review Focus

1. **A restart at night.** The first flush for a (root, trade date) still makes its front-month calls (`_prepare`), and the bars are held, not inserted. Test in Task 5.
2. **The DST fall-back night (2026-11-01), when 01:00–02:00 CT happens twice.** There is a slot every UTC hour, and both 01:03 CDT and 01:03 CST are night. Test in Task 4.
3. **Neon down for hours.** Retries come every 60 s with exactly one stuck warning, not one per retry, and a success re-arms the warning. Test in Task 4.
4. **A `_write_rows` bug that raises a non-DB exception** (e.g. `TypeError`), or a row asyncpg can't encode (its client-side `DataError`, which `is_transient_db_error` would call transient because it subclasses `InterfaceError`). Both count as non-transient: the rows are dropped and reported, nothing retries all night, and the consumer loop keeps running. Tests in Tasks 3 and 4.
5. **A drain deadline that lands during the held write.** The held rows are reported once, in the deadline event's `held_rows` and `lost_rows`. The cancelled write adds nothing to `state` `lost_rows`. Test in Task 4.

---

### Task 1: Snapshot cron night gate

**Files:**
- Create: `api/_lib/futures-night.ts`, `api/__tests__/futures-night.test.ts`
- Modify: `api/cron/fetch-futures-snapshot.ts` (after the `isFuturesMarketOpen` early return at lines 83-93, before `getDb()` at line 96), `api/__tests__/fetch-futures-snapshot.test.ts`

**Interfaces:**
- Produces in `api/_lib/futures-night.ts`. Its header comment names `uw-stream/src/night_window.py` as the mirror and says the two windows differ by design, ending at 05:00 and 05:05:
  - `export const NIGHT_START_HOUR_CT = 18;`
  - `export function isNightSnapshotSkip(date: Date): boolean`: true when the CT time is in [18:00, 05:05) and the CT minute is not in [5, 10). Use `getCTTime` from `../../src/utils/timezone.js`.
  - `export function nightWindowEnd(date: Date): Date`: 05:00 CT on `date`'s CT calendar day, as an instant. Use `getCTDateStr`. Pick whichever of `T10:00:00Z` and `T11:00:00Z` on that date reads 05:00 in CT.

- [ ] **Step 1: Write the failing helper tests** in `api/__tests__/futures-night.test.ts` (`// @vitest-environment node`, real timezone module, no mocks):
  - `it.each` over `[iso, expected]` for `isNightSnapshotSkip(new Date(iso))`, CST rows:
    - `2026-12-08T23:59:00Z` false (17:59)
    - `2026-12-09T00:00:00Z` true (18:00)
    - `2026-12-09T00:05:00Z` false (18:05)
    - `2026-12-09T00:09:59Z` false
    - `2026-12-09T00:10:00Z` true
    - `2026-12-09T10:59:00Z` true (04:59)
    - `2026-12-09T11:00:00Z` true (05:00)
    - `2026-12-09T11:04:00Z` true
    - `2026-12-09T11:05:00Z` false (05:05)
    - `2026-12-09T15:00:00Z` false
  - The same over CDT rows:
    - `2026-07-08T22:59:00Z` false (17:59)
    - `2026-07-08T23:00:00Z` true
    - `2026-07-08T23:06:00Z` false
    - `2026-07-09T10:00:00Z` true (05:00)
    - `2026-07-09T10:05:00Z` false
  - `nightWindowEnd(new Date('2026-12-08T12:00:00Z')).toISOString()` is `'2026-12-08T11:00:00.000Z'`, and for `2026-07-08T12:00:00Z` it is `'2026-07-08T10:00:00.000Z'`.
- [ ] **Step 2:** `npx vitest run api/__tests__/futures-night.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `api/_lib/futures-night.ts` per Interfaces.
- [ ] **Step 4:** Same command. Expected: PASS.
- [ ] **Step 5: Write the failing cron tests** in `api/__tests__/fetch-futures-snapshot.test.ts`:
  - Add `vi.mock('../_lib/futures-night.js', () => ({ isNightSnapshotSkip: vi.fn(() => false) }))`, and reset it to `false` in `beforeEach`.
  - `it('skips with 200 off the night slot, before touching the database')`:
    - `isNightSnapshotSkip` → `mockReturnValueOnce(true)`.
    - Expect `res._status` 200.
    - Expect `res._json` toMatchObject `{ job: 'fetch-futures-snapshot', skipped: true, reason: 'night window: off the hourly slot' }`.
    - Expect `getDb` not called and `mockSql` not called.
  - `it('checks the night slot only after the closed-market gate')`:
    - `isFuturesMarketOpen` → false.
    - The reason is `'futures market closed'`.
- [ ] **Step 6:** `npx vitest run api/__tests__/fetch-futures-snapshot.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 7:** Add the gate in `fetch-futures-snapshot.ts`:
  - `if (isNightSnapshotSkip(now)) { logger.info({ ts: now.toISOString() }, 'night window: snapshot off the hourly slot — skipping'); return res.status(200).json({ job: 'fetch-futures-snapshot', skipped: true, reason: 'night window: off the hourly slot' }); }`.
  - Update the header comment's schedule line.
- [ ] **Step 8:** Same command. Expected: PASS. Then `npm run review`. Expected: green and sealed.
- [ ] **Step 9:** Commit `feat(api): Skip night snapshot runs outside the hourly wake`.

Skills: `backend-development`, `test-master`, `typescript-expert`.

### Task 2: Morning repair run for `backfill-futures-gaps`

**Files:**
- Modify:
  - `api/cron/backfill-futures-gaps.ts` (the handler at 962-1039, `repairFlow` at 796-831, header lines 84-92 and 62-65);
  - `api/__tests__/backfill-futures-gaps.test.ts`;
  - `vercel.json` (crons entry, line ~262);
  - `api/_lib/cron-schedules.ts` (the entry at 629-640).

**Interfaces:**
- Consumes: `nightWindowEnd(date: Date): Date` (Task 1).
- Produces: `repairFlow(ctx, windowStart, windowEnd, loaders, agesOutBeforeMs: number | null)`, where `null` means nothing ages out. The handler computes the value:
  - **Daily run** (UTC hour < 12): the window and `agesOutBeforeMs` are exactly today's (`windowStart + daysToNextRun * DAY_MS`).
  - **Morning run** (UTC hour >= 12): `windowStart` = today 00:00 UTC, `windowEnd` = `nightWindowEnd(new Date(now))`, `agesOutBeforeMs` = `null`.
  - Both runs add `window: 'daily' | 'morning'` to the run's metadata.

- [ ] **Step 1: Write the failing tests:**
  - `it('a 12:00 UTC run scans 00:00 UTC to 05:00 CST')`:
    - `vi.setSystemTime(new Date('2026-12-08T12:00:00Z'))`.
    - For SQL calls 0 and 1, `sqlValues(idx)` contains `'2026-12-08T00:00:00.000Z'` and `'2026-12-08T11:00:00.000Z'`.
  - `it('a 12:00 UTC run in CDT ends at 10:00 UTC')`: `2026-09-30T12:00:00Z`, values contain `'2026-09-30T10:00:00.000Z'`.
  - `it('a late morning run picks the same window')`: `2026-12-08T12:20:00Z`, same values as the first test.
  - `it('the morning run ages nothing out')`:
    - Copy the fixture of "deferred minutes on the window's oldest day age out…" (test lines 1539-1578), moved to the morning window at `2026-12-08T12:00:00Z`.
    - Expect `res._json` toMatchObject `{ status: 'success', flow_minutes_aged_out: 0, window: 'morning' }`.
  - Extend the existing window-range test (line 242) to expect `window: 'daily'`.
- [ ] **Step 2:** `npx vitest run api/__tests__/backfill-futures-gaps.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** per Interfaces.
  - Change both schedules to `0 6,12 * * 1-6`. `api/__tests__/cron-schedules.test.ts:330-340` requires them to match verbatim.
  - Update every comment that states one run a day: header lines 62-65 and 84-92, `repairFlow` 815-818, and the `cron-schedules.ts` comment. Give the morning run's reason in one line: it repairs a night crash's hole before `auto-prefill-premarket`.
- [ ] **Step 4:** `npx vitest run api/__tests__/backfill-futures-gaps.test.ts api/__tests__/cron-schedules.test.ts`. Expected: PASS. Then `npm run review`. Expected: green and sealed.
- [ ] **Step 5:** Commit `feat(cron): Repair night futures gaps in a 12:00 UTC morning run`.

Skills: `backend-development`, `test-master`.

### Task 3: Connection-only drain retry and held rows in the drain deadline

**Files:**
- Modify: `uw-stream/src/db.py` (next to `single_attempt`, lines 103-120; `_with_db_retry`, 142-193), `uw-stream/src/handlers/base.py` (`drain`'s `except TimeoutError` branch, 370-399)
- Test: `uw-stream/tests/test_db_bulk.py` (reuse its retry-test pattern: `patch("db.get_pool", ...)`, `db.asyncio.sleep` patched), `uw-stream/tests/test_handlers.py`

**Interfaces:**
- Consumes: `Handler._on_tick` from the Periscope plan (see Global Constraints). This task doesn't touch `run()`.
- Produces in `db.py`:
  - `_connection_retry_only: ContextVar[bool]`, default `False`.
  - `CONNECTION_RETRY_BUDGET_S: Final = 20.0` and `_CONNECTION_RETRY_BACKOFF_S: Final = (0.5, 1.0, 2.0, 4.0)` (the last value repeats).
  - `@contextmanager def connection_retry_only() -> Iterator[None]`. Its docstring says three things:
    - Inside the block, transient errors other than `TimeoutError` are retried, sleeping 0.5, 1, 2, then 4 s between attempts for as long as the total slept stays within `CONNECTION_RETRY_BUDGET_S`: 7 retries, 19.5 s. That is long enough for a suspended Neon compute to finish waking, and the drain's 30 s deadline still has room.
    - A `TimeoutError` is raised at once, because a second 30 s `command_timeout` would only overrun the drain deadline. So is a `ValueError` or `TypeError`: asyncpg's client-side `DataError` (`InterfaceError` + `ValueError`) is an encode error, and retrying it can't succeed.
    - It takes precedence over `single_attempt()`.
  - `_with_db_retry` reads both ContextVars.
- Produces in `base.py`:
  - `def _held_row_count(self) -> int: return 0` on `Handler`, documented as the rows a subclass holds outside `_batch`.
  - The drain deadline context gains `"held_rows": held`, and `"lost_rows"` becomes `in_memory + queued + held`.

- [ ] **Step 1: Write the failing tests:**
  - `test_db_bulk.py`:
    - `test_connection_retry_only_retries_a_connection_error`: the first acquire raises `ConnectionResetError`, the second succeeds. Inside `with db.connection_retry_only():`, `bulk_insert_ignore_conflict` returns the row count after 2 attempts.
    - `test_connection_retry_only_does_not_retry_a_timeout`: `TimeoutError` → raised after 1 attempt, and `db.asyncio.sleep` is not awaited.
    - `test_connection_retry_only_overrides_single_attempt`: nested inside `with db.single_attempt():`, a `ConnectionResetError` is still retried.
    - `test_non_transient_error_is_not_retried_under_connection_retry_only`: `ValueError` → 1 attempt.
    - `test_connection_retry_only_does_not_retry_an_asyncpg_data_error`: `asyncpg.exceptions._base.DataError("bad value")` → 1 attempt.
    - `test_connection_retry_only_stops_at_the_budget`: every acquire raises `ConnectionResetError`, `db.asyncio.sleep` is an `AsyncMock`. Raises after 8 attempts, and the awaited sleeps are exactly `[0.5, 1.0, 2.0, 4.0, 4.0, 4.0, 4.0]`.
  - `test_handlers.py`:
    - `test_drain_deadline_reports_held_rows`: a local `Handler` subclass with `_held_row_count` returning 7 and a slow `_drain_inner` (the pattern of `test_drain_exceeds_deadline_logs_warning`, line 789). The `capture_message` context has `held_rows == 7` and `lost_rows == in_memory_batch + queue_remaining + 7`.
    - `test_drain_timeout_reports_sentry_with_lost_rows` (line 480) also expects `held_rows == 0`.
- [ ] **Step 2:** From the worktree's `uw-stream/`: `<venv python> -m pytest tests/test_db_bulk.py tests/test_handlers.py`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement per Interfaces.
- [ ] **Step 4:** Run the full uw-stream gates. Expected: all pass.
- [ ] **Step 5:** Commit `feat(uw-stream): Add a connection-only retry and count held rows at the drain deadline`.

Skills: `test-master` (pytest patterns as in the existing files), `postgres-pro`.

### Task 4: The night window and `NightHoldHandler`

**Files:**
- Create: `uw-stream/src/night_window.py`, `uw-stream/src/handlers/night_hold.py`, `uw-stream/tests/test_night_window.py`, `uw-stream/tests/test_night_hold.py`
- Modify:
  - `uw-stream/src/state.py`: `HandlerMetrics` gets `held_rows: int = 0`, `held_since: str | None = None` (ISO UTC time the oldest held row was held) and `held_retries: int = 0`, each with a docstring line. They are not exported on `/metrics` yet; Task 6 does that.
  - `uw-stream/conftest.py`: an autouse fixture pins `night_window.now` to `datetime(2026, 9, 10, 15, 0, tzinfo=UTC)` (10:00 CDT), so every test runs in day mode unless it overrides.
- Six files, one over the five-file phase rule: the handler, its window helper, its gauges and the day pin only work together, and none of them is useful or testable alone.

**Interfaces:**
- Produces in `night_window.py`. Its header names `api/_lib/futures-night.ts` as the mirror:
  - `NIGHT_START_HOUR_CT: Final = 18`, `NIGHT_END_HOUR_CT: Final = 5`, `WRITE_MINUTE: Final = 3`.
  - `def now() -> datetime`: `datetime.now(UTC)`. Tests monkeypatch `night_window.now`, and callers must call it through the module.
  - `def is_night(at: datetime) -> bool`: CT hour >= 18 or < 5.
  - `def next_slot_after(at: datetime) -> datetime`: the first `HH:03:00` strictly after `at`, in UTC. Whole-hour CT offsets make it the same instant in both clocks.
- Produces in `handlers/night_hold.py`:
  - `TRANSIENT_RETRY_S: Final = 60.0`, `STUCK_WARNING_S: Final = 1800.0`.
  - `class NightHoldHandler(Handler)`, with state:
    - `_held: list[tuple]`;
    - `_due_at: datetime | None`: the slot the pending write is waiting for;
    - `_retry_at: datetime | None`: set only after a transient failure;
    - `_first_due_at: datetime | None`;
    - `_stuck_warned: bool`.
  - `def _holding(self) -> bool`: `night_window.is_night(night_window.now())`.
  - `def _hold(self, rows: Sequence[tuple]) -> None`: extend `_held`; if `rows` is non-empty, call `_mark_pending()`; update the `held_rows` and `held_since` gauges.
  - `def _mark_pending(self) -> None`: if `_due_at` is None, set it to `next_slot_after(now)`.
  - `async def _on_tick(self) -> None`:
    - Acts only when something is pending (`_due_at` or `_retry_at` set), and:
      - if `_retry_at` is set: only when now >= `_retry_at`, day or night. A retry always waits its 60 s, so an outage is retried once a minute, not every 2 s.
      - otherwise: when it is day (the 05:00 crossing pulls a pending slot forward) or now >= `_due_at`.
    - On the first firing for these rows, it sets `_first_due_at` to the earlier of `_due_at` and now (a day tick can fire before the slot).
    - It then calls `_write_held()`.
  - `async def _write_held(self, *, final: bool = False) -> None` writes `_held` (if any) through `_write_rows`, then calls `_after_held_write()`, then clears `_due_at`, `_retry_at`, `_first_due_at` and `_stuck_warned`:
    - **Success:** `state` `write_count` += the return value. Clear `_held` and the gauges. One `log.info("held rows written", extra={"channel", "rows", "seconds"})`.
    - **Transient error:**
      - Classification: `isinstance(exc, (ValueError, TypeError))` is checked first and counts as non-transient. asyncpg's client-side `DataError` (a value the codec can't encode) subclasses both `InterfaceError` and `ValueError`, and `is_transient_db_error` would call it transient. Then the error must satisfy `db.is_transient_db_error`, and it must not be `final`.
      - Keep `_held`, set `_retry_at = now + 60 s`, and add 1 to `held_retries`.
      - Log with `rate_limited_log.warning(scope=self.name, kind="held_write_retry", ...)`.
      - If now − `_first_due_at` >= 1800 s and nothing has been warned yet, send `capture_message("uw-stream held rows not written for 30 min", level="warning", tags={"component": "handler", "channel": self.name, "stage": "held_write"}, context={"held_rows", "first_due_at"})` once.
      - Return without `_after_held_write()`.
    - **Any other exception, or any failure when `final`:**
      - `lost_rows` += `len(_held)`.
      - `capture_exception(exc, tags={..., "stage": "held_write"})` and `log.error`.
      - Clear `_held` and reset the `held_rows` and `held_since` gauges, then continue to `_after_held_write()`.
    - No age cap on held rows *(author's call)*. Every error is either retried, at most once a minute with one stuck warning, or dropped. The 12:00 UTC morning run repairs a dropped hour.
    - **Cancellation:** while `asyncio.current_task().cancelling()`, re-raise and count nothing (as `base.py:520-521`).
  - `async def _write_rows(self, rows: list[tuple]) -> int`: raises `NotImplementedError`. Subclasses do the DB call.
  - `async def _after_held_write(self) -> None`: no-op.
  - `def _held_row_count(self) -> int`: `len(self._held)`.
  - `async def _drain_inner(self) -> int`: `flushed = await super()._drain_inner()`, then `with db.connection_retry_only(): await self._write_held(final=True)`, and return `flushed`. At night, the base's final flush goes through the subclass's `_flush`, which holds; this write then sends those rows too.

- [ ] **Step 1: Write the failing tests:**
  - **`tests/test_night_window.py`:**
    - `test_is_night_edges_cst`: `2026-12-08T23:59:59Z` False; `2026-12-09T00:00Z` True; `2026-12-09T10:59Z` True; `2026-12-09T11:00Z` False.
    - `test_is_night_edges_cdt`: `2026-07-08T22:59Z` False; `2026-07-08T23:00Z` True; `2026-07-09T09:59Z` True; `2026-07-09T10:00Z` False.
    - `test_next_slot_after`: `06:10Z` → `07:03Z`; `07:02:59Z` → `07:03Z`; `07:03:00Z` → `08:03Z`.
    - `test_fall_back_night_has_a_slot_each_utc_hour`: on 2026-11-01, `next_slot_after(06:30Z)` is `07:03Z`, and both `06:03Z` (01:03 CDT) and `07:03Z` (01:03 CST) are night.
  - **`tests/test_night_hold.py`.** A local `_Toy(NightHoldHandler)`:
    - `_write_rows` is an `AsyncMock` returning `len(rows)`;
    - `_flush` calls `self._hold(rows)` and returns 0 when `_holding()`, and otherwise writes;
    - `_after_held_write` is an `AsyncMock`.
    - The clock is `monkeypatch.setattr(night_window, "now", lambda: clock[0])`, with night start `2026-09-10T06:10:00Z` (01:10 CDT); the first slot is `07:03Z`.
    - `test_rows_held_at_night_are_not_written_before_the_slot`: `_flush` then `_on_tick` at `07:02:59Z` → `_write_rows` not awaited.
    - `test_held_rows_written_once_at_the_slot_without_new_rows`: tick at `07:03Z` → awaited once with the held rows, `_after_held_write` once; a second tick → no call.
    - `test_tick_with_nothing_held_makes_no_call`.
    - `test_transient_failure_keeps_rows_and_retries_after_60s`:
      - `ConnectionResetError` at `07:03Z`.
      - `state` `lost_rows` 0, `capture_exception` not called, `held_retries` 1, `_after_held_write` not awaited, `_retry_at == 07:04Z`.
      - Tick at `07:03:59Z` → no call; tick at `07:04Z` → written, and `_retry_at` is None.
    - `test_stuck_rows_warn_once_and_rearm_after_success`:
      - Failures every 60 s from `07:03Z` to `07:40Z` → exactly one `capture_message`.
      - Then a success, new rows, failures from `08:03Z` to `08:40Z` → a second warning.
    - `test_non_transient_failure_drops_rows_into_lost_rows`: `ValueError` → `lost_rows` += n; `capture_exception` with `stage == "held_write"`; `_held` empty; `_after_held_write` awaited.
    - `test_a_non_db_exception_counts_as_non_transient`: `TypeError` → as above, and a later `_flush` plus slot tick still writes.
    - `test_an_asyncpg_data_error_is_not_retried`: `_write_rows` raises `asyncpg.exceptions._base.DataError("bad value")`, the client-side encode error that subclasses `InterfaceError` and `ValueError` → the rows go into `lost_rows`, `held_retries` stays 0, `_retry_at` is None.
    - `test_a_pending_slot_is_written_by_the_first_day_tick`: rows held at `09:30Z` (04:30 CDT) are due at `10:03Z`. A tick at `10:00:00Z` (05:00 CDT, day) writes them.
    - `test_a_day_mode_retry_waits_60s`: rows held at `09:30Z`; the tick at `10:00:00Z` (day) fails with `ConnectionResetError`. Ticks every 2 s from `10:00:02Z` to `10:00:58Z` make no write; the tick at `10:01:00Z` writes.
    - `test_drain_writes_held_rows_with_connection_retry`: `_write_rows` records `db._connection_retry_only.get()` → True; the rows are written at drain.
    - `test_drain_write_failure_counts_rows_lost`: a `ConnectionResetError` at drain (`final`) → `lost_rows` += n, `capture_exception` once.
    - `test_drain_deadline_during_the_held_write_counts_rows_once`:
      - `_write_rows` sleeps longer than `drain(deadline_s=0.2)`.
      - The deadline context has `held_rows == n`.
      - `state` `lost_rows` is unchanged after the cancel unwinds.
    - `test_held_gauges_track_hold_and_write`: `held_rows` and `held_since` are set by `_hold` and cleared by a successful write.
- [ ] **Step 2:** `<venv python> -m pytest tests/test_night_window.py tests/test_night_hold.py`. Expected: FAIL (modules missing).
- [ ] **Step 3:** Implement per Interfaces.
- [ ] **Step 4:** Run the full uw-stream gates. Expected: all pass, with existing tests unchanged under the day-pinned conftest fixture.
- [ ] **Step 5:** Commit `feat(uw-stream): Add the night window and a handler that holds rows at night`.

Skills: `test-master`, `unusual-whales-websocket`.

### Task 5: `futures_trades` on `NightHoldHandler`

**Files:**
- Modify: `uw-stream/src/handlers/futures_trades.py` (class line 361, `_flush` 575-608, the `_drain_inner` override 867-878), `uw-stream/tests/test_futures_trades_handler.py`

**Interfaces:**
- Consumes: `NightHoldHandler`, `night_window` (Task 4); `db.connection_retry_only` (Task 3).
- Produces:
  - `class FuturesTradesHandler(NightHoldHandler)`.
  - `_flush` at night: after `_collect_completed()`, call `self._hold(completed)`. If any `_tally` entry is `dirty`, call `self._mark_pending()`. Then `_evict_old_sessions()` and `return 0`. No `_save_tally()` and no insert.
  - `_flush` in day mode is unchanged: tally save, then insert.
  - `_write_rows(rows)`: the same `db.bulk_insert_ignore_conflict(table=_TABLE, columns=_COLUMNS, rows=rows, conflict_cols=_CONFLICT_COLS)` call.
  - `_after_held_write()`: `await self._save_tally()`. Its return value is ignored. A failed save waits for the next `_mark_pending()`, which comes at the next night flush or the next slot.
  - Delete the `_drain_inner` override. `NightHoldHandler._drain_inner` replaces it, and its docstring moves there in spirit: the shutdown tally save now runs under `connection_retry_only()`.

- [ ] **Step 1: Write the failing tests** (night clock as in Task 4; `_flush_capture` and `_FakeFront` as in the file; extend `_FakeFront` to record `db._connection_retry_only.get()` per save):
  - `test_night_flush_holds_completed_bars`: no `bulk_insert_ignore_conflict` call; `handler._held` has the bars; `front.saves` empty.
  - `test_night_slot_writes_bars_then_saves_the_tally`: the tick at `07:03Z` inserts the held bars, then saves, in that order (record both in one events list).
  - `test_night_slot_saves_an_unsaved_tally_with_no_bars`: prints only in the in-progress minute → the slot tick saves the tally and makes no insert.
  - `test_a_failed_night_tally_save_waits_for_the_next_slot`: `front.fail_save` at `07:03Z`. Call `_let_the_retry_after_run_out(handler)` before the `07:04Z` tick and again before the `08:03Z` tick, so the tally's own 30–120 s cooldown can't be what blocks or allows a save. Then no save attempt at `07:04Z`; new prints, then a save at the `08:03Z` slot.
  - `test_crossing_1800_starts_holding`: a `_flush` at `22:59Z` (17:59 CDT) inserts directly; a `_flush` at `23:00Z` (18:00 CDT) holds and makes no insert.
  - `test_restart_at_night_decides_and_holds`: a fresh handler at night → `ensure_front` and `load_tally` called, bars held, no insert.
  - `test_crossing_0500_writes_everything_held`: holding at `09:30Z` (04:30 CDT), then a tick at `10:00Z` → one insert of every held bar. The next `_flush` inserts directly.
  - Update `TestShutdown::test_the_shutdown_save_is_a_single_attempt_and_a_steady_state_save_is_not`: the shutdown save now runs with `connection_retry_only` True, and the steady-state save with it False. Rename it to `test_the_shutdown_save_retries_connection_errors_only`.
  - `test_drain_at_night_writes_the_final_bars_and_the_tally`: prints queued at night, `drain()` → one insert holding every completed bar, then one save.
  - Day-mode tests stay unchanged and pass (the conftest pin keeps them in day mode).
- [ ] **Step 2:** `<venv python> -m pytest tests/test_futures_trades_handler.py`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement per Interfaces.
- [ ] **Step 4:** Run the full uw-stream gates. Expected: all pass.
- [ ] **Step 5:** Commit `feat(uw-stream): Hold futures bars at night and write them hourly`.

Skills: `test-master`, `unusual-whales-websocket`.

### Task 6: `futures_blocks`, `/metrics` and the README

**Files:**
- Modify:
  - `uw-stream/src/handlers/futures_blocks.py` (class line 118, `_flush` 183-192);
  - `uw-stream/tests/test_futures_blocks_handler.py`;
  - `uw-stream/src/health.py` (the handler dict at 222-241);
  - `uw-stream/tests/test_health.py` (the exact dicts at 719-736 and 895-912);
  - `uw-stream/src/state.py` (the `lost_rows` docstring, 70-74);
  - `uw-stream/README.md`.
- Six files, one over the five-file phase rule: the `state.py` and README edits are docs, and the `/metrics` export and its exact-dict tests must change together.

**Interfaces:**
- Consumes: `NightHoldHandler` (Task 4).
- Produces:
  - `class FuturesBlocksHandler(NightHoldHandler)`.
  - `_flush(rows)`: `if self._holding(): self._hold(rows); return 0`. Otherwise it upserts, unchanged.
  - `_write_rows(rows)`: the existing `db.bulk_upsert_if_newer(...)` call, all keyword arguments unchanged.
  - `/metrics` adds `"held_rows"`, `"held_since"` and `"held_retries"` to every handler's dict.
  - The `state.py` docstring says `futures_trades` `lost_rows` counts prints from a failed day flush or bars from a dropped held write.

- [ ] **Step 1: Write the failing tests:**
  - `test_night_flush_holds_blocks`: no upsert at night.
  - `test_night_slot_upserts_held_blocks_collapsing_new_and_update`: a held `new` and `update` for one key bind one row, the update's, through the real `bulk_upsert_if_newer`. At night `_flush_through_db` only holds, so run the slot tick (`07:03Z`) inside the same patched pool and read the bound rows from that.
  - `test_transient_failure_keeps_blocks_held`, `test_non_transient_failure_drops_blocks_into_lost_rows`, `test_drain_writes_held_blocks`.
  - `test_health.py`:
    - Both exact dicts gain `"held_rows": 0, "held_since": None, "held_retries": 0`.
    - New `test_metrics_reports_held_rows_for_a_holding_handler`: set the three fields on a handler's state and read them back from `/metrics`.
- [ ] **Step 2:** Run the two test files. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement per Interfaces.
- [ ] **Step 4: Update `uw-stream/README.md`:**
  - Fix line 43 so it says `futures_blocks` is in production `WS_CHANNELS`, unless the Periscope work has already made that fix (check after the rebase).
  - Add a "Night mode (futures)" section. It covers:
    - the window, the :03 write and the 60 s retry;
    - the 30-min warning;
    - the new `/metrics` fields;
    - the crash and night-deploy exposure from the spec: up to an hour of bars, repaired by the 12:00 UTC run; tally volume; blocks refilled by `repair-futures-blocks`;
    - the spec link.
- [ ] **Step 5:** Run the full uw-stream gates. Expected: all pass.
- [ ] **Step 6:** Commit `feat(uw-stream): Hold futures blocks at night and show held rows on /metrics`.

Skills: `test-master`, `unusual-whales-websocket`.

### Task 7: Ship and verify (main session)

- [ ] **Step 1:** Whole-branch review (`code-reviewer`, opus). Fix any findings, then land the branch on `main`.
- [ ] **Step 2: Push** Tasks 1–6 together on a weekday after 15:00 CT and before 18:00 CT (Railway rule; memory `no-railway-push-market-hours`). Check that the Vercel deploy and the Railway `uw-stream` deploy both go live, and that `/metrics` shows the new fields. The Vercel deploy must be Ready before 18:00 CT. If it fails and can't be fixed by then, roll `uw-stream` back to its previous deployment. Otherwise the snapshot cron runs every 5 minutes against hourly bars, and the futures panel is empty for most of each night hour.
- [ ] **Step 3: The first Sunday–Thursday night** (Neon MCP, read-only):
  - **Compute:** hourly `compute_unit_seconds` for 00:00–11:00 UTC sums to about 30,000 or less; `list_operations` shows suspend/start pairs.
  - **Futures data:** `futures_bars` has no more missing night minutes than recent nights, and `futures_snapshots` has one set per night hour.
  - **Errors:** no new uw-stream Sentry issues. In particular, look for `stage: held_write` events whose exception is asyncpg `InternalServerError` (SQLSTATE XX000). The spec doesn't know whether a waking Neon compute ever answers that way; if it does, every such hour is dropped (non-transient) and left to the 12:00 UTC repair, and that error should move to the retried set.
- [ ] **Step 4: The first two weekday mornings before 08:30 CT:**
  - `ws_option_trades` `n_dead_tup` is near zero and `last_autovacuum` is after the sweep's 06:05 UTC run.
  - The 12:00 UTC `backfill-futures-gaps` run shows `window: 'morning'` in Axiom (`parse_json(meta)`).
- [ ] **Step 5:** Add the spec's "As built" note with the commits and the measured night compute, and update memory `project_neon_overnight_sleep.md`.
