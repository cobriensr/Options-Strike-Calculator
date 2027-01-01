# Lottery GEX current-reading check (2026-12-31)

**Status:** shipped 2027-01-01 (`ea1c96bca`), and the 194 fires of decision 5 are deleted. See "As built" at the end.

## Goal

No Periscope lottery fire while the GEX feed is missing, late or bad at the fire time, and none on a strike row that a bad ladder wrote.

The check covers the feed, plus one rule for the strike. Otherwise the strike's own row still comes from the any-day lookup the owner kept on 2026-12-28 ("Zero skip only"). A current feed can rank the strike outside its top 10, so the row can be older.

- A read-only check on 2026-12-28 (`docs/tmp/p22-dryrun-2026-12-27/lost-fires-age.log`, untracked) found that 3,351 of the 9,081 put fires (37%) read the strike's row from an earlier ET date: 1,461 of them 1 day old, 1,122 2–5 days, 576 6–30 days and 192 older.
- So did 118 of the 188 call fires, 88 of them over 30 days old.

This spec leaves that alone, except for rows from a bad ladder ("The strike rule" below).

## Owner decisions (2026-12-31)

After the first review (about 15:50 CT):

1. **A strike row from a mostly-zero ladder gives no fire** ("No fire on such a row"). A mostly-zero ladder has fewer than 10 non-zero `oi` rows. This extends the 2026-12-28 "No fire" on a zero row.
2. **A bad newest ladder falls back to the last good one** ("Fall back for every bad ladder"), if that one is at most 5 minutes (300 s) old. A bad ladder is one that is missing, all-zero, mostly-zero or without feature rows.

After the second review (about 16:55 CT):

3. **No backfill re-run over the 2026-12-28 delete span** ("Warn, don't re-run"). 337 of the 341 deleted fires pass both GEX rules (the Phase 2 report, 2026-12-31; the other 4 are `good_ladder_too_old`), so a re-run over 2026-05-01 – 07-17 could re-create fires the owner deleted. `fetchGexTarget`'s docblock and this spec say so; no code enforces it.
   - The risk is smaller than first stated (plan review, 2026-12-31). All 341 deleted fires are put fires, and the put filter refuses a fire with no entry price. `ws_option_trades` keeps 2 days (`WS_OPTION_TRADES_RETENTION_DAYS`); its oldest row was 2026-12-29 when read at 17:20 CT. So a re-run re-creates none today. It could only if those days' trades were ever restored.
4. **A strike row the bad newest ladder wrote gives no fire** ("No fire"), even when G, the last good ladder, has a row for the strike. Decision 1 applies as written.

After the Phase 2 report (about 22:20 and 22:38 CT):

5. **Remove the 194 stored fires the rules refuse** ("Remove all 194"), **after this code ships** ("Yes, after the code ships").
   - They are the 171 the feed check refuses (96 call, 75 put), plus 23 puts that read a row of a mostly-zero ladder. The 2026-12-28 cleanup deleted those ladders' rows but kept these fires, because it removed only fires whose stored `gex_dollars` and `call_ratio` were 0. The 23 pass both rules on today's tables; the strike rule would have refused them when they fired. A verifier checked all 102 fires that read such rows (79 of them are calls among the 96).
   - The owner approved the exact predicate: one transaction, `DELETE FROM periscope_lottery_fires WHERE id = ANY(<the 194 ids>) RETURNING id`, committed only if exactly those 194 rows go. The dry run, the id list, the parquet backup and `apply.py` are local and untracked, in `docs/tmp/lottery-gex-current-2026-12-31/cleanup/`. `--apply` first copies the backup to R2 under `backups/periscope_lottery_fires_removed/`, as on 2026-12-28.
   - Decision 3's span doesn't cover 17 of the 23, which are September fires (2026-09-08 and 09-09). A replay found a re-run with `--include-gexbot` could re-create up to 7 of them, only if those days' SPXW trades were restored.

## Why

`fetchGexTarget` in `api/_lib/periscope-lottery-finder.ts` returns the strike's latest `gex_target_features` row (mode `oi`) at or before the fire time, from any day. Since 2026-12-28 it returns null when that row is a zero row. Its docblock records the gap the owner accepted on 2026-12-30:

- When a run writes no feature rows, or none for this strike, the latest row is an older one.
- When that older row is real, the gates read it and can fire.
- The docblock lists six ways this happens, (a) to (f).
- It says the gap must be closed before the Periscope lottery detectors are un-paused (`isUwTunedRulePausedForDay`, `src/utils/uw-tuned-pause.ts`) or their backfill (`scripts/backfill-periscope-lottery-fires.ts`) is re-run.
- Its closing rule: "the newest ladder due at or before the fire was stored, had at least 10 strikes of non-zero gamma (see (c)), and had its feature rows written."

The owner's decisions above restate that rule:

- **The feed:** a good ladder (10 or more non-zero `oi` rows) on the fire's ET date, at most 300 s before the fire. Bad ladders after it don't matter.
- **The strike:** the strike's row must come from a good ladder.

This spec builds both. It does not un-pause anything. The un-pause stays a separate owner decision.

## What history shows (read 2026-12-31 15:12–15:45 CT, production, read-only)

**Ladder cadence.** `gex_strike_0dte` holds 45,191 gaps between consecutive ladder timestamps, in session (08:35–15:00 CT), over 155 days since 2026-03-01. The UW timestamp is the ladder's own data time, which `newestRowTime` in `api/_lib/strike-ladder.ts` gives to the ladder.

| Gap (s) | 50% | 90% | 95% | 99% | 99.9% | max |
|---|---|---|---|---|---|---|
| | 64 | 122 | 150 | 213 | 366 | 17,970 |

- Over 90 s: 11,613 gaps, one in four. The cron runs each minute (`vercel.json`: `* 13-21 * * 1-5`), but UW's timestamp often skips a minute.
- Over 210 s: 498. Over 330 s: 72. Over 630 s: 13.

So "the ladder due at the fire" cannot mean "the ladder of the fire's minute". It has to be an age limit.

**Every stored fire, run through the feed check.** The table holds 9,269 fires: 188 call fires (04-13 to 10-29) and 9,081 put fires (05-01 to 10-29). For each, G is the newest good ladder on the fire's ET date at or before `fire_time`: the newest `gex_target_features` timestamp with 10 or more non-zero `oi` rows.

| Verdict | Call fires | Put fires |
|---|---|---|
| `no_good_ladder_today` | 92, on 24 days, 08-03 – 09-04 | 0 |
| `good_ladder_too_old` (over 300 s) | 4 | 75 |
| **Refused, total** | **96** | **75** |
| Current | 92 | 9,006 |

- **The 92 call fires with no ladder that day.** From 2026-07-27 to 09-04, `gex_strike_0dte` holds one ladder per day, stored at 15:12–15:14 CT, and no intraday ladder. On those days the call gate read GEX rows from 07-24 or earlier. None of the 92 has an outcome yet (`realized_r_eod` is null).
- **Outcomes.**
  - The 75 old-ladder put fires: 9 have an outcome, average `realized_r_eod` −0.672, none positive.
  - The 9,006 current put fires: 4,479 have an outcome, average +0.015.
  - The 92 current call fires: 27 have an outcome, average −0.859.
  - Nine outcomes settle nothing.
- **Six put fires had a stored newest ladder with no feature rows.** A check on the newest stored ladder would refuse them. Under the fall-back decision each has a good ladder under 300 s behind it, so they pass.
- **Mostly-zero ladders.** The 2026-12-28 cleanup deleted the 35 in history (1–9 non-zero strikes each) along with their feature rows (docblock item (d)). So on today's tables the strike rule refuses no stored fire, and no bad ladder sits in front of a good one.
  - `judgeLadder` still stores such a ladder: its zero rule, `hasGammaSignal`, passes a ladder with one non-zero strike.
  - None has been stored since (0 of about 1,180 ladders, 12-29 to 12-31).
  - Both rules below are for the ones that come later.
- **The eras.** These figures mix fires from Periscope's scraper era and its GEXBot era (`PERISCOPE_GEXBOT_CUTOVER`). The backfill re-runs only scraper-era days unless given `--include-gexbot`, so the 92 call fires (August) are outside its default range.

Age cut-offs, measured on the newest stored ladder (call / put fires refused as too old): over 150 s 10 / 367; over 210 s 4 / 114; over 240 s 4 / 95; **over 300 s 4 / 75**; over 360 s 4 / 60; over 900 s 4 / 34. They leave out the 92 call fires with no ladder that day, which every cut-off refuses. At 300 s the good-ladder count is the same; Phase 2 reruns the rest on the built check.

## Design

### The feed check

`checkGexReadingCurrent(fireTime: Date): Promise<GexReadingCheck>`, a new exported function in `api/_lib/periscope-lottery-finder.ts` (exported for the Phase 2 report and its own tests). Let d be `fireTime`'s ET date (`getETDateStr`, the date `gex_target_features` is keyed on).

- **G**, the newest good ladder: the newest `gex_target_features.timestamp` with `date = d`, `mode = 'oi'` and `timestamp <= fireTime`, among timestamps that have 10 or more rows with `gex_dollars <> 0`. None: reason `no_good_ladder_today`.
- **It must be recent:** `fireTime − G <= MAX_LADDER_AGE_SEC` (300 s). Otherwise `good_ladder_too_old`.
- **Why 10:** it is `GEX_TARGET_CONFIG.universeSize` in `src/utils/gex-target/config.ts`. `pickUniverse` (`src/utils/gex-target/pipeline.ts`) keeps the top 10 strikes by |gex $| per mode, and adds a zero strike only to fill the 10. So 10 non-zero rows means the ladder had at least 10 non-zero strikes. A ladder with fewer than 10 strikes in the window writes fewer than 10 rows, and isn't good either.
- **One read:** `GROUP BY timestamp HAVING COUNT(*) FILTER (WHERE gex_dollars <> 0) >= 10 ORDER BY timestamp DESC LIMIT 1`. It covers at most one day's `oi` rows (about 4,000), through the `(date, timestamp)` index. The check no longer reads `gex_strike_0dte`.

```ts
type GexReadingCheck =
  | { current: true; ladderTs: Date; ageSec: number }
  | {
      current: false;
      reason: 'no_good_ladder_today' | 'good_ladder_too_old';
      ladderTs: Date | null;
      ageSec: number | null;
    };
```

**Bad ladders after G don't matter.** That covers a missing ladder, whether `judgeLadder` skipped it (all-zero, empty, stale, out of window) or the run failed outside it (no spot, a failed request, a malformed payload, a failed insert). It also covers a stored ladder that is mostly zero or has no feature rows. Each leaves G where it was, and the slot is current while G is under 300 s old.

- Example: 10:00:00 is good. UW serves an all-zero ladder at 10:01 and a ladder with 3 non-zero strikes at 10:02. A slot at 10:02:30 gets G = 10:00, 150 s old, and is current.
- At 10:05:01, with nothing good since, G is 301 s old and the slot is refused.

**Not current means no fire.** A candidate whose slot is not current is dropped before `fetchGexTarget` runs.

**`MAX_LADDER_AGE_SEC = 300`** goes in `PERISCOPE_LOTTERY_THRESHOLDS` (`api/_lib/periscope-lottery-types.ts`), as a top-level key next to `CALL` and `PUT`, since both gates share it.

- It sits between the ladder gap's 99% point (213 s) and its 99.9% point (366 s). 108 of the 45,191 gaps (about 1 in 420) are longer, and a slot that falls in one is refused.
- A normal UW gap already serves readings up to 213 s old (99%), so a good reading under 5 minutes old is normal service.
- It leaves room for the live race. The detectors run at minutes :00, :05, … (`*/5 13-21 * * 1-5`), the same minute as the GEX cron. So the newest good ladder can be a minute or two behind the one UW is serving.

### The strike rule

`fetchGexTarget` gives no row when the strike's latest `oi` row comes from a ladder with fewer than 10 non-zero `oi` rows. That covers a mostly-zero ladder and a zero row.

- The case it closes: a ladder with 4 non-zero strikes is stored at 09:31 and writes a real-looking row for 7100. Healthy ladders after it never rank 7100. A call fire at 7100 at 10:40 has a current feed. Today `fetchGexTarget` returns the 09:31 row, which passes the gate, so it fires. Every later fire at 7100 would read the same row, on later days too, until 7100 is ranked again. Under the rule, none of them fires.
- **The read:** the same lookup as today (strike, `mode = 'oi'`, `timestamp <= fireTime`, newest first, any day), plus a count of the non-zero `oi` rows at the row's own `date` and `timestamp`. Under 10: null.
- **The zero rule stays, as a guard.** Today a zero `oi` row only exists in a ladder with fewer than 10 non-zero strikes, because `pickUniverse` adds zero rows only to fill a top 10, so the count already refuses it. The explicit `gex_dollars === 0` check stays anyway: it costs nothing, and it still holds if a second `math_version` ever doubles the count (open question 4). Its mutant is equivalent today, and the mutant list names it as such.
- **No fallback here** (owner decision 4). As with the 2026-12-28 zero rule, a bad row gives no fire. The lookup doesn't step back to an older row for the strike.
- **A discriminated return.** `fetchGexTarget` (already exported) returns one of:
  - `{ kind: 'row', gexDollars, callRatio, rowTs }`;
  - `{ kind: 'none' }`, when the strike has no row;
  - `{ kind: 'bad_ladder', rowTs }`, when the row's ladder has under 10 non-zero `oi` rows or the row is zero.

  The caller logs and counts the third kind, and the Phase 2 report reads `rowTs`.
- The any-day lookup stays for every row from a good ladder.

### What each docblock gap becomes

| Gap item | Covered by |
|---|---|
| (a) all-zero ladder, not stored | Falls back to G while it is under 300 s old; past that, `good_ladder_too_old` |
| (b) the day's first ladder (it writes no feature rows) | Not good. Until the second ladder's rows land, about a minute later, `no_good_ladder_today` |
| (c) mostly-zero ladder | As the newest ladder: falls back to G, as (a). Its own rows: the strike rule, no fire, for as long as they are their strikes' latest rows |
| (d) the 2026-12-28 deletes | **Not closed for the strike's own row.** Owner decision 3: no backfill re-run over these days. The deleted zero rows are gone, so the strike's latest row is its older real row from a good ladder, and for the fires deleted that day both rules pass for 337 of the 341 (the other 4 are `good_ladder_too_old`). A backfill re-run over 2026-05-01 – 07-17 could re-create fires the owner deleted, if those days' option trades were ever restored (today `ws_option_trades` keeps 2 days, so the put filter finds no entry price). Decision 3's span doesn't cover 17 of decision 5's 23 mostly-zero-ladder puts, which are September fires (2026-09-08 and 09-09). A replay found a re-run with `--include-gexbot` could re-create up to 7 of them, only if those days' SPXW trades were restored. The feed check is unaffected: G is the good ladder before the deleted ones, current or too old by age |
| (e) no ladder stored (empty, stale, outside window, spot, request, payload, insert) | As (a) |
| (f) ladder stored, no feature rows (history read throws, write fails, repeated timestamp after a failed write) | As (a) |

Item (f)'s quality-check case left the list on 2026-12-31 with the commit "fix(cron): Keep the 0DTE quality check from blocking the feature write". That branch also rewrote item (f) in `fetchGexTarget`'s docblock, which Phase 1a rewrites again.

### Where it runs

- **All four detectors.** `detectCallLottery`, `detectPutLottery`, `detectCallLotteryAllForDate` and `detectPutLotteryAllForDate`, through one shared helper.
- **At the GEX step, once per slot.** `applyCallFilter` and `applyPutFilter` run the feed check where they now call `fetchGexTarget`, just before it, so only candidates that pass the cheaper filters cost a check.
  - A candidate in a refused slot returns null, as on a null GEX row.
  - The result is kept per slot in a `Map` created inside one detector call and passed down, never module state (R1). The second candidate of a slot reuses the first one's result.
  - The key is `fireTime.getTime()`. Neon returns `captured_at` as a new `Date` per row, and a `Map` compares `Date` keys by identity, so a `Date` key would never hit. The once-per-slot test feeds `Date` values for `captured_at`.
  - The live detectors read one slot. The backfill variants read every slot of the day, about 40, so at most about 40 checks a day.
- **Each live slot is scanned more than once.** Periscope publishes every 10 minutes and the detectors run every 5, so a slot is scanned about twice, depending on cron order. A refused slot is logged and counted each time; the metric counts scans, not slots.
- **No refusal race.** A detector that runs in the second between `storeStrikes` and `writeFeatureRows` of the same `fetch-gex-0dte` run doesn't see the new ladder as good yet. It uses the previous good one, as a detector that runs just before the store does today.
- **The backfill gets it for free.** `scripts/backfill-periscope-lottery-fires.ts` calls the `AllForDate` variants.

**`math_version`.** `fetchGexTarget` doesn't filter on `math_version`, and neither do the new counts: the feed check and the strike rule count `oi` rows across versions. Today only `v1` exists, and the "call_ratio sign" spec kept `mathVersion` at `v1`. A second version would double-count. See open question 4.

### Observability

A refusal is a correct no-fire, not a failure, so the detector's status stays `success`.

- **Logs:** the finder logs each refused slot once per detector call, through `logger.info`, with `fireType`, `fireTime`, `reason`, `ladderTs` and `ageSec`. A strike-rule refusal (`kind: 'bad_ladder'`) logs with reason `strike_row_bad_ladder`, the strike and `rowTs`.
- **Metric, live detectors only:** they count both kinds of refusal (the two feed reasons and `strike_row_bad_ladder`) as a Sentry metric, `periscope_lottery.gex_not_current`, through `Sentry.metrics.count(name, 1, { attributes: { reason, fire_type } })`. That is the form `api/cron/monitor-vega-spike.ts` uses; `metrics.increment` in `api/_lib/sentry.ts` takes no attributes.
  - The `AllForDate` variants log only. A backfill scan isn't a live refusal, so it doesn't belong in the live count.
  - Sentry is off in a local run anyway: `Sentry.init` runs at import, before the backfill loads `.env.local`, and is enabled only when `VERCEL_ENV` is `production`.
- **Imports:** the finder gets `logger` and `Sentry` only through `db.ts` today. This adds direct imports of `logger` (`api/_lib/logger.ts`) and `Sentry` (`api/_lib/sentry.ts`). `api/__tests__/periscope-lottery-finder.test.ts` then mocks `../_lib/sentry.js` to check the metric.

The writer's own failures stay reported by the writer: `fetch-gex-0dte`'s status, Sentry and Axiom.

### Docs that change with it

- **`fetchGexTarget`'s docblock.** The "Known gap" section becomes "Closed by checkGexReadingCurrent and the strike rule", with the table above in short form. The "This must be closed before …" paragraph narrows to what stays open: row (d), a backfill re-run over the 2026-12-28 delete span (owner decision 3: a warning not to re-run those days) or over 2026-09-08 and 09-09 (the 17 September puts of decision 5). The un-pause stays an owner decision.
- **The note in `src/utils/uw-tuned-pause.ts`** that points to `fetchGexTarget`.
- **`scripts/refine_spy_qqq_and_oos.py`'s `fetch_gex_target`** is a research copy with neither rule, and stays one. Its docstring gets one line saying so.

## Phases

### Phase 1a: both rules, wired in (one commit; owner read: trade math)

Start from `origin/main`, which already has the quality-check fix and its docblock edit.

Files (six; the five-file rule is soft, and four of them are tests):

- `api/_lib/periscope-lottery-finder.ts`:
  - `checkGexReadingCurrent` (exported);
  - the strike rule in `fetchGexTarget` (exported, now also returning the row's timestamp), with the zero check folded in;
  - the per-slot memo and the GEX-step wiring in `applyCallFilter` / `applyPutFilter`;
  - logging, the live-only metric and the docblock.
- `api/_lib/periscope-lottery-types.ts`: `MAX_LADDER_AGE_SEC: 300`.
- `api/__tests__/periscope-lottery-current-check-pglite.test.ts` (new): pglite, the real SQL of both rules.
- `api/__tests__/periscope-lottery-finder.test.ts`: mocked-SQL tests whose query order changes, and a `../_lib/sentry.js` mock for the metric.
- `api/__tests__/periscope-lottery-gex-zero-pglite.test.ts`: re-seeded.
  - Its `gexRow` sets `date` from the UTC date ("the lookup does not read it"). Both rules read `date`, keyed on the ET date.
  - Each case that expects a reading seeds the strike's row in a one-row ladder. It is re-seeded so the row's ladder has 10 non-zero `oi` rows, and so the slot has a good ladder under 300 s old.
  - Each "rejects" case is re-seeded too, so that only the strike rule can refuse it. The slot is current (a good ladder under 300 s old), and the strike also has an older row from a good ladder under its bad-ladder or zero row. A build that steps back to the older row then fails the test, and one refused by the feed check never reaches it.
  - The header's gap text follows the docblock.
- `api/__tests__/periscope-lottery-finder.test.ts` also drops its two text pins on the lookup's SQL (`not.toMatch(/\bdate\b/)`, and no `gex_dollars` in the WHERE). The strike rule's count reads the row's own `date`. In their place, a behavior test: the lookup returns the strike's row from an earlier ET date when that row's ladder is good.
- `api/__tests__/periscope-lottery-spot-session-pglite.test.ts`: its `gex_target_features` fixture gets a `date` column. Its events run late in the ET evening, past UTC midnight, so each one needs a good ladder on its ET date under 300 s old.

Tests, written first, each asserting the reason by name:

- **Feed check:**
  - No good ladder on the fire's ET date, only the previous day's, gives `no_good_ladder_today`. There is no fire, although the previous day's row is real and passes both gates.
  - `fireTime − G` of exactly 300 s is current; 301 s gives `good_ladder_too_old`.
  - A ladder with 9 non-zero `oi` rows 30 s before the fire, and a good one 120 s before: current, with `ladderTs` the good one.
  - A day whose only feature rows are mostly zero gives `no_good_ladder_today`.
  - 9 non-zero rows at a timestamp is not good; 10 is.
  - Only `oi` rows count: a ladder with 4 non-zero `oi` rows beside 10 non-zero `vol` and `dir` rows is not good.
  - A good ladder after the fire doesn't count: in an `AllForDate` call, a 10:40 slot whose last good ladder before it was 10:30 gets `good_ladder_too_old`, although the day has good ladders at 14:59.
  - An ET date boundary: a good ladder at 23:59 ET the day before doesn't count.
- **Strike rule:**
  - The strike's latest row sits in a ladder with 9 non-zero `oi` rows, and an older row from a good ladder lies under it: no fire (`bad_ladder`), although both rows' values pass the gate.
  - The same latest row in a ladder with 10: it fires.
  - Only `oi` rows count in the row's ladder, as in the feed check.
  - A zero row, with an older good row under it, gives no fire (the 2026-12-28 cases).
  - The strike's latest row is from a good ladder 3 days old: it still fires (the any-day lookup kept).
- **Wiring:**
  - A current slot whose strike row is good fires exactly as before.
  - Two slots in one `AllForDate` call, one current and one not: only the current slot's candidates reach the gate.
  - The check runs once per slot, not per candidate, with `Date` values for `captured_at`.
  - A candidate dropped by a cheaper filter costs no check: no query is made for its slot.
  - A failed read in either rule propagates: the detector throws. It never counts as current. (The cron's own error path is not part of this change.)
  - A refused slot in a live detector counts `periscope_lottery.gex_not_current` with its reason, and so does a `bad_ladder` strike. The same refusals in an `AllForDate` call log but count nothing.
- **Mutants:** each of these must fail a named test:
  - the feed check: drop the count, the age limit, the ET date bound, `timestamp <= fireTime` or `mode = 'oi'`;
  - the strike rule: drop its count, or its `mode = 'oi'`;
  - a lookup that steps back past a bad-ladder row to an older good one.
  - The explicit zero check's mutant is equivalent today ("The strike rule") and is listed as such.

Review: Strict on Sonnet, then Astra (`diff`), then the owner reads `periscope-lottery-finder.ts` and `periscope-lottery-types.ts` before the push.

### Phase 1b: comments elsewhere (one commit, no owner read)

It ships with Phase 1a or after it, never before. The note says the gap is closed, and that isn't true until 1a is on `main`.

- `src/utils/uw-tuned-pause.ts`: the note that points to `fetchGexTarget`.
- `scripts/refine_spy_qqq_and_oos.py`: the docstring line.

### Phase 2: what the rules would remove from stored fires (read-only report)

A one-off script, `docs/tmp/lottery-gex-current-2026-12-31/report.ts` (untracked, never shipped), runs on every stored `periscope_lottery_fires` row's `fire_time`. It calls the exported `checkGexReadingCurrent` and `fetchGexTarget`, so it runs the built rules, not a copy. It writes its report next to itself. It changes no row.

- **Refused fires:** by reason, day and fire type, with their outcomes. The figures in "What history shows" came from SQL; this run checks that the built code agrees.
- **What the rules don't cover** (from the "Goal" section): for each fire, the row timestamp `fetchGexTarget` returns, against G. Report the share of fires whose row isn't at G, and how old those rows are, by fire type.
- **The deleted fires:** run both rules at each of the 341 put fires deleted on 2026-12-28. The local backup is `docs/tmp/p22-dryrun-2026-12-27/2026-12-28-zero-batch-periscope_lottery_fires.parquet`, covering 28 days, 2026-05-01 to 07-17. 70 of them fall before `PERISCOPE_GEXBOT_CUTOVER`, the backfill's default reach (72 by expiry date; two are on the cutover day after 17:20 UTC). Count how many pass both GEX rules, the size of the risk owner decision 3 guards against. A re-run also needs those days' trades, which are gone.
- **A cross-check:** compare each fire's stored `gex_dollars` and `call_ratio` with the row the lookup returns now.
  - Use a relative tolerance of 1e-5: `periscope_lottery_fires.call_ratio` is REAL, the features' is NUMERIC, and both were converted on 2026-12-31.
  - A mismatch beyond that means the tables changed after the fire.
  - Recomputing can't see a write that landed seconds after a live fire, so the report is a view of today's tables, not of what each detector saw.
- **Every era:** it reads fires straight from the table, so it covers GEXBot-era days the backfill skips by default.
- **When to run it:** about 28,000 reads. Run it on a weekday from 15:15 to 18:00 CT, or on a weekend from 05:00 to 18:00 CT. Neon sleeps from 18:00 to 05:00 CT, and the session hours are for live crons.
- **Cost first:** `gex_target_features` has no index on `strike` (`(date, timestamp)`, the unique `(date, timestamp, mode, strike, math_version)` and `math_version`; migration 58 dropped `(mode, is_target)`). So EXPLAIN the strike lookup on production before the run. If one lookup is slow, group the fires by strike and read each strike's rows once.

What happens to the refused fires is open question 2.

## Data dependencies

- **Tables read:** `gex_target_features` and `periscope_snapshots` (already read). Phase 2 also reads `periscope_lottery_fires`. The check no longer needs `gex_strike_0dte`.
- **Nothing new:** no migration, no new env var, no new endpoint.
- **Assumed, not checked:** one UW `expiry-strike` response carries one `time` across its rows.
  - Why it matters: `judgeLadder` takes the ladder's timestamp from the newest row of the whole response (`newestRowTime`), before `keepWithinRange` drops the edge strikes. If the rows ever carry mixed times, a ladder could be stamped newer than the rows it keeps, and the age check would trust it.
  - To settle it: a probe that logs the distinct `time` values per response over one session.
  - If it fails, the fix belongs in the writer, outside this spec.

## Open questions (default picks)

1. **`MAX_LADDER_AGE_SEC`.** Default **300 s**. 210 s refuses 39 more put fires and leaves no live-race room; 600 s lets a reading 10 min old through.
2. **Stored fires the rules refuse** (96 call, 75 put). Default: **leave them** until the Phase 2 report is read, then decide. **Settled by owner decision 5:** remove them, plus 23 puts, after the code ships.
   - A delete needs the owner's approval of exact predicates, as on 2026-12-28.
   - The 92 call fires have no outcome yet, so outcome jobs would price them first.
3. **Record which ladder a fire used** (`gex_ladder_ts` on `periscope_lottery_fires`). Default: **no**. It needs a migration, which is an owner read; the Phase 2 report recomputes it from history.
4. **`math_version`.** Default: **match `fetchGexTarget`** (no filter). If a second version is ever written, the lookup and both counts must filter on the live version together.
5. **Cron metadata.** Default: **log and metric only**. Putting `gexCheck` in each detector's run metadata (Axiom `meta`) would change the four detectors' return type from a fire list.
6. **The backfill's missing pause check** (`scripts/backfill-periscope-lottery-fires.ts` never calls `isUwTunedRulePausedForDay`). Default: **out of scope**. The pause is about GEXBot-era Periscope data, which `--include-gexbot` already gates. The rules make a re-run safe on GEX except over the 2026-12-28 delete span (owner decision 3) and the September days 2026-09-08 and 09-09 (owner decision 5).

The second review's two owner questions are settled as owner decisions 3 and 4.

## Constants

- `MAX_LADDER_AGE_SEC = 300`
- non-zero `oi` rows that make a ladder good: `GEX_TARGET_CONFIG.universeSize` (10)
- ET date: `getETDateStr`

## As built (2027-01-01)

- **Shipped** to `main` at about 15:59 CT, 2027-01-01, in 19 commits ending at `ea1c96bca`. The rules are in `64bd82b0c`, `1a3933960` and `2eac008a6`; the comments elsewhere are in `769f8e271`. CI and the Vercel deploy passed. The owner read the finder and types diff and said yes that day.
- **Where it acts:** the Periscope lottery detectors stay paused on GEXBot days (`isUwTunedRulePausedForDay`). Until the owner un-pauses them, the checks run only in the backfill's `AllForDate` path, which logs refusals and counts none.
- **Constants as specced:** `MAX_LADDER_AGE_SEC` is 300, the good-ladder count is `GEX_TARGET_CONFIG.universeSize` (10), and the metric is `periscope_lottery.gex_not_current`, live detectors only.
- **Decision 5's cleanup** ran at 16:12:47 CT, 2027-01-01, with the approved predicate.
  - It deleted 194 fires: 96 calls and 98 puts, ids 1843 to 13812.
  - `periscope_lottery_fires` went from 9,269 to 9,075 rows, and 0 of the ids are left.
  - The rows were first copied to R2 at `backups/periscope_lottery_fires_removed/2026-12-31-gex-current-refused-fires.parquet` (194 rows, sha256 `5f6b77bf959d…`) and checked there by size, ETag and download. The local copy and `apply.log` are in `docs/tmp/lottery-gex-current-2026-12-31/cleanup/`.
  - Neon's restore point is just before 22:12:47 UTC, within its 7-day window.
- **The 09-08/09-09 warning:** the owner kept it on 2027-01-01. It was the controller's extension of decision 5, which covered only the removal.
- **Second reader:** Astra run `20270101-035031-ca29` made 2 claims, both labelled minor.
  - Claim 1, that a NaN `gex_dollars` counts as non-zero, was checked at 16:13 CT. 0 of the 1,382,730 `gex_target_features` rows hold a NaN in `gex_dollars` or `call_ratio`.
  - That run was the 15th change item, so Astra stays for changes (section 7 of the Astra spec).
