# Backfill the round-trip values on the older NULL days

**Status:** Approved by the owner, 2026-12-31 ~00:25 CT, with its defaults, and Open question 4 = gate the day check. Drafted 2026-12-30 23:45 CT. The owner asked for it at 23:19 CT ("let's do this"). It extends `2026-12-30-round-trip-aged-out-backfill.md` (the parent), whose Open question 1 it answers. Nothing is written to production until the owner says yes to the results and the diff. It had two adversarial reviews (Opus), both "revise", with every finding settled in the doc. The second review's fixes add checks and refusals and don't change the method, so there is no third review. Phase 1 is built and review-clean (12-31 02:00 CT). Phase 0 ran 12-31 05:07–05:12 CT; its counts and the reference picks are under "Phase 0 results" below.

**As built (2026-12-31).** The owner said yes to the Phase 2 results and the diff at 15:11 CT. `--apply` ran one date at a time, 15:12–15:16 CT, with the Phase 0 picks. Each re-ran its checks and passed. Neon afterward showed 0 NULL on all six dates in both tables. Each date's non-zero deducts equal the cron's own plus the backfill's.

| Date | Lottery written (`combined_score` changed) | Silent Boom written (changed) | Non-zero deducts after, lottery / Silent Boom |
| --- | --- | --- | --- |
| 10-02 | 573 (140) | 35 (0) | 1,962 / 5 |
| 10-09 | 551 (148) | 39 (1) | 1,587 / 8 |
| 10-16 | 4,973 (937) | 43 (2) | 1,557 / 2 |
| 10-20 | 3,690 (635) | 64 (3) | 1,240 / 3 |
| 10-21 | 3,336 (556) | 44 (0) | 969 / 0 |
| 10-22 | 4,240 (769) | 16 (0) | 1,613 / 1 |

In total, 17,363 lottery fires (3,185 scores changed) and 241 Silent Boom alerts (6 changed). The undo record is in the main checkout's `docs/tmp/round-trip-backfill-2026-12-30/`: four `<date>[-silent-boom]-before/after.csv` files per date. The run logs are in `phase3/`.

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

## Phase 0 results (2026-12-31, 05:07–05:12 CT, read-only SQL)

Cells are `NULL/valued` per judged unit (CT hour; 15:00 and later join 14:00). "–" means no rows in that unit.

**Lottery, target days.** Totals 1,124 + 16,239 = 17,363, as in "What happened".

| Day | 08 | 09 | 10 | 11 | 12 | 13 | 14 | NULL | valued |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Fri 10-02 | 0/939 | 0/1,676 | 0/1,161 | 0/750 | 0/660 | 0/524 | 573/4 | 573 | 5,714 |
| Fri 10-09 | 0/800 | 0/1,141 | 0/764 | 0/587 | 0/453 | 0/449 | 551/4 | 551 | 4,198 |
| Fri 10-16 | 716/28 | 835/0 | 565/0 | 676/0 | 616/0 | 809/0 | 756/0 | 4,973 | 28 |
| Tue 10-20 | 662/3 | 738/0 | 535/0 | 372/0 | 323/0 | 346/0 | 714/0 | 3,690 | 3 |
| Wed 10-21 | 404/0 | 648/0 | 454/0 | 286/0 | 313/0 | 415/0 | 816/0 | 3,336 | 0 |
| Thu 10-22 | 436/0 | 716/0 | 833/0 | 713/0 | 749/0 | 790/0 | 3/1,222 | 4,240 | 1,222 |

**Silent Boom, target days.** Totals 74 + 167 = 241.

| Day | 08 | 09 | 10 | 11 | 12 | 13 | 14 | NULL | valued |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Fri 10-02 | 0/13 | 0/53 | 0/47 | 0/24 | 0/23 | 0/23 | 35/4 | 35 | 187 |
| Fri 10-09 | 0/8 | 0/40 | 0/19 | 0/26 | 0/16 | 0/34 | 39/2 | 39 | 145 |
| Fri 10-16 | 9/0 | 11/0 | – | – | – | – | 23/0 | 43 | 0 |
| Tue 10-20 | – | – | – | 14/0 | 17/0 | 13/0 | 20/0 | 64 | 0 |
| Wed 10-21 | – | – | 2/0 | 17/0 | 11/0 | 7/0 | 7/0 | 44 | 0 |
| Thu 10-22 | 4/0 | – | 1/0 | 2/0 | 6/0 | 3/0 | 0/25 | 16 | 25 |

**Candidate reference days.** Lottery fires in the window start on 09-08. Every Monday to Thursday from 09-08 to 10-26, and Fri 10-23, has no NULL in either table. Fri 09-11, 09-18 and 09-25 have NULLs in their 14:00 unit (lottery 580, 759, 607; Silent Boom 34, 54, 49), so none of them can judge that unit. The picks' valued lottery fires per unit are below. They are an upper bound on *covered*: the tape test runs in Phase 2.

| Reference | 08 | 09 | 10 | 11 | 12 | 13 | 14 | Non-zero deducts | SB valued |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Thu 10-01 | 784 | 1,071 | 536 | 378 | 700 | 435 | 496 | 1,208 | 144 |
| Mon 10-05 | 603 | 754 | 467 | 367 | 339 | 326 | 589 | 1,046 | 235 |
| Thu 10-08 | 852 | 1,013 | 598 | 800 | 1,052 | 626 | 798 | 2,021 | 233 |
| Mon 10-12 | 588 | 766 | 511 | 395 | 311 | 320 | 687 | 1,249 | 105 |
| Thu 10-15 | 910 | 1,552 | 916 | 503 | 525 | 401 | 1,185 | 1,735 | 208 |
| Mon 10-19 | 459 | 670 | 427 | 370 | 338 | 307 | 446 | 954 | 135 |
| Fri 10-23 | 370 | 892 | 779 | 620 | 543 | 454 | 699 | 1,296 | 152 |

**Picks**: the nearest passing trading day on each side. They match "Expected" above.

| Target | `--reference-dates` | Units judged on the references |
| --- | --- | --- |
| 10-02 | 10-01,10-05 | 14:00 only |
| 10-09 | 10-08,10-12 | 14:00 only |
| 10-16 | 10-15,10-19 | all seven |
| 10-20 | 10-19,10-23 | all seven. 10-21 and 10-22 fail (NULLs) |
| 10-21 | 10-19,10-23 | all seven. 10-20 and 10-22 fail |
| 10-22 | 10-19,10-23 | 08–13. Its 14:00 unit is judged on its own day (1,222 valued ≥ `JUDGE_MIN`) |

What the counts say about the gates (upper bounds, since coverage is not yet known):

- **`REF_MIN`.** The smallest valued count in a judged unit is 307 (10-19, 13:00), ten times `REF_MIN`. It fails only if the tape covers under 10% of a reference unit.
- **Part (b).** Every date's judged fires hold far more than `DOCKED_MIN` non-zero deducts. The smallest is 10-02's 14:00 unit: 2 + 158 + 174 = 334.
- **Day check.** It is gated on 10-02 (5,714 valued), 10-09 (4,198) and 10-22 (1,222). It is only reported on 10-16 (28), 10-20 (3) and 10-21 (0).
- **V5 pool** (valued Silent Boom of D plus its references): 10-02 566, 10-09 483, 10-16 343, 10-20 287, 10-21 287, 10-22 312. All are over `SB_JUDGE_MIN`.
- **The 14:00 unit on the Friday references.** Under the old gate (next point), Monday-to-Thursday fires after 14:00 CT were valued by the next morning's first tick, over the same window. So 10-02's and 10-09's references in that unit are next-morning values. If a print was pruned from `ws_option_trades` before that tick, the cron's value differs from the tape's, and part (a) refuses the date.

**10-02 and 10-09.** Every NULL is at or after 14:00 CT: the first is at 14:00:42 on 10-02 and at 14:00:21 on 10-09. That is the same shape as 09-11, 09-18 and 09-25, the old gate's loss. So the gate fix `dbc29ebcc` was not live yet on 10-09.

- When it went live is still `unverified`. Its author date is 10-02 01:09 CT, but its commit date is 10-22 23:53 CT, the same minute as the commits around it, so git doesn't show when it reached production.
- 10-16 is a timeout day. 10-23 is the first Friday with no NULLs.

**Why 10-19 has no NULLs.**

- What killed the dying ticks was the backlog they carried (the cron's comment: ~4,500 alerts a tick). The weekend cleared that backlog: the 24-hour catch-up floor dropped 10-16's unvalued fires (the last at 15:03 CT Friday) long before Monday's first tick. So 10-19 started with no backlog, and every tick finished. 10-19 was also the period's lightest session: 3,017 fires, 459 of them in the 08:00 unit.
- On 10-16 and 10-20 the cron valued only the first minute's fires: 08:30:04–08:30:47 CT on 10-16 and 08:30:05–08:30:16 CT on 10-20. After that a tick died, and every later tick carried the growing backlog and died too.
- 10-21 has nothing valued, because 10-20's backlog was still inside the 24 hours.
- On 10-22 every fire from 14:00:16 CT on is valued. The first tick to finish ran at about 14:00 CT on 10-23 (19:00 UTC), and by then the 24-hour floor had dropped everything older.
- What made a tick die early on 10-16 and 10-20, but not on 10-19, is `unverified`; it would take those days' run logs. The size of the open alone doesn't explain it: 10-15 had a bigger open (910 fires in the 08:00 unit) and survived.

**Other NULL days (Open question 3, not in this repair).** No row after 10-22 is NULL in either table, since 10-28 and 11-05 were filled on 12-30.

| Cause | Days | Lottery NULL | Silent Boom NULL |
| --- | --- | --- | --- |
| Before 05-17 | 92 (lottery), 93 (Silent Boom) | 4,357 | 55,404 |
| Cron era, Friday or holiday eve, all at or after 14:00 CT | 9 | 6,185 | 464 |
| Cron era, other | 11 | 35,151 | 891 |

- **Before 05-17.** Lottery has 5 to 60 NULLs a day, except Mon 05-04 with 2,208 (2,044 of them before 14:00 CT). Silent Boom: every alert is NULL through 04-10. From 04-13 on, exactly the `dte > 7` alerts are NULL (the old DTE filter).
- **Friday or holiday eve:** 05-22, 05-29, 06-05, 06-18 (the day before Juneteenth), 07-10, 07-17, 09-11, 09-18 and 09-25. The last three are the cron comment's "1,946 lottery + 137 silent-boom rows in 30 days" (580 + 759 + 607; 34 + 54 + 49).
- **Other:** 05-18 (all 1,795), 05-19, 05-20, 05-21, 05-26, 06-10, 06-12 (1,853 of its 2,278 before 14:00 CT), 06-26 (5,376 of 5,381), 06-29, 07-01 (5,422 of 5,438) and 07-02 (all 5,823). Their causes have not been looked into.

## Phase 2 results (2026-12-31, 05:13–05:25 CT, read-only)

Run at 54e5b683e with the Phase 0 picks as `--reference-dates`. The logs are in the main checkout's `docs/tmp/round-trip-backfill-2026-12-30/phase2/`. Each `--validate` took 21–38 s and each dry run 8–11 s. Every tape, target and reference alike, ran to 15:59:58–15:59:59 CT. Every valued fire and alert, on the targets and on their references, is covered (0 skipped), and no reference has a NULL in a unit it judges. No run printed "--apply would refuse".

| Date | Worst part (a) unit | Part (b) | Day check | V5 | Lottery targets (non-zero deduct) | SB targets (non-zero) |
| --- | --- | --- | --- | --- | --- | --- |
| 10-02 | 14:00 100% (1,089) | 334/334 100% | 99.96%, gated | 566/566 | 573 (193) | 35 (0) |
| 10-09 | 14:00 99.87% (1,489) | 498/500 99.60% | 99.88%, gated | 483/483 | 551 (219) | 39 (1) |
| 10-16 | 10:00 99.03% (1,343) | 2,673/2,696 99.15% | 28/28, reported | 343/343 | 4,973 (1,550) | 43 (2) |
| 10-20 | 09:00 98.98% (1,562) | 2,222/2,251 98.71% | 2/3, reported | 287/287 | 3,690 (1,239) | 64 (3) |
| 10-21 | 09:00 98.98% (1,562) | 2,222/2,250 98.76% | 0/0, reported | 287/287 | 3,336 (969) | 44 (0) |
| 10-22 | 09:00 98.98% (1,562) | 2,070/2,098 98.67% | 99.92%, gated | 312/312 | 4,240 (1,317) | 16 (0) |

- **Totals.** 17,363 lottery targets and 241 Silent Boom targets, all covered, none skipped. 5,487 lottery fires and 6 alerts get a non-zero deduct. That count is an upper bound on `combined_score` changes, since `GREATEST(0, …)` can hold a score at 0.
- **The dry runs** need no `--reference-dates`: `parse_args` takes them only with `--validate` or `--apply`.
- **V5.** Each reference day put alerts into every date's pool, from 105 (10-12) to 235 (10-05). So the open point about a per-reference-day V5 minimum does not bite on these dates.
- **Hand check** (05:18–05:22 CT). A `verifier` agent wrote its own code from `evaluate-round-trip.ts`, uw-stream's `_derive_side` and `_transform`, and the specs. It was barred from the script and its logs. It matched both rows exactly:
  - 10-20 lottery 1037437 (`CRWV261023C00056000`, trigger 08:31:03.598 CT, dte 3): ask 90, bid 441, total 626, net −0.560703, deduct −3.
  - 10-20 Silent Boom 76616 (`SPY261020P00765000`, bucket 14:20 CT, dte 0): ask 10,137, bid 20,091, total 30,513, net −0.326222, deduct −2. The tape's spike bucket is 5,498, which equals `spike_volume`.
  - It raised one point: if print times kept microseconds, the trigger print (08:31:03.598053, 50 on the ask) would fall inside the window, giving net −0.445 and a deduct of −2. Settled: a `TABLESAMPLE` of 1,410 live `ws_option_trades` prints (12-29/12-30) has none with sub-millisecond digits, so the live stream stores milliseconds. The October reference agreement (≥ 98.98% in every unit) fits the same rule.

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
