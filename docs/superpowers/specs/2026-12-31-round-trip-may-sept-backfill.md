# Round-trip backfill for 20 days, May to September 2026

**Status (2026-12-31):** approved by the owner at 19:00 CT (AskUserQuestion). The owner chose the scope at 18:01 CT (AskUserQuestion, "Fridays + 11 days"). Spec review (opus) 18:30 CT: revise, 9 findings for the author, all settled here. Second read (Astra run `20261231-183232-5f14`): 2 real claims, both fixed. Open questions decided: (1) hold 05-26; (2) allow 05-18..05-22 against later references. Phase 0 ran 2027-01-01 16:02–16:16 CT: pass, no tape held, references picked ("Phase 0 results"). Phase 2 ran 16:20–16:35 CT: 15 dates pass every gate, and 05-18, 05-19, 05-20 and 06-10 would be refused, so they are held ("Phase 2 results"). Owner ~16:53 CT: apply the 15, leave the four empty. Phase 3 ran 16:54–17:01 CT: 29,758 lottery and 939 Silent Boom rows written, none left NULL on the 15 dates ("Phase 3 results"). **Done.**

**Parents:**

- `2026-12-30-round-trip-older-days-backfill.md` (the method, its checks and its Phase 0 "Other NULL days" table);
- `2026-12-30-round-trip-aged-out-backfill.md` (the script's first version).

## Goal

Fill `round_trip_net_pct` and `round_trip_score_deduct` on the NULL rows of `lottery_finder_fires` and `silent_boom_alerts` for 20 days. Use the same Full Tape recompute and the same checks as the October repair, so each day's `combined_score` carries its round-trip deduct.

## Scope

Counts are from the parent's Phase 0 (12-31, read-only SQL).

| Group                 | Days                                                                        | Lottery NULL | Silent Boom NULL | NULL where                |
| --------------------- | --------------------------------------------------------------------------- | ------------ | ---------------- | ------------------------- |
| Friday or holiday eve | 05-22, 05-29, 06-05, 06-18, 07-10, 07-17, 09-11, 09-18, 09-25               | 6,185        | 464              | only at or after 14:00 CT |
| Other                 | 05-18, 05-19, 05-20, 05-21, 05-26, 06-10, 06-12, 06-26, 06-29, 07-01, 07-02 | 35,151       | 891              | most or all of the day    |

**Out of scope:**

- The days before 05-17 (owner, 12-31).
- The 05-26 duplicate repair (see Open question 1).

## Why these rows are NULL

Sources:

- code and git history, read 12-31 by three read-only investigators;
- the specs named below.

Neon confirms the data side in Phase 0.

| Days                                  | Cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Evidence                                                                                                          | Confidence                                                |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| The 9 Fridays and eves, from 14:00 CT | The cron's first version had no `timeCheck`, so `cronGuard` defaulted to `isMarketHours()` (`api/_lib/cron-helpers.ts`). The last tick was 15:00 CT. A fire needs its full hour after it, so fires after 14:00 CT were never valued.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `a4272987f` (05-16) added the cron with that gate. `dbc29ebcc` removed it (author date 10-02, commit date 10-22). | confirmed by code                                         |
| 05-18                                 | Late-inserted fires. The detect crons failed at the open (`54d66db14`), and the replay `scripts/replay-lottery-fires-2026-05-18.ts` (`b42489b0c`, committed 16:16 CT) walked from 08:30 CT to its own run time (`REPLAY_END_UTC = new Date()`). It recovered 1,795 fires, the day's whole NULL count, which points to late inserts. But not all of them came late: `cron-followups-2026-11-03.md` records a wave2-labelled 05-18 lottery row at 09:40:40 CT, and wave2's first version (`75d404eb0`) labels only rows fired in the previous 70 min (`LOOKBACK_MIN`), so that fire was in the table by 10:50 CT, while the day's ticks still ran. Either those ticks failed or the cron did not run that day; the repo can't say which. On 05-19 the cron's 24 h floor (`CATCHUP_FLOOR_HOURS`, measured from `NOW()` on each tick) let each fire in only until 24 h after it fired, so fires before 09:00 CT never were. The ticks that could still reach the rest were 05-19's, in the timeout stretch below (`ff6979ee6`). The May cron had no `ORDER BY`; newest-first came with `b7911860f`. The replay seeded the cooldown from the DB, so 05-18 is not a duplicate day. | those commits; `vercel.json` at `a4272987f`                                                                       | open; Phase 0 (b) settles it with the rows' `inserted_at` |
| 05-26                                 | A Railway throughput dip. Its fires were recovered from the bot-eod parquet by `backfill_lottery_fires_for_ticker.py` (`1196cca6e`, 05-26 21:28 CT, +6,475 fires, +679 Silent Boom). The day's trades were re-ingested from the Full Tape on 05-27 (`457a382f0`, `scripts/backfill-ws-option-trades-2026-05-26.py`), with microsecond print times. It is also a replay-duplicate day (Open question 1).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | those commits                                                                                                     | likely                                                    |
| 06-10                                 | uw-stream was down from 08:30 to 09:51 CT. The morning trades were loaded into `ws_option_trades` from a GEXBot EOD CSV with microsecond times (`scripts/backfill-ws-option-trades-2026-06-10.py`, `_parse_executed_at`). The fires were replayed at 21:30 CT (`6a5de1255`, 3,562 fires). Rows before 09:00 CT were already past the floor at the next morning's first tick; later ones could only be valued on 06-11.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | those commits                                                                                                     | likely                                                    |
| 05-20                                 | Its fires were deleted and regenerated on 06-10 (`7a93656fa`), weeks past the floor.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `7a93656fa`                                                                                                       | confirmed by code                                         |
| 05-19, 05-21                          | Tick timeouts. `ff6979ee6` (05-19 13:13 CT) capped each attempt at 10 s. `b6223c20a` (05-21) calls the ticks "chronically hitting" it, and sets 30 s × 3, which is over the 60 s `maxDuration`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | those commits                                                                                                     | mechanism confirmed; attribution likely                   |
| 06-26, 07-01, 07-02                   | The same timeout spiral as 10-16..10-22. Until `b7911860f` (10-24), one LATERAL ran over the whole backlog and wrote nothing unless it finished. `ws_option_trades` was bloated because the retention sweep fell behind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `flow-regime-and-retention-2026-10-02.md`, "Intake and backlog"                                                   | likely                                                    |
| 06-12 before 14:00, 06-29             | Not found.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | —                                                                                                                 | unknown; Phase 0 query (b)                                |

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

## Phase 0 results (2027-01-01, 16:02–16:16 CT, read-only)

Neon SQL through the read-only MCP, and R2 tapes read one at a time. The raw output is untracked, in the main checkout's `docs/tmp/round-trip-may-sept-phase0/` (`a/` counts and duplicates, `b/` causes, `d/` tapes). Cells are `NULL/valued` per judged unit (CT hour; 15:00 and later join 14:00); "–" means no rows. Valued counts are an upper bound on _covered_: the tape test runs in Phase 2.

**Scope holds.** The NULL totals equal the Scope table: Friday or eve, lottery 6,185 and Silent Boom 464; other, 35,151 and 891. The six October targets have 0 NULL. No non-target trading day from 05-27 to 10-26 has a NULL in either table. 07-23 to 09-04 has no rows, and 07-22 has none after 11:00 CT. One correction to the Scope table: "most or all of the day" doesn't fit every "Other" date. The NULL share of the day's lottery fires is 05-18 100%, 05-19 42%, 05-20 88%, 05-21 27%, 05-26 13%, 06-10 63%, 06-12 57%, 06-26 100%, 06-29 68%, 07-01 100% and 07-02 100%.

**Lottery, the 20 targets.**

| Day       | 08          | 09       | 10      | 11      | 12      | 13      | 14       | NULL  | valued |
| --------- | ----------- | -------- | ------- | ------- | ------- | ------- | -------- | ----- | ------ |
| Mon 05-18 | 404/0       | 480/0    | 236/0   | 243/0   | 221/0   | 10/0    | 201/0    | 1,795 | 0      |
| Tue 05-19 | 734/0       | 10/1,035 | –       | –       | –       | –       | –        | 744   | 1,035  |
| Wed 05-20 | 741/0       | 1,159/0  | 580/77  | 376/131 | 249/100 | 192/252 | 745/2    | 4,042 | 562    |
| Thu 05-21 | 509/0       | 1/233    | 0/239   | 0/204   | 0/247   | 0/227   | 0/261    | 510   | 1,411  |
| Fri 05-22 | 0/122       | 0/255    | 0/267   | 0/270   | 0/255   | 0/222   | 417/0    | 417   | 1,391  |
| Tue 05-26 | 1,418/1,138 | 17/3,294 | 0/1,080 | 0/749   | 0/952   | 0/959   | 0/1,398  | 1,435 | 9,570  |
| Fri 05-29 | 0/606       | 0/856    | 0/410   | 0/364   | 0/242   | 0/307   | 448/4    | 448   | 2,789  |
| Fri 06-05 | 0/327       | 0/264    | 0/587   | 0/870   | 0/678   | 0/1,067 | 1,171/19 | 1,171 | 3,812  |
| Wed 06-10 | 1,305/0     | 1,635/0  | 622/483 | 0/455   | 0/519   | 0/274   | 0/340    | 3,562 | 2,071  |
| Fri 06-12 | 0/630       | 0/576    | 0/489   | 879/2   | 555/0   | 419/0   | 425/0    | 2,278 | 1,697  |
| Thu 06-18 | 0/778       | 0/834    | 0/460   | 0/406   | 0/383   | 0/306   | 605/3    | 605   | 3,170  |
| Fri 06-26 | 854/5       | 797/0    | 799/0   | 718/0   | 554/0   | 729/0   | 925/0    | 5,376 | 5      |
| Mon 06-29 | 867/13      | 1,083/0  | 1,042/0 | 881/0   | 291/448 | 0/566   | 0/924    | 4,164 | 1,951  |
| Wed 07-01 | 901/16      | 1,003/0  | 771/0   | 590/0   | 590/0   | 581/0   | 986/0    | 5,422 | 16     |
| Thu 07-02 | 581/0       | 740/0    | 1,077/0 | 1,016/0 | 815/0   | 739/0   | 855/0    | 5,823 | 0      |
| Fri 07-10 | 0/580       | 0/801    | 0/507   | 0/660   | 0/692   | 0/519   | 694/4    | 694   | 3,763  |
| Fri 07-17 | 0/324       | 0/1,315  | 0/1,165 | 0/1,225 | 0/935   | 0/753   | 904/5    | 904   | 5,722  |
| Fri 09-11 | 0/1,073     | 0/1,453  | 0/887   | 0/651   | 0/562   | 0/468   | 580/6    | 580   | 5,100  |
| Fri 09-18 | 0/819       | 0/999    | 0/669   | 0/579   | 0/455   | 0/531   | 759/4    | 759   | 4,056  |
| Fri 09-25 | 0/1,022     | 0/1,189  | 0/787   | 0/899   | 0/444   | 0/411   | 607/3    | 607   | 4,755  |

Silent Boom NULL and valued per target: 05-18 88/0, 05-19 8/5, 05-20 200/33, 05-21 3/159, 05-22 46/145, 05-26 37/780, 05-29 69/232, 06-05 79/232, 06-10 83/71, 06-12 67/70, 06-18 48/133, 06-26 112/0, 06-29 81/62, 07-01 109/0, 07-02 103/0, 07-10 40/59, 07-17 45/144, 09-11 34/152, 09-18 54/156, 09-25 49/190. Its NULL units match the lottery's on every date.

**The causes, against the data** (`inserted_at`; "late" is 30 min or more after the fire; tick times are inferred from the schedule at `a4272987f` and the 24 h floor, with no logs read):

- **Fridays and eves: confirmed.** On all nine, no NULL before 14:00 CT and none late. The first lottery NULL is between 14:00:24 and 14:01:20; Silent Boom's is the 14:05 bucket.
- **05-18: the late-insert reading is wrong.** 741 lottery fires were inserted late (09:55:54–10:55:19) and 1,054 on time, all in the table by 10:55 CT while ticks still had hours to run. So late insertion explains none of the NULLs. The cron wrote no 05-18 row on 05-18 or 05-19, whether its ticks failed or never ran; the repo can't say which. "Recovered 1,795" is the day's total, not the late count. `wave2_status` has no write time, so live labels can't be told from the 11-04 backfill's row by row. The 1,054 labelled rows are exactly the on-time ones, and at least 50 are provably live, the 09:40:40 one among them.
- **05-20: two causes, not one.** 3,472 rows were regenerated on 06-10 (inserted 22:50–23:05). The other 1,132 are live: 562 valued, and 570 fired after 14:00 that no 05-21 tick wrote. Silent Boom has no 06-10 rows; its late rows were inserted 05-20 and 05-21 up to 00:20.
- **05-26: confirmed.** The late rows are 6,475 lottery and 679 Silent Boom, the commit's counts, and every NULL is one of them, fired at or before 09:00:28.
- **06-10: confirmed.** The NULL rows are exactly the late ones (3,562 lottery, 83 Silent Boom).
- **05-19, 05-21, 06-26, 07-01, 07-02: consistent with the timeouts,** which the data can't show. No same-day tick wrote anything. The next morning's first tick wrote what was still inside 24 h. On 06-26 and 07-01, only fires up to 08:30:23 are valued (one write at the 09:30 tick); 07-02 has none.
- **06-12: narrowed.** No late rows. Valued to 11:00:11, NULL from 11:00:12, so the last write was the 12:00 tick on a Friday. Why the ticks stopped is still unknown; no commit landed from 08:00 to 12:58 that day.
- **06-29: narrowed.** No late rows. 13 valued (to 08:30:23), NULL to 12:20:21, then all valued: nothing wrote from about 09:40 CT until about 12:20 CT on 06-30. It is the shape of the 06-26 and 07-01 days.

**05-26 duplicates (part (c)): confirmed.** 4,279 of 11,005 lottery fires (38.9%) re-fire the same contract within 5 min, inside the replay band (32–53%). The other 19 targets run 0.9% (09-25) to 8.5% (05-20); the 27 candidate references 0.8% to 7.1%. 05-26 stays held (owner, 12-31).

**06-10's own hours.** Its units 10 to 13 hold 483, 455, 519 and 274 valued rows, all live. The first valued fire is at 10:15:01, after the last print the CSV load covers (about 10:14:57, per `scripts/backfill-ws-option-trades-2026-06-10.py`'s docstring). So no valued row's window holds a microsecond print, and the own-day judging there shouldn't meet the microsecond difference. That isn't checked against trades; Phase 2's part (a) is the test.

**Tapes (part (d)).** All 47 exist: the 20 targets, 24 candidate references and 3 spares. Every one starts at 08:30:00 CT, sits inside `session_window` and runs to the close. None has a `NULL`, `''` or `{}` tag, and every minute from 08:30 to 15:00 CT holds at least 11,294 prints. The `no_side` share is 0.011% (06-26) to 0.052% (05-18) on targets and 0.011% to 0.067% on references, so no two tapes differ by even 0.1 point. **The guard holds no date** under any pairing; a 1-point bar would hold none either. May to July tapes have 42 columns; September's add columns (49 to 52). Seven tapes carry prints after 16:00 CT (to 17:01 on 07-20), which the windows never reach.

**The references (part (e)).** All 27 candidates pass the reference test: no NULL in either table in any unit, and at least `REF_MIN` valued in every unit. The smallest unit is 120 (05-28, 11:00). The picks are the nearest passing day on each side, and both after for the six dates named in Script changes, item 3.

- **05-28 is clean.** The redeploy the spec feared left no gap: fires ran 36, 32 and 33 per 5 min at 13:00–13:10 CT. Lottery fires did thin out from 11:00 to 11:50 CT (0 to 11 per 5 min, against 25 to 40 on 05-27 and 06-01). But flow alerts (89 to 141 per 5 min), futures bars (complete) and Silent Boom alerts (from the same option-trade stream) kept coming, so the stream and the trades the round-trip reads were live. 06-01 is the spare if Phase 2 refuses a pairing with 05-28.

| Target | `--reference-dates` | Units judged on the references                                  | Day check           |
| ------ | ------------------- | --------------------------------------------------------------- | ------------------- |
| 05-18  | 05-27,05-28         | all seven                                                       | reported (0 valued) |
| 05-19  | 05-27,05-28         | 08 (09 on its own 1,035)                                        | gated               |
| 05-20  | 05-27,05-28         | 08, 09, 10, 14; 12 too if fewer than its 100 valued are covered | gated               |
| 05-21  | 05-27,05-28         | 08 (09 on its own 233)                                          | gated               |
| 05-22  | 05-27,05-28         | 14                                                              | gated               |
| 05-26  | held                | (would be 05-27,05-28; 08 and 09 on its own)                    | –                   |
| 05-29  | 05-28,06-01         | 14                                                              | gated               |
| 06-05  | 06-04,06-08         | 14                                                              | gated               |
| 06-10  | 06-09,06-11         | 08, 09 (10 on its own 483)                                      | gated               |
| 06-12  | 06-11,06-15         | 11, 12, 13, 14                                                  | gated               |
| 06-18  | 06-17,06-22         | 14                                                              | gated               |
| 06-26  | 06-25,06-30         | all seven                                                       | reported (5)        |
| 06-29  | 06-25,06-30         | 08, 09, 10, 11 (12 on its own 448)                              | gated               |
| 07-01  | 06-30,07-06         | all seven                                                       | reported (16)       |
| 07-02  | 06-30,07-06         | all seven                                                       | reported (0)        |
| 07-10  | 07-09,07-13         | 14                                                              | gated               |
| 07-17  | 07-16,07-20         | 14                                                              | gated               |
| 09-11  | 09-10,09-14         | 14                                                              | gated               |
| 09-18  | 09-17,09-21         | 14                                                              | gated               |
| 09-25  | 09-24,09-28         | 14                                                              | gated               |

- **V5 pool** (valued Silent Boom of the target and its two references): smallest 244 (07-01 and 07-02), all over `SB_JUDGE_MIN`.
- As in the parent, a reference's 14:00 unit was valued by the next morning's first tick. A print pruned before that tick makes the cron differ from the tape, and part (a) refuses the date.

**Found on the way, outside this backfill: 05-19 lost its fires after 09:56 CT.** `lottery_finder_fires` has no 05-19 row after 09:56:43 and `silent_boom_alerts` none after the 09:40 bucket; the rows are absent, not NULL, so this job can't touch them. A verifier found no record of it. The likely cause is that uw-stream's ingest fell behind from about 09:51 CT: insert delays rose from 43 s to 448 s by 09:59, and the detector read only `executed_at >= NOW() − 7 min` (`SCAN_WINDOW_MIN`), so late rows were never seen. Why it fell behind is unverified. The day's Full Tape is in R2, so a replay is possible. That is the owner's call, and any repaired rows would come back to this script as NULL.

**Pass.** Every target has its counts, a cause confirmed or narrowed, and two references that pass. No tape is held. 05-26 stays held by the owner's decision. Next: Phase 2 for the other 19 dates.

## Phase 2 results (2027-01-01, 16:20–16:35 CT, read-only)

Logs: `docs/tmp/round-trip-may-sept-phase0/phase2/` in the main checkout (untracked). Every `--validate` and dry run exited 0 and wrote nothing. Every target on all 19 dates was covered, with 0 skipped. Each run took 20–56 s.

| Target | Lottery targets (non-zero deduct) | Silent Boom targets (non-zero) | Worst part (a) unit | Part (b) | Day check     | V5     | Result |
| ------ | --------------------------------- | ------------------------------ | ------------------- | -------- | ------------- | ------ | ------ |
| 05-18  | 1,795 (484)                       | 88 (3)                         | 92.67%              | 93.13%   | reported (0)  | 99.08% | held   |
| 05-19  | 744 (257)                         | 8 (0)                          | 75.75%              | 77.46%   | 75.75% FAIL   | 99.09% | held   |
| 05-20  | 4,042 (1,115)                     | 200 (4)                        | 92.93%              | 92.41%   | 98.58%        | 99.16% | held   |
| 05-21  | 510 (143)                         | 3 (0)                          | 99.64%              | 98.90%   | 99.65%        | 99.38% | pass   |
| 05-22  | 417 (178)                         | 46 (0)                         | 99.91%              | 99.75%   | 99.07%        | 99.36% | pass   |
| 05-29  | 448 (195)                         | 69 (0)                         | 98.75%              | 97.36%   | 98.92%        | 99.21% | pass   |
| 06-05  | 1,171 (402)                       | 79 (2)                         | 100%                | 100%     | 99.29%        | 100%   | pass   |
| 06-10  | 3,562 (747)                       | 83 (8)                         | 94.41%              | 97.80%   | 94.45% FAIL   | 99.78% | held   |
| 06-12  | 2,278 (550)                       | 67 (1)                         | 99.88%              | 99.76%   | 100%          | 100%   | pass   |
| 06-18  | 605 (223)                         | 48 (0)                         | 100%                | 100%     | 96.09%        | 100%   | pass   |
| 06-26  | 5,376 (1,465)                     | 112 (4)                        | 99.91%              | 99.94%   | reported (5)  | 100%   | pass   |
| 06-29  | 4,164 (1,066)                     | 81 (5)                         | 99.91%              | 99.90%   | 100%          | 100%   | pass   |
| 07-01  | 5,422 (1,641)                     | 109 (6)                        | 96.53%              | 98.44%   | reported (16) | 100%   | pass   |
| 07-02  | 5,823 (1,850)                     | 103 (2)                        | 96.46%              | 98.44%   | reported (0)  | 100%   | pass   |
| 07-10  | 694 (255)                         | 40 (1)                         | 100%                | 100%     | 96.39%        | 100%   | pass   |
| 07-17  | 904 (284)                         | 45 (1)                         | 100%                | 100%     | 99.51%        | 100%   | pass   |
| 09-11  | 580 (187)                         | 34 (1)                         | 99.93%              | 99.79%   | 100%          | 100%   | pass   |
| 09-18  | 759 (279)                         | 54 (2)                         | 100%                | 100%     | 100%          | 100%   | pass   |
| 09-25  | 607 (235)                         | 49 (2)                         | 100%                | 100%     | 100%          | 100%   | pass   |

**15 dates pass every gate.** Together they hold 29,758 lottery targets (8,953 with a non-zero deduct) and 939 Silent Boom targets (27 non-zero).

**4 dates would be refused, so they are held.** Per "Why these rows are NULL", a refusal is reported and the date held, and any way around it is the owner's question. Together they hold 10,143 lottery targets (2,603 non-zero) and 379 Silent Boom targets (15).

- **05-18 and 05-20: the references' mornings.** The pool of 05-27 and 05-28 fails part (a) at 09:00 CT (2,018 of 2,149, 93.90%) and at 10:00 CT (92.67%; 92.93% on 05-20, which adds 77 of its own). Every other hour passes.
  - Two more read-only runs of 05-18 split the pool, pairing each reference with the spare 06-01. Solved per day:
    - 05-27 misses 13.6% at 09:00 (125 of 920) and 7.5% at 10:00 (13 of 173);
    - 05-28 misses 0.5% at 09:00 and 7.3% at 10:00 (58 of 796);
    - 06-01 misses under 3% in each morning hour.
  - So the spare alone can't pass either date.
  - A third run, against 06-01 and 06-02, failed worse: 06-02 misses 26.8% at 08:00 and 23.0% at 09:00.
  - The search stopped there. Trying pairs until one passes would pick references for passing the gate, not for being like the target.
  - Three of the four days checked (05-27, 05-28 and 06-02) disagree with the tape on 7–27% of some morning hour's fires; 06-01 is the exception. Why is unknown. The 06-29 dry run's hand-check row for Silent Boom 69329 prints `spike_volume=1377` against 3,784 in the tape's bucket, but the hand check below found it an outlier: 125 of that day's 143 Silent Boom alerts have a `spike_volume` equal to the tape's bucket, and none has more. So it says little about May.
- **05-19: its own 09:00 hour.** 784 of 1,035 valued fires agree (75.75%), and part (b) is 77.46%. This is the hour in which uw-stream's ingest fell behind (the 05-19 finding above).
- **06-10: its own 10:00 hour.** 456 of 483 agree (94.41%), and the day check is 1,956 of 2,071 (94.45%), just under 95%. Those valued rows are all live (Phase 0), so the microsecond difference doesn't explain it.

**Hand check (verifier agent, 16:30–16:40 CT, not shown the script's values).** It recomputed two dry-run rows from the Full Tape in R2, by the live rule (`evaluate-round-trip.ts`, `aggregateChunk`: prints after the anchor up to 60 minutes later, not canceled; net = (ask − bid) / total).

- Lottery 933205 (09-18, MU 1010 put): ask 526, bid 3,515, total 4,100, net −0.72902…, deduct −3.
- Silent Boom 69329 (06-29, IREN 39 put): ask 1,702, bid 2,200, total 4,226, net −0.11784…, deduct −1.
- Both equal the script's values to the last digit.
- One edge: the tape times prints to the microsecond and the live rows to the millisecond. 933205's trigger print is at .832555 on the tape and its anchor at .832000. Cut to the millisecond, as production stores it, that print sits on the anchor and is left out, which is what the script does. Counted raw, the net would be −0.7269, and the deduct still −3.

**Owner, 2027-01-01 ~16:53 CT (AskUserQuestion):** yes to Phase 3 for the 15 dates. The four held dates stay empty ("Leave them empty"), and 05-26 stays held.

## Phase 3 results (2027-01-01, 16:54–17:01 CT)

`--apply` ran one date at a time, in the spec's order (September, then June–July, then late May), with each date's Phase 0 reference pair. Every run exited 0 and wrote its four backup files (`<date>-before.csv`, `-after.csv`, `-silent-boom-before.csv`, `-silent-boom-after.csv`) to the main checkout's untracked `docs/tmp/round-trip-may-sept-phase3/`. Logs are in `logs/` there.

| Target | Lottery written (score changed) | Silent Boom written (score changed) |
| ------ | ------------------------------- | ----------------------------------- |
| 09-11  | 580 (104)                       | 34 (1)                              |
| 09-18  | 759 (124)                       | 54 (1)                              |
| 09-25  | 607 (163)                       | 49 (2)                              |
| 06-05  | 1,171 (242)                     | 79 (2)                              |
| 06-12  | 2,278 (353)                     | 67 (1)                              |
| 06-18  | 605 (145)                       | 48 (0)                              |
| 06-26  | 5,376 (997)                     | 112 (4)                             |
| 06-29  | 4,164 (657)                     | 81 (5)                              |
| 07-01  | 5,422 (994)                     | 109 (6)                             |
| 07-02  | 5,823 (1,338)                   | 103 (1)                             |
| 07-10  | 694 (86)                        | 40 (1)                              |
| 07-17  | 904 (107)                       | 45 (1)                              |
| 05-29  | 448 (111)                       | 69 (0)                              |
| 05-21  | 510 (111)                       | 3 (0)                               |
| 05-22  | 417 (120)                       | 46 (0)                              |

**Totals:** 29,758 lottery rows written, `combined_score` changed on 5,652; 939 Silent Boom rows written, changed on 25. Both row totals equal Phase 2's targets.

**Neon check (17:02 CT, read-only):** on all 15 dates, no `lottery_finder_fires` or `silent_boom_alerts` row has a NULL `round_trip_net_pct`. The held dates are as Phase 2 left them: 05-18 1,795 + 88, 05-19 744 + 8, 05-20 4,042 + 200, 06-10 3,562 + 83 and 05-26 1,435 + 37 NULL (lottery + Silent Boom).

**Done.** The four refused dates and 05-26 stay NULL, by the owner's decision.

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
