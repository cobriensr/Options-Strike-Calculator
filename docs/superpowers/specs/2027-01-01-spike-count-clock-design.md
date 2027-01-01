# Spike counts compare by the clock, not by rows

**Goal:** a missing or doubled reading no longer adds to, or hides from, a day's spike counts.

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

| Case                                                                                                 | Result                                                      |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Complete days, job starting at nine different seconds, with and without 3% slow fetches (3,600 days) | the count by rows on all but 1 day, which is off by 1       |
| The same days, one reading per clock minute                                                          | differs on 189 to 196 of 200 days for a start at :52 or :55 |
| Doubled days, live set at seven different seconds                                                    | within 0.3 a day of either set alone                        |
| Doubled days without step 1                                                                          | nearly twice the count                                      |
| 30 minutes missing                                                                                   | the count of the pairs that have both ends, on every day    |

**What stays:** a day with no pair counts 0. `pcr_spike_count_10ct` still needs `MIN_PCR_ROWS_10CT` readings, and `iv_spike_count` still needs `coversSession`. `countRatioSpikes`'s guard for fewer than 6 rows goes, because the rule no longer counts rows.

### Measured on production, 2026-12-31 (read-only)

These figures are step 2 and step 3 alone, in SQL over all 217 days of `flow_ratio_monitor`, without step 1. Step 1 changes a day only where two readings are less than 30 s apart.

|                        | By rows (stored) | By the clock | Days that differ |
| ---------------------- | ---------------- | ------------ | ---------------- |
| `pcr_spike_count`      | 10,275           | 10,072       | 48 of 217        |
| `pcr_spike_count_10ct` | 3,848            | 3,838        | 15 of 185        |

- The recount by rows equals the stored value on every day, so the SQL reads the column the way the code does.
- 364 of the 10,275 reached back more than 330 s. 249 of them are on 24 of the 33 outage days (07-22 to 09-04).
- On the outage days together: 263 stored, 55 by the clock. On 08-25: 36 and 9.
- On 04-02: 66 stored, 98 by the clock, which still counts both sets. Step 1 is for this.
- `iv_spike_count`: none of its 30 counted spikes reached back more than 330 s.

**Not measured yet: the rule with step 1.** The raw readings are not on disk, and the owner's rule is no Neon query from 18:00 to 05:00 CT. Task 1 measures it, before any code.

### Known limits

- **A day with many holes gets a low count.** It counts what was seen, not what happened. The outage days keep their low counts until `summer-gap-rebuild-2026-10-29.md` refills them (phase 3) and rebuilds their features (phase 6). That refill can't run yet: `backfill-flow-ratio.mjs` first needs the changes in `2026-11-05-summer-gap-phase3-retrofits.md`.
- **One missing minute costs one comparison,** so such a day can lose one minute of a fast move.
- **A run that writes 30 s or more off its usual second** can lose its comparisons, or drop the reading beside it.
- **A doubled day whose two sets are about 30 s apart** can switch between the sets. On made-up days that moved the count by 0.3 or less on average. The only doubled day known, 04-02, has them about 12 s apart.
- **The live alerts pair differently.** `detectRatioSurge` and `detectRatioROC` in `api/cron/monitor-flow-ratio.ts` are not part of this change.

## Tasks

### Task 1: measure the rule on the stored readings (read-only, before any code)

The export is the only part that waits for 05:00 CT. It writes `flow_ratio_monitor` (date, timestamp, ratio), `iv_monitor` (date, timestamp, volatility, spx_price) and the three stored columns to `docs/tmp/spike-count-clock/` (untracked).

Run today's functions and a throwaway copy of the new ones over the files, IV only where `coversSession` holds, and write into this spec:

- the totals and the days that differ for each column, and the largest change;
- every **complete day** that differs: one with no space over 90 s between readings and no two less than 30 s apart. There should be none;
- each day with two readings less than 30 s apart, and how many, for both tables;
- each month's range of write seconds;
- 04-02 against each of its two sets alone, over the minutes both cover;
- how many readings of the 184 days outside the outage have none five minutes before;
- whether any day's `iv_spike_count` changes;
- how many of the last 30 sessions change.

**Stop and ask the owner** if more than 60 of the 217 days change, or if any day outside 07-22 to 09-04, other than 04-02, moves by more than 5. Both would contradict what the owner was told. If a complete day changes by more than 1, the rule is wrong: fix it and measure again before Task 2.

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
- Run the built functions over Task 1's files. They must give Task 1's numbers.

### Task 3: the repair tool

`scripts/repair-spike-counts.ts` with `scripts/_lib/spike-counts.ts` and its pglite test, on the template of `repair-iv-single-reading.ts` (`repair-files.ts`, `db-host.ts`): a dry run writes a plan, `--apply --plan` writes a backup and then one UPDATE, `--undo-file` restores.

- It plans `pcr_spike_count` and `pcr_spike_count_10ct` with the exported functions over each date's stored readings, and lists only the dates where a value differs.
- If Task 1 finds a day whose `iv_spike_count` changes, the tool covers that column too, only on dates that pass `coversSession`. `2026-12-28-uw-iv-capture.md` repairs only the one-reading dates, so nothing else would.
- It changes a number to a number and never fills or clears a null. A date whose stored value is null where the recount gives one is listed, not written.
- A row is written only while it still holds the old values.
- It refuses 08:15 to 15:30 CT on a weekday and 18:00 to 05:00 CT, with `refuseWindow` from `scripts/_lib/etf-tide-repair.ts`.

Why not `repair-morning-features.ts`: it plans 24 columns, so it would mix other differences into this repair, and it does not cover `pcr_spike_count`.

### After the deploy

1. A dry run. Three dates are checked by hand against their readings: 04-02, 08-25 and one other day.
2. `--apply`, then a second dry run that lists no date.
3. The nightly stored-values check takes normal from a column's last 30 sessions. If Task 1 finds that more than three of those change, each repaired column gets a `Restart` in `nightly/src/stored_values_accepted.py`, in that service's push window. Otherwise it needs none.

The repair runs after the deploy. Before it, the daily build, or the rebuild of an earlier day after a net-flow repair (`repairedDaysToRebuild`), could store a count by the old rule again.

## Open questions

1. **Outage days keep a low count until the refill.** Default: write them. 9 for 08-25 is nearer the truth than 36.
2. **The two research models.** In the December measurement their input moved by at most 2 on 15 of 185 days; Task 1 restates it. Default: no special rerun. Their next ordinary run reads the repaired values.
3. **The live IV feed.** Task 11 of `2026-12-28-uw-iv-capture.md` will give the builder one row per minute, where a minute with no new value carries the last one, at most 5 minutes old. So an IV comparison there can span up to 10 minutes. Whether carried rows belong in the count depends on how often the feed sends a value, which is not known before its first session (Monday 01-04). Default: Task 11 decides it from the first five live sessions. If each has a fresh value in at least 90% of its minutes, carried rows are left out, which loses at most about a fifth of the comparisons. If not, they stay in.
