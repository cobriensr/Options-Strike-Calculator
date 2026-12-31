# Lottery cron: seed the cooldown across the whole slice

**Status:** Phase 1 shipped 2026-12-31 (see "As built"). Approved for building 2026-12-30, revised after two adversarial reviews the same day. Phase 2 is still to come, in its own spec.

**Owner decision, 2026-12-30 ~16:10 CT:** "Yes, build it". It goes on its own branch. It is an owner read, so it comes back before it ships, with the diff and a proposal for the repeat fires already stored.

**Owner decisions, 2026-12-30 22:29 CT:**

- The stored repeats: "Mark them". Option 2, in its own spec right after Phase 1 ships.
- Silent Boom: "Fold it in". Phase 1c is part of this branch and its owner read.

**Goal:** the fire cron's cooldown seed reads every stored fire that can block a tick in its slice, so the 10–12-minute gap stops writing repeat fires.

- This closes the gap the live cron has had since 2026-11-06. Since that day every live repeat has the gap's pattern (below).
- It does not make a repeat impossible. Of the cron's own runs, two that overlap can still write one: one reads its seed before the other's INSERT commits. A late print can leave a stored fire that complete data wouldn't give, but not a second fire, since a seeded cooldown also blocks every tick before the seed. A manual replay or backfill writing today's rows could also trip the guard, which reports any repeat that is left.

## What happens today

- `detect-lottery-fires` runs every minute. Each run:
  - scans a 7-minute slice ending at `scanEnd` (`SCAN_WINDOW_MIN = 7`, `scanLotteryTicks` in `api/_lib/lottery-tick-scan.ts`);
  - seeds each chain's cooldown with its newest stored fire (the "seeds" query in `api/cron/detect-lottery-fires.ts`);
  - runs `detectChainFires` (`api/_lib/lottery-finder.ts`).
- A seeded cooldown blocks every tick before `seed + 5 min` (`LOTTERY_SPEC_V4.cooldownMin`).
- The seed query reads only fires with `trigger_time_ct >= scanEnd − PRIOR_FIRE_LOOKBACK_MIN`, and `PRIOR_FIRE_LOOKBACK_MIN = 10`.
  - The slice's first tick can be 7 minutes before `scanEnd`. A stored fire blocks it if that fire is less than 5 minutes older.
  - So a fire up to 12 minutes before `scanEnd` matters, and one 10–12 minutes back is missing from the seed.
  - A gate-passing tick at the front of the slice, 3–5 minutes after that fire, is then written as a second fire.
- The constant's own comment, in `lottery-tick-scan.ts`, already says this. It also says the 10 was chosen "to absorb clock skew and any retried cron run".
  - Since 44bc85032 (2026-11-05), both bounds come from the same `scanEnd`, so there is no skew between them.
  - A retried run is a run with a new `scanEnd`, so 12 covers it too.

### Evidence

- **The study's replay:** `window7`, 2026-09-08 to 12-24 (memory `lottery-cooldown-seed-gap`).
  - 3.17% of main-group fires come less than 5 minutes after the chain's previous fire, and 9.95% of index fires.
  - Gaps run 181–300 s and occur on every one of the 77 days.
  - Streaming mode has none.
- **Production:** read-only counts, 2026-12-30.
  - A "repeat" is a stored fire less than 300 s after the previous stored fire on the same chain and date. A "live" row was inserted within 15 minutes of its trigger.
  - Since 2026-11-06, all 10,532 live repeats sit 180–300 s after the first fire, the pattern this gap produces.

    | Month            | Fires   | Repeats | Share |
    | ---------------- | ------- | ------- | ----- |
    | November         | 177,394 | 8,247   | 4.65% |
    | December, so far | 127,086 | 3,976   | 3.13% |

### Why it matters

- **The feed** (`api/lottery-finder.ts`) shows each chain-day's newest fire. A repeat replaces the first as the shown trigger, entry and score.
- **Wave-2** (`api/_lib/wave2-rule.ts`) looks for a later fire on the same ticker and option type with a different id. A repeat can "confirm" its own chain's first fire.
- **Take-It's live input.** `deriveNSameDirFiresLast30Min` (`api/_lib/takeit-features.ts`) counts every earlier fire with the same ticker and type over the last 35 minutes of `lottery_finder_fires`. A repeat raises that count for every later fire. Silent Boom's co-fire lookback reads the same table.
- **Readers.** Take-It training (`ml/src/takeit/build_training_set.py`) and the lottery weight refit (`nightly/src/refit_step.py`, `ml/src/lottery_weights.py`) read `lottery_finder_fires`, as do the feed and the export (`api/lottery-export.ts`). So repeats sit in every training set and summary.

## Phase 1: the fix (owner read)

Phase 1 has four parts. They are committed separately and pushed together: part 1a breaks the Python pin that part 1b rewrites.

### 1a. The lottery cron

- **The constant.** `PRIOR_FIRE_LOOKBACK_MIN` becomes 12, written as `SCAN_WINDOW_MIN + LOTTERY_SPEC_V4.cooldownMin` so the two can't drift apart.
  - `lottery-tick-scan.ts` already imports a type from `lottery-finder.ts`. `lottery-finder.ts` imports nothing from it, so a value import adds no cycle.
  - The comment is rewritten to state the reach, and the "clock skew" reason goes.
  - The cron's step-2 comment names the new bound.
- **The test.** It is written first and watched fail. It goes in `api/__tests__/detect-lottery-fires.test.ts`, which changes anyway.
  - That file's router (`api/__tests__/helpers/sql-router.ts`) matches SQL text and returns canned rows; it runs no SQL. So the new test gives the `priorFires` route a responder that runs the statement on pglite: `pg.query(call.text, call.params)`. The router writes a tagged template's text with `$1…$n` placeholders.
  - The table comes from the real migrations, as `api/__tests__/cron-wave2-confirmation-pglite.test.ts` builds it (`applyMigration(pg, 110)` and the later `lottery_finder_fires` migrations it needs).
  - Two made-up fires are stored on two different chains, 11 and 13 minutes before `scanEnd`. On one chain, `MAX` would hide whether the 13-minute row was read.
  - Both chains are staged as eligible, since the handler keeps seeds only for eligible chains.
  - The test captures the rows the responder returns: the 11-minute chain is there and the 13-minute chain is not.
  - A second case runs end to end: a gate-passing tick at the front of the slice, 4 minutes after the 11-minute fire, leads to no INSERT.
- **The existing pin.** The test "anchors the tick window, the seed lookback…" in the same file expects the `priorFires` binds `[GUARD.today, SCAN_END, 10]`. It becomes 12, and the route's "last 10 minutes" comment changes with it.
- **The repeat guard.** It replaces a manual check after the push, and stays.
  - The cron's feed-tier monitor step already queries today's fires (`tierMonitor` in `detect-lottery-fires.ts`). It also counts today's stored fires that come less than 300 s after the chain's previous fire.
  - The count goes in the run's metadata (`meta`, not a new Axiom column).
  - When it is above zero, the run sends a Sentry warning with one fingerprint per day, naming the count and up to five chains. One issue a day, not one a minute.
  - Before the fix, every session day would trip it. From the fix day on, any trip means a cause other than this gap.
  - Its tests: a warning when a repeat is stored; none when fires are 300 s or more apart; a failed count query reports itself and doesn't fail the run.
- **Files:** `api/_lib/lottery-tick-scan.ts`, `api/cron/detect-lottery-fires.ts` and `api/__tests__/detect-lottery-fires.test.ts`.

### 1b. The study engine models the cron by date

- `scripts/_cumvol_engine.py` holds `PRIOR_FIRE_LOOKBACK_MS = 600_000`, which `walk_windowed` uses as the cron's seed.
  - The study's `fidelity` command compares `window7` replays with the stored rows. Stored rows before the fix were written with 10 minutes, and rows after it with 12.
- So the engine models the cron by the day it walks (`DayFrame.day`):
  - `PRIOR_FIRE_LOOKBACK_MS_BEFORE_FIX = 600_000` and `PRIOR_FIRE_LOOKBACK_MS = 720_000`;
  - `LOOKBACK_FIX_DAY: date`, the first session the fix runs;
  - `prior_fire_lookback_ms(day: date) -> int`, which returns the first before `LOOKBACK_FIX_DAY` and the second from it. `walk_windowed` calls it once per walk, through the module, so a test can patch it.
- **`LOOKBACK_FIX_DAY`.** The implementer sets it to the planned day. The landing step checks it against the real deploy and corrects it before the push. If the deploy lands after 08:30 CT on a session day, the fix day is the next session, and that day's stored rows mix both values.
- Its comment and `walk_windowed`'s docstring say this, and the "10 minutes of `PRIOR_FIRE_LOOKBACK_MIN`" comment goes.
- **`scripts/test_cumvol_engine.py`:**
  - `test_walk_constants_are_lives` today reads the TypeScript constant with `_ts_const`, whose regex (`const NAME = (\d+);`) can't read the new expression. It pins instead:
    - `PRIOR_FIRE_LOOKBACK_MS_BEFORE_FIX` at 600_000, with a comment naming this spec;
    - `PRIOR_FIRE_LOOKBACK_MS` at `SCAN_WINDOW_MIN` × 60_000 plus `cooldownMin` × 60_000. `SCAN_WINDOW_MIN` is read from `lottery-tick-scan.ts` with `_ts_const`, and `cooldownMin` from `lottery-finder.ts`'s `LOTTERY_SPEC_V4`;
    - that `lottery-tick-scan.ts` holds the expression, with the regex `const PRIOR_FIRE_LOOKBACK_MIN =\s*SCAN_WINDOW_MIN \+ LOTTERY_SPEC_V4\.cooldownMin;` (Prettier wraps the line after `=`, and the pattern must not match a comment).
  - A new test: a day before `LOOKBACK_FIX_DAY` seeds from 10 minutes, and a day from it seeds from 12.
  - `test_a_trigger_seen_again_is_stored_once_with_its_first_scan` patches `PRIOR_FIRE_LOOKBACK_MS` to 0 to turn the seed off. It patches `prior_fire_lookback_ms` to return 0 instead.
  - The `_scan_by_scan_walk` oracle reads the lookback through `prior_fire_lookback_ms(day)`, and its docstring's "scan - 10 min" changes with it.
- **CI.** `.github/workflows/ci.yml`'s `ml` filter lists the TypeScript files the Python test reads. It gains `api/_lib/lottery-finder.ts`, beside `api/_lib/lottery-tick-scan.ts`.
- `npm run review` doesn't run pytest. Before committing, run `F:/dev/strike-calculator/ml/.venv/Scripts/python -m pytest scripts/test_cumvol_engine.py -q` (the worktree has no venv of its own).
- **Files:** `scripts/_cumvol_engine.py`, `scripts/test_cumvol_engine.py` and `.github/workflows/ci.yml`.

### 1c. Silent Boom has the same gap (owner decision)

- `api/cron/detect-silent-boom.ts` scans `SCAN_WINDOW_MIN = 35` and seeds from `PRIOR_FIRE_LOOKBACK_MIN = 70`, with the same "clock skew" comment. Its cooldown is 60 minutes (12 five-minute buckets, `SILENT_BOOM_SPEC_V1`).
- A bucket can fire only from index 4 on, so the earliest that fires starts about 20 minutes before the run. An alert 75 minutes back still matters, and one 70–75 minutes back is missing from the seed. The seed also reads its own `NOW()`, later than the scan's.
- A verifier confirmed it by reading the code and running the real detector on a made-up timeline: an alert at 08:50 is dropped from the seed at the 10:00 run, and a 09:45 bucket fires.
- **Production,** read-only, 2026-12-30:
  - 73 Silent Boom alerts from May to December came exactly 55 minutes after the same chain's previous alert, about 0.3% of the alerts since May.
  - 78 came less than 60 minutes after it. The other 5 are in May, as short as 5 minutes.
  - January to April have none.
- **The fix:** `PRIOR_FIRE_LOOKBACK_MIN` becomes `SCAN_WINDOW_MIN` plus the cooldown in minutes (95), the same form as the lottery fix. A longer lookback can't block an alert that should stand, since the cooldown rule still decides.
- **The test,** written first and watched fail.
  - `api/__tests__/detect-silent-boom.test.ts` mocks SQL by call order, so a canned seed row blocks whatever the lookback is. The test must run the seed statement itself.
  - It captures the seed statement the cron sends and runs it on pglite, on a table built from migration 134, with the clock at 10:00:16 and a made-up alert at 08:50. Today it returns nothing (the bound is 08:50:16); after the fix it returns the alert. pglite's `now()` follows the faked clock (see the header of `cron-wave2-confirmation-pglite.test.ts`).
  - An alert exactly 70 minutes back is no test: the bound is inclusive, so it blocks today too.
  - The existing bind pin, if any, becomes 95.
- **Default pick:** fold it into this branch. It is the same bug, the same push window, and a few lines. It changes which alerts exist, so it is in the same owner read. Its 78 stored repeats join the Phase 2 decision.
- **Files:** `api/cron/detect-silent-boom.ts` and `api/__tests__/detect-silent-boom.test.ts`.

### 1d. The streaming spec's three stale lines

- In `docs/superpowers/specs/2026-12-29-lottery-streaming-detector-design.md`:
  - "What happens today" cites `PRIOR_FIRE_LOOKBACK_MIN = 10`;
  - it says the cron never writes a fire within 5 minutes of a stored one;
  - owner question 1's default says there are never two alerts inside one cooldown.
- The first two are corrected in place. The third is the text of a decided owner question: its wording stays, and a dated correction note follows it. Each names this spec and says "rare, not never", naming what is left (overlapping runs).

### Push and landing

- **Push window:** after 15:10 CT, or before 08:00 CT, on a session day, as for any change to the cron. None of the files is a nightly watch path.
- **Landing order.**
  - This fix lands first.
  - `lottery-streaming-core` then rebases onto it. It moves `SCAN_WINDOW_MIN` into `lottery-finder.ts` and leaves `export { SCAN_WINDOW_MIN };` in `lottery-tick-scan.ts`.
  - The import line in `lottery-tick-scan.ts` conflicts: resolve it by importing both `SCAN_WINDOW_MIN` and `LOTTERY_SPEC_V4` from `lottery-finder.ts`. The expression reads the same in both layouts.
  - `scripts/test_cumvol_engine.py` gives no conflict but breaks: its `_ts_const` read of `SCAN_WINDOW_MIN` must point at `lottery-finder.ts`. `npm run review` won't show it, so the rebase runs the pytest file.
  - Whoever does that rebase owns the change. The streaming plan's Task 10 (the `_ts_const` regex for underscored numbers, a carry note in its SDD ledger) builds on it.
- **Phase size.** Each part is 3 files or fewer; together they are 9. The 5-file rule is per phase, and these parts are reviewed as one owner read.

### As built (2026-12-31)

- **Owner read:** "yes, ship it", 2026-12-31 ~01:00 CT. The files the owner read were unchanged from then to the push.
- **Pushed** 2026-12-31 ~01:52 CT as a fast-forward to `01bd2885c`. CI run 52925895376 passed. Vercel cancelled that commit's own build as superseded. The fix went live in the next one, `684b14261`, which contains it: READY at 01:59 CT, before the 08:30 CT open. So `LOOKBACK_FIX_DAY = 2026-12-31` stands: the 12-minute lookback is live from the first run of the 12-31 session.
- **Not run:** the Astra second-reader rule (CLAUDE.md, "Second reader") reached `main` after the owner's yes, so the point it runs at, before the owner's message, had passed.
- **Next:** `lottery-streaming-core` rebases onto it, as "Landing order" says. Then Phase 2, in its own spec.

### Approach not taken

- The cron could also take the streaming spec's write rule: an INSERT that stores a fire only if the chain has no stored fire that day later than its trigger minus 5 minutes. That would close the overlapping-run race too.
- Not now: it changes the INSERT, which the streaming service replaces, and it brings the streaming spec's caveat that a blocked trigger still starts an in-memory cooldown. The repeat guard reports whether the race happens at all.

## Phase 2: the repeats already stored (owner decision)

The production counts split the stored repeats into four groups.

| Group                              | Rows   | Months                        | Cause                                  |
| ---------------------------------- | ------ | ----------------------------- | -------------------------------------- |
| A. Live, 175–300 s after the first | 25,789 | May–Dec                       | this gap                               |
| A′. Backfilled, 175–300 s after    | 10,886 | Apr–Jun                       | most likely this gap, replayed         |
| B. Live, under 175 s after         | 9,889  | May to 2026-11-05, none since | the cron before 44bc85032; leads below |
| C. Backfilled, under 175 s after   | 69,942 | Apr–Jun                       | backfills with no seed; leads below    |

- **What B looks like** (live, under 180 s, before 2026-11-06: 10,062 rows).
  - The gaps run down to 0 s and pile up near it: 4,016 at 0–30 s, falling to 832 at 150–180 s.
  - In 7,444 of them (74%), the later fire was inserted before the earlier one.
  - None has been written since 44bc85032 ("Read ticks in time slices and anchor the detect run on one clock") went live.
- **Leads for B**, both in the cron before 44bc85032:
  - The scan and the seed each read their own `NOW()`, and the seed's came after the scan had finished. So the seed's bound sat later than the slice's start by the scan's duration, and a repeat could come at 180 s minus that duration. This explains short gaps only for slow scans, and not the pile-up near 0 s.
  - The out-of-order inserts mean a run stored a fire earlier than one already stored on the chain, with that later fire not in its seed. Runs that overlapped (one reading its seed before another's INSERT committed) would do that.
  - On 2026-05-03 the cron ran with no seed at all. The seed arrived in bcb4d5c8b (2026-05-04).
- **Leads for C:**
  - The outage-replay templates ran with no seed, and about 80% of their fires fell inside the cooldown (memory `replay-cooldown-bug-corrupted-days`).
  - `scripts/backfill_lottery_fires_for_ticker.py` has no cooldown seed either (`2026-12-27-lottery-cumvol-gate-study-design.md`).
- So B and C come from code that no longer writes live fires. No live bug hides behind them.
- January to March hold 377,457 fires and no repeats.
- Silent Boom adds 78 stored repeats (Phase 1c).

### Options

1. **Leave them.** Stored rows stay as they are. Training sets and summaries keep the repeats, each a near-copy of the move its first fire already caught.
2. **Mark them.**
   - A migration adds a `cooldown_repeat BOOLEAN` column. A stored fire is marked when it comes less than 300 s after the chain-day's previous **unmarked** fire, walking each chain-day in trigger order.
     - Comparing with the previous fire of any kind over-marks: with fires at 10:00:00, 10:03:30 and 10:06:00, the middle one is a repeat, but the last is 6 minutes after the first and stands, as the detector's rule (a blocked trigger starts no cooldown) would have it.
   - The feed, wave-2, Take-It's training set, the weight refit and the export then skip marked rows.
   - Wave-2 labels already stored need their own repair. `api/cron/wave2-confirmation.ts` labels only rows with `wave2_status IS NULL` and never relabels, so a first fire that its own repeat "confirmed" keeps that label unless the repair clears it.
   - It can be undone, but it changes many readers, and each reader's change is an owner read.
3. **Delete them.**
   - It can't be undone past Neon's 7-day restore window.
   - Rows tied to the deleted fires (outcomes, SHAP fills) go too, and every past figure changes.
   - A wave-2 label sits on the first fire, which stays. A label its repeat gave it would stay too, pointing at a fire that no longer exists, unless it is cleared.

**Default pick:** option 2 for all groups, Silent Boom's included, in its own spec right after Phase 1 ships. Until then the rows stay as they are.

- The owner's standing rule (memory `always-backfill`) is that a fix for a data bug also corrects the bad history. Option 1 is only the state between the two specs.
- A repeat breaks the detector's own cooldown rule whatever wrote it, and the cause doesn't change that.

## Open questions, with default picks

1. **The stored repeats.** Default: option 2, its own spec, right after Phase 1. Owner's call, including whether the always-backfill rule covers a correction this wide.
2. **Silent Boom.** Default: fold it in as Phase 1c. Owner's call.
3. **The study engine's constant.** Default: the engine picks 10 or 12 minutes by the day it walks (Phase 1b). Author's call, flagged since it touches a study tool.

## Not in scope

- The streaming service's own cooldown rule (Plan B).
- Wave-2's matching rule. After the fix, wave-2 still matches same-chain fires 5–60 minutes later, as it is meant to; only the repeats inside 5 minutes stop.
- The old outage-replay scripts (`scripts/replay-silent-boom-2026-*.ts`, `scripts/replay-lottery-fires-2026-*.ts`).
  - Only `scripts/replay-silent-boom-2026-06-10.ts` changes here: it takes the cron's new lookback, since it is the likely template for the next outage.
  - None is safe to rerun as it stands. Their seeds are short (70 minutes in the 05-18 and 05-20 Silent Boom scripts, 10 in the 05-18 lottery script), stop at the replay's own clock (the 06-10 Silent Boom script), or read no stored fire and hold only the run's own detections (the other lottery scripts). And `replay-silent-boom-2026-05-18.ts` and `replay-lottery-fires-2026-05-18.ts` end their window at `new Date()` and have no `--apply` switch.
  - The repeat guard (1a) counts only rows dated today, so it doesn't see a repeat a replay leaves on a past day.
  - Read a script, and fix its seed and window, before running it again.
