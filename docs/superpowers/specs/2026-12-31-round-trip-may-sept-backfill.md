# Round-trip backfill for 20 days, May to September 2026

**Status (2026-12-31):** approved by the owner at 19:00 CT (AskUserQuestion). The owner chose the scope at 18:01 CT (AskUserQuestion, "Fridays + 11 days"). Spec review (opus) 18:30 CT: revise, 9 findings for the author, all settled here. Second read (Astra run `20261231-183232-5f14`): 2 real claims, both fixed. Open questions decided: (1) hold 05-26; (2) allow 05-18..05-22 against later references. Next: Phase 0 from 05:00 CT on 2027-01-01. Nothing is written to production before the owner's yes on Phase 3.

**Parents:**

- `2026-12-30-round-trip-older-days-backfill.md` (the method, its checks and its Phase 0 "Other NULL days" table);
- `2026-12-30-round-trip-aged-out-backfill.md` (the script's first version).

## Goal

Fill `round_trip_net_pct` and `round_trip_score_deduct` on the NULL rows of `lottery_finder_fires` and `silent_boom_alerts` for 20 days. Use the same Full Tape recompute and the same checks as the October repair, so each day's `combined_score` carries its round-trip deduct.

## Scope

Counts are from the parent's Phase 0 (12-31, read-only SQL).

| Group | Days | Lottery NULL | Silent Boom NULL | NULL where |
| --- | --- | --- | --- | --- |
| Friday or holiday eve | 05-22, 05-29, 06-05, 06-18, 07-10, 07-17, 09-11, 09-18, 09-25 | 6,185 | 464 | only at or after 14:00 CT |
| Other | 05-18, 05-19, 05-20, 05-21, 05-26, 06-10, 06-12, 06-26, 06-29, 07-01, 07-02 | 35,151 | 891 | most or all of the day |

**Out of scope:**

- The days before 05-17 (owner, 12-31).
- The 05-26 duplicate repair (see Open question 1).

## Why these rows are NULL

Sources:

- code and git history, read 12-31 by three read-only investigators;
- the specs named below.

Neon confirms the data side in Phase 0.

| Days | Cause | Evidence | Confidence |
| --- | --- | --- | --- |
| The 9 Fridays and eves, from 14:00 CT | The cron's first version had no `timeCheck`, so `cronGuard` defaulted to `isMarketHours()` (`api/_lib/cron-helpers.ts`). The last tick was 15:00 CT. A fire needs its full hour after it, so fires after 14:00 CT were never valued. | `a4272987f` (05-16) added the cron with that gate. `dbc29ebcc` removed it (author date 10-02, commit date 10-22). | confirmed by code |
| 05-18 | Late-inserted fires. The detect crons failed at the open (`54d66db14`), and the replay `scripts/replay-lottery-fires-2026-05-18.ts` (`b42489b0c`, committed 16:16 CT) walked from 08:30 CT to its own run time (`REPLAY_END_UTC = new Date()`). It recovered 1,795 fires, the day's whole NULL count, which points to late inserts. But not all of them came late: `cron-followups-2026-11-03.md` records a wave2-labelled 05-18 lottery row at 09:40:40 CT, and wave2's first version (`75d404eb0`) labels only rows fired in the previous 70 min (`LOOKBACK_MIN`), so that fire was in the table by 10:50 CT, while the day's ticks still ran. Either those ticks failed or the cron did not run that day; the repo can't say which. On 05-19 the cron's 24 h floor (`CATCHUP_FLOOR_HOURS`, measured from `NOW()` on each tick) let each fire in only until 24 h after it fired, so fires before 09:00 CT never were. The ticks that could still reach the rest were 05-19's, in the timeout stretch below (`ff6979ee6`). The May cron had no `ORDER BY`; newest-first came with `b7911860f`. The replay seeded the cooldown from the DB, so 05-18 is not a duplicate day. | those commits; `vercel.json` at `a4272987f` | open; Phase 0 (b) settles it with the rows' `inserted_at` |
| 05-26 | A Railway throughput dip. Its fires were recovered from the bot-eod parquet by `backfill_lottery_fires_for_ticker.py` (`1196cca6e`, 05-26 21:28 CT, +6,475 fires, +679 Silent Boom). The day's trades were re-ingested from the Full Tape on 05-27 (`457a382f0`, `scripts/backfill-ws-option-trades-2026-05-26.py`), with microsecond print times. It is also a replay-duplicate day (Open question 1). | those commits | likely |
| 06-10 | uw-stream was down from 08:30 to 09:51 CT. The morning trades were loaded into `ws_option_trades` from a GEXBot EOD CSV with microsecond times (`scripts/backfill-ws-option-trades-2026-06-10.py`, `_parse_executed_at`). The fires were replayed at 21:30 CT (`6a5de1255`, 3,562 fires). Rows before 09:00 CT were already past the floor at the next morning's first tick; later ones could only be valued on 06-11. | those commits | likely |
| 05-20 | Its fires were deleted and regenerated on 06-10 (`7a93656fa`), weeks past the floor. | `7a93656fa` | confirmed by code |
| 05-19, 05-21 | Tick timeouts. `ff6979ee6` (05-19 13:13 CT) capped each attempt at 10 s. `b6223c20a` (05-21) calls the ticks "chronically hitting" it, and sets 30 s × 3, which is over the 60 s `maxDuration`. | those commits | mechanism confirmed; attribution likely |
| 06-26, 07-01, 07-02 | The same timeout spiral as 10-16..10-22. Until `b7911860f` (10-24), one LATERAL ran over the whole backlog and wrote nothing unless it finished. `ws_option_trades` was bloated because the retention sweep fell behind. | `flow-regime-and-retention-2026-10-02.md`, "Intake and backlog" | likely |
| 06-12 before 14:00, 06-29 | Not found. | — | unknown; Phase 0 query (b) |

The cause doesn't change the method. Every day gets the same recompute and checks. Phase 0 records the data behind the "likely" and "unknown" rows.

**Microsecond-era days (05-26, 06-10 morning).**

- The cron passes `fire_time` as a millisecond ISO string (`aggregateChunk`) and counts prints with `executed_at > t.fire_time`. So on rows whose trades were stored in microseconds, a trigger print at, say, .003249 falls inside its own window.
- The script cuts the tape to milliseconds and counts `(trigger, trigger + 60 min]` (`ChainPrints.sizes`). That leaves the trigger print out, which is the live rule on today's millisecond data.
- The parent's hand check showed this difference alone can move a deduct from −3 to −2.
- So on these days the recompute writes what the live rule gives, not what the cron would have given on microsecond rows. It also means any cron-valued row built on those trades can disagree with the tape. If an hour of 06-10 is judged on its own valued rows, part (a), or the gated day check, may refuse the date. Phase 0 (b) splits 06-10's valued rows into inserted-late and live, to show in advance whether that will happen.
- A refusal is reported and the date held. Any way around it comes back to the owner as a question then.

## Is today's rule the rule these days had?

Yes, for all 20, by commit date. Deploy times are unverified.

- The rule has never changed:
  - window (fire, fire + 60 min], `WINDOW_MIN`;
  - net = (ask − bid) / total over prints that are `NOT canceled`;
  - `BRACKETS` with strict `<`: −0.5 → −3, −0.3 → −2, −0.1 → −1;
  - the deduct applies only at dte ≤ 7, `SCORE_DEDUCT_DTE_MAX`;
  - the `IS NULL` write guard;
  - all of it in `api/cron/evaluate-round-trip.ts`.
- `1b7ed08cf` (05-17 20:26 CT) gave every DTE a net value and kept the deduct at dte ≤ 7. All 20 days are after it.
- `dbc29ebcc` changed only when the cron runs, not the value.

## What a write changes

The script's `UPDATE`s set `round_trip_net_pct` and `round_trip_score_deduct` on both tables (`scripts/backfill_round_trip_aged_out.py`).

`combined_score` is a stored generated column that reads `round_trip_score_deduct`:

- lottery: `max(0, score + deduct + gamma bonus)` (migration #209);
- Silent Boom: `max(0, score + deduct)` (migration #159).

So a fill can only lower `combined_score`, by at most 3, and never below 0. Rows with dte > 7, net ≥ −0.1 or no flow keep their score.

The live feeds have not used the deduct for the score, tier or sort they show since 11-19: `c291fc83c` (lottery, 00:37 CT) and `8fefffd02` (Silent Boom). No live alert changes.

What changes:

- history that studies read;
- the round-tripped pill and the dimmed row in both feeds (`rtDeduct` in `api/lottery-finder.ts` and `api/silent-boom-feed.ts`). These appear on filled rows when a past date is opened.

No code in `ml/src`, `nightly/src` or `sidecar/` reads the deduct or `combined_score` (spec review, 12-31).

## Method

Reuse `scripts/backfill_round_trip_aged_out.py` as built at `b3a27b7ef`: `--validate`, then a dry run, then `--apply`, one date at a time. The same judging applies:

- `judged_hour` (15:00+ joins 14:00);
- `JUDGE_MIN` 100, `DOCKED_MIN` 50, `REF_MIN` 30, `SB_JUDGE_MIN` 30;
- part (a) ≥ 95% equal deducts per target hour, part (b) ≥ 90% docked reproduced per date;
- the day check gated at ≥ 100;
- V5 pooling;
- the closing-print coverage rule;
- every refusal.

An hour with fewer than 100 valued fires of its own, including every hour of an all-NULL day, is judged on its two reference days pooled. That is `_judge_hour` and `_pool_reference`, unchanged.

### Script changes (Phase 1)

1. **`REFERENCE_FIRST`** moves from 09-01 to 05-18, the first weekday after the cron landed (`a4272987f`, Sat 05-16).
   - No row before it can hold a cron value, because of the cron's 24 h floor. The values that exist there were written by `scripts/backfill_round_trip_score.py` (`a4272987f`: `dte <= 7` rows with post-fire prints), so as references they would check the recompute against itself. Thousands of rows before 05-17 are still NULL (`2026-12-30-round-trip-older-days-backfill.md`, Phase 0).
   - Every trading day from 05-18 to 05-26 is a target (05-25 was a holiday), so in practice the earliest reference is 05-27.
   - `REFERENCE_LAST` stays 10-26.
2. **`TARGET_DAYS`** gains the 20 dates and keeps the October six, so no target or filled day can serve as a reference.
   - The list stays at all 20 whatever the owner answers to the open questions. A held or dropped day still has NULL rows, and in an hour where it had none it would otherwise pass as a reference.
   - `test_the_reference_window_and_target_days_are_the_specs` pins both constants and changes with them.
3. **The bracket rule in `_check_reference_dates`.** Today a target must have one reference before it and one after, or the script exits with `EXIT_REFERENCE_BRACKET`.
   - Six targets have no non-target trading day before them inside the window: 05-18, 05-19, 05-20, 05-21, 05-22 and 05-26. 05-25 was a holiday.
   - The default adds one exception, keyed to exactly that set and written into the code: both references after, the two nearest clean days (expected 05-27 and 05-28; Phase 0 (e) picks). Open question 2 decides what 05-18 to 05-22 get.
   - 05-26 needs the exception under either answer to Open question 1. A later repair of 05-26 still needs this backfill.
   - Every other target still has to bracket. One new test covers the exception, and a test of a date outside the set still refuses.
4. **Text:** the module docstring (the window and `EXIT_REFERENCE_BRACKET`), the `--reference-dates` help, the constant comments, and the `load_source` comment about where a tape starts. The 12-31 Phase 2 logs show tapes starting 08:30 CT through 10-16 and 06:30 CT from 10-19. The comment says "the evening before".

Nothing else changes: `SB_SELECT_SQL`, the updates, `_check_v5`, the fulltape key `fulltape/<date>-fulltape.parquet`, `session_window`, `TAPE_CLOSE_CT`, the exit codes and the CSV names. None of the 20 days is a half day (`EARLY_CLOSE_DATES` in `src/data/marketHours.ts`). 07-03 was a full closure, not a half day.

The script writes trade-relevant history, so Phase 1 is an owner read (CLAUDE.md "Owner reads", trade math): Strict review, then Astra on the diff, then the owner's yes.

## Phases

**Phase 0: read-only counts.** Neon 05:00–18:00 CT, plus R2 reads one tape at a time.

- (a) For the 20 targets and every non-target trading day from 05-27 to 10-26, count NULL and valued rows per judged unit. Also count covered-eligible rows for the reference test. This is the parent Phase 0 query, with the new dates.
- (b) The cause queries, per target hour:
  - inserted late (`inserted_at − trigger_time_ct ≥ 30 min`) or not;
  - NULL and valued counts;
  - the last valued fire;
  - for 06-10, the valued rows split into inserted-late and live (see "Microsecond-era days");
  - for 05-18, the rows wave2 labelled with their `inserted_at`, and the valued Silent Boom count;
  - the neighbours' fire volume from 05-15 to 07-20. There are no fires from 07-23 to 09-04, and 07-22 is a partial day (`summer-gap-rebuild-2026-10-29.md`, "Edges", which also calls 07-21 normal). So 07-17's after-reference is 07-20, else 07-21.
- (c) 05-26 duplicates: the share of lottery fires within 5 min of the same contract's previous fire. Live days run about 6–7%. A replay-corrupted day runs 32–53% (`2026-11-16-handoff-lottery-scoring-and-data-repairs.md`, 4.6).
- (d) The first and last print of each target's and each reference's tape, and each tape's share of prints whose side comes out `no_side`.
  - Tapes through mid-June may be legacy objects from `scripts/ingest-fulltape.py`. Their start and end times are unchecked.
  - That loader fills a missing CSV column with typed nulls and only warns (`shape_to_schema`). A tape with null `tags` would make `_derive_side` return `no_side` for every print, so net 0 and deduct 0 would be written to every target. On an all-NULL day (05-18, 05-20, 07-02, nearly 06-26 and 07-01) no own-day check would catch it.
  - Guard: hold a target whose tape's `no_side` share is more than 10 points above the higher of its two references'. The 10-point bar is an author call; Phase 0 records every day's share so the bar can be checked against them.
  - The guard is a hold by hand, recorded in this spec before Phase 2, not a script refusal. A held date gets no `--apply`. As a second sign, a dry run's hand-check rows (`report_targets`) would show `ask=0 bid=0` on such a tape.
- (e) Pick the two references for each target. Record all of the above in this spec, by Edit (status and data only).

**Phase 1: script changes.** The changes above, test first. Strict review, Astra diff, owner read.

**Phase 2: read-only checks, per date.** Neon 05:00–18:00 CT: `read_rows` queries Neon on every validate, dry run and apply.

- `--validate` and a dry run;
- a hand check of 2 fires (1 lottery, 1 Silent Boom) by an independent verifier.

The three September Fridays need no Phase 1 change: their references bracket inside today's window (likely 09-10/09-14, 09-17/09-21, 09-24/09-28). Their Phase 2 can run right after Phase 0.

**Phase 3: writes, after the owner's yes.** Neon 05:00–18:00 CT.

- `--apply` one date at a time, with the before and after CSV backups per date;
- a Neon check after each date, then push.

Order: September Fridays, then June–July, then late May.

## Open questions (owner)

1. **05-26 is a replay-duplicate day.** The 11-16 handoff (4.6) lists it among 24 days carrying about 10× duplicate fires from a replay with no cooldown seed, never repaired. Phase 0 (c) will confirm it.
   - Filling its round-trip values writes to rows the duplicate repair would later delete and replay again.
   - That repair (reload, delete, re-replay, re-enrich) inserts new rows with NULL round-trip, which the cron's 24 h floor will never value. So a repaired 05-26 comes back to this script as an all-NULL day either way, under the bracket exception (Script changes, item 3).
   - **Default:** hold 05-26 out of this job. Fill it with this script after the duplicate repair, as that repair's last step.
   - Alternative: fill it now as it stands. It would then need filling again after a repair.
   - **Decided (owner, 2026-12-31 19:00 CT): hold.** 05-26 stays in `TARGET_DAYS` but gets no `--apply` in this job.
2. **05-18 to 05-22 can only be judged against later days.** The default is references after only, keyed to these five days plus 05-26. Drift before 05-27 can't be bracketed there.
   - These are also the days with the most live-stream trouble (detectors down 08:30–09:40 CT on 05-18, `54d66db14`).
   - The code between 05-17 20:26 CT and 05-28 supports the default. `_derive_side` has not changed since `82077ec8e` (05-04). `evaluate-round-trip.ts` saw only timeout changes between `1b7ed08cf` and `dbc29ebcc`.
   - One risk: the first uw-stream handler or config change after 05-17 is `143504a9e` / `a10637c97`, at 13:03–13:04 CT on 05-28. If they shipped then, 05-28 had a mid-session redeploy and probably a short afternoon gap. Phase 0 (e) then takes the next clean day after it as the second reference.
   - **Default:** allow it, with the usual gates. A date that fails a gate is refused, as always.
   - Alternative: drop the five from this job. They stay in `TARGET_DAYS` either way.
   - **Decided (owner, 2026-12-31 19:00 CT): allow**, with the usual gates.

## Author calls

- **A tape that doesn't reach a window refuses the whole date** (the existing rule). It is reported, not worked around.
- **A day whose cause stays "unknown" after Phase 0** (06-12 before 14:00, 06-29) still gets the same checks. The cause goes in this spec as found.
- **`REFERENCE_FIRST` is 05-18, not 05-27.** The target list, not the constant, is what keeps 05-18..05-26 from serving as references. The constant states the real limit: cron-written values.
- **The `no_side` guard's 10-point bar** (Phase 0 (d)) is an author call, checked against the recorded shares before Phase 2.
- **No re-review after the spec review (12-31).** Every change settled a finding. It added a guard, widened the bracket exception by one date under the same rule, or corrected the causes. None changed the method. This follows the parent specs.
- **Settled (12-31):** `scripts/backfill_round_trip_score.py` cannot have filled a day after 05-15.
  - It takes no dates; it writes by `alert_id` from `ml/experiments/round-trip-suppression-eda/alert_features.parquet` (gitignored, regenerated by `notebook.py`).
  - That file in the main checkout holds dates 01-02 to 05-15 and was last written 05-16 02:17 (read 12-31). Its git history has only `a4272987f` (05-16) and a doc fix.
