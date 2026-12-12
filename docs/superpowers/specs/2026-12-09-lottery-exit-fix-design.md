# Lottery flow-inversion exit: no hindsight, sell at the bid (design)

**Date:** 2026-12-09. **Decisions:** owner, 2026-12-08 ("yeah, lets do that"): a causal
exit rule, bid pricing in the same recompute, and the before-and-after ticker list shown to
the owner before anything is written. Owner, 2026-12-09 ("yes, turn live updates on too"): the
ticker list goes live again (Phase 3). Source: the ML audit of 2026-12-07, finding L1.

**As built (2026-12-11).** The new rule ships for alerts from 2026-12-11 on. Owner, that
morning: "ship the new exit rule now and don't worry about past results", so Phase 2's
recompute of the past is not run and earlier alerts keep the old rule's values
(`NEW_RULE_FROM` in `scripts/enrich_lottery_outcomes.py`). Neither refit counts an old-rule
value: a ticker gets a rating again at 10 new values in its window, and the weights refit
rejects its candidates for about 30 new-rule sessions (about 2027-01-26), because its training
and shadow evaluation count only fires from `NEW_RULE_FROM` on (the phase 4 plan's status note
says more).

## Goal

Make `realized_flow_inversion_pct` a return a person could have earned, because ticker
hiding, the score bonus and the score-weights refit all learn from it.

## The problem

The value is written by one function, `simulate_flow_inversion` in
`scripts/enrich_lottery_outcomes.py`. It sees the future in two ways and prices the sale too
well:

1. **It picks the peak with hindsight.** It scans the matched-side flow from the alert to
   15:00 CT, finds the single biggest peak of that whole stretch, and sells at the rollover
   after it. At 10:40 nobody knows that 13:00 will hold the day's biggest peak.
2. **It sells inside the minute that gave the signal.** A flow row covers one minute and is
   known only when that minute ends. The sale is priced from that same minute.
3. **It sells at the NBBO mid.** A person sells at the bid.

It also drops fires by hindsight. A fire whose flow never peaks gets no value at all. It then
leaves the ticker's win rate, and the weights refit scores it on the day's last trade instead.

**Example.** A call alert fires at 10:00. Call flow climbs to +$2.0M by 10:40, slips to
+$1.7M by 10:48, then runs to +$5.0M at 13:00 and rolls over. Today's rule sells about 13:06
at the mid, because it already knows 13:00 was the top. The new rule sells at 10:47 at the
bid: by then the flow has been below where it was 5 minutes earlier for 3 minutes in a row,
and that rollover is all anyone can see.

**Size.** On the 283,466 fires from 2026-09-08 to 2026-11-13, the value averages +6.1%,
against −3.5% for holding to the last trade. How much of that gap is hindsight is what Phase
1 measures.

### A correction to what the owner was told on 12-08

Recomputing the values does **not** by itself change which tickers are hidden. The live list
(`lottery_ticker_stats`) has been frozen since 2026-06-17, and the nightly refit of it only
reports (`PROMOTE_TO_LIVE = false` in `api/cron/refit-lottery-ticker-stats.ts`). Turning it
on is a second switch, so it is its own phase. The owner approved it on 2026-12-09.

## Non-goals

- **The entry price, unless the owner changes it at the gate.** Returns stay measured from the
  fire's recorded entry, the next print after the trigger print. That print comes a median
  0.17 seconds later, but the alert reaches the screen about 43 seconds after the trigger
  (245 for the slowest tenth), and a buyer then pays the ask. So values stay optimistic. Phase
  1 measures by how much.
- **The other exit columns**, including the two definitions of `realized_trail30_10_pct`
  (audit finding E1).
- **The refit's own numbers**: a win at +50%, the 21 and 90 day windows, the floor of 10, the
  quintile bonuses.
- **Promoting any score weights.** `PROMOTION_ENABLED` stays off.
- **Renaming** the column, the API field or the "flow-inversion" chip.
- **The live "Flow Inverted ⚠" badge** (`src/utils/flow-inverted.ts`). It compares flow now
  with flow at the alert and shares nothing with this rule.

## The new rule

For one fire: the trigger time `T`, the entry time `E` (the next print, at or after `T`) and
the entry price.

### Flow

- Rows come from `net_flow_per_ticker_history` through `load_matched_flow`, unchanged: net
  call premium for a call, net put premium for a put, one row a minute.
- A row stamped `m` covers `m` to `m + 60 s` and **counts as known at `m + 60 s`**. The fetch
  keeps 08:30 to 14:59 CT, which fits a minute-start stamp. Phase 1 checks this against the
  tape before anything else, because the whole rule rests on it.
- The series is every minute from the first one starting at or after `T` through 14:59 CT. A
  minute with no row counts as zero flow. The alert's own minute is left out, since part of
  it came before the alert.
- `C[0] = 0` is the alert. `C[j]` is the running total after minute `j`.

### The sell signal

At the end of minute `j`, the peak so far is point `k`, the latest highest point of
`C[0..j]`. Sell at the first `j` where all of these hold:

| #   | Condition                                                                                           | Default     |
| --- | --------------------------------------------------------------------------------------------------- | ----------- |
| 1   | **Sustained:** for each of the last `PERSIST` minutes `q`, `C[q] < C[q − WINDOW]`, `q − WINDOW ≥ k` | 3 and 5 min |
| 2   | **Big enough:** `C[k] − C[j] ≥ DROP × (max − min of C[0..j])`                                       | 5%          |
| 3   | **Not too early:** `j ≥ GRACE`                                                                      | 0 min       |
| 4   | **Trigger counts as a peak:** if off, `C[k] > 0` is also needed                                     | on          |
| 5   | **You could own it:** the end of minute `j` is at or after `S`                                      | always      |

`S` is when the alert reached the screen: the later of `E` and the row's `inserted_at`, or
just `E` for a rebuilt fire (one inserted more than 30 minutes after its trigger). Without
condition 5 the rule could sell a contract before the alert for it had appeared.

The first three defaults are today's constants, applied to the flow seen so far. With
condition 4 on, flow that falls straight from the alert is a rollover, and the rule sells.
Today such a fire has no peak and gets no value.

### The sale price

A **usable quote** is a print the loader keeps (not cancelled, price above 0) whose bid and
ask are finite, with ask above 0 and bid from 0 up to the ask. A zero bid on a print of $0.10
or more is a missing quote and is not usable.

- **On a signal:** the bid of the first usable quote at or after the end of minute `j`, and at
  or before 15:00 CT, with a bid above zero. A zero bid can't be sold into, so the seller
  waits for the next one.
- **No signal, or no such quote:** hold to the close. The price is the bid of the last usable
  quote from `E` to 15:00 CT. **A zero bid there is a 100% loss.**
- **No usable quote from `E` to 15:00 CT:** undefined. The value is NULL and the fire is
  tagged, as today.

Zero bids are real, not bad data. On two days probed (2026-07-15 and 2026-10-20), 1,683 of
the 1,725 zero bids with a real ask were on options trading under 5 cents.

**When the option has stopped trading.** A signal with no quote after it counts as held, not
sold, so its price can be a quote from before the signal. That is a mark of what the holder
had left, and it matters most late in the day: on four days probed (07-15, 09-18, 10-20,
11-06; 22,193 fires), 11.6% of 0DTE fires and 5.0% of the rest had no quote in the last 15
minutes. The mark is fair, if slightly low. Valuing those 0DTE options at what they were worth
in the money moves the average for holding every 0DTE fire to the close from −10.7% to −10.2%.
Phase 1 reports how many signals end this way.

An early close needs no special case: flow and quotes stop by themselves, and the last quote
is the close.

### What has a value

| Case                                             | Today                  | New                    |
| ------------------------------------------------ | ---------------------- | ---------------------- |
| Rollover found                                   | Mid, that minute       | Bid, after that minute |
| Peak, but no rollover after it                   | Mid near the close     | Bid at the close       |
| No peak, flat flow, under 5 flow rows            | NULL                   | Bid at the close       |
| Net flow missing for the ticker and side         | Left for a later night | Left for a later night |
| No chain in the tape, bad entry, no usable quote | NULL, tagged           | NULL, tagged           |

About 5% of fires have no value today, and 59% of those in the last 15 minutes of the session.
Most will gain one, so they join their ticker's win rate.

## What reads the value

| Reader                                                                                                                                     | Effect                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `refit-lottery-ticker-stats` cron                                                                                                          | Shadow report only, until Phase 3                                                                                 |
| `ml/src/lottery_scoring.py` (nightly `lottery-refit`)                                                                                      | Trains and judges candidate weights on the new values                                                             |
| Feed chip and tooltip (`LotteryFinder/types.ts`)                                                                                           | Shows the new value. The tooltip's "+9.8pp uplift, 5x lottery rate" came from the hindsight rule and is rewritten |
| `flow_inversion_timing.py`, `exit_policy_search.py` (nightly derived state)                                                                | Re-derived (Phase 2)                                                                                              |
| `daily_tracker.py`, `feature_audit.py`, `mine_outcome_patterns.py`, `score_lineage_audit.py`, the view `lottery_finder_fires_with_outcome` | Read the column fresh; correct once the history is redone                                                         |

## Phase 1: build the rule and test it on history (no production change)

Everything stays on the branch `lottery-exit-fix`. Nothing is pushed but this spec and the
plan, so the nightly job can't write a new-rule value under the old version number.

1. **The rule.** Add it to `scripts/enrich_lottery_outcomes.py` beside `simulate_flow_inversion`,
   which the study still needs and other scripts import. The old one goes in Phase 2.
   - The key test is **causality**: for random flow and quotes, cutting off all flow after the
     signal minute leaves the signal unchanged, cutting off all quotes after the sale leaves
     the price unchanged, and a sale on a signal never uses a quote from before it.
   - Others: each condition alone, flow that only falls, missing minutes, an alert that
     appears after the first rollover, a rebuilt fire, a zero bid at the signal and at the
     close, a crossed quote, no print after the signal, a fire after the last flow minute, a
     half day.
2. **The study**, `scripts/lottery_exit_study.py`. It imports the rule and the quintile math
   from the enrichment script, never a copy. It reads Neon (after 05:00 CT only) and R2, writes
   nothing to either, and saves to `docs/tmp/lottery-exit-fix/`, which is local and
   gitignored. The outputs hold values computed from Unusual Whales data, and the repo is
   public.

**Two checks come first.** If either fails, the study stops and I fix that before going on.

- _Timestamps._ For 3 busy tickers on 3 days, compare each flow row with the tape's own
  ask-side minus bid-side premium, shifted by −1, 0 and +1 minute. The best match must be 0.
- _Extraction._ Run today's rule on the extracted data for 3 days. It must reproduce the stored
  values, compared only on rows tagged `fulltape`, version 1, from days whose tape has not
  been landed again since.

**Choosing the settings.** Live fires only: those inserted within 30 minutes of their trigger.
The rest were rebuilt later from history, and nobody could have traded them. One entry per
contract per day, the fire with the earliest `trigger_time_ct` (not `alert_seq`). One number
per day, the average return across that day's entries. A setting's score is the mean of those
days divided by their standard deviation.

- Grid, 96 settings: `WINDOW` 5 or 10, `PERSIST` 3 or 5, `DROP` 5%, 10%, 20% or 30%, `GRACE`
  0, 15 or 30, trigger counts as a peak or not.
- **Tune** on the 55 live days from May to 2026-07-22. **Confirm** on 2026-09-08 to
  2026-12-08.
- **The choice, fixed now:** the best setting in the tuning window. The confirm window only
  grades it, beside the defaults, so its numbers there are an honest estimate. If the choice
  does worse than the defaults there, the gate message says so and the owner picks.

The defaults get no head start. A quick simulation has them selling a median of 14 minutes in,
because 5% of the flow's range is a small drop. They act more like a timer than an exit.

Report beside them, in both windows: today's stored value, today's exit times sold at the bid
(so hindsight and the bid are separated), hold to the close at the bid, and sell after 30
minutes at the bid. For each: the average, the median, the share at +50% or better (what the
ticker list counts as a win), the median minutes held, and the share of signals that found no
later quote. These don't affect the choice. If the rule doesn't beat holding to the close, the
report and the tooltip say so.

**The entry, priced the way a person pays.** In the confirm window only, the same rule with the
entry at the ask of the first usable quote at or after `S`. The rule then starts from that quote.
The ticker list is also shown both ways, so the owner can pick the entry price knowing what it
does to the list.

### The owner's gate

One message, with the flips first:

1. **The list.** For each ticker: hidden or shown now (frozen 06-17), under a refit with
   today's rule, and under a refit with the new rule (from each of the two entry prices), with
   its fire counts. The refit with today's rule separates "the list was stale" from "the rule
   was wrong".
2. **What the feed does.** Rows hidden and tier 1 and 2 counts a day under each list, over the
   last 20 sessions, and how many tickers would change sides on a typical day.
3. **Does hiding help?** For each month start with at least 30 sessions in the 90 days before
   it, build the list from those 90 days, then compare hidden and shown tickers over the next
   21 days: average return, one entry per contract, with a 95% interval. If hidden tickers do
   no worse, the list is noise and the owner should know before it is switched on.
4. **The numbers** for the rule against the comparisons above, with both entry prices.

The owner then decides two things:

- **Which entry price** the value is measured from. This comes before the recompute, so the
  values change once. If it is the ask, this spec is amended before Phase 2.
- **Recompute** (Phase 2).

Switching the list on (Phase 3) is already approved and isn't asked again. If "does hiding
help?" comes back no, the message leads with that, so the owner can change the answer.

**Files:** `scripts/enrich_lottery_outcomes.py`, `scripts/test_enrich_lottery_outcomes.py`,
`scripts/lottery_exit_study.py` (new), `scripts/test_lottery_exit_study.py` (new).
**Size:** one day, plus the study run.

## Phase 2: recompute (after the owner's yes)

### Making history work again

`INVERSION_VERSION` goes from 1 to 2. On its own that redoes nothing, because the pass only
fills blanks. Like the outcome pass, the work set becomes per-source, and version-gated for the
Full Tape:

```sql
(inversion_version IS NULL OR inversion_version < 2)
```

- **The parentheses matter.** The test is always joined to others with `AND`, so without them
  each day's run would pick up every old fire in the table. The version is written into the text, not
  passed as a parameter, because `enrich_step.py` drops it into a query of its own.
- The same test guards both writes. A priced fire gets the new value, source and version. An
  undefined one gets a **NULL value**, source and version, so no old-rule value survives a
  tape pass.
- Bot-EOD stays fill-only, as today.
- **A day that would lose values is refused.** Before writing, the pass counts the fires that
  hold a value now and would be undefined. If they are more than 5% of the day's fires that
  hold one, it writes nothing and raises, so the nightly counts a failed day and stops after
  three. Without this, a tape the code misreads would blank good history. A new session can't
  trip it, because its fires hold no value yet.
- `enrich_step.py`'s `inversions_resolved` counts the fires outside the work set, so it follows
  by itself once its import is updated. A day with only version 1 values then counts as fresh,
  which is right: a broken pass on it is caught.
- A fire whose net flow is missing keeps its old value and version. Such a date is not listed
  as work, so it can't loop.

No migration: the version column is a SMALLINT whose CHECK asks only for above 0.

### Keeping the two rules apart while history drains

Neither refit may learn from a version 1 value:

- `readTickerWindowCounts` (the TypeScript refit) and its Python twin
  `refit_ticker_inversion_stats` count only rows with `inversion_version = 2`. Until the first
  night is done, the shadow report has almost no rows. That is expected, and it raises nothing.
- `lottery_scoring.py`'s training population adds
  `(inversion_version = 2 OR realized_flow_inversion_pct IS NULL)`. A fire with no value still
  scores on `realized_eod_pct`, which is the owner's rule of 2026-05-22 ("NULL outcome → eod
  proxy"). Far fewer fires will need it. As built (2026-12-12): fires dated before 2026-12-11
  are no longer in the weights population at all, by the `NEW_RULE_FROM` floor in
  `ml/src/lottery_scoring.py`, so only fires from that date on can fall back.

The constant 2 lives in three places (enrichment script, TypeScript refit,
`lottery_scoring.py`); a test fails when they differ. The two research reports that read the
same population (`mine_outcome_patterns.py`, `score_lineage_audit.py`) are left alone: they mix
the rules for the two nights of the recompute and nothing acts on them.

### Nightly derived state

- `flow_inversion_timing.py` re-runs the rule: pass it the new inputs and raise
  `DERIVE_VERSION` to 2.
- `exit_policy_search.py`: **remove the `flow_inv_or_trail50_15` policy.** It guesses the exit
  minute by finding the trade price nearest to the stored return. With a bid price that match
  means nothing. Raise `DERIVE_VERSION` to 2 and drop the inversion column from its day
  fingerprint, which only that policy needed.

### Retired

`scripts/tune_flow_inversion.py` and its `make tune` target, runbook section, CI filter entry
and test. It holds its own copy of the hindsight rule, and the files it reads no longer exist.

### The day it ships (after 15:00 CT)

1. **Back up** id, value, source and version for every fire to a new R2 key,
   `backups/lottery-flow-inversion/{date}-v1.parquet`, and read it back. Nothing is
   overwritten.
2. **Dry-run two days** (`--r2 --select all --dry-run --date`): a recent one, and one from
   January to April, whose tape files store prices in another format. The share that would lose
   a value must be under 5% on both. Check two fires by hand, from the study's per-fire output,
   against their flow and quotes: the signal minute, the quote, the return.
3. **Push.** `scripts/enrich_lottery_outcomes.py` is in the nightly image, so the push waits
   for 15:00 CT and stays outside 07:15 to 12:30 UTC. Steps 1 and 2 read Neon, so they end
   before it sleeps at 18:00 CT.
4. **Watch two nights.** Newest days go first, so the 90 days the refits read are done on the
   first night. November's backfill took about 55 s a day for 178 days; about 205 days at that
   pace is 3.1 hours, against roughly 2.9 a night for this step.
   - Expected and harmless: `nightly step partial` for `enrich-outcomes` after night 1, and for
     `research-derive` for a few nights.
5. **Verify.** Every fire on 3 days equals the study's value. No version 1 rows are left except
   fires with missing net flow. No new Sentry issue.
6. **Reject every weights candidate built before step 5**, with the reason `label_changed`. It
   learned from old or half-redone values. None can go live meanwhile, because promotion is
   off. A line in the phase 4 plan says no version built before this day may be promoted.

**Undo:** revert the commits and push. Restore value, source and version from the backup by
id. Then blank all three on any version 2 fire that isn't in the backup, so the old rule
fills it again.

**Files**, one commit a group, all pushed together:

- _Retired:_ `scripts/tune_flow_inversion.py`, `scripts/test_bot_eod_parquet_dir.py`,
  `scripts/test_research_flow_window.py`, `Makefile`, `docs/lottery-pipeline-runbook.md`,
  `scripts/README.md`, `.github/workflows/ci.yml`
- _Nightly reports:_ `scripts/flow_inversion_timing.py`, `scripts/exit_policy_search.py`,
  `scripts/test_policy_timing_derive.py`, `scripts/test_research_flow_window.py`
- _Rule and work set_ (the old rule's functions, `find_prominent_peaks`, `_exit_at_or_after`
  and `resample_minute_mid` among them, are deleted here): `scripts/enrich_lottery_outcomes.py`,
  `scripts/test_enrich_lottery_outcomes.py`, `scripts/test_enrich_provenance.py`,
  `nightly/src/enrich_step.py`, `nightly/tests/test_enrich_step.py`, `nightly/README.md`
- _Refits:_ `api/_lib/lottery-ticker-refit.ts` and its test, `ml/src/lottery_scoring.py` and
  its test
- _Feed text:_ `src/components/LotteryFinder/types.ts` and its test, the comment in
  `LotteryRow.tsx:265`, and the wording in `index.tsx:85` and `:1484`
- _Backup and undo:_ `scripts/lottery_exit_backup.py` (new) and its test

**Size:** one day, then two nights of watching.

## Phase 3: switch the ticker list on (approved 2026-12-09)

It runs as soon as Phase 2 is verified, never before: a run now would put rankings built on
the hindsight values live.

Back up `lottery_ticker_stats` to R2 first: the frozen list can't be rebuilt. Then set
`PROMOTE_TO_LIVE = true` and rewrite the cron's header. From then on the list refreshes every
weekday at 23:55 UTC (17:55 CT in winter, 18:55 in summer). `writeLiveTickerStats` already
refuses a run that would clear more tickers than it keeps.

**It changes more than tomorrow's feed.** The feed joins each alert to its ticker's current
quintile, so every refresh can move a past alert to another tier, or bring back one that was
hidden. Hiding is gentler: a ticker once shown on a day stays shown on that day for a week
(`lottery_kept_tickers`, `KEPT_RETENTION_DAYS` = 7), so only older alerts can disappear. The
refresh also moves the tier 1 share that the weights gate checks.

Check after the first run: the live list matches a fresh computation, and the daily
`lottery_ticker_stats stale` warning stops.

**Files:** `api/cron/refit-lottery-ticker-stats.ts` and its test. **Size:** an hour.

## Data dependencies

- `net_flow_per_ticker_history`, `lottery_finder_fires` (Neon). No migration, no new table, no
  new environment variable.
- `fulltape/{date}-fulltape.parquet` (R2, read), new `backups/` objects (R2, write).
- No new API calls.

## Thresholds and constants

| Name                                                  | Value                               | From                               |
| ----------------------------------------------------- | ----------------------------------- | ---------------------------------- |
| `WINDOW`, `PERSIST`, `DROP`, `GRACE`, trigger-as-peak | 5 min, 3 min, 5%, 0 min, on         | Today's constants; Phase 1 tests   |
| Flow row known after                                  | 60 s                                | Minute-start stamp; Phase 1 checks |
| Session end                                           | 15:00 CT                            | Unchanged (`EOD_CT_HOUR`)          |
| Zero bid is a missing quote at                        | print price of $0.10 or more        | The two-day tape probe             |
| Tune / confirm windows                                | May to 07-22 / 09-08 to 12-08       | Live fires only; none in between   |
| Live fire                                             | inserted ≤ 30 min after its trigger | Longest live lag seen: 9 minutes   |
| Values a day may lose                                 | 5% of those it holds                | This spec; Phase 2 dry run checks  |
| `INVERSION_VERSION`                                   | 2                                   | This spec                          |

## Known limits

- **Late prints.** The flow is fetched after the close (21:25 UTC), with late prints folded in,
  so it can differ slightly from what was visible live.
- **Quotes exist only on prints.** Between prints the bid is unknown, so a sale happens at the
  next print, not at the signal's exact second.
- **The label is still one exit rule.** It answers "what would this rule have earned", not
  "what is the best exit".

## Open questions

1. **Answered, owner, 2026-12-10 ("yes, redo the past results"):** recompute. (Switching the list
   on was answered 2026-12-09: yes.)
2. **Answered, owner, 2026-12-10 ("use the recorded price"):** returns are measured from the
   recorded entry. Phase 2 goes ahead on this spec as written.
3. **Owner, at the gate:** tickers with no row in the frozen list (33 of 84) can never be
   hidden, because the refit only updates existing rows. Default: leave it that way. The owner
   was told on 2026-12-10 and didn't object.

**What Phase 1 found (2026-12-10).** "Does hiding help?" came back **no**, so Phase 3 is asked
again before it runs. Chosen settings: `WINDOW` 5, `PERSIST` 5, `DROP` 30%, `GRACE` 30, trigger
counts as a peak. In the confirm window they average −2.8% an entry, against −3.3% for the
defaults and −2.6% for holding to the close: the rule doesn't beat holding. Today's stored value
averages +10.0% there.
