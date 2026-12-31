# Lottery GEX current-reading check (2026-12-31)

## Goal

No Periscope lottery fire while the GEX feed is missing, late or bad at the fire time, and none on a strike row that a bad ladder wrote.

The check covers the feed, plus one rule for the strike. Otherwise the strike's own row still comes from the any-day lookup the owner kept on 2026-12-28 ("Zero skip only"). A current feed can rank the strike outside its top 10, so the row can be older.

- A read-only check on 2026-12-28 (`docs/tmp/p22-dryrun-2026-12-27/lost-fires-age.log`, untracked) found that 3,351 of the 9,081 put fires (37%) read the strike's row from an earlier ET date: 1,461 of them 1 day old, 1,122 2–5 days, 576 6–30 days and 192 older.
- So did 118 of the 188 call fires, 88 of them over 30 days old.

This spec leaves that alone, except for rows from a bad ladder ("The strike rule" below).

## Owner decisions (2026-12-31, about 15:50 CT)

1. **A strike row from a mostly-zero ladder gives no fire** ("No fire on such a row"). A mostly-zero ladder has fewer than 10 non-zero `oi` rows. This extends the 2026-12-28 "No fire" on a zero row.
2. **A bad newest ladder falls back to the last good one** ("Fall back for every bad ladder"), if that one is under 5 minutes old. A bad ladder is one that is missing, all-zero, mostly-zero or without feature rows.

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

- It sits between the ladder gap's 99% point (213 s) and its 99.9% point (366 s). About 1 in 1,000 normal gaps is longer, and a slot that falls in one is refused.
- A normal UW gap already serves readings up to 213 s old (99%), so a good reading under 5 minutes old is normal service.
- It leaves room for the live race. The detectors run at minutes :00, :05, … (`*/5 13-21 * * 1-5`), the same minute as the GEX cron. So the newest good ladder can be a minute or two behind the one UW is serving.

### The strike rule

`fetchGexTarget` gives no row when the strike's latest `oi` row comes from a ladder with fewer than 10 non-zero `oi` rows. That covers a mostly-zero ladder and a zero row.

- The case it closes: a ladder with 4 non-zero strikes is stored at 09:31 and writes a real-looking row for 7100. Healthy ladders after it never rank 7100. A call fire at 7100 at 10:40 has a current feed. Today `fetchGexTarget` returns the 09:31 row, which passes the gate, so it fires. Every later fire at 7100 would read the same row, on later days too, until 7100 is ranked again. Under the rule, none of them fires.
- **The read:** the same lookup as today (strike, `mode = 'oi'`, `timestamp <= fireTime`, newest first, any day), plus a count of the non-zero `oi` rows at the row's own `date` and `timestamp`. Under 10: null.
- **The zero rule folds into it.** A zero `oi` row only exists in a ladder with fewer than 10 non-zero strikes, because `pickUniverse` adds zero rows only to fill a top 10. So the explicit `gex_dollars === 0` check goes, a zero row still gives no fire, and the zero-row tests stay as tests of this rule.
- **No fallback here.** As with the 2026-12-28 zero rule, a bad row gives no fire. The lookup doesn't step back to an older row for the strike.
- **Its row's timestamp comes back too.** `fetchGexTarget` returns the row's `timestamp` next to `gex_dollars` and `call_ratio`. The Phase 2 report uses it, and the refusal log names it. The function is exported for Phase 2.
- The any-day lookup stays for every row from a good ladder.

### What each docblock gap becomes

| Gap item | Covered by |
|---|---|
| (a) all-zero ladder, not stored | Falls back to G while it is under 300 s old; past that, `good_ladder_too_old` |
| (b) the day's first ladder (it writes no feature rows) | Not good. Until the second ladder's rows land, about a minute later, `no_good_ladder_today` |
| (c) mostly-zero ladder | As the newest ladder: falls back to G, as (a). Its own rows: the strike rule, no fire, for as long as they are their strikes' latest rows |
| (d) the 2026-12-28 deletes | Gone from both tables; G is the good ladder before them, current or too old by age |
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

- **Logs:** the finder logs each refused slot once per detector call, through `logger.info`, with `fireType`, `fireTime`, `reason`, `ladderTs` and `ageSec`. A strike-rule refusal logs with reason `strike_row_bad_ladder`, the strike and the row's timestamp.
- **Metric, live detectors only:** they count every refusal as a Sentry metric, `periscope_lottery.gex_not_current`, through `Sentry.metrics.count(name, 1, { attributes: { reason, fire_type } })`. That is the form `api/cron/monitor-vega-spike.ts` uses; `metrics.increment` in `api/_lib/sentry.ts` takes no attributes.
  - The `AllForDate` variants log only. A backfill scan isn't a live refusal, so it doesn't belong in the live count.
  - Sentry is off in a local run anyway: `Sentry.init` runs at import, before the backfill loads `.env.local`, and is enabled only when `VERCEL_ENV` is `production`.
- **Imports:** the finder gets `logger` and `Sentry` only through `db.ts` today. This adds direct imports of `logger` (`api/_lib/logger.ts`) and `Sentry` (`api/_lib/sentry.ts`). `api/__tests__/periscope-lottery-finder.test.ts` then mocks `../_lib/sentry.js` to check the metric.

The writer's own failures stay reported by the writer: `fetch-gex-0dte`'s status, Sentry and Axiom.

### Docs that change with it

- **`fetchGexTarget`'s docblock.** The "Known gap" section becomes "Closed by checkGexReadingCurrent and the strike rule", with the table above in short form. The "This must be closed before …" paragraph goes. The un-pause stays an owner decision.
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
  - The "rejects" cases stay. They now test the strike rule: a zero row still gives no fire. The header's gap text follows the docblock.
- `api/__tests__/periscope-lottery-spot-session-pglite.test.ts`: its `gex_target_features` fixture gets a `date` column. Its events run late in the ET evening, past UTC midnight, so each one needs a good ladder on its ET date under 300 s old.

Tests, written first, each asserting the reason by name:

- **Feed check:**
  - No good ladder on the fire's ET date, only the previous day's, gives `no_good_ladder_today`. There is no fire, although the previous day's row is real and passes both gates.
  - `fireTime − G` of exactly 300 s is current; 301 s gives `good_ladder_too_old`.
  - A ladder with 9 non-zero `oi` rows 30 s before the fire, and a good one 120 s before: current, with `ladderTs` the good one.
  - A day whose only feature rows are mostly zero gives `no_good_ladder_today`.
  - 9 non-zero rows at a timestamp is not good; 10 is.
  - An ET date boundary: a good ladder at 23:59 ET the day before doesn't count.
- **Strike rule:**
  - The strike's latest row sits in a ladder with 9 non-zero `oi` rows: no fire, although its own value passes the gate.
  - The same row in a ladder with 10: it fires.
  - A zero row gives no fire (the 2026-12-28 cases).
  - The strike's latest row is from a good ladder 3 days old: it still fires (the any-day lookup kept).
- **Wiring:**
  - A current slot whose strike row is good fires exactly as before.
  - Two slots in one `AllForDate` call, one current and one not: only the current slot's candidates reach the gate.
  - The check runs once per slot, not per candidate, with `Date` values for `captured_at`.
  - A candidate dropped by a cheaper filter costs no check: no query is made for its slot.
  - A failed read in either rule propagates: the detector throws and the cron reports `error`. It never counts as current.
  - A refused slot in a live detector counts `periscope_lottery.gex_not_current` with its reason. The same slot in an `AllForDate` call logs but counts nothing.
- **Mutants:** drop each condition in turn (the feed check's count, its age, its date bound, the strike rule's count). Each must fail a named test.

Review: Strict on Sonnet, then Astra (`diff`), then the owner reads `periscope-lottery-finder.ts` and `periscope-lottery-types.ts` before the push.

### Phase 1b: comments elsewhere (one commit, no owner read)

- `src/utils/uw-tuned-pause.ts`: the note that points to `fetchGexTarget`.
- `scripts/refine_spy_qqq_and_oos.py`: the docstring line.

### Phase 2: what the rules would remove from stored fires (read-only report)

A one-off script, `docs/tmp/lottery-gex-current-2026-12-31/report.ts` (untracked, never shipped), runs on every stored `periscope_lottery_fires` row's `fire_time`. It calls the exported `checkGexReadingCurrent` and `fetchGexTarget`, so it runs the built rules, not a copy. It writes its report next to itself. It changes no row.

- **Refused fires:** by reason, day and fire type, with their outcomes. The figures in "What history shows" came from SQL; this run checks that the built code agrees.
- **What the rules don't cover** (from the "Goal" section): for each fire, the row timestamp `fetchGexTarget` returns, against G. Report the share of fires whose row isn't at G, and how old those rows are, by fire type.
- **A cross-check:** compare each fire's stored `gex_dollars` and `call_ratio` with the row the lookup returns now.
  - A mismatch means the tables changed after the fire.
  - Recomputing can't see a write that landed seconds after a live fire, so the report is a view of today's tables, not of what each detector saw.
- **Every era:** it reads fires straight from the table, so it covers GEXBot-era days the backfill skips by default.
- **When to run it:** about 28,000 small reads. Run it on a weekday from 15:15 to 18:00 CT, or on a weekend from 05:00 to 18:00 CT. Neon sleeps from 18:00 to 05:00 CT, and the session hours are for live crons.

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
2. **Stored fires the rules refuse** (96 call, 75 put). Default: **leave them** until the Phase 2 report is read, then decide.
   - A delete needs the owner's approval of exact predicates, as on 2026-12-28.
   - The 92 call fires have no outcome yet, so outcome jobs would price them first.
3. **Record which ladder a fire used** (`gex_ladder_ts` on `periscope_lottery_fires`). Default: **no**. It needs a migration, which is an owner read; the Phase 2 report recomputes it from history.
4. **`math_version`.** Default: **match `fetchGexTarget`** (no filter). If a second version is ever written, the lookup and both counts must filter on the live version together.
5. **Cron metadata.** Default: **log and metric only**. Putting `gexCheck` in each detector's run metadata (Axiom `meta`) would change the four detectors' return type from a fire list.
6. **The backfill's missing pause check** (`scripts/backfill-periscope-lottery-fires.ts` never calls `isUwTunedRulePausedForDay`). Default: **out of scope**. The rules make a re-run safe on GEX; the pause is about GEXBot-era Periscope data, which `--include-gexbot` already gates.

## Constants

- `MAX_LADDER_AGE_SEC = 300`
- non-zero `oi` rows that make a ladder good: `GEX_TARGET_CONFIG.universeSize` (10)
- ET date: `getETDateStr`
