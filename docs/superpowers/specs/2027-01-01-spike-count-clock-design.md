# Spike counts compare by the clock, not by rows

> **Status: withdrawn, 2027-01-01 17:32 CT. Don't build the rule below.** Owner: "Leave the count alone". `countRatioSpikes` and `countIvSpikes` keep comparing by rows, no stored number changes, and only the descriptions are corrected: the three columns count readings that moved against the reading five before, about five minutes earlier, so one jump that holds counts about five times. The rest of this doc is kept as the record of what was tried.

## Why it was withdrawn

The third review found that the rule makes the count less accurate on days with missing readings, and a second script confirmed it. Both took the days with no reading missing, where the right count is known, and cut the real holes of other days into them (`docs/tmp/spike-count-clock/holes-check.mjs` and `holes-check-10ct.mjs`, untracked; 104 complete days):

| Count                  | Holes taken from                       | Right count | By rows is off by | This rule is off by |
| ---------------------- | -------------------------------------- | ----------- | ----------------- | ------------------- |
| `pcr_spike_count`      | the 71 other days, without 04-02       | 59.7        | 0.73              | 1.58                |
| `pcr_spike_count_10ct` | the same, where the morning has a hole | 21.3        | 0.45              | 0.68                |
| `pcr_spike_count`      | the 33 outage days                     | 59.7        | 50.50             | 57.60               |

- **Why.** With one reading missing, counting by rows compares some readings six minutes apart instead of five, which gives nearly the same answer. This rule drops two comparisons: the missing reading's own, and the one five minutes later. After a long gap, the false spikes by rows partly stand in for the ones nobody saw.
- **The outage days can't be counted by any rule.** They have at most 75 of the 385 comparisons. The refill (`summer-gap-rebuild-2026-10-29.md`) is their fix.
- **Dropping doubled readings alone** changes 12 stored days: 04-02 from 66 to 60, nearer the 57 its backfilled set gives alone, and 11 others by 1. The owner chose to leave those too.

## Goal (as it was)

A missing or doubled reading no longer adds to, or hides from, a day's spike counts. The measurements above show that the first half doesn't hold: this rule hides more.

## Today

`countRatioSpikes` and `countIvSpikes` in `api/_lib/build-features-monitor.ts` compare reading `i` with reading `i - 5`. That is five minutes only when no reading is missing and none is doubled.

- **A gap adds spikes.** With 30 minutes missing, the five readings after the gap are compared with readings from half an hour earlier, so a slow drift counts up to five times.
- **Doubled readings hide them.** On 2026-04-02 the table holds 737 readings, a backfilled set (stamped with the tick's minute) and a live set (stamped with the write time). Five rows back is about two and a half minutes.

Three columns of `training_features` come from these functions:

| Column                 | Function                                  | Readings                            |
| ---------------------- | ----------------------------------------- | ----------------------------------- |
| `pcr_spike_count`      | `countRatioSpikes`                        | `flow_ratio_monitor`, the whole day |
| `pcr_spike_count_10ct` | `countRatioSpikes` in `pcrFeaturesAt10ct` | the same, by 10:00 CT               |
| `iv_spike_count`       | `countIvSpikes`                           | `iv_monitor`, the whole day         |

**Who reads the columns.** `pcr_spike_count_10ct` is an input of `ml/src/clustering.py` and `ml/src/phase2_early.py` (`PCR_10CT_FEATURES`). `pcr_spike_count` and `iv_spike_count` are in `IV_PCR_FEATURES`, which only `ml/src/eda.py` reads. `git grep` for the three names over `api`, `src`, `ml/src`, `scripts` and `nightly` found no alert, score or panel that reads them. The nightly stored-values check reads every column of `training_features` but five (`nightly/src/stored_values_tables.py`), these three included.

## Owner decision (2027-01-01, 02:30 CT)

"Keep it, fix gaps only": one jump that holds still adds about five, once for each minute it stays five minutes new. The number means "minutes the ratio was moving fast", about 54 a day (the 184 days outside the outage). The descriptions that call it a number of spikes are corrected. Only the roughly 50 of 217 stored days with missing or doubled readings change.

Rejected: count each jump once (about 10 a day; nearly every stored day changes).

## The rule

1. **Doubled readings become one.** Readings with no value are dropped. Then a reading that another follows less than 30 s later is dropped, so the later of the two stays.
2. **Each reading is compared with the one nearest to five minutes before it,** at most 30 s off; on a tie, the later of the two. If there is none, the reading counts for nothing. It is never compared with one further away instead.
3. **The thresholds are unchanged:** `|ratio - earlier ratio| >= RATIO_DELTA_MIN` (0.7); for IV, `volatility - earlier volatility >= IV_JUMP_MIN` (0.01) and, when both prices are known, `|price - earlier price| < IV_PRICE_MAX_MOVE` (5).

One helper sorts the readings by time, does 1 and 2 for both functions and gives back the pairs. The five minutes are the live alerts' constants, `ALERT_THRESHOLDS.RATIO_LOOKBACK_MINUTES` and `IV_LOOKBACK_MINUTES`. The 30 s is one constant for both steps. `pcrFeaturesAt10ct` cuts first and passes only the readings by the cut, so a later reading can neither be compared with a morning one nor drop it.

**Why 30 s.** The job writes one reading a minute, so half a minute either way finds the reading five back when it exists. When it is missing, its neighbors are about 60 s off and can't stand in for it.

**Why the write time and not the clock minute.** An earlier version of this rule kept one reading per clock minute. The write time isn't tied to the minute: on the saved last write of each day (197 days to 12-02), 50 of the 65 days from September on fall at :50 or later, up to :57. A run that is a few seconds slow then lands in the next minute, one minute is left empty, and two comparisons are lost on a day with nothing missing.

**Tried on made-up days** (`docs/tmp/spike-count-clock/simulate.mjs`, untracked; 200 days a row, about 20 spikes a day, the job's 0 to 8 s jitter):

| Case                                                                                                 | Result                                                                                       |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Complete days, job starting at nine different seconds, with and without 3% slow fetches (3,600 days) | the count by rows on all but 1 day, which is off by 1                                        |
| The same days, one reading per clock minute                                                          | differs on 189 to 196 of 200 days for a start at :52 or :55                                  |
| Doubled days, live set at seven different seconds                                                    | within 0.3 a day of either set alone                                                         |
| Doubled days without step 1                                                                          | nearly twice the count                                                                       |
| 30 minutes missing                                                                                   | the count of the pairs that have both ends; not the full day's count, which was not compared |

**What stays:** a day with no pair counts 0. `pcr_spike_count_10ct` still needs `MIN_PCR_ROWS_10CT` readings, and `iv_spike_count` still needs `coversSession`. `countRatioSpikes`'s guard for fewer than 6 rows goes, because the rule no longer counts rows.

### Measured on every stored reading, 2027-01-01

Task 1, run at 15:57 CT: `docs/tmp/spike-count-clock/measure.ts` (untracked) over `flow_ratio_monitor.json`, `iv_monitor.json` and `stored.json`, exported read-only from production. It runs today's functions and a throwaway copy of this rule.

|                                                  | By rows (stored) | This rule | Days that differ | Largest change  |
| ------------------------------------------------ | ---------------- | --------- | ---------------- | --------------- |
| `pcr_spike_count`, 217 days                      | 10,275           | 10,025    | 50               | 36 to 9 (08-25) |
| `pcr_spike_count_10ct`, 185 days                 | 3,848            | 3,835     | 15               | 2               |
| `iv_spike_count`, 19 days that cover the session | 30               | 30        | 0                | none            |

- Today's functions give the stored value on every day of all three columns.
- **Complete days:** 106 days have no space over 90 s between readings and no two less than 30 s apart. None of them differs.
- **Outage days** (33, 07-22 to 09-04): 263 stored, 55 by this rule. They are 24 of the 50 days that differ.
- **04-02:** 66 stored, 60 by this rule. The 390 backfilled readings run 08:30 to 14:59 CT and the 347 live ones 08:25 to 15:05 CT, with holes. Over the minutes both cover, the backfilled set alone gives 57, the live set alone 38 and the two together 56.
- **The other 25 days that differ** move by 1 to 4.
- **Readings less than 30 s apart:** 337 on 04-02; 63 on 41 other days, 1 to 4 a day. In 15 of the 63 the first reading came late, over 70 s after the one before it. In the rest a second reading stands beside a normal one; why it was written was not traced.
- **Readings with no partner:** 1,232 of 72,572 on the 184 days outside the outage. 920 of them are each day's first five.
- **Write seconds:** :00 on every backfilled day (to 04-01). Live, the median second of a month runs from :10.7 (July) to :52.4 (September on), and the 99th percentile reaches :56.5.
- **The last 30 sessions** (from 11-18): one day differs, by 1.

### Known limits

- **A day with many holes gets a low count.** It counts what was seen, not what happened. The outage days keep their low counts until `summer-gap-rebuild-2026-10-29.md` refills them (phase 3) and rebuilds their features (phase 6). That refill can't run yet: `backfill-flow-ratio.mjs` first needs the changes in `2026-11-05-summer-gap-phase3-retrofits.md`.
- **One missing minute costs two comparisons,** its own and the one five minutes later, so such a day can lose two minutes of a fast move.
- **A run that writes 30 s or more off its usual second** can lose its comparisons, or drop the reading beside it.
- **A doubled day whose two sets are about 30 s apart** can switch between the sets. On made-up days that moved the count by 0.3 or less on average. The only doubled day is 04-02, where the live set has a median second of :12 and 5% of it is at :50 or later. There the two together give 56 and the backfilled set alone 57.
- **The live alerts pair differently.** `detectRatioSurge` and `detectRatioROC` in `api/cron/monitor-flow-ratio.ts` are not part of this change.

## Tasks

Tasks 2 and 3 were not built.

### Task 1: measure the rule on the stored readings. Done 2027-01-01

Results above. The limits set before the run, and how it came out:

- Stop and ask the owner if more than 60 of the 217 days change: 50 do.
- Stop and ask the owner if a day outside 07-22 to 09-04, other than 04-02, moves by more than 5: the most is 4.
- The rule is wrong if a complete day changes by more than 1: none changes.

### Task 2: the rule (code)

- `api/_lib/build-features-monitor.ts`: the helper, both functions, their comments and `pcrFeaturesAt10ct`'s ("it compares reading i with reading i - 5" is no longer true). Export both functions for Task 3.
- `api/__tests__/build-features-monitor.test.ts`, test first:
  - a gap with a slow drift counts 0 (today 5);
  - a jump across a gap counts nothing for the readings with no pair;
  - one missing reading costs one comparison;
  - a doubled day counts what its later set counts alone;
  - write times that straddle the minute (:58, then 1:02, then 1:59) change nothing;
  - a reading 29 s before the next is dropped and one 30 s before it is kept; a pair 30 s off five minutes counts and one 31 s off doesn't;
  - a reading with no value neither pairs nor drops the one before it;
  - a reading just after the 10:00 CT cut doesn't drop the last one before it;
  - readings out of order give the same count;
  - the same for IV, with the price rule.
- **Four existing tests change,** because their fixtures assume rows:
  - `returns pcr_spike_count 0 when fewer than 6 rows`: its two readings are five minutes and 0.7 apart, which is a spike by the clock. It becomes a test that a day with no pair counts 0.
  - `counts spikes only before the cut` and `orders the readings by time before it takes the open and the spikes`: `morningRows` puts its readings two minutes apart, so none has one five minutes before it. The fixture goes to one a minute and keeps both tests' meaning.
  - `uses only readings at or before 10:00 CT` shares that fixture, and its late reading is exactly 30 s after the cut, on the rule's edge. It moves to a full minute after.
- `api/_lib/plot-analysis-prompts.ts` and its test, in these terms:
  - `pcr_spike_count` and `pcr_spike_count_10ct`: minutes in which the put/call ratio was 0.7 or more away from its value five minutes earlier, up or down. One jump that holds counts about five times.
  - `iv_spike_count`: minutes in which IV was at least 1 vol point above its value five minutes earlier while SPX moved less than 5 points.
- `ml/README.md` and `docs/ARCHITECTURE.md` only where their words say otherwise.
- Run the built functions over Task 1's files, IV included. They must give the table under "Measured on every stored reading", day for day.

### Task 3: the repair tool

`scripts/repair-spike-counts.ts` with `scripts/_lib/spike-counts.ts` and its pglite test, on the template of `repair-iv-single-reading.ts` (`repair-files.ts`, `db-host.ts`): a dry run writes a plan, `--apply --plan` writes a backup and then one UPDATE, `--undo-file` restores.

- It plans `pcr_spike_count` and `pcr_spike_count_10ct` with the exported functions over each date's stored readings, and lists only the dates where a value differs.
- It leaves `iv_spike_count` alone: no stored day changes.
- Its first dry run should list the 50 days and 15 days of Task 1, plus any session since. A different list means the built rule is not the measured one.
- It changes a number to a number and never fills or clears a null. A date whose stored value is null where the recount gives one is listed, not written.
- A row is written only while it still holds the old values.
- It refuses 08:15 to 15:30 CT on a weekday and 18:00 to 05:00 CT, with `refuseWindow` from `scripts/_lib/etf-tide-repair.ts`.

Why not `repair-morning-features.ts`: it plans 24 columns, so it would mix other differences into this repair, and it does not cover `pcr_spike_count`.

### After the deploy

1. A dry run. Three dates are checked by hand against their readings: 04-02, 08-25 and one other day.
2. `--apply`, then a second dry run that lists no date.
3. No entry in `nightly/src/stored_values_accepted.py`: the nightly check takes normal from a column's last 30 sessions, and one of those changes, by 1.

The repair runs after the deploy. Before it, the daily build, or the rebuild of an earlier day after a net-flow repair (`repairedDaysToRebuild`), could store a count by the old rule again.

## Open questions

1. **Outage days keep a low count until the refill.** Settled by the withdrawal: the stored counts stay until then. An earlier version said 9 for 08-25 is nearer the truth than 36. That is wrong: cut with that day's holes, complete days end 54 off by this rule and 42 off by rows.
2. **The two research models.** Their input moves by at most 2, on 15 of 185 days. Default: no special rerun. Their next ordinary run reads the repaired values.
3. **The live IV feed.** Withdrawn with the rule: Task 11 keeps the text it had. Task 11 of `2026-12-28-uw-iv-capture.md` will give the builder one row per minute, where a minute with no new value carries the last one, at most 5 minutes old. So an IV comparison there can span up to 10 minutes. Whether carried rows belong in the count depends on how often the feed sends a value, which is not known before its first session (Monday 01-04). Default: Task 11 decides it from the first five live sessions. If each has a fresh value in at least 90% of its minutes, carried rows are left out, which loses at most about a fifth of the comparisons. If not, they stay in.
