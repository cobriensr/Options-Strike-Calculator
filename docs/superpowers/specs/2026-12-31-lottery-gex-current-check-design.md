# Lottery GEX current-reading check (2026-12-31)

## Goal

No Periscope lottery fire while the GEX feed itself is missing, late or bad at the fire time.

The check is about the feed, not the strike. The strike's own row still comes from the any-day lookup the owner kept on 2026-12-28 ("Zero skip only"). A current feed can rank the strike outside its top 10, so the row can be older. A read-only check on 2026-12-28 (`docs/tmp/p22-dryrun-2026-12-27/lost-fires-age.log`, untracked) found that 3,351 of the 9,081 put fires (37%) read the strike's row from an earlier ET date: 1,461 of them 1 day old, 1,122 2–5 days, 576 6–30 days and 192 older. So did 118 of the 188 call fires, 88 of them over 30 days old. This spec leaves that alone. Open question 7 covers the one case of it that comes from bad data.

## Why

`fetchGexTarget` in `api/_lib/periscope-lottery-finder.ts` returns the strike's latest `gex_target_features` row (mode `oi`) at or before the fire time, from any day. Since 2026-12-28 it returns null when that row is a zero row. Its docblock records the gap the owner accepted on 2026-12-30:

- When a run writes no feature rows, or none for this strike, the latest row is an older one.
- When that older row is real, the gates read it and can fire.
- The docblock lists six ways this happens, (a) to (f).
- It says the gap must be closed before the Periscope lottery detectors are un-paused (`isUwTunedRulePausedForDay`, `src/utils/uw-tuned-pause.ts`) or their backfill (`scripts/backfill-periscope-lottery-fires.ts`) is re-run.
- The closing rule: "the newest ladder due at or before the fire was stored, had at least 10 strikes of non-zero gamma (see (c)), and had its feature rows written."

This spec builds that check. It does not un-pause anything. The un-pause stays a separate owner decision.

## What history shows (read 2026-12-31 15:12–15:25 CT, production, read-only)

**Ladder cadence.** `gex_strike_0dte` holds 45,191 gaps between consecutive ladder timestamps, in session (08:35–15:00 CT), over 155 days since 2026-03-01. The UW timestamp is the ladder's own data time, which `newestRowTime` in `api/_lib/strike-ladder.ts` gives to the ladder.

| Gap (s) | 50% | 90% | 95% | 99% | 99.9% | max |
|---|---|---|---|---|---|---|
| | 64 | 122 | 150 | 213 | 366 | 17,970 |

- Over 90 s: 11,613 gaps, one in four. The cron runs each minute (`vercel.json`: `* 13-21 * * 1-5`), but UW's timestamp often skips a minute.
- Over 210 s: 498. Over 330 s: 72. Over 630 s: 13.

So "the ladder due at the fire" cannot mean "the ladder of the fire's minute". It has to be an age limit.

**Every stored fire, run through the check in its order** (a fire gets the first reason that applies). The table holds 9,269 fires: 188 call fires (04-13 to 10-29) and 9,081 put fires (05-01 to 10-29). For each, L is the newest `gex_strike_0dte` timestamp on the fire's ET date at or before `fire_time`.

| Verdict | Call fires | Put fires |
|---|---|---|
| `no_ladder_today` | 92, on 24 days, 08-03 – 09-04 | 0 |
| `ladder_too_old` (over 300 s) | 4 | 75 |
| `no_feature_rows` | 0 | 6 |
| `mostly_zero` | 0 | 0 |
| **Refused, total** | **96** | **81** |
| Current | 92 | 9,000 |
| Age of L, 50% / 90% / 99% (s) | 48 / 141 / 3,832 | 46 / 111 / 253 |

- **The 92 no-ladder call fires.** From 2026-07-27 to 09-04, `gex_strike_0dte` holds one ladder per day, stored at 15:12–15:14 CT, and no intraday ladder. On those days the call gate read GEX rows from 07-24 or earlier. None of the 92 has an outcome yet (`realized_r_eod` is null).
- **Outcomes.**
  - The 75 old-ladder put fires: 9 have an outcome, average `realized_r_eod` −0.672, none positive.
  - The 9,000 current put fires: 4,479 have an outcome, average +0.015.
  - The 92 current call fires: 27 have an outcome, average −0.859.
  - Nine outcomes settle nothing.
- **`mostly_zero` is 0 for stored fires** only because the 2026-12-28 cleanup deleted the 35 mostly-zero ladders (1–9 non-zero strikes) along with their feature rows (docblock item (d)). `judgeLadder` still stores such a ladder: its zero rule, `hasGammaSignal`, passes a ladder with one non-zero strike. None has been stored since (0 of about 1,180 ladders, 12-29 to 12-31). Condition 3 below is for the ones that come later.
- **The eras.** These figures mix fires from Periscope's scraper era and its GEXBot era (`PERISCOPE_GEXBOT_CUTOVER`). The backfill re-runs only scraper-era days unless given `--include-gexbot`, so the 92 call fires (August) are outside its default range.

Age cut-offs, fires refused as too old (call / put): over 150 s 10 / 367; over 210 s 4 / 114; over 240 s 4 / 95; **over 300 s 4 / 75**; over 360 s 4 / 60; over 900 s 4 / 34. These counts leave out the 92 no-ladder call fires, which every cut-off refuses.

## Design

### The check

`checkGexReadingCurrent(fireTime: Date): Promise<GexReadingCheck>`, a new exported function in `api/_lib/periscope-lottery-finder.ts` (exported for the Phase 2 report and its own tests). Let d be `fireTime`'s ET date (`getETDateStr`, the date `gex_strike_0dte` and `gex_target_features` are keyed on). The reading is current when all of these hold:

1. **A ladder is stored.** L is the newest `gex_strike_0dte.timestamp` with `date = d` and `timestamp <= fireTime`. None: reason `no_ladder_today`.
2. **It is recent.** `fireTime − L <= MAX_LADDER_AGE_SEC` (300 s). Otherwise `ladder_too_old`.
3. **Its feature rows were written, and they are real.** `gex_target_features` rows with `date = d`, `timestamp = L`, `mode = 'oi'`: if there are none, `no_feature_rows`. If fewer than 10 of them have `gex_dollars <> 0`, `mostly_zero`.
   - 10 is `GEX_TARGET_CONFIG.universeSize` in `src/utils/gex-target/config.ts`: `pickUniverse` keeps the top 10 strikes by |gex $|, so 10 non-zero rows means the ladder had at least 10 non-zero strikes.
   - A ladder with fewer than 10 strikes in the window writes fewer than 10 rows. It is refused the same way.

The return type:

```ts
type GexReadingCheck =
  | { current: true; ladderTs: Date; ageSec: number }
  | {
      current: false;
      reason: 'no_ladder_today' | 'ladder_too_old' | 'no_feature_rows' | 'mostly_zero';
      ladderTs: Date | null;
      ageSec: number | null;
    };
```

**Not current means no fire.** A candidate whose slot is not current is dropped before `fetchGexTarget` runs, and no other reading stands in for it.

**One fallback the check can't see.** Any run that stores no ladder leaves no trace the finder can read. That covers `judgeLadder`'s skips (all-zero, empty, stale, out of window) and the failures outside it (no spot, a failed request, a malformed payload, a failed insert). The stored ladder before it stays L, and counts as current while it is under 300 s old.

- Example: 10:00:00 is good, UW serves all-zero ladders at 10:01 and 10:02. A slot at 10:02:30 gets L = 10:00, 150 s old, and can fire.
- Had 10:01 carried one non-zero strike, it would have been stored, become L and failed `mostly_zero`. So the less broken feed is the one refused.
- This relaxes the docblock's "newest ladder due at or before the fire was stored". The strict reading needs a record of skipped ladders. Open question 8.

**`MAX_LADDER_AGE_SEC = 300`** goes in `PERISCOPE_LOTTERY_THRESHOLDS` (`api/_lib/periscope-lottery-types.ts`), as a top-level key next to `CALL` and `PUT`, since both gates share it.

- It sits between the ladder gap's 99% point (213 s) and its 99.9% point (366 s). About 1 in 1,000 normal gaps is longer, and a slot that falls in one is refused.
- It leaves room for the live race. The detectors run at minutes :00, :05, … (`*/5 13-21 * * 1-5`), the same minute as the GEX cron. So the newest stored ladder can be a minute behind the one UW is serving.
- On history it refuses 4 call and 75 put fires as too old. With the 92 no-ladder call fires and the 6 `no_feature_rows` put fires, the check refuses 96 call and 81 put fires in all.

### What each docblock gap becomes

| Gap item | Covered by |
|---|---|
| (a) all-zero ladder, not stored | Not closed while the previous stored ladder is under 300 s old: that ladder stands in (the fallback above, open question 8). Past 300 s, `ladder_too_old`. |
| (b) the day's first ladder (no feature rows) | `no_feature_rows`, and before the first ladder, `no_ladder_today` |
| (c) mostly-zero ladder | Closed while it is L: `mostly_zero`. Not closed once a healthy ladder replaces it: its non-zero rows stay the latest rows for its strikes, and the any-day lookup reads them (open question 7). |
| (d) the 2026-12-28 deletes | The deleted ladders are gone from `gex_strike_0dte` too, so L is the ladder before them: current or `ladder_too_old` by age |
| (e) no ladder stored (empty, stale, outside window, spot, request, payload, insert) | Not closed while the previous stored ladder is under 300 s old, as in (a). Past 300 s, `ladder_too_old`, or `no_ladder_today`. |
| (f) ladder stored, no feature rows (history read throws, write fails, repeated timestamp after a failed write) | `no_feature_rows` |

Item (f)'s quality-check case left the list on 2026-12-31 with the commit "fix(cron): Keep the 0DTE quality check from blocking the feature write". That branch also rewrote item (f) in `fetchGexTarget`'s docblock, which Phase 1 rewrites again.

**Unchanged: the per-strike any-day lookup.** A current ladder can rank the strike outside its top 10. The strike's latest row is then from an earlier ladder, often an earlier day (37% of put fires, "Goal"). The docblock calls this the tuned lookup, "not the gap", and this spec keeps it. The exception for rows from a mostly-zero ladder is open question 7.

### Where it runs

- **All four detectors.** `detectCallLottery`, `detectPutLottery`, `detectCallLotteryAllForDate` and `detectPutLotteryAllForDate`, through one shared helper.
- **At the GEX step, once per slot.** `applyCallFilter` and `applyPutFilter` run the check where they now call `fetchGexTarget`, just before it, so only candidates that pass the cheaper filters cost a check.
  - A candidate in a refused slot returns null, as on a null GEX row.
  - The result is kept per slot in a `Map` created inside one detector call and passed down, never module state (R1). The second candidate of a slot reuses the first one's result.
  - The key is `fireTime.getTime()`. Neon returns `captured_at` as a new `Date` per row, and a `Map` compares `Date` keys by identity, so a `Date` key would never hit. The once-per-slot test feeds `Date` values for `captured_at`.
  - The live detectors read one slot. The backfill variants read every slot of the day, about 40, so at most about 40 checks a day.
- **Each live slot is scanned twice.** Periscope publishes every 10 minutes and the detectors run every 5, so a refused slot is logged and counted twice. The metric counts scans, not slots.
- **A race that costs one scan.** Both crons start at :00 and :05. A detector can read L in the second between `storeStrikes` and `writeFeatureRows` of the same `fetch-gex-0dte` run. It gets `no_feature_rows`, and the next scan, 5 minutes later, fires the slot. A late alert, not a lost one; accepted.
- **The backfill gets it for free.** `scripts/backfill-periscope-lottery-fires.ts` calls the `AllForDate` variants.
- **Two indexed reads per slot.**
  - `gex_strike_0dte` has `(date, timestamp DESC)` (migration index in `api/_lib/db-migrations.ts`).
  - `gex_target_features` has `(date, timestamp)` and `UNIQUE (date, timestamp, mode, strike, math_version)`.

**`math_version`.** `fetchGexTarget` does not filter on `math_version`, and the check matches it: condition 3 counts `oi` rows at L across versions. Today only `v1` exists; the "call_ratio sign" spec kept `mathVersion` at `v1`. A second version would double-count. Open question 4 below.

### Observability

A refused slot is a correct no-fire, not a failure, so the detector's status stays `success`.

- The finder logs each refused slot once per detector call, through `logger.info`, with `fireType`, `fireTime`, `reason`, `ladderTs` and `ageSec`.
- **The live detectors only** count it as a Sentry metric, `periscope_lottery.gex_not_current`, through `Sentry.metrics.count(name, 1, { attributes: { reason, fire_type } })`, the form `api/cron/monitor-vega-spike.ts` uses. `metrics.increment` in `api/_lib/sentry.ts` takes no attributes.
  - The `AllForDate` variants log only: a backfill scan isn't a live refusal, so it doesn't belong in the live count. (Sentry is off in a local run anyway: `Sentry.init` runs at import, before the backfill loads `.env.local`, and is enabled only when `VERCEL_ENV` is `production`.)
- The finder imports neither module directly today (it gets both through `db.ts`), so this adds direct imports of `logger` (`api/_lib/logger.ts`) and `Sentry` (`api/_lib/sentry.ts`). `api/__tests__/periscope-lottery-finder.test.ts` then mocks `../_lib/sentry.js` to check the metric.

The writer's own failures stay reported by the writer: `fetch-gex-0dte`'s status, Sentry and Axiom.

### Docs that change with it

- **`fetchGexTarget`'s docblock.** The "Known gap" section becomes "Closed by checkGexReadingCurrent", with the table above in short form. The "This must be closed before …" paragraph goes. The un-pause stays an owner decision.
- **The note in `src/utils/uw-tuned-pause.ts`** that points to `fetchGexTarget`.
- **`scripts/refine_spy_qqq_and_oos.py`'s `fetch_gex_target`** is a research copy with no check, and stays one. Its docstring gets one line saying so.

## Phases

### Phase 1a: the check, wired in (one commit; owner read: trade math)

Start from `origin/main`, which already has the quality-check fix and its docblock edit.

Files (six; the five-file rule is soft, and four of them are tests):

- `api/_lib/periscope-lottery-finder.ts`: `checkGexReadingCurrent` (exported), the per-slot memo, the GEX-step wiring in `applyCallFilter` / `applyPutFilter`, logging and the live-only metric, docblock.
- `api/_lib/periscope-lottery-types.ts`: `MAX_LADDER_AGE_SEC: 300`.
- `api/__tests__/periscope-lottery-current-check-pglite.test.ts` (new): pglite, the real SQL.
- `api/__tests__/periscope-lottery-finder.test.ts`: mocked-SQL tests whose query order changes, and a `../_lib/sentry.js` mock for the metric.
- `api/__tests__/periscope-lottery-gex-zero-pglite.test.ts`: the zero-rule tests, re-seeded.
  - Today it has no `gex_strike_0dte` table, and its `gexRow` sets `date` from the UTC date ("the lookup does not read it"). The check reads both, keyed on the ET date.
  - A zero `oi` row exists only in a ladder with fewer than 10 non-zero strikes (`pickUniverse` takes the top 10 by |gex $| per mode). So a zero row at L always makes L `mostly_zero`, and the "rejects" cases would pass on the new check instead of the zero rule.
  - Re-seed each "rejects" case so the slot has a current L (10 non-zero `oi` rows, under 300 s old) that doesn't rank the strike, and the strike's latest row is a zero row from an older ladder. Only the zero rule then refuses it, as the 2026-12-28 "No fire" decision needs its tests to show. The "fires on a non-zero row" controls get a current L too. The header's gap text follows the docblock.
- `api/__tests__/periscope-lottery-spot-session-pglite.test.ts`: its fixtures get a `gex_strike_0dte` table and a `date` column on `gex_target_features`. Its events run late in the ET evening, past UTC midnight, so each one needs a ladder on its ET date under 300 s old with 10 non-zero `oi` rows.

Tests, written first, each asserting the reason by name:

- No ladder on the fire's ET date, only the previous day's, gives `no_ladder_today`, and no fire although the previous day's row is real and passes both gates.
- `fireTime − L` of exactly 300 s is current; 301 s gives `ladder_too_old`.
- L stored with no `oi` rows at L gives `no_feature_rows`, and no fire although the strike's older row would pass.
- 9 non-zero `oi` rows at L gives `mostly_zero`; 10 is current.
- A current slot fires exactly as before. The existing finder tests pass unchanged apart from the extra queries.
- Two slots in one `AllForDate` call, one current and one not: only the current slot's candidates reach the gate. The check runs once per slot, not per candidate.
- A candidate dropped by a cheaper filter costs no check (no query is made for its slot).
- An ET date boundary: a ladder at 23:59 ET the day before does not count.
- The check's own read failing propagates (the detector throws and the cron reports `error`). It never counts as current.
- A refused slot in a live detector counts `periscope_lottery.gex_not_current` with its reason; the same slot in an `AllForDate` call logs but counts nothing.
- Mutants: drop each condition in turn; each must fail a named test.

Review: Strict on Sonnet, then Astra (`diff`), then the owner reads `periscope-lottery-finder.ts` and `periscope-lottery-types.ts` before the push.

### Phase 1b: comments elsewhere (one commit, no owner read)

- `src/utils/uw-tuned-pause.ts`: the note that points to `fetchGexTarget`.
- `scripts/refine_spy_qqq_and_oos.py`: the docstring line.

### Phase 2: what the check would remove from stored fires (read-only report)

A one-off script, `docs/tmp/lottery-gex-current-2026-12-31/report.ts` (untracked, never shipped), runs the exported `checkGexReadingCurrent` on every stored `periscope_lottery_fires` row's `fire_time`. It writes its report next to itself. It changes no row.

- **Refused fires:** by reason, day and fire type, with their outcomes. The figures in "What history shows" came from SQL; this run checks that the built function agrees.
- **What the check doesn't cover** (from the "Goal" section): for each fire, the timestamp of the row `fetchGexTarget` reads, against L. Report the share of fires whose row isn't at L, and how old those rows are, by fire type.
- **Every era:** it reads fires straight from the table, so it covers GEXBot-era days the backfill skips by default.
- **When to run it:** about 28,000 small reads. Run it on a weekday from 15:15 to 18:00 CT, or on a weekend from 05:00 to 18:00 CT. Neon sleeps from 18:00 to 05:00 CT, and the session hours are for live crons.

What happens to the refused fires is open question 2.

## Data dependencies

- Tables read: `gex_strike_0dte`, `gex_target_features`, `periscope_snapshots` (already read). Phase 2 also reads `periscope_lottery_fires`.
- No migration, no new env var, no new endpoint (unless the owner picks 8(c)).
- **Assumed, not checked:** one UW `expiry-strike` response carries one `time` across its rows. `judgeLadder` takes the ladder's timestamp from the newest row of the whole response (`newestRowTime`) before `keepWithinRange` drops the edge strikes. If the rows ever carry mixed times, a ladder could be stamped newer than the rows it keeps, and the age check would trust it. A probe that logs the distinct `time` values per response over one session would settle it. If it fails, the fix belongs in the writer, outside this spec.

## Open questions (default picks)

1. **`MAX_LADDER_AGE_SEC`.** Default **300 s**. 210 s refuses 39 more put fires and leaves no live-race room; 600 s lets a reading 10 min old through.
2. **Stored fires the check refuses** (81 put, 96 call; 75 put under 8(b)). Default: **leave them** until the Phase 2 report is read, then decide.
   - A delete needs the owner's approval of exact predicates, as on 2026-12-28.
   - The 92 call fires have no outcome yet, so outcome jobs would price them first.
3. **Record which ladder a fire used** (`gex_ladder_ts` on `periscope_lottery_fires`). Default: **no**. It needs a migration, which is an owner read; the Phase 2 report recomputes it from history.
4. **`math_version`.** Default: **match `fetchGexTarget`** (no filter). If a second version is ever written, both reads must filter on the live version together.
5. **Cron metadata.** Default: **log and metric only**. Putting `gexCheck` in each detector's run metadata (Axiom `meta`) would change the four detectors' return type from a fire list.
6. **The backfill's missing pause check** (`scripts/backfill-periscope-lottery-fires.ts` never calls `isUwTunedRulePausedForDay`). Default: **out of scope**. The check makes a re-run safe on GEX; the pause is about GEXBot-era Periscope data, which `--include-gexbot` already gates.

Two questions for the owner (from the review).

**Build from the owner's picks, not from this version.** The Design section and Phase 1a above describe 8(a) with 7(c). Once the owner picks, they are rewritten to the picks and reviewed again before any plan is written. Each option below says what it changes.

7. **A mostly-zero ladder's rows, read after it.**
   - The case: a ladder with 1–9 non-zero strikes is stored at 09:31 and writes a real-looking row for 7100. Healthy ladders after it never rank 7100. A call fire at 7100 at 10:40 has a current L, and `fetchGexTarget` returns the 09:31 row; that row passes the gate, so it fires. Every later fire at 7100 reads the same row, on later days too, until 7100 is ranked again.
   - How often: 35 such ladders in history (deleted 2026-12-28), none since.
   - Options:
     - (a) **No fire on such a row (default).** `fetchGexTarget` also reads how many non-zero `oi` rows the row's ladder has (same `date` and `timestamp`), and returns null under 10. The writer is unchanged, and the any-day lookup stays for every other row.
       - It extends the 2026-12-28 "No fire" on a zero row. A zero row only exists in such a ladder, because `pickUniverse` adds zero rows only to fill a top 10. So the explicit `gex_dollars = 0` check folds into this rule, a zero row still gives no fire, and the zero-row tests stay as tests of this rule.
       - Phase 1a changes: `fetchGexTarget` and its docblock join the change. In `periscope-lottery-gex-zero-pglite.test.ts`, the cases that expect a reading seed the strike's row in a one-row ladder (`gexRow`). They are re-seeded so the row's ladder has 10 non-zero `oi` rows. The "rejects" cases no longer need a separate re-seed to isolate the zero rule.
     - (b) **The writer refuses such a ladder.** `fetch-gex-0dte` refuses a ladder with fewer than 10 non-zero strikes after `judgeLadder` says `store`. This can't go inside `judgeLadder`, which four other writers share (`fetch-strike-all`, `fetch-strike-exposure` and the two backfills in `scripts/_lib/`).
       - Its rows are never written, so the strike's latest row is an older real one, the any-day case kept on 2026-12-28.
       - The ladder also vanishes from GexTarget and every other reader of `gex_strike_0dte`.
       - It is a writer change, read by the owner.
     - (c) **Accept it** as rare.
8. **A bad newest ladder: fall back or refuse?**
   - As written, the check is uneven:
     - An all-zero ladder isn't stored, so the last stored ladder under 300 s old stands in for it.
     - A stored mostly-zero or feature-less L is refused.
     - The example under "One fallback the check can't see" shows the uneven result.
   - Options:
     - (a) **As written.**
     - (b) **Fall back for every bad ladder (default).** L becomes the newest *good* ladder, one with at least 10 non-zero `oi` rows, on the fire's ET date at or before the fire, and it must be under 300 s old.
       - It needs 7(a) or 7(b). The check skips a bad newest ladder, but `fetchGexTarget` still reads the strike's newest row, and that row can come from the ladder just skipped. With 7(c), a newest mostly-zero ladder's own rows would reach the gate, and row (c) of the gap table would reopen.
       - Phase 1a changes: the check reads only `gex_target_features`, not `gex_strike_0dte`. Its reasons become `no_good_ladder_today` and `good_ladder_too_old`. The `no_feature_rows` and `mostly_zero` tests become two cases: a bad ladder under 300 s after a good one is current on the good one, and a day with only bad ladders gives `no_good_ladder_today`. Rows (a), (b), (c), (e) and (f) of the gap table read "falls back to the last good ladder under 300 s old".
       - The refusal race under "Where it runs" goes away. In its place, a fire in that second uses the previous good reading, as a detector that runs just before the ladder is stored already does today.
       - A normal UW gap already serves readings up to 213 s old (99%), so a good reading under 5 minutes old is normal service.
       - On history: 96 call and 75 put fires refused. The 6 `no_feature_rows` put fires pass, because a good ladder under 300 s old sat behind each.
     - (c) **Refuse on any bad newest ladder.** The writer must record each ladder it skips (a new table: a migration and a writer change, both owner reads) so the check can see it.

## Constants

- `MAX_LADDER_AGE_SEC = 300`
- non-zero `oi` rows needed at L: `GEX_TARGET_CONFIG.universeSize` (10)
- ET date: `getETDateStr`
