# Study plans

A plan fixes what a study's test depends on, before the results that count are
computed. It is a YAML file at `ml/plans/{study}/{plan_id}.yaml`. The owner signs
it and locks it into the research ledger, where it can never be changed or removed.

Why: a study that tries 14 exit rules on 40 trades each can report one that won 29
of 40 (72%). If every rule's true win rate is 50%, luck alone gives at least one of
14 rules that many wins only 4.4% of the time. At a true 60% it happens 64% of the
time. Nobody can judge the 72% without knowing both the 14 and the base rate, so the
plan writes both down first.

[`_template.yaml`](_template.yaml) is a complete, valid plan for a made-up study. It
tries 14 new exit rules against the rule in use. Copy it, then change every value.

## What a plan's text may hold

The file is read strictly, so that it says what it looks like it says.

- Every key is written once. No anchors (`&a`), aliases (`*a`), merge keys (`<<`) or
  tags (`!!str`).
- Numbers are plain decimals: `40`, `-0.5`, `1.0e+5`. Not `010` (YAML reads it as 8),
  `1:30` (90), `1_000`, `.5`, `.nan` or `.inf`. `1e5` and `1.0e5` are refused
  too, because YAML reads them as text. Quote a number to make it text on purpose.
- `true` and `false` are written exactly so. `yes`, `no`, `on` and `off` are refused.
- A date is `2026-03-31`, not quoted and with no time. Inside `params` a date is text,
  so quote it there.

## Fields

Every field is required unless it says otherwise, and no other field is accepted.

| Field                  | What to write                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `study`                | The study's slug, as registered in `research_ledger/registry.py`.                                                                                                                                                                                                                                                                      |
| `plan_id`              | This plan's id: lower-case letters, digits and hyphens, at most 64. It is also the file's name.                                                                                                                                                                                                                                        |
| `supersedes`           | The `plan_id` this plan replaces, or `null`.                                                                                                                                                                                                                                                                                           |
| `why_superseded`       | Why it is replaced. Give it when, and only when, `supersedes` is set.                                                                                                                                                                                                                                                                  |
| `related_studies`      | Slugs of studies that search the same ground. `[]` if none.                                                                                                                                                                                                                                                                            |
| `question`             | The question in plain words.                                                                                                                                                                                                                                                                                                           |
| `hypothesis`           | `statement` in plain words, and `direction: above`. Every verdict rule tests "above", so restate a downward claim, for example as a win rate.                                                                                                                                                                                          |
| `population`           | `description`: the data source and filter. `code_ref`: where the code picks them.                                                                                                                                                                                                                                                      |
| `windows.tune`         | `start` and `end` of the in-sample dates, both included.                                                                                                                                                                                                                                                                               |
| `windows.holdout`      | `start` and `end`, after `tune.end`, or `null`.                                                                                                                                                                                                                                                                                        |
| `windows.forward`      | `n_sessions`: sessions with trades, at least 40. `min_trades`: at least 30. `fill_check`: a name from the list below.                                                                                                                                                                                                                  |
| `outcome`              | `definition` (see below), `exit_policy` (the policy's name), and `threshold_pct` only for `realized-above`.                                                                                                                                                                                                                            |
| `variants`             | `space`: the search space. `max_variants`: every variant a run records, rivals included.                                                                                                                                                                                                                                               |
| `forward_candidates`   | Optional, 1 if left out. How many candidates go to the forward test, at most `max_variants` minus the number of rivals. With no holdout, all of them.                                                                                                                                                                                  |
| `rivals`               | The baselines, each as `variant` and `tuning_budget` (how many settings were tried on it). `[]` if none.                                                                                                                                                                                                                               |
| `budget_asymmetry`     | Required when a `tuning_budget` differs from the number of candidates: say how the tuning was uneven.                                                                                                                                                                                                                                  |
| `seeds`                | Whole numbers from 0. A rule that bootstraps needs one; the verdict uses the first.                                                                                                                                                                                                                                                    |
| `verdict`              | `rule` and exactly that rule's `thresholds` (see below).                                                                                                                                                                                                                                                                               |
| `multiple_comparisons` | `{method: bh}` with an optional `q` between 0 and 1, or `{method: bonferroni}`. Required with more than one candidate; left out means none.                                                                                                                                                                                            |
| `params`               | The run parameters the plan pins, `{}` if none. A confirmatory or forward run must pass each with an equal value.                                                                                                                                                                                                                      |
| `unpinned_params`      | Optional. Names of params a confirmatory or forward run may pass with any value, such as a data folder. Every argument that differs between the confirmatory and the forward run (a mode flag, a window date) goes here, never in `params`. None may also be in `params`. They show in the lock summary.                               |
| `code`                 | The repo paths that define the study; a folder ends in `/`. A path may not hold `\ : * ? [`: for a path that holds one, list the nearest folder above it that holds none (`api/tracker/alerts/` for `api/tracker/alerts/[id]/ack.ts`). Not the shared plumbing in `INFRA_MODULES` (`constants.py`), nor a folder that holds any of it. |

`tune` and `holdout` must both end before the day of the lock (New York date).

The NYSE holiday table (`nightly/src/calendar_nyse.py`) must also reach far enough: `lock` refuses a plan unless the table holds 2 × `n_sessions` sessions after the lock, the most a forward set may walk ([lock check 9](../src/research_ledger/README.md#signing-and-locking-a-plan)). If it doesn't, extend the table on `main` first.

## Outcomes

| `definition`           | Meaning                                        | Verdicts accept it |
| ---------------------- | ---------------------------------------------- | ------------------ |
| `peak-above-entry`     | peak above entry                               | no                 |
| `peak-multiple`        | peak ≥ N×                                      | no                 |
| `realized-nonnegative` | realized exit ≥ 0% under a stated policy       | yes                |
| `realized-above`       | realized exit ≥ +N%, with N as `threshold_pct` | yes                |

A day is a hit when its mean return per trade reaches the outcome's threshold.

## Verdict rules

| `rule`              | Passes when                                                                    | `thresholds`                                              |
| ------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `rate_above`        | the share of days that are hits beats `min_rate`                               | `min_rate` (between 0 and 1), `min_n`                     |
| `mean_return_above` | the mean day return beats `min_mean`                                           | `min_mean`, `min_n`, `block_days`                         |
| `beats_rival`       | the mean, day by day, of the variant's return minus the rival's beats `margin` | `rival` (a listed rival), `margin`, `min_n`, `block_days` |

`min_n` is the fewest days a rule needs before a variant can pass. For `rate_above`
and `mean_return_above` it counts the days the variant traded. For `beats_rival` it
counts the days either side traded, and a side that did not trade scores 0% that day.
So a variant that traded on only 5 days meets `min_n: 40` against a rival that traded
on 40.

`min_n` may not be above `windows.forward.n_sessions`. A forward set usually ends at
that many sessions with trades, so a candidate that needs more days would almost
always fail on too few.

`block_days` is the length of the blocks the bootstrap resamples, and `min_n` must be
at least twice it. Set it at least as long as the runs of days you expect to move
together: the resampling breaks up a longer run, and a rule with no edge can then
pass more often than the test says.

## Fill checks

A forward run waits until the outcomes its study reads are settled. Name the check
for the outcome your study reads:

| `fill_check`                     | The study reads                  | A forward session is complete when every fire that session has |
| -------------------------------- | -------------------------------- | -------------------------------------------------------------- |
| `lottery-trail30-10-settled`     | `realized_trail30_10_pct`        | `outcome_tape_version` 1 or more                               |
| `lottery-hard30m-settled`        | `realized_hard30m_pct`           | `outcome_tape_version` 1 or more                               |
| `lottery-tier50-holdeod-settled` | `realized_tier50_holdeod_pct`    | `outcome_tape_version` 1 or more                               |
| `lottery-eod-settled`            | `realized_eod_pct`               | `outcome_tape_version` 1 or more                               |
| `lottery-flow-inversion-settled` | `realized_flow_inversion_pct`    | `inversion_version` 2 or more                                  |
| `final-at-close`                 | nothing that arrives after 16:00 | (nothing is looked up: a closed session is complete)           |

The fires are the rows of `lottery_finder_fires` for the session, and a session with
no fire is complete. The four `outcome_tape_version` checks run the same query. The
column in the name says what the study reads.

The run asks twice, before the study reads anything and again at its end, and a
session not settled at either time is not complete. A study that reads an export (a
`data_dir` argument) must take it after the tape pass has settled the sessions:
neither query can see an export.

Use `final-at-close` only when nothing the study reads arrives after the close, such
as for a study of where the index closed.

"Settled" is not the same as "has a value":

- The Full Tape pass stamps every fire it examines, one it cannot price included. That
  fire keeps a NULL for good, or the feed's value if it already held one. What a fire
  with no outcome means as a trade is for the study's code to decide.
- A value written the same evening is provisional and carries no stamp, so its session
  waits for the tape pass.
- A fire the flow pass skips for want of net flow stays unstamped, so its session stays
  incomplete.
- A hand-run Bot-EOD pass also writes `inversion_version = 2`, and the tape's flow pass
  then skips that fire. So for the flow column, "settled" means a final value was
  written, not always by the tape.
- A tape day that is landed again has its `outcome_tape_version` cleared, so a settled
  session can become incomplete again. The rows of the counted run stand regardless.

A new fill check is a change to `research_ledger/plan.py` and
`research_ledger/fills.py`.

## The study's files

`lock` reads every `.py` file that `code` names, and the study's entry files, as the
locked commit holds them. It refuses the plan when one of them imports inside a
function or opens `research_run` outside one
([lock check 7](../src/research_ledger/README.md#signing-and-locking-a-plan)). So:

- **Import everything at the top of each file.** An import inside a function, a method
  or a lambda is refused, a standard-library one too.
- **Open `research_run` inside a function,** never at module level or in the
  `if __name__ == "__main__":` block.
- **List in `code` every repo helper the study loads,** so the check reads it too. The
  shared plumbing in `INFRA_MODULES` (such as `ml/src/utils/`) cannot be listed, and
  is not checked.

Why: a confirmatory run compares the code it has loaded when it starts. A module
imported later is compared only at the finish. Say `evaluate()` does
`import my_settings`, a file git ignores: the run reads the held-back days, then fails
its code check, and those days count as seen for every later plan of the family.

## Changing a plan

A locked plan never changes. Write a new plan with a new `plan_id`, set `supersedes`
to the old id and say why. The old plan stays in the family and still counts.
