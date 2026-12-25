# Pin analysis: measure max pain and the OI pin on the 0DTE expiry

**Goal:** Stop `pin_analysis` from comparing settlement with the nearest monthly's max pain and with open interest summed over every expiry. Measure both on the day's own 0DTE expiry instead. Then let the owner decide whether the ML feature and the live analyze prompt switch too.

**Owner go:** 2026-12-21, about 17:51 CT. My question was "Should I write that spec?" and the owner answered "yes". The scope I gave:

- the first phase strips the three wrong rows and fixes the two labels;
- later phases switch max pain to SPXW's 0DTE value and fill in history, if the endpoint serves past dates;
- the OI pin moves to today's expiry only, if Unusual Whales offers that;
- the ML feature switch is flagged for the owner, not done quietly;
- the live analyze prompt stays as it is unless the owner says otherwise.

**Approved:** 2026-12-21, about 19:57 CT, with every default pick: "Approve (Recommended)". Phases 3 and 4 still wait for the owner's go, and open question 7 is decided later.

**Phase 4 go:** 2026-12-21, about 20:15 CT: "Go: next 3 dailies (Recommended)". A live reading uses that morning's open interest, so Phase 4 doesn't wait for Phase 2. It runs right after Phase 1a, and the owner reads its diff before the push.

**Phase 4 hold:** 2026-12-21, about 21:21 CT, owner: "lets hold the phase 4 push until then". Phase 4 is built and reviewed now, then parked on its own branch. It is pushed only after Phase 2e reports the `spxw_max_pain` row, because the analyze guidance's "pull toward max pain" lines would then fire on a number that hasn't yet been tested against settlement. The owner then reads the diff and decides. Meanwhile Phase 1b fixes the `max-pain.ts` header for today's SPX behavior. When the held branch (`hold/pin-phase4-spxw`) is rebased onto `main`, its header edit conflicts with Phase 1b's: keep Phase 4's header text, because it describes both callers after the switch. Before the owner reads the diff, one authenticated `/stock/SPXW/max-pain?date=<today>` call at about 09:00 CT on a trading day checks whether the day's own entry is listed during the session. If it isn't, Phase 4's fallback prints "nearest expiry (date)" under the 0DTE heading.

**Phase 1c:** 2026-12-21, about 21:20 CT, owner: "Fix it after Phase 4". `key_findings`' ALL-GAMMA CENTROID block and its "All-gamma centroid" candidate read peak-gamma distances (`pg_dists`) under the centroid's name. A verifier confirmed it. The output is print-only, and `pin_accuracy_by_method` is correct. Phase 1c points them at `profile["gamma_centroid"]`.

**Follows:** `2026-12-20-plot-writeup-test-reading-and-pin-charts.md`, open question 7, which listed these printed distances as unverified.

**Reviews:** two spec-reviewer passes (opus), both "revise". Their author findings are settled below. That reaches the cap of two, so what is still open goes to the owner.

## As found (2026-12-21, read-only)

**The printout.** Section 4 of today's `pin_analysis --plot` run (`docs/tmp/pin-plot-run-2026-12-21.out.log`, gitignored) at T-30min:

| Predictor        | Avg pts | Median | ±10 | n   |
| ---------------- | ------- | ------ | --- | --- |
| Prox-wt Centroid | 11.1    | 7.5    | 61% | 142 |
| OI Pin Strike    | 689.5   | 588.7  | 0%  | 140 |
| OI Centroid      | 936.0   | 1023.2 | 0%  | 140 |
| Max Pain         | 269.4   | 264.6  | 3%  | 127 |

The arithmetic is right; the inputs are the wrong expiries. A verifier checked this, and I probed Unusual Whales.

- **Max pain is the nearest monthly's.**
  - `load_max_pain` reads `training_features.max_pain_0dte`.
  - Its only writer, `addMaxPainFeatures` in `api/_lib/build-features-phase2.ts`, takes the first expiry on or after the day from `fetchMaxPain`, which calls `/stock/SPX/max-pain`.
  - A probe on 12-21 returned monthly expiries only for SPX (2027-01-15, 02-19, 03-19, …). The comment in `formatMaxPainForClaude` says the same.
  - Example: on Friday 12-11 the column held 7350 (the 12-18 monthly) against a 7065.3 settlement. It matched only on 12-18 itself: 7300 against 7302.8.
  - The feature is fetched by `build-features`, which runs after the close (`45 20,21 * * 1-5` UTC). Which day's open interest UW's figure uses is undocumented (`2026-11-26-ml-morning-features-design.md`).
- **The OI pin sums every expiry.**
  - `load_oi_per_strike` reads all of `oi_per_strike`, with no filter. The table has no expiry column.
  - Its writers, the cron `fetch-oi-per-strike` and `scripts/backfill-oi-per-strike.mjs`, store `/stock/SPX/oi-per-strike?date=`, which takes no expiry and returns open interest summed over the chain. That comes to about 586 strikes a day.
  - `compute_oi_pin` picks the biggest-OI strike anywhere on the chain, and an OI-weighted mean over all of it.
- **Not affected.**
  - The six gamma methods.
  - `pin_accuracy_by_method` in `ml/findings.json` and `ml_findings`: the save loop in `main` stores gamma methods only.
  - The carousel charts and write-ups: `generate_plots` never gets the max-pain or OI frames.
- **Mislabels.**
  - `ml/README.md`, three places: the max-pain source line, the line saying pin_analysis "integrates `oi_per_strike` and `max_pain_0dte`", and the `oi_per_strike` row of the table list.
  - `FEATURE_GROUPS` in `api/_lib/plot-analysis-prompts.ts` say `max_pain_0dte` is where "Settlement gravitates … in the final 2 hours", and that `max_pain_dist` is from the current price. The code measures `max_pain_dist` from `spx_open`. `FEATURE_GROUPS` is part of every write-up's system prompt.
  - The docstring of `addMaxPainFeatures` says "0DTE max pain strike", and the header comment of `api/_lib/max-pain.ts` calls it a 0DTE settlement attractor.
  - The `unusual-whales-api` skill (`.claude/skills/`, gitignored, local only) says `fetch-gex-0dte` calls the max-pain endpoint. It doesn't.
- **The live analyze prompt.**
  - `fetchMaxPainContext` (`api/_lib/analyze-context-fetchers.ts`) feeds `formatMaxPainForClaude`. That takes an exact 0DTE match, which SPX never has except on a monthly's expiry day, and otherwise the nearest monthly. It labels the line "nearest monthly (date)", and lists the next 3 expiries, which are monthlies.
  - `analyze-context.ts` puts that under "## SPX 0DTE Max Pain (from API)", and the heading's text says settlement gravitates toward max pain in the final 2 hours.
  - So on most days Claude reads a monthly's max pain as a 0DTE tiebreaker. The label is honest, but the heading and the guidance aren't.
  - `fetchMaxPain` is shared by this path and by `addMaxPainFeatures`.

**What Unusual Whales offers (probed 2026-12-21).**

- **0DTE max pain:** `/stock/SPXW/max-pain?date=D` lists daily expiries, the day's own included. It answered for 12-11 (7230), 10-15, 08-21, 06-15, 04-15 and 02-11 (6950). The op page says "for the last 120 days", but every probed date back to 02-11 returned data. That may mean older days come from a different store.
- **0DTE open interest per strike:** `/stock/SPXW/option-contracts?date=D&expiry=D&limit=500&page=N` returns each contract's `open_interest` and `prev_oi`, paged.
  - It answered for 12-11, 06-15 and 02-11, and 12-21 took 586 contracts over 2 pages.
  - `page` starts at 0: page 0 returned 500 contracts and page 1 returned 86.
  - The `date` parameter is honored but undocumented: the local mirror `docs/unusual-whales-openapi.yaml` (2026-09-07) lists neither `date` nor `order` for this path. Without it, `date=2026-12-18` and `date=2026-12-21` would match. In fact they differ on 441 of 578 shared contracts.
  - `prev_oi` at `date=D` equals `open_interest` at the previous trading day's date. For expiry 12-21 it matched on all 578 contracts that `date=2026-12-18` and `date=2026-12-21` share. Example: C7350 showed `open_interest` 1921 at `date=2026-12-18`, and `open_interest` 3867 with `prev_oi` 1921 at `date=2026-12-21`.
  - Its `order` parameter takes volume, oi, prem, vol_oi_ratio, expiry or atm_proximity. None of these is unique per contract.
- **UW's max pain for a date comes from that date's open interest, and can be computed locally.** For expiry 12-21, `date=2026-12-21` gave 7240, and the strike that minimizes what holders are owed, computed from that day's `open_interest`, is also 7240. `date=2026-12-18` gave 7160, and the same computation from `prev_oi` also gives 7160.
- **Who probed what.** The second spec-reviewer found the paging, `date`, `prev_oi` and max-pain facts at about 18:35 CT. I re-ran the `prev_oi` and max-pain checks across every contract at about 18:45 CT, with `scratchpad/prevoi-mp-check.mjs`, read-only.
- **Far strikes:** on 12-11 the biggest 0DTE open interest sat at the 6100 and 6200 puts, with spot near 7065. `strike_exposures` holds SPX 0DTE strikes within ±200 pts of spot (`ATM_RANGE_BY_TICKER` in `fetch-strike-exposure.ts`), so confining the OI pin to that range drops those strikes.
- **Open risk: lookahead.**
  - UW's docs don't say whether a past date's `open_interest`, or its max pain, is the figure known that morning or the end-of-day one. The end-of-day one would leak the future into a T-30min comparison.
  - My live capture of 12-21 can't settle it. I saved it at 17:53 CT (`docs/tmp/spxw-0dte-oi-2026-12-21-live.json`, `docs/tmp/spxw-max-pain-2026-12-21-live.json`). By then 378 of its 586 contracts showed a `last_tape_time` of 22:30 UTC, an after-close event, which may itself be an open-interest update.
  - UW's morning update shows as 11:30 UTC (05:30 CT).
  - The captures are a diagnostic only (P4), not a gate.
- **Other sources.**
  - `strike_iv_snapshots` (migration 83, `api/cron/fetch-strike-iv.ts`): Schwab chain open interest every minute, per strike, side and expiry, for `ticker = 'SPXW'` from 2026-04-24. It keeps the out-of-the-money side only, within a band around spot, with a minimum-OI filter. Schwab's chain failed on at least 10 weekdays from 11-10 to 12-08.
  - The R2 full tape: `open_interest` per traded contract from 2026-01-02 (`CORE_SCHEMA` in `nightly/src/tape_convert.py`).
  - No Neon table holds single-expiry OI per strike back to February.

## Decisions

- **P1. Take the wrong predictors out now.**
  - Section 4: drop the OI Pin Strike, OI Centroid and Max Pain rows. The per-day winner counts stay, over the gamma methods only.
  - Section 5: drop the MaxPain and Dist columns.
  - KEY FINDINGS: drop the max-pain block, and drop "Max pain" from the RECOMMENDATION candidates.
  - Delete `load_oi_per_strike`, `compute_oi_pin` and `load_max_pain`, their calls in `main`, their tests, and their patches in `pin_fixtures.run_main`.
  - Re-capture the goldens and check them with a one-time diff: capture the old commit and the new one with `capture_pin_goldens.py --out` to scratch paths and diff the two. This is not a standing test, since goldens re-captured from the new module pass trivially.
    - **Must be byte-identical:** the six gamma methods' rows (Avg, Med, ±10, ±20, ±30, n), sections 1–3 and 6–8, and the `pin_accuracy_by_method` findings.
    - **Moves by design:** the winner counts, because the days a removed row won go to a gamma method; section 4's "Best" and TAKEAWAY lines; and possibly KEY FINDINGS' "Best BWB anchor". In scenario `all_1dte_with_plots`, for example, Max Pain won 6 of 12 days and was the TAKEAWAY's best predictor.
- **P2. Fix the labels without changing behavior.**
  - The three `ml/README.md` places.
  - `FEATURE_GROUPS`: `max_pain_0dte` is the nearest monthly SPX expiry's max pain (UW lists SPX monthlies only), from the after-close feature build, with UW's as-of basis undocumented; `max_pain_dist` is that minus the SPX open.
  - The `addMaxPainFeatures` docstring and the `api/_lib/max-pain.ts` header comment. The header also says "Called on-demand at analysis time — not a cron job", but `build-features` calls `fetchMaxPain` too.
  - The skill's `fetch-gex-0dte` line. It is gitignored, so it is edited in the main checkout and is in no commit.

  Nothing that reaches the live analyze prompt's text changes.

- **P3. The 0DTE open interest comes from Unusual Whales into a local cache.** A new module, `ml/src/pin_0dte_cache.py`, writes one file per day under `ml/data/pin_0dte/` (gitignored; UW per-day data stays local).
  - **Contents:** each SPXW contract expiring D, from `date=D&expiry=D`: `option_symbol`, strike and side parsed from the symbol, `open_interest` and `prev_oi`. Both columns are kept, so the cache doesn't depend on P4's answer.
  - **No max-pain calls.** Max pain is computed from the cached contracts (P5), which reproduced UW's figure from either column on 12-21. UW's max-pain endpoint is used only in P4's cross-check.
  - **Paging:** `page` starts at 0, and paging ends on a page shorter than the limit. A page that adds no new `option_symbol`, or a tenth page, is an error and the day is not written. That covers both a wrong start page and an ignored `page` parameter. A test asserts the first request carries `page=0`.
    - _Build ruling, 2026-12-21:_ calls and puts are requested separately (`option_type=call|put`), each with `order=expiry&direction=asc`. These rules apply to each side, and an empty page after a full one is the normal end. UW's default order is `volume`, and many 0DTE contracts tie at zero volume. A page boundary inside a tie can repeat one contract and drop another, and deduplication would hide the drop. With one expiry and one side, `order=expiry` sorts by strike, which is unique. Phase 2c's 586-contract check on 2026-12-21 confirms it on real data.
  - **Completeness:** a day is written atomically, only once every page has succeeded. Pages are deduplicated by `option_symbol`. On real data, the cached 2026-12-21 must hold 586 contracts, as the live capture does.
  - **Failures:** an HTTP error, a 429 or a timeout is never cached. A 429 is retried with a backoff. Anything still failing is logged, and the next run retries the day. A day UW answers with zero contracts is recorded as empty, so it can be told apart from a failure.
  - **Rate:** one request at a time. Production crons share UW's 3-concurrent plan limit, and a local script can't see their semaphore. The fill refuses to call UW during 08:30–15:00 CT and prints that it skipped.
  - **Dates:** the days `load_strike_data` covers (SPX 0DTE `strike_exposures` rows joined to `outcomes`), before today in CT. Today is left out so a day is cached only after UW's after-close update, because a cached day is never fetched again. The list comes from one Neon read, so the fill runs inside 05:00–17:45 CT like `pin_analysis`.
  - **New days:** the `pin` target in `ml/Makefile` runs the fill for missing days before `pin_analysis`. That is about 2 calls per new day. `pin_analysis` prints how many covered days have no cache file, so a gap shows.
  - **The first backfill** (about 183 days, roughly 370 calls) runs in 05:00–08:30 CT. Neon is open then, and it stays clear of both the market-hours crons and the after-close burst from 15:30 to 17:30 CT (`fetch-oi-change` through `fetch-market-internals` in `vercel.json`).
  - No Neon writes, no migration and no cron.
- **P4. The lookahead check decides which cached column the predictors use. It compares against a reference recorded at the time.**
  - **The reference:** Schwab's open interest in `strike_iv_snapshots` (SPXW, expiry = D) at the day's first snapshot at or after 08:30 CT. Contracts expiring D exist in Schwab's chain on D only, so both tests below use D's own Schwab rows.
  - **The test:** for 12-21 and three older days from 04-24 on (default 06-15, 09-15, 11-17), compare contract by contract (strike and side), over the contracts both hold, with two columns of UW's `date=D&expiry=D`:
    - **Start-of-day:** `open_interest` matches exactly on at least 95% of the shared contracts, on every sampled day. The predictors use `open_interest`.
    - **End-of-day:** `prev_oi` instead matches on at least 95%. `prev_oi` is the previous trading day's record, so UW's record for D was taken at D's close. The predictors use `prev_oi`.
    - **Anything else** (both, neither, under 95%, or the days disagreeing): stop, and bring it to the owner.
  - **Schwab must hold still:** on each sampled day, also compare Schwab's figure at 08:30 CT with its figure at about 14:00 CT. If more than 5% of contracts change, Schwab isn't a start-of-day reference: stop.
  - **February to April:** these days predate the Schwab table. One February day is checked against the R2 tape's `open_interest` for that day's trades. If it disagrees with the column the Schwab check chose, stop.
  - **Max pain cross-check:** on the sampled days, compute max pain from the chosen column (P5) and compare it with UW's `/stock/SPXW/max-pain` for expiry D. For start-of-day, that is UW's `date=D`; for end-of-day, UW's `date` = the previous trading day. A mismatch is reported with the result, and the computed figure is still the one used, since it comes from the checked column.
  - **The live captures, a diagnostic:** re-query `date=2026-12-21&expiry=2026-12-21` during the P4 run and diff it against the 17:53 CT capture from 12-21. If they are unchanged, UW's record for a day is fixed by that evening. If they changed, UW rewrites a day's record overnight, which is reported with the result. Neither outcome is a gate.
  - **When:** a weekday, 05:30–08:30 CT. UW's morning update has run, Neon is open, and the market crons haven't started.
  - The check and its result go into this doc's "As run".
- **P5. The new predictors**, with their own keys so they can't be confused with the `max_pain_0dte` feature. Each is measured at the same snapshot as the gamma methods (the 19:30 UTC checkpoint labeled "T-30min", which is 2:30 PM ET on standard-time days: open question 7) and on the same days. All three use the cached column P4 chose.
  - `spxw_max_pain`: the strike that minimizes the total intrinsic value owed to holders, across that day's 0DTE call and put OI, over every cached strike. Max pain is a whole-chain figure, so it is not confined to a range.
  - `spxw_oi_pin`: the strike with the most call + put OI, among that day's 0DTE strikes inside the strike range of that day's gamma profile at the snapshot.
  - `spxw_oi_centroid`: the OI-weighted mean strike over the same range.
  - The gamma profile's range is used so every method sees the same strikes, and no new constant is introduced.
  - **A price baseline beside them.** The gamma profile's window is centered on the price at the snapshot (±200 pts, `ATM_RANGE_BY_TICKER.SPX`), so a centroid over it lands near that price whatever the OI says. Section 4 therefore also prints a "Snapshot price" row: the distance from settlement to the `price` the gamma methods already read. It is printed only: not stored, not in the winner counts, not a RECOMMENDATION candidate. The pin_settlement focus text in `plot-analysis-prompts.ts` already says nothing stored measures this.
  - **Labels:** the printed rows are "SPXW 0DTE max pain", "SPXW 0DTE OI pin", "SPXW 0DTE OI centroid" and "Snapshot price (baseline)". Phase 2d rewrites Phase 1a's label test to expect them.
- **P6. Store and print them.**
  - Add the three to `pin_accuracy_by_method` with the gamma methods' fields: `within_10`, `within_20`, `avg_distance`, `median_distance`, `n_days`.
  - Section 4 prints each on its own n and on the days every method shares. They join the per-day winner counts.
  - They stay out of the RECOMMENDATION candidates, whose fixed text describes the proximity-centroid recipe.
  - The pin write-up prompts (`api/_lib/plot-analysis-prompts.ts`) describe the stored rates as the snapshot-based gamma rates. Phase 2e adds one line: the three `spxw_*` keys are open-interest predictors, not gamma methods, and their `n_days` can be smaller.

## Phases

### Phase 1a: remove the wrong rows (P1)

- **Files:**
  - `ml/src/pin_analysis.py`;
  - `ml/tests/test_pin.py`, `ml/tests/pin_fixtures.py`;
  - `ml/tests/test_pin_golden.py` (its provenance commit in the docstring);
  - `ml/tests/fixtures/pin_analysis_golden.json`, regenerated.

  That is five edited files plus one generated one: an exception to the five-file rule, recorded here.

- **Goldens:** `ml/tests/capture_pin_goldens.py` reads `pin_analysis.py` only through `git show <commit>:…`. So commit the module change first, re-capture, then commit the fixture and the provenance update.
- **Tests:**
  - section 4 prints no row labeled "OI Pin Strike", "OI Centroid" or "Max Pain", and section 5 no MaxPain or Dist column (Phase 2d rewrites this test for its new rows);
  - the one-time golden diff in P1: the byte-identical parts are unchanged, and only the parts P1 names moved. The diff is attached to the review.
- **Review:** none by tier (`ml/` scripts only), but the golden diff is read before the push. Push.

### Phase 1b: the labels (P2)

- **Files:** `ml/README.md`, `api/_lib/plot-analysis-prompts.ts`, `api/__tests__/plot-analysis-prompts.test.ts`, `api/_lib/build-features-phase2.ts` (docstring), `api/_lib/max-pain.ts` (header comment).
- **Tests:** the two feature-group lines read as P2 says, and the old "Settlement gravitates" line is gone from `FEATURE_GROUPS`.
- **Review:** Full tier, because of `api/`. Gate, push, and Vercel "success".
- The skill line is edited in the main checkout.
- The `fetch-oi-per-strike` cron keeps writing `oi_per_strike`, now with no reader (owner rule: keep working collectors).

### Phase 2: the 0DTE cache and the new predictors (P3–P6)

Phase 2 runs as five phases, in order. Runs that need `.env`, `ml/.venv` or the live captures happen from the main checkout, since the worktree has none of them.

#### Phase 2a: the test guard

- **Files:** `ml/conftest.py`, `scripts/conftest.py` (its twin, which `scripts/test_guard_twins.py` compares text for text), `ml/tests/test_no_database_guard.py`, `scripts/test_no_database_guard.py`.
- **Change:** the guard also strips `UW_API_KEY` from the environment and from what `load_env` returns, and blocks outbound HTTP (`requests`, `urllib`, `http.client`).
- **Tests:** in each guard test file, a request to `api.unusualwhales.com` fails with the guard's message, and `UW_API_KEY` is absent inside a test.
- **Review:** light (Sonnet), since this is test infrastructure only.

#### Phase 2b: the cache module (P3)

- **Files:** `ml/src/pin_0dte_cache.py`, `ml/tests/test_pin_0dte_cache.py`, `ml/Makefile` (a `pin-cache` target, which `pin` runs first).
- **Tests**, on a mocked HTTP layer:
  - the first request carries `page=0`;
  - paging stops on a short page;
  - a page with no new contracts, and a tenth page, are errors and leave no file;
  - pages are deduplicated;
  - the write is atomic;
  - an error or a 429 is not cached, and the 429 is retried;
  - an empty day is recorded as empty;
  - a resume skips cached days;
  - today is never fetched;
  - the fill skips during 08:30–15:00 CT;
  - strikes and sides are parsed from the symbol.
- **No bulk run yet.** This phase runs nothing against UW.
- **Review:** light (Sonnet). That is above the `ml/` default of none, because a paging mistake truncates a day without any error.

#### Phase 2c: the lookahead check (P4)

- **Script:** `docs/tmp/pin-0dte-lookahead-check.py` (gitignored, a one-off). It fetches UW through `pin_0dte_cache` and reads `strike_iv_snapshots` once per sampled day.
- **Run:** a weekday, 05:30–08:30 CT, from the main checkout. It also fetches and caches 2026-12-21 and checks for 586 contracts.
- **Check:** the `verifier` agent recomputes one sampled day's match rates by hand from the raw rows before the result is used.
- **Committed:** this doc's "As run" note only. If the result is "stop", Phase 2d waits for the owner.
- **As run, 2026-12-22. Result: start-of-day. The predictors use `open_interest`.**
  - **The first run (05:33 CT) stopped on two cache defects, not on P4's numbers.**
    - 8 of the 586 contracts on 12-21 have a null `prev_oi`. They are strikes listed that day, all with OI 0, so they have no previous-day record.
    - The SPXW route also returns a third Friday's AM-settled `SPX`-root contracts.
    - Fixed in 866548640 and 56b151916. A null `prev_oi` is now stored as null. `SPX`-root rows are skipped and counted in `skipped_spx_root`. A day with only `SPX`-root rows fails. The second run started at 06:12 CT.
  - **Schwab at 08:30 CT** against UW, exact match on the shared contracts:
    - `open_interest` matched 118/118 on 12-21, 137/137 on 06-15, 147/147 on 09-15 and 169/169 on 11-17.
    - `prev_oi` matched on 0%, 0%, 7.5% and 0%. The 7.5% are contracts whose OI didn't change from the day before.
  - **Schwab held still:** between 08:30 and 14:00 CT, 0% of contracts changed on every day. On 09-15, 0 of 212 contracts changed across all 401 snapshots.
  - **February, against the R2 tape (2026-02-02):** `open_interest` matched 274/274, and `prev_oi` 10.2%.
  - **Max pain:** max pain computed from each column matched UW's `/stock/SPXW/max-pain` in all 8 comparisons. Those are `open_interest` with `date = D`, and `prev_oi` with `date` = the previous trading day.
  - **The 586 check:** the cached 12-21 holds 586 contracts (293 calls, 293 puts). It is identical to the 17:53 CT capture of 12-21, so UW's record for a day is fixed by that evening.
  - **12-18 (third Friday):** 1,072 SPXW contracts cached and 1,216 `SPX`-root contracts skipped.
  - **Verifier:** it recomputed 09-15 from its own query and join and confirmed every figure.
  - **The sample's limits:** Schwab stores only out-of-the-money strikes with OI of 50 or more, so the shared sets are 118–169 contracts per day.
  - 33 UW calls in all, every one answered 200. Reports in `docs/tmp/` (gitignored): `pin-0dte-lookahead-check-2026-12-22.md`, plus `.run1.md` for the first run.

#### Phase 2d: the backfill and the predictors (P5, P6)

- **Backfill:** run the fill once, 05:00–08:30 CT, from the main checkout. Spot-check two days by hand against a direct UW call.
- **Files:** `ml/src/pin_analysis.py`; `ml/tests/test_pin.py`; `ml/tests/pin_fixtures.py` (a patched cache loader and a small synthetic cache, without which the golden re-capture fails); `ml/tests/test_pin_golden.py` (provenance); `ml/tests/fixtures/pin_analysis_golden.json`, regenerated as in Phase 1a.
- **Change:** wire the three predictors and the baseline row into `analyze_all_predictors`, section 4 and the save loop, using P4's column. Print the count of covered days with no cache file.
- **Tests:** each predictor on synthetic frames, including the strike-range confinement and a max-pain case worked by hand. The baseline is printed and not stored. The label test is rewritten for the new rows.
- **Review:** light (Sonnet).

#### Phase 2e: the re-run and the write-up line

- **Run:** `make pin` (it runs `pin_analysis.py --plot`, after the fill) inside 05:00–17:45 CT. Commit `ml/findings.json` and the charts.
- **Files:** `api/_lib/plot-analysis-prompts.ts` and its test (the P6 line), `ml/README.md` (the cache and the new rows).
- **Review:** Full, because of `api/`. Gate, push, Vercel "success".
- Report the new rows to the owner next to the price baseline.

### Phase 3 (owner decision): the ML feature

- Only on the owner's go, given after Phase 2's numbers.
- `fetchMaxPain` gains a ticker argument. `addMaxPainFeatures` asks for SPXW and takes expiry = D. The analyze path keeps calling SPX until Phase 4.
- A backfill script rewrites `training_features.max_pain_0dte` and `max_pain_dist` for every stored day, from the same source and convention as P4. A day UW doesn't serve gets null, not the monthly value, so the column never mixes the two.
- If P4 finds end-of-day, the cron must ask for the previous trading day's `date` with expiry = D too. Otherwise the feature reads D's close.
- The cron's own backfill path stops at 30 trading days (`isWithinUWWindow`), so this needs the script. That guard's comment says `max_pain` returns 403 beyond 30 trading days, but SPX and SPXW `max-pain?date=2026-02-11` both returned 200 on 12-21. The guard may be stale; Phase 3 checks it and corrects the comment.
- The script's run is a production UPDATE: batched, with a dry run the owner sees before `--apply`.
- The P2 labels then go back to 0DTE wording.
- It changes what `clustering.py` and `phase2_early.py` see (`MAX_PAIN_FEATURES`).
- **Held (owner, 2026-12-22 ~18:10 CT, "Hold it"):** the 0DTE max pain showed no directional pull (the pull check, `docs/tmp/pin-max-pain-pull-check-2026-12-22.md`, local), so `training_features.max_pain_0dte` stays on the monthly value with its honest label. Nothing in this phase was built.

### Phase 4 (owner decision): the live analyze prompt

- Only on the owner's go.
- The analyze path asks `fetchMaxPain` for SPXW. `formatMaxPainForClaude` then finds the exact 0DTE match every trading day, so the heading becomes true.
- Its "next 3 expiries" become the next 3 daily expiries instead of the next 3 monthlies. That changes what Claude reads beyond the heading, and the owner decides whether to keep that list as it is, show monthlies, or drop it.
- The heading and guidance text stay as the owner wrote them. The "UW API returns monthly expirations only" comment is corrected.
- As approved: the list shows the next 3 dailies. `fetchMaxPain` takes a required ticker, so `addMaxPainFeatures` keeps SPX until Phase 3. The formatter's fallback label "nearest monthly (date)" becomes "nearest expiry (date)", because with SPXW the fallback is a daily. The `max-pain.ts` header is rewritten here instead of in Phase 1b.
- It is an owner read before it ships.
- **Built, then held (owner, 2026-12-22 ~15:30 CT):** the Strict review passed, and it waits at `bb723a68c` on branch `hold/pin-phase4-spxw`. It ships with the owner's rework of the analyze `<max_pain>` rules and the formatter's pull lines, in one push. That push needs a fresh gate, and a fresh owner read if Phase 4's files change.

## Data dependencies

- **Unusual Whales REST:**
  - `/stock/SPXW/option-contracts` for the cache, read-only: about 370 calls once (05:00–08:30 CT), then about 2 per new day, one at a time and never during 08:30–15:00 CT.
  - `/stock/SPXW/max-pain`: only P4's cross-check, a handful of calls.
  - No websocket channel carries daily open interest or max pain, so REST is allowed (owner rule, the "no channel" exception).
- **R2:** one February day of the full tape, read-only, for P4.
- **Local files:** `ml/data/pin_0dte/` (gitignored), plus the two live captures in `docs/tmp/`.
- **Neon:**
  - P3: the fill's one read of the covered days, each time it runs.
  - P4: a read of `strike_iv_snapshots` for the sampled days, at 08:30 and about 14:00 CT.
  - `pin_analysis`'s existing reads and its upsert of `ml_findings`.
  - Phase 3 only: an UPDATE of `training_features`.
  - No migration in any phase. No Neon SQL 18:00–05:00 CT.
- **Secrets:** `UW_API_KEY` from the repo-root `.env` through `load_env()`. It is never printed.

## Open questions (default picks)

1. **Strike range for the OI pin (P5).** _Default:_ the gamma profile's range at the snapshot, which is ±200 pts, with the printed snapshot-price baseline beside it. The other way is a fixed ±N points around the snapshot price, which needs a new constant. Storing the baseline in `pin_accuracy_by_method` would widen the stored scope, so it is printed only unless the owner says otherwise.
2. **Store the new methods (P6).** _Default:_ yes, in `pin_accuracy_by_method`. The pin write-ups would then see them at their next re-run.
3. **Phase 3, the ML feature.** _Default:_ hold for the owner after Phase 2.
4. **Phase 4, the live analyze prompt.** _Default:_ hold for the owner, including what to do with the "next 3 expiries" list. I'd recommend the switch: on most days the 0DTE heading sits over a monthly's number.
5. **The unread `oi_per_strike` cron.** _Default:_ keep it, per the owner's keep-collectors rule.
6. **The P4 match threshold.** _Default:_ 95% of the shared contracts, exact match, with Schwab's own figure changing on no more than 5% from 08:30 to about 14:00 CT. Schwab and UW both take open interest from the OCC, so the right convention should match almost everywhere. Anything else means stop.
7. **The checkpoints on standard-time days (outside this spec).** `CHECKPOINTS` and `SNAP_CASCADE` are fixed UTC times, labeled in ET as if daylight time held all year. `reduce_strike_chunks` converts snapshot times to UTC, and `_nearest_timestamp` matches the UTC hour. So on standard-time days every checkpoint is an hour earlier on the ET clock than its label: "T-30min (3:30 PM ET)" is 2:30 PM ET, and "Final snapshot" is 3:00 PM ET.
   - That is 52 trading days of the data range: 02-11 to 03-06, and 11-02 to 12-21.
   - The verifier confirmed this from the code on 12-21. The 06-11 codebase audit first listed it, and it was never fixed.
   - Fixing it changes every pin method's figures, so it is a separate change. _Default:_ leave it out of this spec, and have the owner decide whether to fix it next.
   - **Resolved (2026-12-22):** the owner approved `2026-12-22-pin-checkpoints-central-clock.md`. Each checkpoint now reads day D at HH:MM America/Chicago, and the labels are in CT. Its Phase 1 was pushed through `2fac30095`, Phase 2 through `5c07a7e27`. The fallback list was then cut to 2:30 PM, else 2:00 PM CT, by `2026-12-22-pin-fallback-before-close.md`.
