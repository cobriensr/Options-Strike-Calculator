# Straddle cone at full width: fix compute-cone, fix the breach cron, repair history

**Date:** 2026-11-28.

**Status:**
- The owner decided the cone fix on 2026-10-27, as Q8 in `docs/superpowers/specs/review-remediation-2026-10-26.md`: "use textbook K ± (C+P). Recompute every `cone_levels` row from its stored premiums, then fix the `compute-cone.ts:13` comment and the meaning of `asymmetry_pts`."
- It was never built.
- The evidence is in `docs/tmp/cone-width-audit-2026-11-28.md` (gitignored).
- Review round 1 returned "revise", and this is the revised doc. Round 2 is pending. The owner's calls are listed under Open.

## Goal

Make the stored 0DTE straddle cone equal the long-straddle breakevens, ATM strike ± (call + put). Today it stores ATM + call / ATM − put, which is half that width. Also make `check-cone-breach` read only regular-session bars after the cone exists, and repair every stored row and breach event.

## Why

`api/cron/compute-cone.ts` (~:245-250) stores:
- `cone_upper = K + C`;
- `cone_lower = K − P`;
- `cone_width = C + P`.

Its own comment says "≈ 2 × atm_straddle". Every definition in the repo describes K ± (C + P): the cron header, the Periscope skill, the analyze prompt and the grader. UW's own cone agrees, on two OCR'd days.

Over 123 sessions (2026-05-08 → 11-27, prod, re-checked by review round 1), from the 08:32 CT calc bar to the last regular bar:

| Cone | Touched | Session closed outside |
|---|---|---|
| Stored, K + C / K − P | 123 (100%) | 84 (68%) |
| K ± (C + P) | 96 (78%) | 49 (40%) |

The straddle (37.1 pts) matches the mean |close − K| (39.6 pts). So ±S is the expected move, and the stored cone is ±0.5 of it.

**Example, 11-27:** K 7265, C 24.90, P 25.75, S 50.65. Stored: 7239.25–7289.90. Correct: 7214.35–7315.65.

**What this misleads today** (audit, §3):
- the analyze context's "Range consumed % of cone" and the overnight-gap consumption, which read doubled;
- the Periscope/GEXBot block's edge distances, which read halved, with "breach, do not fade" on most days;
- the prompt's cone-edge stops (Rules 5–7);
- "strikes outside the cone = cushion";
- `check-cone-breach` / `cone_breach_events`;
- the grader;
- the Periscope map footer and the trade-plan regimes.

The prompt text needs no change. ML and build-features don't read the cone.

**A second live bug in the same pipeline.** `check-cone-breach.ts` (~:109-119) compares the newest SPX bar (`ORDER BY timestamp DESC LIMIT 1`). It has no `market_time = 'r'` filter and no check against `calc_time`. Two of the 119 stored events come before the cone existed:
- 11-23 has a lower breach on a pre-market bar stamped 08:25 CT, at spot 6909.91 against 7179.75, so "270 pts past". The Periscope block told Claude "LOWER BREACH … do not fade" all day.
- 06-22 has one on the 08:30 bar, before the 08:32:21 calc.

## Approaches

1. **K ± (C + P), as Q8 decided (chosen).**
2. **Spot ± (C + P).** It's within 2.5 pts and has about the same breach rates. Q8 picked K.
3. **Relabel the stored cone as a "half cone".** Rejected, because every consumer assumes breakeven width.

## Design

### Phase 1a: cone math, shared (4 files)

1. **Create `api/_lib/cone-math.ts`:**
   - `export const CONE_PARITY_MAX_ERR_PTS = 10;`
   - `export function computeCone(q: { atmStrike: number; callMark: number; putMark: number; spot: number }): { coneUpper: number; coneLower: number; coneWidth: number; asymmetryPts: number; parityErrPts: number }`
     - `straddle = callMark + putMark`
     - `coneUpper = atmStrike + straddle`
     - `coneLower = atmStrike − straddle`
     - `coneWidth = 2 × straddle`
     - `asymmetryPts = putMark − callMark` (unchanged)
     - `parityErrPts = |(callMark − putMark) − (spot − atmStrike)|`
   - `export function conePassesParity(parityErrPts: number): boolean`, true when `parityErrPts <= CONE_PARITY_MAX_ERR_PTS`.
2. **Add `api/__tests__/cone-math.test.ts`:**
   - The 11-27 row gives 7214.35 / 7315.65 / 101.30.
   - The 10-19 values (C 10.70, P 55.50, K 7705, spot 7705.52) give a parity error of about 45.3 and fail the check.
   - A parity error of exactly 10 passes, and 10.01 fails.
   - The asymmetry value is unchanged.
3. **`compute-cone.ts`** calls `computeCone`.
   - When parity fails, it writes no row, sends `Sentry.captureMessage` with the values at warning level, and **returns `'error'`** with the reason `stale_chain_marks`, the same path as its Schwab-failure branch (~:208-220). `'partial'` maps to an ok check-in, so a day with no cone would go unnoticed.
   - Rewrite the header comment (~:9-16): breakeven math, and `asymmetry_pts` = ATM put − call, which by parity ≈ K − F (the strike's moneyness), not skew.
4. **`api/__tests__/cron-compute-cone.test.ts`:** update the math assertions (~:244-275), and add the parity-fail path (returns 'error', no INSERT, Sentry warning).

The parity line comes from the stored data: exactly 4 of 123 rows exceed 5 pts. They are 10-19 (45.32), 08-25 (26.07), 06-23 (5.23) and 10-01 (5.01). A 10-pt line catches the two stale-mark rows and keeps the other two.

### Phase 1b: the asymmetry label (≤ 5 files)

- **`api/_lib/periscope-format.ts`** (~:685-699): the "lower-skewed (downside priced richer)" label becomes e.g. "ATM put − call X pts (tracks strike vs spot, not skew)". Drop the line if it carries nothing for the model. The analyze-prompt-reviewer decides. Update `periscope-format.test.ts`.
- **`src/utils/periscope-formatting.ts` (~:36-40) `asymmetryLabel`:** it has the same wrong label and no caller outside its tests. Delete it and its tests, since it is dead and wrong.
- **`.claude/skills/periscope/SKILL.md:90`** ("Cone asymmetry reflects put/call skew"): this file **is tracked in git** (`.gitignore:57` un-ignores it). Edit it **in the worktree** and commit it with Phase 1b. Never leave an uncommitted edit in the main checkout.

### Phase 1c: the live breach cron and the shared breach rule (≤ 5 files)

Files: `api/_lib/cone-math.ts` and `api/__tests__/cone-math.test.ts`, both from 1a, plus `api/cron/check-cone-breach.ts` and its test.

- **The rule** is a pure function, `export function firstConeBreaches(bars: { timestamp: Date; market_time: string; close: number }[], calcTime: Date, cone: { upper: number; lower: number }): { side: 'upper' | 'lower'; breachTime: Date; spot: number; bound: number; ptsPast: number }[]`, in `cone-math.ts`.
  - It keeps bars with `market_time = 'r'` whose **close time** (start + 60 s) is after `calcTime`, in time order.
  - It returns the first close beyond each bound, per side, with **`breachTime` = that bar's close time**.
- **The live cron** reads all of today's SPX bars (a superset; the SQL doesn't decide the boundary) and calls the rule.
  - This is at most about 390 rows.
  - It inserts what the rule returns, with its existing `ON CONFLICT` handling, so the first breach per side wins.
  - Live then equals the Phase 3 rebuild by construction, even when the candle cron catches up several minutes in one batch.
  - Pre-open runs and runs with no qualifying bar write nothing.
- **`breach_time` is a close time.** Check every reader of `breach_time` (`periscope-format.ts`, `periscope-trade-plan.ts`, `api/periscope-map.ts`) for a bar-start assumption, and list them in the commit message.
- **Tests,** on the pure rule, so no SQL mock is needed:
  - a pre-market bar is ignored;
  - a regular bar closing before `calcTime` is ignored;
  - the 08:32 bar (start 08:32:00, close 08:33:00, calc 08:32:03) counts;
  - first-per-side order holds in a batch where 10:01 breaches and 10:04 is back inside (the breach is recorded at 10:02);
  - both sides on one day;
  - the half day's last bar.

  The cron test then only checks that the rule's output is inserted, and that a DB reject is surfaced.

### Phase 2a: the repair library (4 files)

`scripts/_lib/cone-levels-repair.ts`, `scripts/_lib/cone-levels-repair.test.ts`, `scripts/_lib/cone-levels-repair-pglite.test.ts`, and their three entries in `tsconfig.scripts.json`. It lists each file by name; it has no glob.

- **Plan:** for every `cone_levels` row, compute `computeCone` from its stored `atm_strike`, `call_premium`, `put_premium` (4 dp) and `spot_at_calc` (NUMERIC(10,2)).
  - Rows that pass parity get guarded UPDATEs of `cone_upper`, `cone_lower` and `cone_width` (`WHERE … IS NOT DISTINCT FROM <old>`).
  - A row already at full width is a no-op.
  - Rows that fail parity are listed under `staleRows`.
- **Stale rows,** by the owner's choice (Open 1):
  - `--stale=skip` is the default. Leave the row as is, and list it.
  - `--stale=delete` deletes the row, with a full-row backup and an undo that re-inserts it. **In the same transaction**, it deletes that date's `cone_breach_events`, also backed up and undoable. `periscope-format.ts` (~:766-771) and `periscope-trade-plan.ts` (~:103-121) read breaches even with no cone.
- **Safety:** the repo's pattern.
  - dry run → plan file;
  - `--apply --plan F` re-plans and refuses on a mismatch;
  - a `wx` backup first;
  - one transaction;
  - `--undo-file`;
  - the `db-host.ts` no-echo rule.
- The pglite test covers apply → undo round-trip, a guarded refusal, both `--stale` modes and an already-correct row.

### Phase 2b: the repair CLI (3 files)

`scripts/repair-cone-levels.ts`, `scripts/_lib/cone-levels-repair-cli.test.ts` (the arg parsing) and their `tsconfig.scripts.json` entries.

The CLI test lives under `scripts/_lib/`, because `vite.config.ts` `TEST_INCLUDE` collects only `scripts/_lib/**`. The pattern follows `scripts/_lib/options-volume-repair-cli.test.ts`.

### Phase 3: rebuild `cone_breach_events` (a sibling script, ≤ 5 files)

`scripts/_lib/cone-breach-rebuild.ts`, its unit and pglite tests, `scripts/rebuild-cone-breaches.ts`, and their `tsconfig.scripts.json` entries.

- **The rule** is `firstConeBreaches` from `api/_lib/cone-math.ts` (Phase 1c), applied to each date's SPX bars against its corrected bounds and `calc_time`.
- **Timing:** it refuses to run 13:00–22:59 UTC on weekdays, the same guard as the candle repair tool, and always excludes today. That way it never races the live cron's inserts.
- **Writes:** the deletes and inserts go in batches (`unnest`), not one transaction per date over 121 dates (R5).
- **Dates:**
  - every `cone_levels` date that passes parity, rebuilt with the same rule. Dates after the Phase 1 deploy come out the same as live, so rebuilding them is harmless.
  - Dates whose cone fails parity are skipped: no rebuild against stale bounds. Under `--stale=delete` they have no events left.
- **Safety:** a backup of every event it deletes is written first, and there's an undo file.
- **Expected result,** re-measured by review round 2 on today's candles: 90 breach days and 92 events (46 up, 46 down), down from 94 days and 119 events stored.
  - Neither stale date breaches the corrected cone.
  - The 07-24 → 09-04 dates fill in. That was the live candle-feed outage, when the cron skipped with `no_spx_bar_for_today`; those bars were refit on 11-28.
- **Order: run Phase 3 right after Phase 2's production run, on the current candles,** so history never shows breaches of a cone the stored row says never happened.
  - Example: 11-24's stored upper breach at 7194.02 against a corrected upper of 7228.65.
  - **Re-run it** once the SPX candle history re-map is applied. That re-map is still undecided (memory `spx-candle-placeholder-gaps`), and it can move 1-min closes by 2–5 pts.
  - The rebuild is idempotent, with per-date delete and re-insert, so a second run costs nothing.

### Phase 4: the zero-gamma cone fraction (after Phase 2's production run)

It's always null in production. `fetchMainData` reads only a client-sent cone, and `src/` never sends `straddleConeUpper/Lower`.
- Route the stored `cone_levels` row for `analysisDate` into it.
- It must wait for the history repair, because `analysisDate` can be a past date.
- **As-of gate:** return a stored cone only when its `calc_time <= asOf` (from `entryTime`).
  - Apply the same gate to the existing cone read in `fetchPreMarketContext` (`analyze-context-fetchers.ts` ~:389-397), which today has the same lookahead. A backtest at 08:15 CT gets the 08:32 cone.
  - Apply it to `fetchConeLevels(date)` in `periscope-format.ts` (~:238-262) for replayed slices. That goes in a second commit if the files exceed 5.
- **Files:** `api/_lib/analyze-context-fetchers.ts` and/or `analyze-context.ts`, plus their tests.
- **Tests:**
  - the fraction uses the stored cone;
  - a missing cone gives null;
  - a past date reads that date's row;
  - **`asOf` before `calc_time` gives null**, in both reads.
- The analyze-prompt-reviewer runs on it.

**As built (2026-12-02).**
- **The as-of gate shipped** on the `fetchPreMarketContext` cone read and on the Periscope read (`buildPeriscopeView`). The analyze and Periscope reads go through one reader, `api/_lib/cone-levels.ts` (`fetchConeLevels(date, asOf?)`, `calc_time <= asOf`), tested against real SQL in `api/__tests__/cone-levels-pglite.test.ts`. `periscope-map.ts` reads the latest capture and has no replay cutoff, so it is ungated.
- **Routing the stored cone into the zero-gamma fraction was built, then removed on the owner's decision of 2026-12-02.** The fraction stays off until a study tests the 0.5 and 1.0 cut-offs in `analyze-prompts.ts` (~:315-319). Those rules have never fired in production, and turning them on changes sizing and stop advice.
- **So the fraction stays null in production, as before:** `fetchMainData` makes no `cone_levels` read, and zero-gamma's half-width comes only from a cone the caller sends, which `src/` never does. Turning it on later is a small change (read the cone as of `asOf`, merge it with a sent one) and is described in the comment on `fetchMainData`.

### Not repaired, recorded only

- **`periscope_analyses`,** 2026-05-08 → 05-26 (scraper-era auto playbooks, 345 rows with our cone; the other 10 rows, dated 05-06/05-07, hold cones read from UW screenshots). Their prose and regime calls were reasoned on the half cone, and only regenerating them could fix that. This spec records the era.
- **`scripts/study_periscope_rules_2026-05-21.py`:** its T5 rule results are void.
- **`periscope_grades`:** see Open 2. On 05-07 none of the 40 grades has a cone. On 05-08, 37 of 38 take the cone from `panel_payload.cone`, so a plain regrade would change 1 row.

## Data dependencies

There is no migration. The tables involved are:
- `cone_levels` (#138; `spot_at_calc` is NUMERIC(10,2) and the premiums are 4 dp);
- `cone_breach_events`, which has no foreign key to `cone_levels`;
- `index_candles_1m`.

## Push and run order

1. **Phases 1a, 1b and 1c** touch `api/` and `src/`, so they deploy to Vercel. They touch no Railway or nightly watch path. Push before Monday 2026-11-30 08:32 CT; a weekend push is fine.
2. **Phases 2a and 2b,** then the production repair, run by the main session:
   - hand-recompute 2 rows (11-27, 11-13);
   - get the owner's OK;
   - apply one date, then `--all`.
3. **Phase 3** after the SPX candle re-map, with its own OK.
4. **Phase 4** after step 2.

## Open

**Owner decisions, 2026-11-28 12:41 CT ("your recommendations to the questions are fine"):**
1. Delete both stale-mark rows and their breach events, after a backup (`--stale=delete`).
2. Correct active periscope lesson #2's text, and leave the 05-08 grades as historical.
3. No parity retry for now.

**The questions as they were asked:**
1. **The two stale-mark rows,** 2026-08-25 and 2026-10-19. Their parity is off by 26 and 45 pts, so they can't be rebuilt from their own stored marks. 10-19 also has a stored upper breach against its stale bound. The options:
   - **(a) Delete both rows and their breach events,** with a backup and an undo. This is the default pick.
   - **(b) Rebuild from the UW Full Tape** (ATM trades near 08:31 CT). Approximate, and more work.
   - **(c) Leave them flagged.** They stay wrong.
2. **The `periscope_grades` / payload cones / lesson #2 records.**
   - The 05-08 grades took the half cone from `panel_payload.cone`. On the corrected cone, 7347.15–7402.85, 05-08 *held* at its 7397.43 settlement, but `cone_held` is stored false.
   - Active periscope lesson #2 cites "2026-05-08 grading … cone-held = 0%". No prompt reads it, but it shows in the Lesson Library UI.
   - The options are to rewrite the payload cones and regrade, to retire or correct lesson #2, or to leave both as historical. The default pick is to correct lesson #2's text and leave the grades as historical.

3. **A retry when parity fails.** The cron fires once (inside 09:30–09:45 ET), so a stale-mark day has no cone at all; that was 2 of 123 days. A second slot about 15 minutes later would skip when today's row exists. The default pick is **no retry for now**: on both bad days the stale marks repeated minute after minute in `strike_iv_snapshots`, so a retry would likely see the same marks. The `'error'` check-in flags the day, and this gets revisited if it recurs.

**For the builder:** the exact asymmetry label wording, which the analyze-prompt-reviewer checks.

## Review history

**Round 2 ("revise"; the last review allowed) fixed, author's calls:**
- the CLI test moved to `scripts/_lib/` so vitest collects it;
- `tsconfig.scripts.json` entries in each phase that creates files;
- the shared breach rule `firstConeBreaches` lands in Phase 1c, and the live cron scans all of today's bars, so live equals the rebuild by construction;
- Phase 1c tests run on the pure rule;
- `SKILL.md` is tracked and committed in 1b;
- Phase 3 runs right after Phase 2, then again after the candle re-map;
- Phase 4's as-of gate covers both existing cone reads;
- the corrected Phase 3 counts;
- the rebuild's market-hours guard and batching;
- the `periscope_analyses` count.

The parity retry is the owner's call (Open 3).

**Round 1 ("revise") added:**
- Phase 1c, the live breach cron's pre-market and before-calc bug, plus the close-time `breach_time`;
- the Phase 3 order after the candle re-map;
- the shared `computeCone`/parity export;
- the delete path and the breach-event handling for stale rows;
- `'error'` instead of `'partial'` on a parity skip;
- the corrected `periscope_grades` note;
- the 08:32-bar rule;
- the split of Phase 2 for the file cap;
- Phase 4 after the repair;
- the answer to 3a (the candle outage);
- the dead `asymmetryLabel`;
- the right `SKILL.md` copy;
- `spot_at_calc`'s real type.
