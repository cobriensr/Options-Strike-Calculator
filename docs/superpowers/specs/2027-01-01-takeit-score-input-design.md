# Take-It lottery `score` input: back to the formula the model was trained on

**Status:** the owner asked for the fix on 2027-01-01 ("Build it, show me first"). Trade math: the
owner reads the diff before it ships. Wanted live before the open on Monday 2027-01-04.

**Goal:** give the live Take-It lottery model the same `score` value it was trained on, for every
fire, so a fire is never scored on an empty input the model has no experience of.

## What is wrong

- Take-It's lottery model (`v2026-05-16`) has an input called `score`. In training it was the V1
  lottery score: `computeLotteryScore` in `api/_lib/lottery-score-weights.ts`, a whole number from 0
  to 25, never empty. The formula gives the stored training value on 626,155 of 626,155 rows
  (`ml/data/takeit/lottery_training.parquet`, 2026-01-02..05-15).
- Since `ae0ab12ce` (2026-05-22) the live value is the V2 score instead: `scoreFireRecord` in
  `api/_lib/lottery-fire-pipeline.ts` sets `takeitScore` from `scoreLotteryV2` with the `takeit`
  pointer's weights. That score is on another scale (-15 to 23 in the December sample), and it is
  `null` for a fire against the ticker's own flow.
- `featuresForLottery` passes the null on, and `walkTree` (`api/_lib/takeit-score.ts`) sends a
  missing value to the side `default_left` names. All 290 splits on `score` have `default_left = 0`,
  which is the `score >= threshold` side. So an empty score is scored exactly like a score above
  every threshold (they run from 2 to 21).
- It happens on about half of all scored fires: 46,710 of 89,801 in September (17 sessions from
  09-08, the month's first with stored fires), 51,857 of 94,867 in October, 91,278 of 177,097 in
  November, 66,989 of 130,037 in December.

The null itself is right for the feed. It means "no tier for a fire against the flow" there, and this
change leaves it alone.

## The rule, run on stored fires

The rule: `score` input = `computeLotteryScore({ ticker, mode, entryPrice, tod, optionType })`.

Measured 2027-01-01 on 8,000 random fires a month that have a stored `takeit_prob`,
`takeit_features` and `peak_ceiling_pct` (32,000 in all), re-scored offline with the live model. The
re-score gives the stored probability on every row to within 0.001. September runs from 09-08. "Won" is `peak_ceiling_pct >= 20`,
the training label.

| Month | Empty now | Empty fires: predicted now / new / won | Other fires: predicted now / new / won | AUC now / new | Brier now / new |
| ----- | --------- | -------------------------------------- | -------------------------------------- | ------------- | --------------- |
| Sep   | 52.1%     | 0.586 / 0.520 / 0.511                  | 0.519 / 0.555 / 0.569                  | 0.699 / 0.728 | 0.2121 / 0.2013 |
| Oct   | 54.8%     | 0.604 / 0.541 / 0.556                  | 0.531 / 0.565 / 0.593                  | 0.696 / 0.719 | 0.2073 / 0.2016 |
| Nov   | 51.3%     | 0.657 / 0.596 / 0.608                  | 0.578 / 0.603 / 0.613                  | 0.678 / 0.695 | 0.2107 / 0.2066 |
| Dec   | 51.6%     | 0.623 / 0.559 / 0.561                  | 0.545 / 0.567 / 0.593                  | 0.676 / 0.694 | 0.2183 / 0.2131 |

- The AUC gain is above zero in every month, resampling whole days (lowest 95% bound +0.0037, in
  December). The Brier gain is too (weakest bound -0.0001, in November).
- **What the rule takes:** every row. `computeLotteryScore` has no null path.
- **What it misses:** nothing was dropped. A ticker outside its table of 15 scores 0 for the ticker
  part, as in training.

What changes at the panel's 0.70 floor (`DEFAULT_TAKEIT_FLOOR`), per fire, before the panel's other
filters:

| Month | At or above now | New   | Win rate now / new | Left, and their win rate | Joined, and their win rate |
| ----- | --------------- | ----- | ------------------ | ------------------------ | -------------------------- |
| Sep   | 2,425           | 2,133 | 69.4% / 71.9%      | 623, 62.9%               | 331, 73.4%                 |
| Oct   | 2,648           | 2,416 | 71.0% / 73.9%      | 602, 63.8%               | 370, 78.1%                 |
| Nov   | 3,826           | 3,598 | 73.3% / 74.9%      | 574, 62.0%               | 346, 70.8%                 |
| Dec   | 3,291           | 2,902 | 71.3% / 72.3%      | 623, 66.5%               | 234, 71.4%                 |

The December win-rate gain at the floor is not certain (95% interval -0.1 to +2.5 points); the other
three are. Between 34% and 41% of fires move by 5 points or more.

**What the panel shows.** The feed filters on the chain's highest Take-It value of the day
(`chain_max_takeit` in `api/lottery-finder.ts`), over fires at or above `MIN_ALERT_ENTRY_PRICE`
(0.10), and it hides tickers in inversion quintiles 1 and 2 (`keptSuppressionSql`). So this was
measured per chain too, with both filters: 22 sessions (every fifth from 09-10 to 12-18, plus the last
seven of December), 14,631 chains.

|                                            | Now   | New                     |
| ------------------------------------------ | ----- | ----------------------- |
| Chains at 0.70 or above, a day             | 331   | 302 (42 leave, 13 join) |
| Won, from the fire that first reaches 0.70 | 70.8% | 72.0%                   |
| Won, from any fire of the chain            | 86.9% | 86.8%                   |

- The gain from the first fire at 0.70 is 1.2 points (95% interval by day +0.4 to +2.0). September
  shows almost none (65.9% to 66.1%, 3 sessions).
- Ranking whole chains by their highest value gets slightly worse: AUC 0.837 now, 0.833 new (95%
  interval of the change -0.008 to 0.000).
- So the owner should expect about 9% fewer chains at 0.70, slightly better at the moment they
  appear, and not a large change in results.
- Not exact: only today's quintiles are stored, so they stand in for each past day's, and a ticker that
  `lottery_kept_tickers` kept on screen counts as hidden. Without the two filters the result is the
  same: 409 to 370 chains a day, 70.6% to 72.1%.

"Won" is a peak gain of 20%, not a profitable trade. This change does not claim one.

## Alternatives

|            | What                                | Why not                                                                                                                                             |
| ---------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| A (chosen) | Feed the V1 formula                 |                                                                                                                                                     |
| B          | Keep V2, send 0 when it is empty    | Smaller AUC gain in every month (+0.003 to +0.012), and a worse Brier score than today in October, November and December. The scale is still wrong. |
| C          | Retrain on V2 with its empty values | Needs the side-by-side the owner asked for first (Q23 in `review-remediation-2026-10-26.md`), so not before Monday. It stays open.                  |

## Owner decisions

- **2027-01-01, "Build it, show me first".** It replaces owner answer 2 of
  `2026-10-28-nightly-pipeline-automation-design.md` (Take-It's input stays on the 06-17 weights
  version until a retrain).
- **Open, asked with the diff: what happens to stored fires.** Two owner rules point opposite ways.
  - "New fires only" (2026-12-25, `2026-12-26-takeit-float32-scoring-design.md`, "Non-goals") left
    stored values alone, but for a change under 0.001. This one moves a third of fires by 5 points.
  - The standing rule is that a data-bug fix also repairs history (2026-10-28).
  - **Default: new fires only, with the cut-over date recorded here.**
    The stored value is what the owner saw when the alert fired. Repairing it would make the past look
    better than it was shown. The cost: `takeit_model_version` stays `v2026-05-16`, so the drift
    report's 30-day figures mix both inputs until early February.
  - Phases 1 and 2 are the same under either answer. A re-score would be its own phase.

## Phase 1: the live fix

Files:

- `api/_lib/lottery-fire-pipeline.ts`: `scoreFireTakeit` computes `score` in its row as
  `computeLotteryScore({ ticker: rec.underlyingSymbol, mode: rec.mode, entryPrice: rec.entryPrice, tod: rec.tod, optionType: rec.optionType })`,
  from the same `rec` that gives it `entry_price`. `PreparedFire.takeitScore` and its computation in
  `scoreFireRecord` are removed. The feed's `score` is untouched.
  - Why there and not in Pass 1: the formula reads the entry price, and the lottery stream service
    replaces a fire's entry after Pass 1 and then reruns `scoreFireTakeit` (Task 12 of
    `docs/superpowers/plans/2027-01-01-lottery-stream-service.md`). A score kept from Pass 1 would go
    stale whenever the new entry crosses 0.50 or 1.00.
  - The comments on `score`, on `LotteryScoringContext.weights` and on `scoreFireRecord` say which
    formula feeds Take-It and why. Today they say Take-It was trained on the `takeit` pointer's
    weights, which is the false belief behind this bug.
- `api/_lib/takeit-backfill-mapper.ts`: `takeitInputScore` computes the same formula from the stored
  columns. `dbRowToLotteryAlertRow` loses its `takeitWeights` parameter. The header's "The score"
  section is rewritten. The check that `tod` is a known value stays; `mode` gets the same check,
  because an unknown mode would silently score 0.
- `scripts/backfill-takeit-scores.mjs`: drops `loadTakeitWeightsOrAbort` and the argument it passed
  on, and gets its database client from `getDb`. It is run by hand only, for fires with no Take-It value,
  and now scores them with the same formula as the live cron.
- Comments with the same false belief: the weights block in `api/cron/detect-lottery-fires.ts`, the
  header of `api/_lib/lottery-weights-loader.ts`, and the "Refit" section of `nightly/README.md` (not
  a watch path). They say the `takeit` pointer is no longer read by a scorer.
- `api/_lib/lottery-score-weights.ts`: header only. The formula and its tables are frozen, because
  the live Take-It model was trained on them; they change only together with a new model.
- Tests: `api/__tests__/lottery-fire-pipeline.test.ts`, `detect-lottery-fires.test.ts`,
  `takeit-backfill-mapper.test.ts`, `lottery-score-weights.test.ts` (its comment about `make refit`
  regenerating the table is wrong and goes).
- New `api/__tests__/fixtures/takeit-lottery-score.json`: made-up inputs and their scores. Only
  `takeit-backfill-mapper.test.ts` reads it, with `readFileSync`, in place of
  `lottery-score-parity.json`. So that test still reads a fixture from disk, and the gate's list of
  such tests (`scripts/_lib/gate-plan.mjs` and its test) stays true with no change.

The `takeit` slot of `loadLotteryWeights`, the `takeit` field of `LotteryScoringContext.weights` and
the `takeit` row of `lottery_score_pointers` feed no score after this phase. They stay until Phase 3:
another session is changing the same pipeline and cron files for the lottery stream service. Until then
a broken `takeit` row still sends the feed to the seed weights too, as it does today.

Tests, by behavior:

1. A call fire with more put flow than call flow: the feed `score` is null, and Take-It gets the V1
   number.
2. A fire with no flow value (the series failed): the same.
3. An aligned fire: the feed `score` is the V2 number, Take-It gets the V1 number, and the two differ.
4. Moving the `active` or the `takeit` weights changes nothing Take-It gets, and `scoreLotteryV2`
   runs once per fire.
5. The fixture covers every combination of mode, tod, option type and a price either side of 0.50 and
   1.00 (and exactly on them), each of the 15 tickers in the table, and a ticker outside it. Its scores
   are written out, not computed from the code under test. It also holds the ticker table itself, which
   must equal `LOTTERY_TICKER_WEIGHTS`, so an entry added, dropped or changed fails. The mapper and
   `computeLotteryScore` both give the scores, and a failure says the live model depends on the formula.
6. `scoreFireTakeit` with the same `prepared` but the record's entry moved from 0.48 to 0.52: the
   `score` input falls by 2.
7. The mapper throws on an unknown `tod` and on an unknown `mode`.

**Live check, Monday 2027-01-04 after 08:45 CT**, pass or fail (a file in `docs/tmp/follow-ups/`). All of:

- there are new lottery fires, and at most 5% of them have a null `takeit_prob` or `takeit_features`
  (the limit `audit-takeit-health` uses), so a scoring outage can't pass;
- every fire with `takeit_features` has a whole number from 0 to 25 in `takeit_features->>'score'`, equal
  to the formula on its own row, and none is null.

A miss means revert. There is no second check of predicted against won: once the live input equals the
formula, the live score is the one measured above, and one session is too few to say more.

**Roll back:** `git revert` this change's code commits newest first: the review follow-ups, then Phase 2's,
then Phase 1's. The follow-ups edit lines the first two added, and Python's test reads Phase 1's fixture.
Fires scored between the deploy and the revert keep their values. The panel uses them for that day only,
and the drift report for 30 days.

## Phase 2: the training set, right after Phase 1

Nothing blocks this, and it goes in the same owner read. Without it, the next retrain brings the bug
back: `build_lottery_from_raw` reads the `score` column, which has held V2 and its nulls since May.

- `ml/src/takeit/build_training_set.py`: `build_lottery_from_raw` replaces `score` with the same
  formula, from `underlying_symbol`, `mode`, `entry_price`, `tod` and `option_type`. An unknown `mode`
  or `tod` raises.
- `ml/tests/test_takeit_build_training_set.py`: reads `api/__tests__/fixtures/takeit-lottery-score.json`
  and checks every case and the ticker table, so the two languages hold each other. A raw frame with a
  null `score` gives a training row with the formula's number.
- The rule can't raise on today's rows: all 1.34 million stored fires have one of the two modes, one of
  the four times of day, an entry price, and C or P (2027-01-01).
- `.github/workflows/ci.yml`: the fixture joins the ML job's path list, beside
  `lottery-score-parity.json`.
- Silent Boom's frame is untouched: its stored `score` is the one its model takes.

## Phase 3: remove the unused slot

Blocked by the lottery stream service, which is changing the same pipeline and cron files: after its
Task 2 is on `main`.

- Remove the `takeit` slot from `loadLotteryWeights`, `LotteryScoringContext` and the cron. The
  pointer row stays in the table: dropping it needs a migration and gains nothing.

## Side effects checked

- **Silent Boom:** no change. Its model takes `computeSilentBoomScore`, which always returns a number,
  and `TAKEIT_GATE_EXEMPT_MIN_PROB` is read only there.
- **Feed tiers, qas and the cluster bonus:** they read the feed's `score`, which doesn't change.
- **SHAP flags:** the sidecar explains the stored `takeit_features`, so they follow the new input. The
  flag pill (`TakeItScore.tsx`) can read "Heuristic score … value N". N is the row's feed score today
  and will be the formula's number, which can differ from the score in the tier tooltip beside it.
- **`audit-takeit-health` and `audit-takeit-calibration`:** their alerts read the null rate, the
  number of model versions, the row count and the Brier score (0.27). None moves toward its limit.
- **Lottery stream service** (`2027-01-01-lottery-stream-service.md`): it calls `scoreFireTakeit`, so it
  gets the fix when it rebases, a replaced entry included. Its Task 2 no longer has a Take-It score to
  compute in `scorePreparedFire`; that session is told when Phase 1 lands.

## Data dependencies

None. No migration, environment variable, endpoint or new read.

## Open questions

- For the owner, with the diff: stored fires (see "Owner decisions"). Default: new fires only.
- Whether to retrain on V2 with its empty values (C) stays with the side-by-side.
