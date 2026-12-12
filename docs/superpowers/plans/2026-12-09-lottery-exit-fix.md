# Lottery Exit Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `realized_flow_inversion_pct` a return a person could have earned: a causal sell rule, sold at the bid, recomputed over all history, with the ticker list live again at the end.

**Architecture:** Phase 1 adds the new rule beside the old one in `scripts/enrich_lottery_outcomes.py` and tests it on history with a local study script; nothing reaches production. Then the owner decides. Phase 2 makes the new rule the only one, makes the nightly tape pass redo every fire below `INVERSION_VERSION` 2, and keeps the two refits off version 1 values. Phase 3 turns the nightly ticker-list refresh on.

**Tech Stack:** Python 3.14 (numpy, pandas 3, DuckDB over R2, psycopg2, pytest); the Railway `nightly` service; TypeScript on Vercel (vitest).

**Spec:** `docs/superpowers/specs/2026-12-09-lottery-exit-fix-design.md`. Read it first: section "The new rule" is the authority for every rule detail.

## Global Constraints

- Worktree `F:\dev\strike-calculator\.worktrees\lottery-exit-fix`, branch `lottery-exit-fix`. It has no venv: run Python with `F:/dev/strike-calculator/ml/.venv/Scripts/python` (tests: `-m pytest scripts/<file> -q` from the worktree root). Nightly tests run from `nightly/` with `F:/dev/strike-calculator/nightly/.venv/Scripts/python -m pytest -q`.
- **Phase 1 code stays on the branch.** Only the spec and this plan are pushed. Phase 2's commits are pushed together, by the main session, on ship day (Task 12).
- Implementers never push, never connect to Neon or R2, and never read `.env.local`. Only the main session runs the study and the ship-day steps.
- Query Neon only between 05:00 and 18:00 CT: it sleeps overnight. `.env.local` points at production.
- The study writes nothing to Neon or R2. Its output goes to `docs/tmp/lottery-exit-fix/` (gitignored): the repo is public and the values come from Unusual Whales data.
- Rule values, verbatim from the spec: `WINDOW` 5, `PERSIST` 3, `DROP` 5%, `GRACE` 0, trigger counts as a peak; session end 15:00 CT; a zero bid on a print of $0.10 or more is a missing quote; a live fire was inserted at most 30 minutes after its trigger; a flow row stamped `m` is known at `m + 60 s`; a day may lose at most 5% of the values it holds.
- TypeScript, `.github/workflows/ci.yml` and `Makefile` commits need a passing `npm run review` (`-- --full` for the `Makefile`), run from PowerShell at `F:\dev\strike-calculator\.worktrees\lottery-exit-fix`. Python and docs commits don't.
- Commits: `type(scope): Capitalized subject`, staged by explicit path in one chained `git add … && git commit …`.
- All clock times in output are CT.

## Review Focus

1. **Time columns in different units.** pandas 3 keeps a Parquet file's own unit (µs or ns), and old tapes store naive UTC. Comparing raw integers would sell every contract at the wrong minute. Expected: the same sale from any of the three. Test in Task 1.
2. **An extract killed partway.** Expected: the half-written day is redone, never read as finished. Test in Task 2.
3. **A ticker with no rating.** The site never hides a ticker whose rating is blank, nor one with no row in the list. Expected: the owner's list shows both as "shown", and the hiding test counts them as shown. Test in Task 4.
4. **A mostly finished day redone for a few leftovers.** Ten late fires, one of which loses its value, is 10% of the leftovers but a sliver of the day. Expected: the 5% guard measures against the whole day and lets it pass. Test in Task 8.
5. **An undo that dies halfway.** Expected: running it again finishes the job, and no new-rule value survives. Test in Task 11.

---

# Phase 1: build the rule and test it on history

### Task 1: The new exit rule

**Files:**

- Modify: `scripts/enrich_lottery_outcomes.py` (new section after `simulate_flow_inversion`; change no existing function)
- Test: `scripts/test_enrich_lottery_outcomes.py`

**Interfaces (produces):**

```python
LIVE_MAX_LAG = timedelta(minutes=30)
MISSING_BID_FROM_PRICE = 0.10

@dataclass(frozen=True)
class ExitSettings:
    window_min: int = 5
    persist_min: int = 3
    drop_ratio: float = 0.05
    grace_min: int = 0
    trigger_is_peak: bool = True

EXIT_SETTINGS = ExitSettings()

class Quotes(NamedTuple):
    at: np.ndarray   # datetime64[us], UTC, ascending
    bid: np.ndarray  # float64
    ask: np.ndarray  # float64

class RolloverExit(NamedTuple):
    pct: float | None           # return from the entry price, in percent
    exit_ts: datetime | None    # the quote the price came from (UTC)
    status: str                 # 'sold' | 'held_no_signal' | 'held_no_quote' | 'no_usable_quote'
    signal_ts: datetime | None  # the end of the minute that gave the signal (UTC)

def is_live_fire(trigger_ts: datetime, inserted_at: datetime) -> bool
def on_screen_at(trigger_ts: datetime, entry_ts: datetime, inserted_at: datetime) -> datetime  # the spec's S
def usable_quotes(chain_df: pd.DataFrame) -> Quotes
def cumulative_flow(flow: list[tuple[datetime, float]], trigger_ts: datetime) -> tuple[datetime, np.ndarray]
    # (minute0, C): minute0 is the first minute starting at or after the trigger; C[0] = 0
def rollover_minute(cum: np.ndarray, settings: ExitSettings, first_minute: int = 0) -> int | None
def exit_from_cumulative(quotes: Quotes, minute0: datetime, cum: np.ndarray, entry_price: float,
                         entry_ts: datetime, on_screen_ts: datetime, eod_ts: datetime,
                         settings: ExitSettings) -> RolloverExit
def simulate_rollover_exit(quotes: Quotes, flow: list[tuple[datetime, float]], entry_price: float,
                           trigger_ts: datetime, entry_ts: datetime, inserted_at: datetime,
                           settings: ExitSettings = EXIT_SETTINGS) -> RolloverExit
```

`chain_df` is one value of `load_parquet_chain_index(..., include_nbbo=True)`, which has already dropped canceled and zero-price prints.

**The rule, vectorized.** The study evaluates it about 3.3 million times, so it must not loop in Python. This form was checked against a plain loop on 3,000 random series (no difference, about 50 µs a call):

```python
n = len(cum)
idx = np.arange(n)
hi = np.maximum.accumulate(cum)
lo = np.minimum.accumulate(cum)
peak = np.maximum.accumulate(np.where(cum == hi, idx, 0))      # latest highest point
below = np.zeros(n, dtype=bool)
below[w:] = cum[w:] < cum[:-w]                                  # only when n > w
run = idx - np.maximum.accumulate(np.where(below, -1, idx))    # minutes in a row below
ok = (
    (run >= persist) & (idx - persist + 1 - w >= peak)
    & (hi - cum >= drop_ratio * (hi - lo)) & (idx >= max(grace, first_minute))
)                                                               # and hi > 0 when trigger_is_peak is off
```

- [ ] **Step 1: Write the failing signal tests.** `T` is 10:00 CT (`datetime(2026, 10, 20, 15, 0, tzinfo=UTC)`). `rows(*segments)` builds one flow row a minute from `T`: each segment is `(value, minutes)`. Signal minutes below are minutes after `T`; every test passes its `ExitSettings` explicitly, so a later change of defaults can't break them.

```python
EXAMPLE = rows((50e3, 40), (-37.5e3, 8), (27.5e3, 120), (-50e3, 40))
DECLINE = rows((50e3, 40), (-37.5e3, 40))

@pytest.mark.parametrize(('flow', 'settings', 'inserted', 'minute'), [
    (EXAMPLE, ExitSettings(), T, 47),                        # the spec's example: 10:47, not 13:00
    (EXAMPLE, ExitSettings(), T + timedelta(minutes=29), 47),
    (DECLINE, ExitSettings(window_min=10), T, 52),
    (DECLINE, ExitSettings(persist_min=5), T, 49),
    (DECLINE, ExitSettings(drop_ratio=0.20), T, 51),
    (DECLINE, ExitSettings(grace_min=60), T, 60),
    (rows((-10, 20)), ExitSettings(), T, 7),                 # flow that only falls
    (rows((-10, 20)), ExitSettings(trigger_is_peak=False), T, None),
    (rows((10, 5), (0, 3), (-10, 20)), ExitSettings(), T, 15),  # a flat top: its last minute is the peak
    (rows((10, 50)), ExitSettings(), T, None),               # flow that only climbs
    (rows((10, 3)), ExitSettings(), T, None),                # flow that stops after 3 minutes
    (DECLINE, ExitSettings(), T + timedelta(days=2), 47),    # a rebuilt fire ignores inserted_at
])
def test_signal_minute(flow, settings, inserted, minute): ...
    # entry_ts = T; assert the result's signal_ts is T + minute minutes, or None
```

Plus, by name:

- `test_no_sale_before_the_alert_is_on_screen`: flow `rows((50e3, 10), (-37.5e3, 8), (27.5e3, 120), (-50e3, 40))` gives minute 17 for `inserted_at = T`, and 145 for `T + 25 min` (the first rollover is over by then); `rows((50e3, 10), (-37.5e3, 40))` with `inserted_at = T + 21 min 20 s` gives 22.
- `test_missing_minutes_count_as_zero`: dropping every zero row of `rows((10, 5), (0, 3), (-10, 20))` still gives 15.
- `test_minute0_is_the_first_whole_minute_after_the_trigger`: a trigger at 10:00:20 gives `minute0` 10:01 and leaves the row stamped 10:00 out; a trigger at exactly 10:00:00 keeps it.
- `test_fire_after_the_last_flow_minute`: a trigger at 14:59:30 CT gives `C == [0.0]` and status `held_no_signal`; one at 15:05 CT does not raise.
- `test_vectorized_rule_matches_a_plain_loop`: 500 seeded random integer-step series of 1 to 120 minutes, random settings from the spec's grid and `first_minute` in {0, 20}; `rollover_minute` equals a literal loop over the spec's table, written in the test.
- [ ] **Step 2: Write the failing price tests.** Entry price 1.00, `E = T`, flow `DECLINE` (signal at 10:47:00) unless stated:

| Test                                                        | Quotes                                                              | Expected                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------ |
| `test_sells_at_the_bid_of_the_first_quote_after_the_signal` | 10:46:59 bid 2.00; 10:47:00 bid 1.50; 10:48 bid 3.00                | +50.0, 10:47:00, `sold`                          |
| `test_zero_bid_at_the_signal_waits`                         | 10:47 bid 0 on a $0.04 print; 10:49 bid 0.02                        | −98.0, 10:49, `sold`                             |
| `test_zero_bids_to_the_close_lose_everything`               | 10:30 bid 1.80; 10:47 to 14:59 bid 0 on $0.04 prints                | −100.0, `held_no_quote`                          |
| `test_zero_bid_on_a_dime_print_is_missing`                  | flow climbs; 14:00 bid 0.30; 14:59 bid 0 on a $0.10 print           | −70.0, 14:00, `held_no_signal`                   |
| `test_unusable_quotes_are_skipped`                          | 10:47 bid 2.00 ask 1.90; 10:48 ask 0; 10:49 NaN bid; 10:50 bid 1.20 | +20.0, 10:50, `sold`                             |
| `test_no_print_after_the_signal_is_held`                    | last quote 10:30 bid 1.80                                           | +80.0, 10:30, `held_no_quote`, `signal_ts` 10:47 |
| `test_the_close_is_inclusive`                               | flow climbs; 15:00:00 bid 1.10; 15:00:01 bid 9.00                   | +10.0, 15:00:00, `held_no_signal`                |
| `test_only_quotes_before_the_entry`                         | 09:59 bid 1.00                                                      | `(None, None, 'no_usable_quote', …)`             |
| `test_half_day`                                             | flow and quotes end 12:00, flow climbs; last quote 11:59 bid 1.40   | +40.0, 11:59, `held_no_signal`                   |

- `test_causality`: 200 seeded random cases (integer flow steps, 5 to 60 random quotes). For each: replacing every flow row stamped at or after `signal_ts` with other random values leaves `signal_ts` unchanged; for a `sold` result, dropping every quote after `exit_ts` leaves the result unchanged, and `exit_ts >= signal_ts`.
- `test_quotes_read_the_same_in_every_time_unit` (Review Focus 1): the same chain frame with `executed_at` as `datetime64[us, UTC]`, as `datetime64[ns, UTC]`, and after a round trip through a naive-UTC Parquet file and `load_parquet_chain_index`, gives identical `RolloverExit`s.
- [ ] **Step 3:** Run `F:/dev/strike-calculator/ml/.venv/Scripts/python -m pytest scripts/test_enrich_lottery_outcomes.py -q`. Expected: the new tests FAIL on import; every old test is untouched.
- [ ] **Step 4: Implement.** `usable_quotes` converts with `.dt.tz_convert('UTC').dt.tz_localize(None)` and `to_numpy('datetime64[us]')`, never `astype('int64')`. `simulate_rollover_exit` only computes `minute0`/`C`, `S` and `eod_ct_for_trigger`, then calls `exit_from_cumulative`, which the study calls too.
- [ ] **Step 5:** Run the same command. Expected: PASS.
- [ ] **Step 6: Commit** `feat(lottery): Add the causal bid-priced exit rule beside the old one`.

---

### Task 2: The study's extract

**Files:**

- Create: `scripts/lottery_exit_study.py`
- Test: `scripts/test_lottery_exit_study.py`

**Interfaces:**

- Consumes: `ml/src/anchor_backfill_extract.py` (`resolve_env_file`, `load_env_local`, `connect_neon`, `fulltape_connection`, `tape_url`, `list_landed_dates`), imported inside the subcommands that need it; `scripts/_report_weights.py` `load_active_weights`.
- Produces:
  - CLI: `lottery_exit_study.py [--out-dir DIR] [--env-file FILE] {neon,tape,check,tune,report,verify}`. `--out-dir` defaults to `docs/tmp/lottery-exit-fix` under the repo root.
  - `STUDY_FROM = '2026-01-02'` (the first landed tape, so the report can say what every day of the recompute would lose), `STUDY_TO = '2026-12-08'`.
  - Files: `fires/{date}.parquet`, `flow/{date}.parquet` (`ticker`, `option_type`, `ts`, `value`), `tape/{date}-fulltape.parquet`, `ticker_stats.parquet`, `feed_cutoffs.json`.
  - `def extract_tape_day(con, url: str, chains: Sequence[str], out: Path) -> None`
  - `def write_parquet_atomic(frame: pd.DataFrame, path: Path) -> None`
  - `def neon_is_awake(now: datetime) -> bool`

Reads, per landed date in range:

- **`neon`**: every fire of the date (`id, date, underlying_symbol, option_chain_id, option_type, strike, expiry, trigger_time_ct, entry_time_ct, inserted_at, entry_price, score, direction_gated, realized_flow_inversion_pct, inversion_source, inversion_version`), NUMERIC columns as float64; and one query for the date's net flow over the window `load_matched_flow` uses (24 hours from UTC midnight), for the fired tickers, dropping NULL and non-finite values as it does. Each run also rewrites `ticker_stats.parquet` (all of `lottery_ticker_stats`) and `feed_cutoffs.json` (from the active weights). A date with both files is skipped. Outside 05:00 to 18:00 CT it exits 2 before connecting.
- **`tape`**: for each date with a fires file and no tape file, DuckDB copies `executed_at, option_chain_id, price, canceled, nbbo_bid, nbbo_ask, size` from R2 for the fired chains only (4 threads, 4 GB). The file name is the Full Tape's own, so `configure_archive(out / 'tape', 'fulltape')` and the production loader read it unchanged. A date that fails is reported and the run goes on, exiting 1 at the end.

- [ ] **Step 1: Write the failing tests** (R2 and Neon never reached: `extract_tape_day` takes a local path as `url`):
  - `test_extract_keeps_only_the_fired_chains`: a tape of three chains, two fired; the output holds those two and the seven columns.
  - `test_extracted_tape_reads_back_through_the_production_loader`: for the legacy layout (decimal128, naive UTC) and the new one, `load_parquet_chain_index(date, chains, include_nbbo=True)` on the extract equals the same call on the source file.
  - `test_a_killed_extract_is_not_a_finished_day` (Review Focus 2): a write that raises leaves no file at the final path, and a leftover `.part` file doesn't make the day count as done.
  - `test_neon_is_awake`: 05:00 and 17:59 CT are true; 04:59, 18:00 and 23:00 CT are false, in July and in December.
  - `test_neon_refuses_overnight`: `main(['neon'])` at 22:00 CT exits 2 and calls no connect function.
  - `test_one_bad_day_does_not_stop_the_rest`: the first of three dates raises; the other two are written and the exit code is 1.
- [ ] **Step 2:** Run `…/python -m pytest scripts/test_lottery_exit_study.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement.** Atomic write: a `.part` sibling, then `os.replace`.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(lottery): Extract the exit study's fires, flow and quotes`.

---

### Task 3: The study's checks and tuning

**Files:**

- Modify: `scripts/lottery_exit_study.py`
- Test: `scripts/test_lottery_exit_study.py`

**Interfaces:**

- Consumes: Task 1's rule; Task 2's files; `wilson_lcb`, `inversion_blend`, `quintile_cuts`, `simulate_flow_inversion`, `resample_minute_mid` from `enrich_lottery_outcomes`.
- Produces:

```python
TUNE = ('2026-05-01', '2026-07-22')
CONFIRM = ('2026-09-08', '2026-12-08')
GRID: tuple[ExitSettings, ...]      # 96, the defaults first

@dataclass(frozen=True)
class FireInputs:
    id: int
    date: str
    quotes: Quotes
    minute0: datetime
    cum: np.ndarray
    trigger_ts: datetime
    entry_ts: datetime
    entry_price: float
    inserted_at: datetime

def first_entries(fires: pd.DataFrame) -> pd.DataFrame   # live fires, the earliest trigger per (date, option_chain_id)
def prepare_day(out_dir: Path, day: str, fires: pd.DataFrame) -> tuple[list[FireInputs], dict[int, str]]
    # the fires that can be priced, and why each other id can't: no_chain, bad_entry or
    # input_missing, checked in that order, as run_flow_inversion_pass does
def price(inputs: Iterable[FireInputs], settings: ExitSettings, at_ask: bool = False) -> pd.DataFrame
    # id, date, pct, status, signal_ts, exit_ts; pct is NaN for no_usable_quote.
    # at_ask: the entry is the ask of the first usable quote at or after the spec's S, and that
    # quote's time is both E and S; a fire with no such quote is no_usable_quote
def day_score(pct: pd.Series, day: pd.Series) -> DayScore      # mean, sd (ddof=1), score = mean / sd, days
def best_shift(flow: pd.Series, tape: pd.Series) -> int        # -1, 0 or 1; both indexed by minute
```

- **`check`** runs three checks and exits 1 when any fails.
  - _Timestamps:_ TSLA, NVDA and AAPL on 2026-05-20, 2026-07-15 and 2026-10-20, calls and puts (18 series). The tape's number per minute is premium tagged `ask_side` minus premium tagged `bid_side` in `tags` (`LIKE '%ask_side%'`: the tag list is `{a,b}` on new tapes and `a,b` on old ones), uncanceled, 08:30 to 15:00 CT, bucketed by `epoch_ms(executed_at) // 60000`, which reads both timestamp layouts (`epoch()` is fractional in DuckDB). `best_shift` returns the shift `s` for which flow at minute `m` correlates best with the tape at `m + s`. All 18 must be 0.
  - _Extraction:_ today's rule against the stored values of fires tagged `fulltape` version 1, on three dates. The script picks them, because older values carry other tags: in each of 07-01 to 07-22, 09-08 to 10-31 and 11-01 to 12-08, the date with the most such values, skipping any with a `fulltape/_superseded/{date}-*` object. Each date needs at least 500 of them, and at least 99.5% must match within 0.01 points, a NULL matching only an undefined result. Every mismatch is printed.
  - _Old tape layout:_ on 2026-04-15, whose stored values are untagged, at least 90% of the fires that hold one must get a value from today's rule. The share that equals it is printed, not judged.
- **`tune`** prices `first_entries` of the tune window under all 96 settings and writes `tune.csv` (one row a setting: the five values, entries, days, mean, sd, score, rank) and `choice.json` (the best score; on a tie, the earlier in `GRID`). It prints the entry and day counts, which the spec expects near 34,000 and 55. It must not read the confirm window.

- [ ] **Step 1: Write the failing tests:**
  - `test_first_entries`: a chain with fires at 10:00 and 11:00 keeps 10:00; one whose 10:00 fire was inserted two days later keeps its live 11:00 fire; `alert_seq` is not consulted; the same chain on two dates keeps both.
  - `test_price_is_the_production_rule`: for a small written day, `price(prepare_day(...), s)` equals `simulate_rollover_exit` fire by fire, for the defaults and `ExitSettings(10, 5, 0.2, 15, False)`.
  - `test_prepare_day_names_what_it_leaves_out`: one fire each with no chain, entry 0, and no flow for its side, by id; a fire with both no chain and no flow is `no_chain`.
  - `test_price_at_the_ask`: entry is the ask of the first usable quote at or after `S`, no sale comes before it, and a fire with no such quote has no value. Once for a live fire (`S` is `inserted_at`) and once for a rebuilt one (`S` is `E`).
  - `test_day_score`: days averaging 1, 2 and 3 give mean 2, sd 1, score 2; a day's 100 fires weigh the same as a day's one.
  - `test_best_shift`: a random series against itself moved by −1, 0 and +1 minute.
  - `test_grid`: 96 distinct settings, `GRID[0] == ExitSettings()`.
  - `test_tune_never_reads_the_confirm_window`: with confirm-window files present, every date handed to `prepare_day` is in the tune window.
  - `test_tune_breaks_a_tie_toward_the_defaults`.
  - `test_check_fails_on_a_shifted_series`, `test_check_fails_on_a_changed_value` and `test_check_fails_when_a_date_holds_too_few_values`: exit code 1 and the failure named.
- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3: Implement.** `tune` prepares each day once and prices it 96 times.
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(lottery): Check the study data and tune the exit rule`.

---

### Task 4: The study's report

**Files:**

- Modify: `scripts/lottery_exit_study.py`
- Test: `scripts/test_lottery_exit_study.py`

**Interfaces:**

- Consumes: Task 3's functions, `choice.json`, `_report_weights.tier_labels`, `FeedCutoffs`.
- Produces:
  - `report` writes `report.md`, `list.csv` and `per_fire/{date}.parquet` for every extracted day under the chosen settings: `id, pct, status, signal_ts, exit_ts`. **Every fire has a row**; one `prepare_day` left out has its reason as the status and no `pct`.
  - `verify --dates D [D …]` compares Neon's current value, source and version with `per_fire`: a priced fire holds that value within 0.01 points at version 2; `no_chain`, `bad_entry` and `no_usable_quote` hold NULL at version 2; `input_missing` is still below version 2. It prints the mismatches and exits 1 on any. A fire inserted since the extract is counted, not failed.

```python
def refit_quintiles(fires: pd.DataFrame, value: str, as_of: pd.Timestamp) -> dict[str, int]
    # the production refit: 21 and 90 days of trigger_time_ct before as_of, all fires with a value
def list_state(ticker: str, quintiles: Mapping[str, int | None], rows: Set[str]) -> str
    # 'hidden' for quintile 1 or 2 of a ticker in rows; otherwise 'shown', 'shown (no rating)' or 'shown (no row)'
def feed_rows(fires: pd.DataFrame) -> pd.DataFrame
    # the last fire per (date, symbol, strike, option_type, expiry) with entry_price >= 0.10
def hiding_test(entries: pd.DataFrame, hidden: Mapping[str, set[str]]) -> pd.DataFrame
    # hidden: each month start's hidden tickers. One row a month start, then one pooled row:
    # days, hidden_mean, shown_mean, diff, low, high, verdict (the pooled row's only)
```

`report.md`, in this order:

1. **The list**, one row a ticker, flips first: state now (frozen 06-17), under a refit with today's stored values, under a refit with the new rule, and the same with the entry at the ask; fires with a value in the last 90 days, old and new. As of 2026-12-09 00:00 CT. `rows` is the tickers in `lottery_ticker_stats`, since the refit only updates existing rows.
2. **The feed**, last 20 sessions: rows hidden, tier 1 and tier 2 a day under each of the four lists (`tier_labels` on the stored score and that list's quintile), and the median number of tickers that change sides from one session to the next when the new-rule list is rebuilt each session.
3. **Does hiding help?** For every month start from 2026-07-01 to 2026-12-01: the sessions with live fires in the 90 days before it; under 30, or no live fires in the next 21 days, the line says "skipped" and why. Otherwise the new-rule list from those 90 days splits the next 21 days' `first_entries` into hidden and shown. Each day's hidden mean minus shown mean is one number; the line gives both averages, the mean difference and its 95% t-interval. A last line pools every day. The verdict is fixed by the pooled line: **"hiding helps"** when the interval's top is below 0, **"no"** when the mean difference is 0 or more, **"can't tell"** otherwise.
4. **The numbers**, per window, on `first_entries`: the chosen settings, the defaults, the stored value, today's exit times sold at the bid, hold to the close, and sell after 30 minutes. Columns: entries, mean, median, share at +50% or better, median minutes held, share of signals with no later quote, day score. A second block repeats it on the entries every method prices, because today's rule gives 5% no value. For the confirm window, two more lines: the chosen settings and the defaults with `at_ask` on, and how many entries that leaves without a value.
   - _Today's exit times at the bid:_ the old rule's exit minute, then the first usable quote at or after it with a bid above zero; any status but `inversion` holds to the close.
   - _After 30 minutes:_ the same, from 30 minutes after the entry.
5. **What the recompute would blank**, one line a day: fires that hold a value now and would end with none (`no_chain`, `bad_entry` or `no_usable_quote`), over the fires that hold one. Days above 5% come first: production refuses those.

- [ ] **Step 1: Write the failing tests:**
  - `test_refit_quintiles_matches_the_production_refit`: five tickers with hand-counted wins; equal to `quintile_cuts` over `inversion_blend(wilson_lcb…)`, a fire 22 days old counted in the 90-day window only, one 91 days old in neither, one after `as_of` in neither.
  - `test_list_state` (Review Focus 3): quintile 1 with a row is `hidden`; quintile 1 with no row is `shown (no row)`; quintile None with a row is `shown (no rating)`; quintile 3 is `shown`.
  - `test_feed_rows`: two fires on one contract and date keep the later; a fire with entry 0.09 is gone.
  - `test_hiding_test_verdicts`: three synthetic months giving each verdict; a ticker with no rating lands in the shown group.
  - `test_month_start_is_skipped_under_30_sessions`.
  - `test_todays_exit_at_the_bid`: an old-rule exit at 13:06 takes the 13:06:20 quote's bid, not the mid.
  - `test_common_block_uses_the_same_fires`: an entry with no stored value is in the first block and not the second.
  - `test_per_fire_has_every_fire`: a day's file has one row for each fire, the left-out ones with their reason.
  - `test_days_that_would_lose_values`: 6 of 100 is listed as refused, 5 of 100 isn't, and an `input_missing` fire counts as kept.
  - `test_verify`: for each status, the right and a wrong state in Neon; a wrong one gives exit 1 and its id.
- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run the test file, then `scripts/test_enrich_lottery_outcomes.py` and `scripts/test_enrich_provenance.py`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(lottery): Report the exit rule's before and after`.

---

### Task 5: Run the study and bring the owner the gate (main session)

`$STUDY` = `F:/dev/strike-calculator/ml/.venv/Scripts/python scripts/lottery_exit_study.py --out-dir F:/dev/strike-calculator/docs/tmp/lottery-exit-fix --env-file F:/dev/strike-calculator/.env.local`

- [ ] **Step 1:** Between 05:00 and 18:00 CT: `$STUDY neon`. Expected: about 235 dates, exit 0.
- [ ] **Step 2:** Any hour: `$STUDY tape`, in the background, with nothing else heavy running. Expected: one file a date, exit 0.
- [ ] **Step 3:** `$STUDY check`. Expected: `timestamps: 18 of 18 at shift 0`, three `extraction: {date} …%` lines at 99.5 or more, `old layout: …%` at 90 or more. **If any fails, stop and find out why before going on.**
- [ ] **Step 4:** `$STUDY tune`, then `$STUDY report`. If section 5 lists a day above 5%, find out why before the gate: production would refuse it every night, and three in a row stop the step at the same place.
- [ ] **Step 5:** Hand-check two fires from `per_fire` against their flow and quotes: one sold, one held.
- [ ] **Step 6: The gate.** One message, in plain words, flips first, then the feed, "does hiding help?", the numbers. If the verdict in section 3 is "no", lead with it. Two questions, the second only after the first is answered: which entry price (default: the recorded entry), and recompute. Mention the spec's open question 3 (tickers with no row can't be hidden) as a default we keep unless they object. Say plainly if the chosen settings do worse than the defaults in the confirm window, or if the rule doesn't beat holding to the close.
- [ ] **Step 7:** Record the answers in the spec's "Open questions" with Edit. If the owner picks the ask: amend the spec and Tasks 3, 4, 7 and 8, run `tune` and `report` again with `at_ask` on, and show the flips again before Phase 2.

**Nothing below starts without the owner's yes.**

---

# Phase 2: recompute

### Task 6: The chosen settings, and the retired tuning script

**Files:**

- Modify: `scripts/enrich_lottery_outcomes.py` (`EXIT_SETTINGS`, from `choice.json`; the main session puts the five values in the brief)
- Delete: `scripts/tune_flow_inversion.py`
- Modify: `Makefile` (the line 62 comment, `.PHONY`, the help text, the `tune` target), `docs/lottery-pipeline-runbook.md` (lines 10, 51, 71, 94, 106), `docs/DEPLOYMENT.md:235`, `scripts/README.md:28`, `.github/workflows/ci.yml` (line 215, and the comment at 165–173: two scripts now, not three), `scripts/test_bot_eod_parquet_dir.py` (lines 2, 39, 122), `scripts/test_research_flow_window.py` (the docstring, the `tune` import, its fixtures and every `tune` test)

- [ ] **Step 1:** Set `EXIT_SETTINGS`, with a comment naming the spec and the tuning window.
- [ ] **Step 2:** Remove the script and its references. `git grep -n "tune_flow_inversion\|make tune" -- ':!docs/superpowers'` must print nothing.
- [ ] **Step 3:** Run `scripts/test_bot_eod_parquet_dir.py`, `scripts/test_research_flow_window.py` and `scripts/test_enrich_lottery_outcomes.py`. Expected: PASS.
- [ ] **Step 4:** `npm run review -- --full` (the gate knows no area for `Makefile`, so only a full run covers it). Expected: it passes.
- [ ] **Step 5: Commit** `chore(lottery): Set the tested exit settings and retire the old tuner`.

### Task 7: The nightly reports on the new rule

**Files:**

- Modify: `scripts/flow_inversion_timing.py`, `scripts/exit_policy_search.py`
- Test: `scripts/test_policy_timing_derive.py`, `scripts/test_research_flow_window.py`, `nightly/tests/test_research_derive.py`

**Interfaces:** consumes `usable_quotes`, `simulate_rollover_exit` (Task 1).

- `flow_inversion_timing.py`: `FIRES_SQL` also selects `f.entry_time_ct` and `f.inserted_at`. `derive_day` builds `Quotes` per chain, calls `simulate_rollover_exit` and keeps only `status == 'sold'`; `minutes_to_inversion` runs from the trigger to `exit_ts`. `DERIVE_VERSION = 2`. The docstrings say what it does now.
- `exit_policy_search.py`: remove `flow_inv_or_trail`, its docstring lines (21–22), `flow_inv_or_trail50_15` from `DERIVED_COLUMNS`, its derive block and its POLICIES row; keep the plain `flow_inv` policy. `DERIVE_VERSION = 2`. `_FINGERPRINT_EXPR` becomes `md5(string_agg(id::text, ',' ORDER BY id))`, and `fingerprint_rows` matches it.

- [ ] **Step 1: Change the tests first.** Numbers below are for the default settings; recompute them by hand if Task 6 set others.
  - `make_fires` gains `inserted_at` (15:00:43Z, so 43 s after the trigger).
  - `test_timing_values_are_the_hand_computed_ones`: 48.0 minutes and +91.0. Flow peaks at 15:41 and the signal is at 15:48:00; that minute's print is 1.96, bid 1.91.
  - `test_timing_derive_keeps_only_true_inversions`: `ShortCursor`'s flow climbs 40 minutes and stops, so both results are `held_no_signal` with an exit time, and no row is kept. (Its old fixture fell for 5 minutes; the new rule sells on that.)
  - `test_research_flow_window.py`'s timing test: the stand-in takes the new signature and returns `RolloverExit(10.0, …, 'sold', …)`; its fires carry `entry_time_ct` and `inserted_at`.
  - The exit-policy column lists and the expected value at 453 lose `flow_inv_or_trail50_15`; both modules' canonical fingerprint is now `1,2,10` (line 656's policy one becomes `9,10,100`), and line 416 expects `DERIVE_VERSION` 2; `test_exit_fingerprint_changes_when_an_inversion_appears` and `test_exit_fingerprint_reads_a_decimal_inversion_as_set` are deleted.
  - `nightly/tests/test_research_derive.py`: the tests at 1115 and 2596 simulate a version bump by patching `DERIVE_VERSION` to 2, which is now the real one. Both patch 3, and 1124–1125 expect `|v3|` and `|v2|`.
- [ ] **Step 2:** Run both test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run both, then `nightly/`'s suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(nightly): Derive exit timings from the causal rule`.

### Task 8: The rule and the work set

**Files:**

- Modify: `scripts/enrich_lottery_outcomes.py`, `nightly/src/enrich_step.py`, `nightly/README.md`, `scripts/lottery_exit_study.py`
- Test: `scripts/test_enrich_lottery_outcomes.py`, `scripts/test_enrich_provenance.py`, `scripts/test_lottery_exit_study.py`, `nightly/tests/test_enrich_step.py`

**Interfaces (produces):**

```python
INVERSION_VERSION = 2
MAX_LOST_VALUE_SHARE = 0.05

def inversion_work_all(source: str, alias: str = '') -> str
    # fulltape: '({a}inversion_version IS NULL OR {a}inversion_version < 2)'  (2 written in from INVERSION_VERSION)
    # bot_eod:  '{a}realized_flow_inversion_pct IS NULL AND {a}inversion_source IS NULL'

class LostValuesError(RuntimeError)   # a day's recompute would blank too many values
```

`INVERSION_WORK` is gone. `fetch_flow_unfilled`, `list_work_dates` and both writes use `inversion_work_all(SOURCE_TAG)` (the priced UPDATE with alias `f.`); `enrich_step.py` uses `inversion_work_all(TAPE_SOURCE)`, since it builds its text at import, before `configure_archive` runs.

Changes:

1. `FlowFire` gains `entry_time_ct`, `inserted_at` and `had_value: bool`. `fetch_flow_unfilled` selects them in this order, so the tests' fake database still tells its two queries apart: `id, option_chain_id, underlying_symbol, option_type, trigger_time_ct, entry_price, date, entry_time_ct, inserted_at, (realized_flow_inversion_pct IS NOT NULL)`.
2. `run_flow_inversion_pass` caches `usable_quotes` per chain and calls `simulate_rollover_exit`. A `pct` of None is undefined.
3. `stamp_inversion_undefined` for the Full Tape also sets `realized_flow_inversion_pct = NULL`, guarded by the work predicate. Bot-EOD's statement is unchanged.
4. **The guard.** Before any write, count the fires that hold a value and came out undefined. If there are any, read the day's total with `SELECT count(*) FROM lottery_finder_fires WHERE date = %s AND realized_flow_inversion_pct IS NOT NULL` and print `[flow-inv] would lose N of M values (P%)`, dry run included. Above `MAX_LOST_VALUE_SHARE` on a real run, raise `LostValuesError` with the date and the two counts; nothing of the pass is written.
5. Delete from this file `find_prominent_peaks`, `_exit_at_or_after`, `simulate_flow_inversion`, `resample_minute_mid`, `PEAK_PROMINENCE_RATIO`, `INVERSION_SLOPE_WINDOW_MIN` and `INVERSION_NEG_PERSIST_MIN`, and rewrite the section comment (372–378) to describe the new rule and name the spec. **Move** them into `scripts/lottery_exit_study.py`, and their tests into its test file (`test_peaks_unimodal`, `_below_floor`, `_multiple`, `_ignores_edges`; `test_flow_inversion_inversion_status`, `_no_post_trigger`, `_insufficient_flow`, `_no_peak`, `_late_peak_fallback`; `test_eod_cdt` and `test_eod_cst` stay): the study is their only caller left, and its "today's rule" numbers stay reproducible.
6. `enrich_step.py`'s docstring and the comment above `_INVERSIONS_RESOLVED_SQL`: the flow work set is now "the fires below the current inversion version"; a fresh day is one where no fire is at that version yet, so a day of old values counts as fresh. `nightly/README.md`: the version row reads `1, 2`; the "priced none" paragraph quotes the new predicate. Its reset SQL still works. New runbook line for a `LostValuesError`: that day is refused every night, and three refused days in a row stop the step at the same place; find the cause with the study's report, because no flag overrides it.

- [ ] **Step 1: Change the tests first.** In `test_enrich_provenance.py`: `flow_fire_row` gains the three columns (`inserted_at` 43 s after `ENTRY`, `had_value=False` by default), `FakeDb` answers the count query, and the version in every expected tag is 2.
  - `test_flow_value_written_with_tag`: still 75.0 (the signal comes at minute 16, and that print's bid is 1.75; the old rule's answer was a mid from a minute earlier), tagged `('fulltape', 2)`, and the guard reads `(f.inversion_version IS NULL OR f.inversion_version < 2)`.
  - `test_flow_undefined_is_tagged` becomes `test_flat_flow_holds_to_the_close`: QQQ writes +95.0, the last bid.
  - `test_flow_with_no_chain_or_no_print_after_the_trigger_is_tagged`: the stamp sets the value NULL: `('fulltape', 2, [2, 3])`.
  - New `test_an_old_value_is_replaced`, and `test_an_old_value_the_tape_cannot_price_is_blanked` (with the day's count high enough to pass the guard).
  - New `test_a_day_that_would_lose_values_is_refused`: 6 of 100 raises `LostValuesError`, with no flow write and no flow stamp; 5 of 100 passes; a dry run of 6 of 100 prints the share and does not raise.
  - New `test_leftovers_of_a_finished_day_do_not_trip_the_guard` (Review Focus 4): 10 fires, 1 losing its value, on a day that holds 4,000.
  - `test_flow_infinite_quote_exit_is_tagged_not_written` becomes `test_flow_infinite_quote_is_skipped`: the infinite ask moves to minute 16, and the fire sells at minute 17's bid, +80.0. `test_flow_non_finite_exit_is_tagged_not_written` keeps its assertions; its comment stops pointing there.
  - The tests that read `INVERSION_WORK` (490–506, 570, 1816) read `inversion_work_all` for the source each one runs as.
  - New `test_bot_eod_still_only_fills`: its `WHERE`, priced UPDATE and stamp texts are unchanged (its SELECT gains the new columns).
  - New `test_the_tape_work_set_is_parenthesized`: every statement that embeds it has the parentheses, and no extra parameter is passed.
  - `nightly/tests/test_enrich_step.py`: the complement SQL is `NOT ((inversion_version IS NULL OR inversion_version < 2))`, still one parameter.
- [ ] **Step 2:** Run the three scripts test files and `nightly/`'s suite. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run them again, plus `scripts/test_policy_timing_derive.py` and `scripts/test_research_flow_window.py`. Expected: PASS. `git grep -nw INVERSION_WORK -- ':!docs'` prints nothing.
- [ ] **Step 5: Commit** `feat(lottery): Recompute flow-inversion exits with the causal rule`.

### Task 9: The two refits

**Files:**

- Modify: `api/_lib/lottery-ticker-refit.ts`, `scripts/enrich_lottery_outcomes.py` (`refit_ticker_inversion_stats`), `ml/src/lottery_scoring.py`, `.github/workflows/ci.yml`
- Test: `api/__tests__/lottery-ticker-refit.test.ts`, `scripts/test_enrich_lottery_outcomes.py`, `ml/tests/test_lottery_scoring.py`

**Interfaces (produces):** `export const INVERSION_VERSION = 2;` in the TypeScript refit; `INVERSION_VERSION = 2` in `lottery_scoring.py`.

- Both refits add `AND inversion_version = 2` to each of the four `FILTER` clauses, **not** to the `WHERE`: a ticker with only old values must still come back with zero counts. In TypeScript the parameters become `[2, 2, 50, 2, 2, 50]` in text order.
- `TRAINING_FILTER_SQL` adds `AND (inversion_version = 2 OR realized_flow_inversion_pct IS NULL)`, the 2 written into the text, and its comment says why.
- ci.yml's `nightly` filter adds `'api/_lib/lottery-ticker-refit.ts'`, and the comment above it counts five api files.

- [ ] **Step 1: Write the failing tests.**
  - `readTickerWindowCounts`: the text holds `inversion_version =` four times and none after `FROM`; the parameters are as above.
  - Python: `refit_ticker_inversion_stats` sends four `inversion_version` filters.
  - `TRAINING_FILTER_SQL` holds the parenthesized clause.
  - `test_the_inversion_version_is_the_same_in_all_three_files` (in `test_enrich_lottery_outcomes.py`): reads `const INVERSION_VERSION = (\d+)` from the TypeScript file and `^INVERSION_VERSION = (\d+)` from `lottery_scoring.py`, and compares both with the script's own.
- [ ] **Step 2:** Run `npx vitest run api/__tests__/lottery-ticker-refit.test.ts`, the scripts test and `ml/tests/test_lottery_scoring.py`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run them, then `npm run review`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(lottery): Keep the refits off old-rule exit values`.

### Task 10: The feed text

**Files:**

- Modify: `src/components/LotteryFinder/types.ts:44-45`, `src/components/LotteryFinder/LotteryRow.tsx:265`, `src/components/LotteryFinder/index.tsx:85` and `:1484`
- Test: `src/__tests__/LotteryRow.test.tsx`

The tooltip, with the study's confirm-window numbers (the main session fills the four blanks in the brief):

> Sell when the ticker's net flow on your side rolls over: below where it was {window} minutes earlier for {persist} minutes in a row. Priced at the bid after that minute; with no rollover, held to the close. On {n} alerts from September to December 2026 it averaged {x}%, against {y}% for holding to the close. Fills in the morning after the session.

Like the figures in today's tooltip, these are study averages, not market data. If the rule doesn't beat holding to the close, add: "So far it has not beaten holding." The comment at `LotteryRow.tsx:265` and the two in `index.tsx` stop saying a late alert can't get a value: it does now, held to the close. The 14:30 filter's title reads: `Hide fires triggered after 14:30 CT. Little session is left for flow to roll over, so most are simply held to the close. Client-side filter: toolbar counts and pagination still reflect the full DB result.`

- [ ] **Step 1:** Test that the tooltip no longer contains `9.8pp` or `5x`, and contains `held to the close`.
- [ ] **Step 2:** Run it. Expected: FAIL. Then change the text and run it again. Expected: PASS.
- [ ] **Step 3:** `npm run review`. Expected: it passes.
- [ ] **Step 4: Commit** `fix(lottery): Describe the new exit on the feed`.

### Task 11: Backup and undo

**Files:**

- Create: `scripts/lottery_exit_backup.py`
- Test: `scripts/test_lottery_exit_backup.py`

The undo overwrites about a million production values, so it is tested code, not a one-off. Follow `scripts/strike_exposures_backup.py` for the client, `.env.local` loading and error text (dates, counts and class names only).

**Interfaces (produces):**

- `export-fires [--dry-run]`: every fire with a non-NULL value, source or version to `backups/lottery-flow-inversion/{YYYY-MM-DD}-v1.parquet`: `id` int64, `pct` text (the NUMERIC's own digits, so a restore is exact), `source` text, `version` int16. Read in one REPEATABLE READ, READ ONLY transaction with a server-side cursor.
- `export-ticker-stats [--dry-run]`: all of `lottery_ticker_stats` to `backups/lottery-ticker-stats/{YYYY-MM-DD}.parquet`.
- Both refuse a key that already exists, then download what they uploaded and check its sha256 and row count. On a mismatch they say so and exit 1; they never delete.
- `restore-fires --key K [--apply]`: without `--apply`, prints the counts. With it, in batches of `WRITE_BATCH` (500): puts back value, source and version on every id in the file whose three differ now, then blanks all three on any fire still at `inversion_version = 2`.
- `restore-ticker-stats --key K [--apply]`: the same, for the six `inversion_*` columns and `updated_at` of each ticker in the file, in one UPDATE.

- [ ] **Step 1: Write the failing tests** (a fake connection and a fake S3 client):
  - `test_export_refuses_an_existing_key`, `test_export_fails_when_the_object_reads_back_different`, `test_a_dry_run_uploads_nothing`.
  - `test_numeric_digits_survive`: `12.3400000000000001` comes back as that text.
  - `test_restore_is_a_dry_run_by_default`.
  - `test_restore_ticker_stats`: a dry run writes nothing; `--apply` sends one UPDATE with the seven columns, `updated_at` from the file and not `NOW()`.
  - `test_restore_puts_back_the_three_columns_then_blanks_the_rest`: the order of the statements, and the last one's `WHERE inversion_version = 2`.
  - `test_an_interrupted_restore_can_be_run_again` (Review Focus 5): the connection drops after the first batch; a second run sends only what still differs, then the blanking statement.
  - `test_errors_never_print_the_connection_string`.
- [ ] **Step 2:** Run it. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(lottery): Back up and restore the flow-inversion values`.

### Task 12: Ship day (main session)

> **As built (2026-12-11).** The owner, at 8:04 AM CT: "ship the new exit rule now and don't worry about past results". So the past is not recomputed: `NEW_RULE_FROM` (2026-12-11) in `scripts/enrich_lottery_outcomes.py` keeps the nightly off every earlier fire, and it shipped that morning instead of after 15:00 CT. Steps 2, 3, 6 and 7 are dropped (nothing is overwritten), and Step 5 is one night. The Undo is now steps 2 and 3 of the list below plus reverting `feat(lottery): Apply the new exit rule from December 11 on`; its restore step needs no file, because no earlier value changed. To redo the past after all: make `export-fires` accept a table that already holds version 2 values and leave those out of its file, run it, then move `NEW_RULE_FROM` back.

After the whole-branch review. Steps 1 to 4 between 15:00 and 18:00 CT. The worktree has no `.env.local`, so each command that needs it loads the main checkout's first, in the same shell line and without printing it: `set -a && source /f/dev/strike-calculator/.env.local && set +a && …`.

- [x] **Step 1: Rebase** on `origin/main`; rerun the tests of every touched file, and `npm run review`.
- [ ] **Step 2: Back up.** `lottery_exit_backup.py export-fires`. Expected: the row count, and "verified". Then `restore-fires --key …` without `--apply`. Expected: nothing to put back and nothing to blank, so the file matches the table. If the export's own read-back fails, use that dry run as the check: the script refuses to write the same key twice.
- [ ] **Step 3: Dry-run two days:** `scripts/enrich_lottery_outcomes.py --r2 --select all --dry-run --date D` for the latest landed session and for 2026-02-10 (old tape layout). Expected: under 5% of values lost on each; no "would lose" line at all means none is lost. For the latest session that the study covers, check two fires by hand from `per_fire`: the signal minute, the quote, the return.
- [x] **Step 4: Push** (after 15:00 CT, outside 07:15 to 12:30 UTC). Confirm the Vercel and Railway deploys.
- [x] **Step 5: Watch two nights** (about 01:15 to 06:30 CT). Done for one night, 2026-12-12: every fire before 12-11 kept its value (1,268,047 fires, 1,202,483 valued, the same sum, none at version 2); all 9,370 fires of 12-11 at version 2, 9,337 with a value and 33 stamped, every one of those 33 fired at 14:45 CT or later; `enrich-outcomes ok`, no `LostValuesError`, `research-derive` partial; the weekly re-land of 12-04 re-enriched that day's outcomes but wrote no inversion value; fire 1329609 (TSLA 347.5C, entry 10:00 CT at 1.36) rebuilt by hand from Neon flow and the R2 tape: signal 10:46 CT, sold at the 1.05 bid, −22.794118%, equal to the stored value. Sentry not checked: its connector needed a new sign-in. A Friday push makes them Saturday's and Tuesday's: the nightly runs Tuesday to Saturday. Expected and harmless: `nightly step partial` for `enrich-outcomes` after night 1, and for `research-derive` for a few nights; the 17:55 CT ticker refit reporting almost no tickers on ship day; a weights notice (`candidate_rejected`, `rejected` or `passed`); old-rule numbers under the new tooltip on days not yet redone. Not expected: `failed`, or a `LostValuesError`.
- [ ] **Step 6: Verify**, after 05:00 CT: `$STUDY verify --dates 2026-05-20 2026-07-15 2026-10-20` exits 0; `SELECT inversion_version, count(*) FROM lottery_finder_fires GROUP BY 1` leaves version 1 and NULL only on fires whose ticker and side have no net flow that day, or whose day has no landed tape; no new Sentry issue.
- [ ] **Step 7: Reject the old weight candidates.** `weights_store.decide` only moves a `shadow`, and one built on old values may have reached `passed`, so run `UPDATE lottery_score_versions SET status = 'rejected', decided_at = now(), gate_report = gate_report || '{"rejected_by_hand": "label_changed"}'::jsonb WHERE status IN ('shadow', 'passed') RETURNING version` right after Step 6. Check with a SELECT that no `shadow` or `passed` row is left. Add to `docs/superpowers/plans/2026-11-05-nightly-pipeline-phase4.md`: no version built before that date may be promoted.
- [x] **Step 8:** Tick this plan, update the memory, tell the owner.

**Undo.** Ask the owner first. All of it in one 15:00 to 18:00 CT window, so it ends before the 01:15 CT nightly:

1. If Phase 3 is live, revert Task 13's commit: the refit must not rank on restored values at 23:55 UTC.
2. Revert the Phase 2 commits, newest first. They run from `chore(lottery): Set the tested exit settings` to `fix(lottery): Say from when the exit counts its 30 minutes`, plus the later `fix(lottery): Say which alerts the exit's averages cover`. Keep what else came after them, above all Task 11's two commits, because the restore needs the script: `feat(lottery): Back up and restore the flow-inversion values` and `fix(lottery): Keep the undo working after the revert it belongs to`.
3. Push, and confirm both deploys.
4. `lottery_exit_backup.py restore-fires --key … --apply`, until it exits 0 (it ends by comparing the table with the file). Then, if Phase 3 was live, `restore-ticker-stats --key … --apply`.
5. Run Step 7's UPDATE again: a weight candidate built since the push learned from the values just undone.

To ship the rule again after an undo, raise `INVERSION_VERSION` (in its three places) and `DERIVE_VERSION` to 3 and read `NEW_RULE_VERSION` in the backup script. At 2, day files left from the first try would pass for fresh.

---

# Phase 3: switch the ticker list on

### Task 13: The live list

Starts when Task 12 Step 6 passes, unless the owner changed their mind at the gate.

**Files:**

- Modify: `api/cron/refit-lottery-ticker-stats.ts`, the comment in `api/cron/refresh-vix1d.ts:155-161`
- Test: `api/__tests__/refit-lottery-ticker-stats.test.ts`

- [ ] **Step 1: Write the failing tests.** The suite's describe says `(live)`.
  - The first case: `mode: 'live'`, `rows: 2`, three calls, the third an `UPDATE lottery_ticker_stats`.
  - Zero coverage: the write is refused, so the run answers 500 and no `UPDATE` runs.
  - New: a rejected `UPDATE` answers 500.
- [ ] **Step 2:** Run `npx vitest run api/__tests__/refit-lottery-ticker-stats.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `PROMOTE_TO_LIVE = true`. The header says: it writes the live list every weekday at 23:55 UTC from `inversion_version = 2` values, live since the date it ships; setting the constant to false turns it back into a report. The `refresh-vix1d.ts` comment says the refit is a cron, so a stale list means that cron failed or refused to write.
- [ ] **Step 4:** Run the test, then `npm run review`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(lottery): Refresh the live ticker list every weekday`.
- [ ] **Step 6 (main session):** before 18:00 CT, `lottery_exit_backup.py export-ticker-stats`; then push.
- [ ] **Step 7 (main session):** the next morning after 05:00 CT, check `lottery_ticker_stats`: `updated_at` is last night's, and the quintiles match the study's `refit_list` (the as-built name of `refit_quintiles`) over Neon's version 2 values as of 23:55 UTC the evening before. Leave out the fires of that last session: their values land overnight, after the run. If a ticker differs, check first whether the nightly rewrote an older day. The daily `lottery_ticker_stats stale` warning must stop.
- [ ] **Step 8:** Tell the owner which tickers moved.

**Undo:** ask the owner, then set `PROMOTE_TO_LIVE` to false, push, and `restore-ticker-stats --key … --apply`.
