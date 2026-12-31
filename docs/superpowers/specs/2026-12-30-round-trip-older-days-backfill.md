# Backfill the round-trip values on the older NULL days

**Status:** Approved by the owner, 2026-12-31 ~00:25 CT, with its defaults, and Open question 4 = gate the day check. Drafted 2026-12-30 23:45 CT. The owner asked for it at 23:19 CT ("let's do this"). It extends `2026-12-30-round-trip-aged-out-backfill.md` (the parent), whose Open question 1 it answers. Nothing is written to production until the owner says yes to the results and the diff. It had two adversarial reviews (Opus), both "revise", with every finding settled in the doc. The second review's fixes add checks and refusals and don't change the method, so there is no third review.

**Goal:** fill `round_trip_net_pct` and `round_trip_score_deduct` for the lottery and Silent Boom alerts the cron never valued on six October days: 10-02, 10-09, 10-16, 10-20, 10-21 and 10-22. The values come from the R2 Full Tape, and the tape is judged against the cron in the same CT hours of nearby days, because on these days the cron valued almost nothing in those hours.

## What happened

From the comments on `POST_CLOSE_EVAL_MIN` and `CHUNK_SIZE` in `api/cron/evaluate-round-trip.ts`, and the parent's 12-30 01:30 CT count:

| Days | Why the cron lost them | Lottery NULL | Silent Boom NULL |
| --- | --- | --- | --- |
| Fri 10-02, Fri 10-09 | Fires after ~15:05 ET. The cron's comment blames the pre-10-02 gate, but the gate fix `dbc29ebcc` was committed at 01:09 CT on 10-02, before both sessions. Its push time isn't in the reflog, so the real cause is `unverified`. Phase 0's per-hour list shows which hours are NULL | 1,124 | 74 |
| Fri 10-16, Tue 10-20, Wed 10-21, Thu 10-22 | Every tick outgrew the 60 s `maxDuration` from 10-16 until 10-23 19:00 UTC, so its UPDATEs never ran | 16,239 | 167 |

**Scope: these six days only** (Open question 3). Other NULL days exist:

- The comment on `POST_CLOSE_EVAL_MIN` counts "1,946 lottery + 137 silent-boom rows in 30 days" of lost Friday fires before 10-02.
- Many older NULLs are not losses at all. Before `1b7ed08cf` (05-17), the cron valued only `dte <= 7`. The history fill, `scripts/backfill_round_trip_score.py`, wrote only `dte <= 7` rows that had post-fire prints.
- On days before about 05-17, the valued rows were themselves written from features built from the tape. A check there would compare the tape with itself.

Phase 0 counts the other NULL days by cause. They go to the owner as a separate question, and this repair does not write them.

## What carries over from the parent unchanged

- **The definition.** The parent's "The cron's definition, reproduced exactly", its tape rules (keep canceled prints, `price > 0 AND size > 0`, side from `_derive_side`, millisecond truncation), and its write shape (`IS NULL` guard, 500-row batches, one transaction per date). The definition has not changed since before 10-01. `WINDOW_MIN`, `SCORE_DEDUCT_DTE_MAX`, `BRACKETS` and the `NOT canceled` filter read the same at `b6223c20a` (the file's last version before 10-01) and at HEAD.
- **The source.** R2 holds a Full Tape for every trading day from 2026-01-02 (listed 12-30 23:40 CT). All six days above are present, at 1.0–1.4 GB each.
- **Coverage, backups and undo.** The parent's coverage test for lottery fires, `before.csv` / `after.csv` with exclusive create in the main checkout's `docs/tmp/round-trip-backfill-2026-12-30/`, and undo by hand.
  - *Owner decision, 2026-12-31 ~01:05 CT, from the Strict code review:* on the `fulltape` route, when the tape runs to its normal end (its last print is at or after 15:59 CT on that tape's own date, so the rule holds for each reference day's tape as well as for `--date`'s), a window that runs past the last print counts as covered, and is summed over the prints that exist, as the cron did.
  - Why: the tape's last prints are at about 15:59 CT (16:00–16:59 ET holds the post-close prints; `nightly/README.md`, and the 10-28 nightly design's count). So under the parent's rule, every fire after about 15:00 CT reads "window runs past the source", and its date is refused.
  - A tape that ends earlier still skips. The `export` route is unchanged.
- **V5 on a date with no Silent Boom target** (recorded from the code review): printed, not gated. Such a date writes no Silent Boom row, so V5 has nothing to protect there.
- **The bar's shape.** The two-part bar the owner chose for V2. At least 95% of deducts must be equal. At least 90% of the cron's non-zero deducts must be reproduced, at the same value.

## What is new

### 1. No same-day check for most targets

The parent judged 11-05's open hour on 11-05's own valued fires in that hour (1,444). Here, the cron valued few or none of the fires in most target hours. So each target hour is judged on its own day when that day has enough fires in it, and otherwise on the same hour of reference days.

- **Judged unit.** A CT hour, except that fires at or after 15:00 CT join the 14:00 CT hour. The detectors stop at close + 5, so on these CDT days the last fire is at about 15:05 CT (the comment on `POST_CLOSE_EVAL_MIN`), and the 15:00 hour holds only about six minutes of fires.
- **Target hours.** Every judged unit that holds a lottery or a Silent Boom target.
- **Judged fires.** For target day `D` and target hour `H`:
  - the *covered* valued lottery fires of `D` in `H`, if there are at least `JUDGE_MIN`;
  - otherwise, those of `D` in `H` pooled with those of `D`'s two reference days in `H`, if together there are at least `JUDGE_MIN`.
  - Covered means the parent's coverage test passed on the tape.
- **The bar.**
  - Part (a), per target hour: at least 95% of the judged fires' deducts are equal.
  - Part (b), per date, over all its judged fires: at least 90% of the cron's non-zero deducts are reproduced at the same value. Fewer than `DOCKED_MIN` such deducts refuses the date, as `_at_least` refuses a zero count.
  - Part (b) is per date because a single hour can hold too few docked fires to count.
- **Day check (Open question 4).** D's own covered valued lottery fires in every hour, as `print_comparison` already prints, judged by part (a) as one group. **Default: gated** when there are at least `JUDGE_MIN`, otherwise reported. This is the only check that reads D's own tape against the cron. The per-hour checks above mostly measure how complete the reference days' live stream was.
- **Refusal.** `--apply` refuses the whole date, both tables, and writes nothing when:
  - a target hour has too few judged fires;
  - a target hour misses part (a), or the date misses part (b), or the day check misses;
  - the Silent Boom check (below) misses or can't be judged;
  - any target of either table is skipped, as the parent refuses;
  - a reference day has a NULL in an hour it judges, or fewer than `REF_MIN` covered valued fires there. The script checks both, not a person.

  A partial date is not written.
- **Reference days.**
  - For each target day: the nearest trading day before it and the nearest after it that pass the reference test above, between 09-01 and 10-26.
  - Why it ends at 10-26: uw-stream's shared handler base changed that night. 5cbac0f74 and ee1c70f9b, at 21:42 and 21:44 CT on 10-26, changed how a slow Neon flush drops and counts rows (`uw-stream/src/handlers/base.py`). Before them, a backlog could evict rows "with no error at all".
  - The timeout days are the days Neon was overloaded, so references must come from the same era.
  - Phase 0 picks them from its counts and records them here.
  - Expected: 10-01 and 10-05 for 10-02; 10-08 and 10-12 for 10-09; 10-15 and 10-19 or 10-23 around the timeout days. Phase 0 settles these, including why 10-19 has no NULLs. The cron's comment leaves 10-19 out of its timeout list.
- **Same run.** As in the parent, `--apply` re-runs its own check in the same run, so it reads the reference days' tapes too. That is up to three tape reads per date, one date at a time.
- **What the evidence is worth.** It is weaker than a same-day check. Tape-versus-live agreement depends on how much the live stream missed that day, and every one of these days is before the 11-13 mirror sockets.
  - The parent's V3 measured the size of this. On 10-28 the tape route matched the export route on 98.21% of the targets' deducts (Phase 2 V3 output, recorded in the plan ledger).
  - The parent's As built gives 99.49% overall and 96.81% in the 08:00 hour.
  - 10-28 comes after the 10-26 change, so these rates may overstate how complete the October live stream was before it.

### 2. Silent Boom alerts

`silent_boom_alerts` has the same two columns and its own `combined_score` (`GREATEST(0, COALESCE(score, 0) + round_trip_score_deduct)`, migration in `api/_lib/db-migrations.ts`). Its fire time is `bucket_ct`, the start of the 5-minute spike bucket `[bucket_ct, bucket_ct + 5 min)` (the comment on the bucket in `api/cron/detect-silent-boom.ts`). The cron's window for it is `(bucket_ct, bucket_ct + 60 min]` (`fireTimeMs` and `aggregateChunk` in `evaluate-round-trip.ts`).

- **Coverage.** `bucket_ct` is not a print time, so the lottery trigger-print test does not apply. A Silent Boom alert counts as covered when two things hold:
  - its window lies inside the tape's range;
  - the tape's size on its chain in `[bucket_ct, bucket_ct + 5 min)` is at least the alert's stored `spike_volume`. That column is the live bucket's `SUM(size)` (`spikeVolume: cur.size` in `api/_lib/silent-boom.ts`).

  The tape holds every print the live stream had, so a smaller size means a misaligned bucket or the wrong chain.
  - The live bucket query filters `canceled = FALSE AND price > 0`, but live `canceled` is always FALSE. So on the tape, keep canceled prints (the parent's rule 2) and keep `price > 0 AND size > 0`.
  - The bucket is `[bucket_ct, bucket_ct + 5 min)`, closed at the start. The round-trip window is `(bucket_ct, bucket_ct + 60 min]`, open at the start. `ChainPrints.sizes` is `(after, through]`, the window's shape, so the bucket sum needs its own `[start, end)` read.
  - Any alert that fails is skipped with the reason `spike bucket short in source`.
- **Its own check, inside `--apply`.** The window is the same arithmetic as lottery's, but the anchor is a bucket start, not a print time, so the lottery bar can't see a Silent Boom bug.
  - V5: the tape route against the cron, over the covered valued Silent Boom alerts of D and its two reference days, pooled, in any hour.
  - Gated by part (a): at least 95% equal deducts, with at least `SB_JUDGE_MIN` alerts. Fewer, or a miss, refuses the date.
- **Write.** The cron's `writeChunk` Silent Boom branch: `UPDATE silent_boom_alerts … WHERE s.id = u.id AND s.round_trip_net_pct IS NULL`.
  - Its backups are separate files, `<date>-silent-boom-before.csv` and `-after.csv`.
  - One transaction covers both tables.
  - All four backup files are checked for existence before any read, and all four are on disk before the COMMIT. So a failure in the second UPDATE rolls back the first.

## Phases

0. **Counts (read-only SQL).**
   - For the six days and every candidate reference day (09-01 to 10-26, the reference window): NULL and valued rows by judged unit, in both tables.
   - Separately, every other date that has NULLs, split by cause: before 05-17 (the DTE filter era and the history fill's leftovers), cron-era Friday and holiday-eve losses, and other.
   - Record both tables in this spec.
1. **Script and tests** (implementer). Extend `scripts/backfill_round_trip_aged_out.py` and its test:
   - `--reference-dates` (comma-separated) and the per-hour judging above;
   - the Silent Boom read, coverage test and write;
   - on the `fulltape` route, judged hours replace the fixed 08:00 CT guard (`V2_HOUR_CT`), so 11-05's behavior is unchanged: its targets all sit in its own judged 08:00 hour;
   - an exit code and a test for each new refusal:
     - a target hour with too few judged fires;
     - a miss on part (a) or part (b);
     - a reference day with a NULL in a judged hour;
     - a reference tape that is missing, outside its session window, or fails its R2 read;
     - a skipped Silent Boom target, including one short of its `spike_volume`;
     - a V5 miss, and too few Silent Boom alerts to judge;
     - a day-check miss;
     - a reference day with too few fires in an hour it judges;
   - edge tests for Silent Boom:
     - a print at exactly `bucket_ct` is in the bucket but not the window;
     - a print at exactly `bucket_ct + 5 min` is in the window but not the bucket;
     - a print at exactly `bucket_ct + 60 min` is in the window;
   - tests for the Silent Boom write: the `IS NULL` guard, batches, `RETURNING`, the exclusive-create backups, and a second UPDATE failing after the first, which must leave nothing written.

   It is a Strict review, an owner read, and touches no nightly watch path.
2. **Checks (read-only).** For each date:
   - the per-hour judged results;
   - V5;
   - a dry run (targets, covered, skipped by reason, no-flow, the deduct distribution);
   - a hand check, from independent code, of one timeout-day lottery fire with a non-zero deduct and one Silent Boom alert.
3. **Owner read, then apply.** Show the results and the diff. After a yes, `--apply` one date at a time, check in Neon (0 NULL left on written dates; deduct counts = the cron's own + the backfill's), and push `scripts/` and `docs/` only.

Every phase that reads the database (0, 2 and 3; `read_fires` runs on every validate, dry run and apply) runs between 05:00 and 18:00 CT.

## Thresholds

- `JUDGE_MIN = 100` covered valued lottery fires per judged unit.
- Part (a): at least 95% equal deducts per target hour (the parent's `V2_MIN_DEDUCT_PCT`).
- Part (b): at least 90% of the cron's non-zero deducts reproduced, per date (the parent's `V2_MIN_DOCKED_PCT`), with `DOCKED_MIN = 50`.
- `REF_MIN = 30` covered valued lottery fires for each reference day in each hour it judges.
- `SB_JUDGE_MIN = 30` covered valued Silent Boom alerts for V5.
- `TAPE_THREADS = 2`, one date at a time.

## Not doing

- Changing the cron. Stopping a repeat belongs to the Friday 01-02 Task 10/11 pick.
- The 10-28 and 11-05 dates, which are done.
- Any other NULL day (Open question 3).

## Open questions (default picks)

1. **Reference-day evidence.** A target hour with too few same-day fires is judged on nearby days. **Default: yes, as above.** The alternative is to write only the hours a same-day check can judge, which would likely leave the Fridays and most of the timeout days NULL.
   - A refusal is a realistic outcome. A timeout day has up to seven target hours, each gated by part (a), and these days are all before the 11-13 mirror sockets.
   - **Default if a date is refused:** write nothing for it. Show the owner its per-hour results, and let the owner decide whether to write only the hours that passed.
2. **Silent Boom.** **Default: include it** (241 alerts on the six days). A date's Silent Boom alerts are written only if the date passes both the lottery bar and its own V5 check.
3. **Other NULL days.** **Default: not in this repair.** Phase 0 brings their counts to the owner, split by cause, as a separate question. Before about 05-17 the valued rows came from the tape, so a check there proves nothing.
4. **The day check.** Is D's own whole-day agreement a gate, or only reported? **Default: a gate**, when D has at least `JUDGE_MIN` covered valued fires. It is the one check of D's own tape against the cron. The cost: one more way for a date to be refused, for example a morning feed gap on D that leaves the targets unaffected.
