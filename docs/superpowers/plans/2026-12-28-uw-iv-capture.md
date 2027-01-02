# UW live IV capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** store UW's live SPX implied-volatility channels in Neon, move the two feature readers off the dead `iv_monitor` table onto them, and clear the false values that table's one-reading days left behind.

**Architecture:** `uw-stream` gets three per-ticker channel handlers on one shared base class, writing two new tables once a minute. The channels fold onto an existing socket. A single TypeScript helper then serves "the day's 0DTE IV readings" to both feature builders: from `iv_monitor` on dates where it has rows, from the new table otherwise.

**Tech Stack:** Python 3.12, asyncio and asyncpg (`uw-stream/`, on Railway); TypeScript Vercel Functions (`api/`); Neon Postgres; Vitest and pglite; pytest.

**Spec:** `docs/superpowers/specs/2026-12-11-uw-iv-capture-and-gexbot-strike-reader.md`, Part A only. The owner gave the go-ahead on 2026-12-28, ahead of the stocks work. Part B (the GEXBot reader) stays parked. Where this plan and the spec differ, "What changed since the spec" below wins.

## What changed since the spec

Checked on 2026-12-28 against `origin/main` 59b7d63de and `fix/uw-stream-tier2b` feed65f9d.

1. **Shard room.** The spec counted conn3 at 43 and conn5 at 41. A run of `Settings.channel_shards` with today's production list gives `[45, 45, 45, 44, 45, 42, 1, 45, 41]`. So the IV group lands on conn5 with three channels (42 → 45) or with two (42 → 44). The spec's conn3 fallback no longer fits. With three, conn5 is full: the next `net_flow` ticker would open a tenth socket.
2. **The silence alarm needs a row clock.** Tier 2b's `ChannelMetrics.last_data_at` moves on any frame that isn't an error, before the handler sees it. If UW renamed a field, frames would keep arriving, every one would be dropped, and no alarm would fire. So the handler stamps `ChannelMetrics.last_row_at` when a frame becomes a row, as the spec asked ("the last data frame the channel's handler accepted").
3. **A new conflict.** Tier 2b's shard rule in `stuck_sockets.py` calls a non-trade socket silent when its _newest_ channel stamp is old. IV frames on conn5 would keep that stamp fresh while every `net_flow` channel was dead. Task 6 leaves IV channels out of a shared shard's clock.
4. **Rows are built in `enqueue`.** Handlers with `hold_on_outage` stop transforming while a batch is held, and frames wait in the queue. So `enqueue` parses the frame, takes the receive time and stamps `last_row_at`; `_transform` only hands the row over. A Neon outage then neither shifts a row's minute nor looks like a silent feed.
5. **`engineerMonitorFeatures` is in scope.** The spec left it as a follow-up. The owner asked for `iv_monitor` to be fixed, and it is that table's other reader (Task 11).
6. **One-reading days are recorded as full days.** With a single row, `engineerMonitorFeatures` stores `iv_range` 0 and `iv_spike_count` 0. The 11-26 morning-features spec counts 28 such dates, all backfilled. Tasks 1 and 2 fix the code and the stored values.
7. **`volatility` is `NOT NULL` in both new tables**, as it is in `iv_monitor`. The handler drops a frame without a usable volatility, so a bad frame can't blank a good value from the same minute and no reader meets a NULL.

## Owner decisions (2026-12-28)

The owner took both defaults below and said to start the build.

1. **When does the day's first 0DTE reading start?** The 12-12 decision says "the first in-window row", and the write window opens at 08:00 CT, half an hour before the market. April's cron could write from 08:25 CT. **Decided: the first reading at or after 08:30 CT**, a true opening value and within five minutes of April's. Storage still starts at 08:00.
2. **What happens to the 28 one-reading days?** `scripts/backfill-iv-monitor.mjs` wrote one UW snapshot per date, stamped 08:31 CT (07:31 CT on the 10 winter dates, 02-23 to 03-06), but nothing shows what time of day it was taken. After Task 11 those values would sit in the same columns as real 08:30 readings. And one more run of the script would replace a full live day with a single number, because `iv_monitor` wins on dates where it has rows. **Decided: treat them as unusable.** Clear every IV feature on those days after a backup, have the reader skip an `iv_monitor` date with one reading, and delete the script. The table and its rows stay. This narrows the 12-12 decision ("use `iv_monitor` on dates where it has rows") to dates with two or more.

## Global Constraints

- **Branches.** Tasks 1–3 and 10–12: `feat/uw-iv-capture`, off `origin/main`. Tasks 4–6: `feat/uw-iv-stream`, off the tip of `fix/uw-stream-tier2b`, rebased onto `origin/main` once Tier 2b's last push lands (booked for Wed 12-30 16:02 CT).
- **`uw-stream/` pushes and variable changes** happen only from 16:00 to 16:45 CT on a weekday, or from Friday 16:00 to Sunday 16:45 CT.
- **The handler ships before `WS_CHANNELS` names it.** An image that doesn't know a channel refuses to boot.
- **No Neon access from 18:00 to 05:00 CT.** This covers the migration, the repair script and every check query.
- **Owner read:** Task 3's migration holds on the branch until the owner says yes.
- **Channels, exactly:** `iv_term_structure:SPX`, `iv_term_structure:SPXW` (on trial), `interpolated_iv:SPX`.
- **Tables, exactly:** `ws_iv_term_structure` with primary key `(ticker, ts_minute, expiry)`, and `ws_interpolated_iv` with primary key `(ticker, ts_minute, days)`. Columns and types are in the spec's Storage section.
- **Write window:** 08:00 CT up to, not including, 30 minutes after the close, on trading days (15:30 CT; 12:30 CT on an early close).
- **`trade_date`** is the ET date of the receive time, never UW's `date`. **`ts_minute`** is the receive time cut to the minute. The last value in a minute wins.
- **The session's minutes** run from the open to the minute before the close: 08:30 to 14:59 CT, 390 minutes, or to 11:59 CT on an early close. A 15:00 row can hold a value received after the 0DTE options expired, so no reader uses it.
- **The analyze prompt is not touched.** The owner is reworking it.
- **Test data is made up.** No real session's values go into a fixture.

## Review Focus

- **UW renames a field.** Frames keep arriving but none becomes a row. The silence alarm must fire. (Tasks 4 and 6)
- **Neon is down for ten minutes at midday.** Each row must carry the minute its frame arrived, and the wait must not count as silence. (Tasks 4 and 6)
- **`net_flow` dies on conn5 while IV keeps sending.** The quiet-socket alarm must still fire. (Task 6)
- **The feed dies during the session.** The full-day IV features must be left empty, not computed over the part it has. (Tasks 1 and 11)
- **A half day.** The write window, the silence alarm and the reader must all use the early close. (Tasks 4, 6 and 11)

---

### Task 1: Record full-day IV features only for a full day

**Files:**

- Modify: `api/_lib/build-features-monitor.ts` (`engineerMonitorFeatures`)
- Test: `api/__tests__/build-features-monitor.test.ts`

**Interfaces:**

- Produces: `export function coversSession(readings: readonly { timestamp: string | Date }[], dateStr: string): boolean`. It is true when all three hold, with the open and close from `src/data/marketHours.ts` (an early close included):
  - the first reading is at most 30 minutes after the open;
  - the last reading is at most `TOLERANCE_MINUTES` (5) before the close;
  - at least half of the session's minutes have a reading.

  Readings after the last session minute count for nothing here. April's cron ran until 15:05 CT.

- [ ] **Step 1: Write the failing tests**

```ts
const minutes = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => makeIvRow(from + i, 0.2));

it.each([
  ['a full day', minutes(570, 959), true],
  ['one reading', minutes(571, 571), false],
  ['a feed that dies at 10:05 ET', minutes(570, 605), false],
  ['a feed that dies at 14:40 ET', minutes(570, 880), false],
  ['a feed that starts at 11:00 ET', minutes(660, 959), false],
  [
    'both ends but few between',
    [...minutes(570, 580), ...minutes(950, 959)],
    false,
  ],
])('coversSession: %s', (_name, rows, expected) => {
  expect(coversSession(rows, DATE_STR)).toBe(expected);
});

it('leaves the four full-day IV features unset on a day it does not cover', async () => {
  const features: FeatureRow = {};
  const sql = mockMonitorSql(minutes(570, 605), []);
  await engineerMonitorFeatures(sql as never, DATE_STR, features);
  expect(features.iv_open).toBeCloseTo(0.2, 4);
  expect(features.iv_max).toBeUndefined();
  expect(features.iv_range).toBeUndefined();
  expect(features.iv_spike_count).toBeUndefined();
  expect(features.iv_crush_rate).toBeUndefined();
});
```

Add one half-day case: full coverage to 12:59 ET on an early-close date is true.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run api/__tests__/build-features-monitor.test.ts`

- [ ] **Step 3: Implement.** Set `iv_max`, `iv_range`, `iv_crush_rate` and `iv_spike_count` only when `coversSession` is true for the readings that have a volatility. `iv_open` and `iv_at_t2` keep today's behavior. The existing IV tests use 3–10 rows: extend their fixtures to a full session, keeping what each one asserts. Two can't keep it, because both now leave `iv_spike_count` unset: `returns iv_spike_count 0 when fewer than 6 rows` and `sets no iv_open, iv_max or iv_range when every reading is null`. The `rows.length < 6` guard in `countIvSpikes` can no longer be reached, so remove it.

- [ ] **Step 4: Run them and see them pass**, then run `npm run review`.

- [ ] **Step 5: Commit** as `fix(features): Leave full-day IV features empty on a day the readings don't cover`

### Task 2: Clear the stored false values

**Files:**

- Create: `scripts/_lib/iv-single-reading.ts`, `scripts/repair-iv-single-reading.ts`
- Test: `scripts/_lib/iv-single-reading-pglite.test.ts`
- Modify: `scripts/README.md`

**Interfaces:**

- Produces: `findOneReadingDays(sql): Promise<{ oneReading: IvDay[]; partial: IvDay[] }>` and `clearIvDays(sql, days: IvDay[]): Promise<{ cleared: string[]; changed: string[] }>`. `IvDay` holds `date`, `readings` and the stored value of each column the repair clears.

The repair clears a date only when `iv_monitor` holds exactly one row for it. It sets nine columns to NULL: `iv_open`, `iv_max`, `iv_range`, `iv_crush_rate`, `iv_spike_count`, `iv_at_t2`, `iv_ts_spread`, `iv_ts_contango` and `iv_ts_slope_0d_30d`. Dates with two or more rows that fail `coversSession` are listed as `partial` and never changed: they are live April days, and the owner decides about them if there are any.

- [ ] **Step 1: Write the failing pglite tests**
  - `finds a one-reading day and skips a full day, a day with no readings and an already-clear day`
  - `lists a live day with a gap as partial and never clears it`
  - `clears only the nine IV columns`: `pcr_max` and `iv_rank` are unchanged
  - `leaves a day alone when its values changed since the dry run`: its date is in `changed`, not in `cleared`
- [ ] **Step 2: Run them and see them fail**

Run: `npm run test:scripts -- scripts/_lib/iv-single-reading-pglite.test.ts`

- [ ] **Step 3: Implement.** Follow `repair-late-snapshot-picks.ts` for the command line: a dry run by default that writes a plan file under `docs/tmp/iv-single-reading/`, then `--apply --plan F`, then `--undo-file F --apply`. The apply writes its backup file before its first UPDATE. Each UPDATE matches on the old values (`IS NOT DISTINCT FROM`) and returns its date.
- [ ] **Step 4: Run the tests and the gate, then commit** as `feat(scripts): Add a repair for one-reading IV days`
- [ ] **Step 5: Run it after Task 11 is live**, between 05:00 and 18:00 CT. Until then `addVolSurfaceFeatures` still reads those single rows, so a rebuild would write `iv_open` and `iv_ts_*` back. Dry run first; expect about 28 dates, and stop if there are more than 35. Check two dates by hand against `iv_monitor`. Apply. A second dry run must list 0 dates.

### Task 3: The two tables (owner read)

**Files:**

- Modify: `api/_lib/db-migrations.ts` (the next free id; 219 on 2026-12-28), `api/__tests__/db.test.ts`, `api/journal/status.ts` (add both names to the table list)

- [ ] **Step 1: Update `db.test.ts`** for the new id, description and call totals (steps: `docs/LOCAL_DEV.md`, "Adding a migration"). Run it and see it fail.
- [ ] **Step 2: Add the migration.** Two `CREATE TABLE IF NOT EXISTS` statements with the spec's columns and the primary keys above, except that `volatility` is `DOUBLE PRECISION NOT NULL` in both. No other index: every reader filters on `ticker` and a `ts_minute` range.
- [ ] **Step 3: Run `npm run review` and commit** as `feat(db): Add tables for UW's live IV channels`
- [ ] **Step 4: Show the owner the diff** in the "Owner reads" format, and hold it until they say yes.
- [ ] **Step 5: After the yes, push and apply it** between 05:00 and 18:00 CT. First check that no other session's migration is pending. Confirm the new id in `schema_migrations`.

### Task 4: The handlers

**Files:**

- Create: `uw-stream/src/handlers/iv_feed.py`, `uw-stream/src/handlers/iv_term_structure.py`, `uw-stream/src/handlers/interpolated_iv.py`
- Modify: `uw-stream/src/channel_registry.py`, `uw-stream/src/state.py` (`ChannelMetrics`), `uw-stream/README.md` (Channels table and Schema)
- Test: `uw-stream/tests/test_iv_feed.py`, `uw-stream/tests/test_iv_term_structure.py`, `uw-stream/tests/test_interpolated_iv.py`, plus a row per new handler in `test_flush_hold.py` (`_HOLD_TABLE`, and a batch in `_REPLAY_BATCHES`) and `test_flush_isolation.py` (`_ISOLATE_TABLE`)

**Interfaces:**

- Produces, in `state.py`: `ChannelMetrics.last_row_at: float | None = None`, the `time.monotonic()` stamp of the last frame that became a row. Only the IV handlers set it.
- Produces, in `iv_feed.py`:
  - `def iv_window(day: date) -> tuple[datetime, datetime] | None`: start and end in UTC, end exclusive, None on a non-trading day. The close comes from `market_calendar.session_bounds`.
  - `class IvFeedHandler(Handler)`, with `TICKER: ClassVar[str]`, `CHANNEL: ClassVar[str]`, `isolate_bad_rows = True` and `hold_on_outage = True`. Its handler name is `CHANNEL`. It stays abstract through `@abstractmethod def _build_row(self, payload: dict, now: datetime) -> tuple | None`, so `handler_scan.handler_classes` doesn't count it.
  - `def _now() -> datetime`, which tests patch.
- Produces: `SPXIvTermStructureHandler`, `SPXWIvTermStructureHandler`, `SPXInterpolatedIvHandler`.
- The registry lists all three names in `EXACT_CHANNEL_NAMES` and in the `exact` dict. It adds no prefix, so `iv_term_structure:SPY` stays unknown.

**What `enqueue` does, in order.** Each drop adds 1 to `filtered` and to the named count for the minute.

1. A payload with an `error` key is dropped the way `FuturesBlocksHandler._reject_error_frame` does it: a rate-limited warning, plus one Sentry error per process. The connector re-sends a refused join every 60 s, so a report per frame would be one a minute.
2. Outside `iv_window` of the ET date: `outside_window`.
3. A term-structure `expiry` before the ET date: `past_expiry`.
4. A missing or unparseable `expiry` or `days`, or no usable volatility: `rejected`. Usable means finite and above 0: a zero would overwrite the minute's good value and read as a crash and a spike. A NaN, an infinity or other text also goes through `unusable.report_nulled`.
5. Otherwise build the row from `now`, stamp `last_row_at`, and queue `{"row": row}`. If the payload's `date` isn't the ET date, add 1 to `date_mismatch`; that one is still written.

`_transform` returns `payload["row"]`. The values accept a number or a numeric string, and an unusable `implied_move` or `implied_move_perc` becomes NULL. A row with either move missing or unusable adds 1 to `missing_move`. After `MOVE_MISSING_ROWS = 100` such rows in a row, the handler sends one Sentry error per process, tagged `component=stuck_sockets` and `alert=iv_move_missing`: a renamed field would otherwise leave the column NULL with nothing said, and the implied move is what this feed is for. A few far expiries without a move can't reach 100 in a row.

`_on_tick` logs one `iv feed minute` line per channel per minute when any of the five counts is above 0, then resets them.

- [ ] **Step 1: Write the failing tests.** `iv_window`, in `test_iv_feed.py`:

```python
@pytest.mark.parametrize(("day", "start", "end"), [
    (date(2027, 1, 4), "2027-01-04T14:00:00+00:00", "2027-01-04T21:30:00+00:00"),
    (date(2027, 7, 6), "2027-07-06T13:00:00+00:00", "2027-07-06T20:30:00+00:00"),
    (date(2026, 12, 24), "2026-12-24T14:00:00+00:00", "2026-12-24T18:30:00+00:00"),
])
def test_window_runs_from_8_ct_to_30_minutes_after_the_close(day, start, end):
    assert tuple(t.isoformat() for t in iv_window(day)) == (start, end)

@pytest.mark.parametrize("day", [date(2027, 1, 1), date(2027, 1, 2)])
def test_no_window_on_a_closed_day(day):
    assert iv_window(day) is None
```

Then, by name, in the file that owns the code:

- `test_row_keeps_the_receive_minute_when_transformed_later`: enqueued at 10:00:59, transformed at 10:12, `ts_minute` is 10:00
- `test_last_row_at_moves_on_a_row_and_not_on_a_dropped_frame`: one case each for an error frame, a frame outside the window, a renamed `volatility` and a renamed `expiry`
- `test_frame_without_a_usable_volatility_does_not_overwrite_the_minute`
- `test_spx_and_spxw_frames_both_stamped_spx_land_under_their_own_ticker`
- `test_payload_date_mismatch_is_written_under_the_et_date_and_counted`
- `test_past_expiry_is_dropped_and_counted`
- `test_minute_line_logs_all_five_counts_and_resets_them`
- `test_zero_and_negative_volatility_are_rejected`
- `test_a_renamed_move_field_sends_one_error_after_100_rows`, and `test_one_row_with_both_moves_restarts_the_count`
- `test_sixty_error_frames_send_one_sentry_event`
- `test_numeric_strings_parse_and_a_nan_move_becomes_null`
- `test_last_value_in_a_minute_wins_and_rows_are_sorted_by_key`: asserts the rows handed to `db.bulk_upsert_replace`
- `test_failed_flush_counts_lost_rows_and_the_next_batch_writes`
- `test_days_true_is_rejected`: a JSON `true` is not the horizon 1
- `test_iv_channels_resolve_and_other_tickers_do_not`, for the registry

- [ ] **Step 2: Run them and see them fail**

Run, in `uw-stream/`: `python -m pytest tests/test_iv_feed.py tests/test_iv_term_structure.py tests/test_interpolated_iv.py -q`

- [ ] **Step 3: Implement**, with a `_flush` modeled on `GexStrikeExpiryHandler._flush`: dedupe by key, sort by key, then `db.bulk_upsert_replace`.
- [ ] **Step 4: Run the full uw-stream suite and `npm run review`, then commit** as `feat(uw-stream): Add handlers for UW's live IV channels`

### Task 5: Fold the IV channels onto an existing socket

**Files:**

- Modify: `uw-stream/src/config.py` (`channel_shards` and its docstring), `uw-stream/README.md` (shard map)
- Test: `uw-stream/tests/test_channel_shards.py`, `uw-stream/tests/test_main.py`

**Interfaces:**

- Produces: `SNAPSHOT_FAMILIES: frozenset[str] = frozenset({"iv_term_structure", "interpolated_iv"})` in `config.py`.

Order inside `channel_shards`: family shards without the snapshot families, then the globals' fold (unchanged), then the snapshot group appended to the first family shard that fits all of it and holds no `periscope:` channel, else its own shard. Mirrors come last.

- [ ] **Step 1: Write the failing tests** (`IV3` is the three channels, `IV2` the two without SPXW)

```python
@pytest.mark.parametrize(("iv", "size"), [(IV3, 45), (IV2, 44)])
def test_iv_channels_fold_onto_conn5_and_move_nothing_else(self, iv, size):
    before = _settings(PRODUCTION + ",periscope:SPX", mirrors=True).channel_shards
    after = _settings(PRODUCTION + ",periscope:SPX," + iv, mirrors=True).channel_shards
    assert len(after) == 9
    assert after[:5] == before[:5]
    assert after[6:] == before[6:]
    assert sorted(after[5]) == sorted(before[5] + iv.split(","))
    assert len(after[5]) == size
```

- `test_iv_channels_never_join_periscope`: with `periscope:SPX` as the only family, the IV channels get their own shard
- in `test_main.py`, `test_periscope_reconnect_still_binds_with_iv_channels`: `reconnect` is set and no `periscope_shared_shard` event is sent
- [ ] **Step 2: Run them and see them fail.** Today each IV family opens its own shard, so the count is 11 and `Settings()` refuses it.
- [ ] **Step 3: Implement, update the docstring and the README map, run the suite and the gate, then commit** as `feat(uw-stream): Fold the IV channels onto an existing socket`

### Task 6: Alarms that tell the truth on a shared socket

**Files:**

- Create: `uw-stream/src/iv_watch.py`
- Modify: `uw-stream/src/subscription_watchdog.py`, `uw-stream/src/stuck_sockets.py` (`_newest_data`), `uw-stream/README.md` (alarm table)
- Test: `uw-stream/tests/test_iv_watch.py`, `uw-stream/tests/test_subscription_watchdog.py`, `uw-stream/tests/test_stuck_sockets.py`

**Interfaces:**

- Consumes: `SNAPSHOT_FAMILIES` (Task 5), `state.channels[ch].last_row_at` (Task 4), `market_calendar.session_bounds`.
- Produces: `IV_SILENT_S = 900.0` and `def newly_silent(configured: Iterable[str], stamps: Mapping[str, float | None], *, now_utc: datetime, now_mono: float, started_at: datetime, alerted: dict[str, date]) -> list[tuple[str, float]]`. It returns `(channel, silent_seconds)` pairs and marks each in `alerted` with the ET date.

Silence counts from the latest of three times: the session open, the process start and the channel's last row. It is judged only between the open and the close of a trading day, for configured channels in `SNAPSHOT_FAMILIES`. Each channel alerts once per ET date. The watchdog's 120 s loop calls it and sends `capture_message("uw-stream IV feed silent: <channel>", level="error", tags={"component": "stuck_sockets", "alert": "iv_feed_silent"})`. That component tag is on purpose: an existing Sentry rule emails the owner for every event that carries it. The call is wrapped so that an exception is logged and captured, throttled, and the loop goes on: the watchdog has no guard of its own, and a dead background task restarts the service and drops all nine sockets.

- [ ] **Step 1: Write the failing tests**
  - `test_quiet_for_15_minutes_after_the_open_alerts_once`: 08:44 CT nothing, 08:45 CT one, 08:47 CT none
  - `test_silence_counts_from_a_midday_boot`
  - `test_no_alarm_before_the_open_after_an_early_close_or_on_a_holiday`
  - `test_frames_that_never_become_rows_still_alert`: `last_data_at` is fresh and `last_row_at` is 15 minutes old
  - `test_unconfigured_channel_never_alerts`
  - `test_a_new_session_can_alert_again`
  - in `test_subscription_watchdog.py`, `test_silent_iv_channel_sends_the_emailed_tags` and `test_a_failing_iv_check_does_not_end_the_watchdog`
  - in `test_stuck_sockets.py`, `test_dead_net_flow_is_silent_while_iv_on_the_same_socket_sends` and `test_a_shard_of_only_iv_channels_uses_their_stamps`
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** `_newest_data` skips `SNAPSHOT_FAMILIES` channels when the shard also holds another family.
- [ ] **Step 4: Run the suite and the gate, then commit** as `feat(uw-stream): Email when an IV feed goes quiet and keep it from hiding net_flow`

### Task 7: Ship and switch on

Earliest: **Thu 12-31, 16:00–16:45 CT**, if Tier 2b's last push landed on Wed 12-30 and Thursday's 15:12 CT check of it is clean. Otherwise it moves to the next window. Friday 01-01 is a holiday, so the first captured session is Mon 01-04.

- [ ] **Step 1, before 15:30 CT:** rebase onto `origin/main` and run the gate. Confirm Task 3's migration in `schema_migrations`. Read production's `WS_CHANNELS` alone, by piping `railway variables --service uw-stream --json` into a one-liner that prints only that key. Run `channel_shards` locally with the three channels appended: it must show 9 shards, the IV group on conn5 and `periscope:SPX` alone on conn6. If it doesn't, stop.
- [ ] **Step 2, 16:02 CT:** push. Wait for a clean boot: all 9 sockets connected, and no new error in Sentry.
- [ ] **Step 3, by 16:35 CT:** append the three channels to `WS_CHANNELS` through the Railway CLI's stdin, and wait for the second clean boot. Then read `subscribed` for each channel in `/metrics`:
  - **The boot fails:** put the old value back and tell the owner.
  - **`iv_term_structure:SPXW` isn't subscribed after 3 minutes:** UW refused the trial. Remove only that channel if it is before 16:40 CT, otherwise in the next window. Keep the other two.
  - **An SPX channel isn't subscribed:** leave the setting alone, tell the owner, and find out why before Monday. The window from Friday 16:00 to Sunday 16:45 CT is open for a fix.
- [ ] **Step 4: Tell the owner** what to expect: if UW accepts `iv_term_structure:SPXW` but never sends on it, one "IV feed silent" email arrives at about 08:45 CT on Monday. That is the trial failing, not an outage.
- [ ] **Step 5, before Sunday 16:00 CT:** search Railway's logs for `iv feed first frame` on the three channels. If a channel has one, compare its field names and types with what the handler reads. A mismatch is fixed before Sunday 16:45 CT. Also read the `outside_window` count for the minute of Thursday's join: a burst means UW sends a snapshot when a channel is joined. If it doesn't, an expiry that stays quiet has no row until it changes, which Task 10 has to allow for.

**Rollback.** To switch the IV feeds off, remove the three names from `WS_CHANNELS`. That alone is the rollback. Never revert or roll back the handler code while `WS_CHANNELS` still names them: the old build refuses to boot, which stops every feed, futures included, and it fails before Sentry starts, so no alert goes out. CLAUDE.md lets a revert go out at once, and that still holds: here it is two steps, the setting first, then the code.

### Task 8: Check the first session (Mon 01-04, 15:35–18:00 CT)

Record every answer in an "As built" section of the spec. The units check is the one that can't wait for 15:35: its REST call goes out during the session, between 10:00 and 14:30 CT.

- [ ] **What `days = 1` means.** Use the first test that has data:
  - **Against the daily expiries.** Over the minutes where today's expiry and the next session's differ by more than 0.002, find which one the `days = 1` volatility is closer to. Closer to today's on at least 90%: it means today. On at most 10%: it means the next session.
  - **Against its own decay**, if neither channel sends daily expiries. Divide its `implied_move_perc` at 14:55 CT by its 08:30 CT value. Below 0.4 it means today, above 0.6 the next session.
  - **If it means the next session, or neither test decides, stop before Task 11 and ask the owner.** Task 10 doesn't depend on it.
- [ ] **Units, 10:00–14:30 CT.** Call the REST interpolated-iv endpoint once in the session, the way `fetchIvTermContext` does. Its `volatility` and `implied_move_perc` for the shortest horizon must match the stored `days = 1` row of that minute within 5%.
- [ ] **The SPXW trial.** Keep the channel only if it sends a 0DTE row that `iv_term_structure:SPX` doesn't. Otherwise remove it from `WS_CHANNELS` in the next push window.
- [ ] **Against REST.** Compare the last in-window SPX row per expiry with that evening's `vol_term_structure` row (written at 15:35 CT), matched on calendar days. Volatility must agree within 0.005. List the expiries REST holds, and compare the websocket's `implied_move_perc` with the table's `implied_move`.
- [ ] **How often `interpolated_iv` sends.** UW documents changes only for `iv_term_structure`, and one message per horizon at each update for this channel. Measure it: Task 9's floor depends on it.
- [ ] **Coverage.** The first and last in-window minute per key, the longest gap for `days = 1`, the `iv feed minute` counts, and no row outside 08:00–15:30 CT. `lost_rows` is 0 for the three handlers.
- [ ] **Gaps against the alarm limits.** The longest time between rows on each channel during the session, against 900 s (`IV_SILENT_S`) and 360 s (`SHARD_SILENT_S`, which applies only to a socket that holds nothing but IV channels). If a healthy channel comes within half of 900 s, raise the limit.
- [ ] **Missing moves.** The share of rows with a NULL `implied_move`, per horizon and per expiry, above all `days = 1` and the 0DTE expiry. `iv_move_missing` needs 100 in a row across a whole channel, so it can't see one key.
- [ ] **Side effects.** Periscope's snapshot completeness is no lower than the previous session's, and the receive queue's high-water mark is in its usual range. On `conn5`, the socket the IV channels joined: no `socket_silent` or `socket_down`, no more reconnects than in the previous session, and `net_flow` row counts in their usual range.

### Task 9: Five clean sessions

- [ ] Check once a day after 15:35 CT, while the REST job still runs. A session is clean when all of these hold:
  - `days = 1` has rows in at least 380 of the session's 390 minutes. If Task 8 shows the channel sends only changes, count a minute as covered when a row landed in the 5 minutes before it.
  - Task 8's comparison against REST passes again: every expiry REST holds is in the websocket table, and volatility agrees within 0.005.
  - No `iv_feed_silent` event fired for either SPX channel. The SPXW trial's own event doesn't count.
  - `lost_rows` is 0 for the handlers.

- [ ] **Before Task 11: an alarm for the one key the features read.** Neither alarm sees `days = 1` stop, or lose its move, while the other horizons keep coming; until Task 11 these daily checks do. Add it to `uw-stream/src/iv_watch.py` with a limit taken from Task 8's gaps, and ship it in a `uw-stream/` push window. Correct the README's channel count in the same push if it reads wrong by then.

The earliest fifth clean session is Fri 01-08.

### Task 10: Retire the REST term-structure leg

**Files:**

- Create: `api/_lib/day-iv.ts`
- Modify: `api/cron/fetch-vol-surface.ts`, `api/_lib/build-features-phase2.ts` (`addVolSurfaceFeatures`)
- Test: `api/__tests__/day-iv-pglite.test.ts`, `api/__tests__/fetch-vol-surface.test.ts`, `api/__tests__/build-features-phase2.test.ts`, `api/__tests__/build-features.test.ts`

**Interfaces:**

- Produces: `readDayTermStructure(sql: Sql, dateStr: string): Promise<{ days: number; volatility: number }[]>`, ascending by `days`.

It is one SQL statement, so the builder's query count and the mocks in `build-features.test.ts` don't shift. It returns `vol_term_structure` rows when the date has any. Otherwise it returns, from `ws_iv_term_structure` with `ticker = 'SPX'`, the last row per expiry at or before the close plus 15 minutes, only for the expiries REST holds, with `days` = `expiry − trade_date` in calendar days. Unless Task 8 found otherwise, those are the third Fridays, or the trading day before when that Friday is a market closure.

- [ ] **Step 1: Write the failing tests**
  - pglite: `prefers vol_term_structure on a date that has rows`, `takes the last row per expiry by the close plus 15 minutes`, `ignores SPXW rows and non-monthly expiries`, `uses Thursday when the third Friday is a holiday` (2027-06-18), `uses the early close on a half day`
  - cron: `never calls the term-structure endpoint`, `skips when vol_realized already has today with an iv_rank`, `reports error when realized-vol fails and nothing is stored`, `reports partial when only iv-rank fails`
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** In the cron: remove `fetchTermStructure`, `storeTermStructure` and their response and Axiom fields; `VOL_SURFACE_LEGS` becomes 2; `nothingLanded` becomes `failureCount > 0 && !rvStored`; the skip guard counts today's `vol_realized` rows with a non-null `iv_rank`.
- [ ] **Step 4: Run the gate and commit** as `refactor(cron): Read the SPX term structure from the websocket tables`

### Task 11: Move both 0DTE IV readers to the live feed

**Files:**

- Modify: `api/_lib/day-iv.ts`, `api/_lib/build-features-phase2.ts`, `api/_lib/build-features-monitor.ts`, `docs/ARCHITECTURE.md`
- Delete: `scripts/backfill-iv-monitor.mjs` and its entry in `scripts/_lib/unchecked-writers-waivers.json`
- Test: `api/__tests__/day-iv-pglite.test.ts`, `api/__tests__/build-features-phase2.test.ts`, `api/__tests__/build-features-monitor.test.ts`, `api/__tests__/build-features.test.ts`

**Interfaces:**

- Consumes: `coversSession` (Task 1).
- Produces: `readDayZeroDteIv(sql: Sql, dateStr: string): Promise<IvReading[]>` with `IvReading = { timestamp: string | Date; volatility: string | number; spx_price: string | number | null; carried: boolean }`, ascending by time. `engineerMonitorFeatures` uses the whole list.
- Produces: `openingIv(readings: readonly IvReading[], dateStr: string): number | null`, the first reading's volatility when that reading is at most 5 minutes after the open, else null. `zeroDteVol` and `iv_open` both come from it, so a feed that starts mid-morning stores no opening value.

One SQL statement, so each builder still makes one query here:

- **A date with two or more `iv_monitor` rows from 08:30 CT on** returns those rows as stored, with `carried` false, and never fills them. Rows from before the open are left out, as both readers have done since 2027-01-01 (`getETMarketOpenUtcIso`). So a rebuild changes none of April's 19 full days: measured on the exported rows, each one's opening value, high, low and spike count are the same with and without its five rows from before the open.
- **Any other date** returns one row per session minute, from `ws_interpolated_iv` with `ticker = 'SPX'` and `days = 1`. Each minute takes the latest value from 08:30 CT on that is at most 5 minutes old, and `carried` is true when that value is from an earlier minute. A minute with nothing that recent has no row, and a value from before the open is never carried in. `spx_price` is `index_price_at('SPX', date, minute)` for the minute itself, carried or not.

`coversSession` and the `iv_crush_rate` end point look only at readings with `carried` false.

**`countIvSpikes` counts carried readings too** (settled 2027-01-01). It compares a reading with the one five rows before, on purpose, so a minute with no row would stretch that to more than five minutes. Measured on April's 19 days and, as a stand-in with many more spikes, on 178 days of put/call readings, by taking readings away and counting again: with carried readings in, the count was as close to the true one or closer in every pattern tried.

| Readings taken away         | IV count, off by (in / out) | Put/call count, off by (in / out) |
| --------------------------- | --------------------------- | --------------------------------- |
| 30% at random               | 0.25 / 0.43                 | 2.34 / 12.30                      |
| 50% at random               | 0.35 / 0.76                 | 4.06 / 21.79                      |
| All but one every 5 minutes | 0.21 / 1.79                 | 4.01 / 36.94                      |
| All that repeat the last    | 0.00 / 0.37                 | 0.00 / 0.19                       |
| Four 10-minute holes        | 0.21 / 0.23                 | 3.03 / 4.23                       |

**Its price test changes meaning, by the owner's decision (2027-01-01).** `iv_monitor.spx_price` holds SPY's price, so for April the limit of 5 (`IV_PRICE_MAX_MOVE`) is about 50 SPX points and left out none of the 30 rises. The live feed's price is the real SPX, so new days get the limit as it was meant: 5 SPX points. April's rows and counts stay as they are, and nothing converts them. The two periods' `iv_spike_count` can't be compared, and Task 12's text says so. For scale: 2026-04-17 stores 27, and a real 5-point limit would give roughly 14 to 19.

- [ ] **Step 1: Write the failing tests**
  - pglite: `returns iv_monitor rows unfilled on a date with two or more, even when the live table has the date`, `skips an iv_monitor date with one reading`, `starts at 08:30 CT and ends at 14:59 CT`, `never carries a pre-open value`: rows at 08:28 and 08:32 only give a first reading at 08:32, `uses the early close on a half day`, `carries a value 5 minutes and no further`, `gives a carried minute its own SPX price`: a value from 10:00 at 5000 carried to 10:04 has the 10:04 price, 5005.8. Also `ignores other tickers and horizons`
  - `openingIv`: a first reading at 08:35 CT returns its value, one at 08:36 returns null, and so does an empty list
  - phase 2: `sets iv_ts_spread from the first live reading when iv_monitor has no rows`, and `leaves the iv_ts columns unset when the feed starts at 10:00 CT`
  - monitor: `does not count carried readings as coverage`, `takes the last real reading, not a carried one, for iv_crush_rate`, `counts a carried reading in iv_spike_count`, and `leaves out a rise when SPX moved 5 points, on a live day`
  - pglite: `leaves out iv_monitor rows from before 08:30 CT`, and `skips an iv_monitor date with one reading from 08:30 CT on`. The one-reading cases in `build-features-iv-open-pglite.test.ts` need a second reading after this task, because such a date is now skipped
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the gate and commit** as `feat(features): Read the day's 0DTE IV from the live feed`. The commit body names the source change: these columns come back after eight months of NULL, from a new table.
- [ ] **Step 5: Push together with Task 12, then rebuild the sessions from 01-04 on** with `/api/cron/build-features?date=…`, between 05:00 and 18:00 CT. Check two dates by hand: `iv_open`, `iv_max` and `iv_ts_spread` against the stored rows. Then run Task 2's repair.

### Task 12: Correct the text that calls the source dead

**Files:**

- Modify: `ml/src/eda.py` (`IV_RETIRED` and the sentence "every day below is from before then"), `ml/src/visualize.py` (the "Retired: source stopped 2026-04-30" title), comments in `ml/src/utils/__init__.py` (above `RETIRED_COLUMNS`) and `ml/src/health.py`, `ml/README.md`, `api/_lib/plot-analysis-prompts.ts`
- Test: `ml/tests/test_eda.py`, `api/__tests__/plot-analysis-prompts.test.ts`, and the visualize test that pins the title, if there is one

The new wording everywhere: no data from 2026-04-30 to 2027-01-03, then a new live source from 2027-01-04. Labels that say only "retired" change too: `(retired)` becomes `(source gap)` in `visualize.py` and `plot-analysis-prompts.ts`, and `IV MONITOR RETIRED` in `eda.py` becomes `IV MONITOR: SOURCE GAP`. `RETIRED_COLUMNS` keeps its name and its members, so no model starts reading them. `plot-analysis-prompts.ts` is the plot-analysis prompt, not the analyze prompt the owner is reworking.

`iv_spike_count` needs one more sentence, in `plot-analysis-prompts.ts`, `eda.py`'s printed note and the comment on `countIvSpikes`: the April 2026 counts used SPY's price, so the limit left nothing out; from 2027-01-04 it is 5 real SPX points, which leaves out more, and the two periods can't be compared.

- [ ] **Step 1: Change the pinned wording in the tests and see them fail.**
- [ ] **Step 2: Change the text.** Then search `ml/src`, `api/_lib` and `docs/*.md` for `2026-04-30`, `iv_monitor` and `retired` (any case): nothing left may say the IV source is dead.
- [ ] **Step 3: Run the ML tests and the gate, then commit** as `docs(ml): Say the 0DTE IV source is live again`

## Not in this plan

- The IV-spike and "combined" market alerts, which have had no source since April. The new feed could drive them again, but that is a separate choice for the owner.
- Any panel, model or prompt use of the new tables.
- Part B of the spec, and the stocks spec's all-ticker IV collection (its Phase 6).
