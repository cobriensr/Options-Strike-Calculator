# Lottery Finder volume-gate study: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and run a research-ledger study that replays past Full Tape sessions through the Python port of the live Lottery Finder under four "volume since the open" gate versions, and prices each version's first fires at the ask with the trail-plus-stop exit, so the owner can decide whether live changes.

**Architecture:**
- **Phase 1** brings `scripts/lottery_detector_py.py` up to the live detector and adds two Python-only extras.
- **Phase 2** adds one entry script with five subcommands (`ws-check`, `port-parity`, `replay`, `fidelity`, `report`), on three helper modules:
  - an engine (tape day → the cron's minute walk → fires per version);
  - pricing (entries and the exit rule);
  - stats (unit, cohorts, the day-paired bootstrap).
- `replay` writes one stamped file per day under `docs/tmp/lottery-cumvol-gate/`. `fidelity` and `report` read only those files, plus Neon for `fidelity`.

**Tech Stack:**
- Python 3 in `ml/.venv`;
- DuckDB to read the tape Parquet;
- pandas and numpy;
- scipy for normal quantiles;
- `scripts/_tape_reader.py` for R2;
- `research_ledger` for the run log;
- pytest, with `scripts/conftest.py`'s guards and in-memory ledger fake.

**Spec:** `docs/superpowers/specs/2026-12-27-lottery-cumvol-gate-study-design.md` (approved by the owner 2026-12-27). Executors read both.

## Global Constraints

- **Branch.** All code goes on worktree branch `lottery-cumvol-gate-study` (worktree `.worktrees/lottery-cumvol-gate`, branched from local `main`, which holds the spec).
  - Every file in this plan is an **owner read**: the spec names the study script and the port; the helper modules carry the same math.
  - Nothing merges to `main` until the owner says yes after Task 8.
- **Python:** run from the worktree root with `F:/dev/strike-calculator/ml/.venv/Scripts/python` (written `PY` below). Tests: `PY -m pytest <files> -q`.
- **No live change.** Nothing under `api/`, `uw-stream/`, `src/` or `nightly/` changes.
- **Tests:** no test touches Neon, R2 or an outside host (the `scripts/conftest.py` guards and its ledger fake). Data is synthetic: no real chain id, session payload or trade id in a fixture.
  - The new test files together must run in under 10 s, because the CI ml job runs every `scripts/test_*.py` and sits near its 20-minute limit.
- **Errors:** an error message names the exception class only. A database or R2 error's text can hold a connection string (as `lottery_exit_study._report_failure` does).
- **Writes:** every file goes to a `.part` sibling and is then renamed (reuse `write_parquet_atomic`, `write_json_atomic`, `write_csv_atomic` and `write_text_atomic` from `scripts/lottery_exit_study.py`).
- **Exit codes:**
  - 0: done;
  - 1: a day failed, or a check failed (`port-parity` mismatch);
  - 2: refused (usage, clock window, missing prerequisite, mixed stamps, no env file).
  - A `fidelity` result under the bar exits 0: it is a recorded result, not a failure.
- **Ledger:** wiring rules 1–9 of `docs/superpowers/plans/2026-12-22-research-ledger-run-log.md` ("Wiring rules"). No `add_daily` (rule 5).
- **Constants, verbatim from the spec or the live code they mirror:**

| Name | Value | Source |
|---|---|---|
| `SCAN_WINDOW_MS` | 7 × 60,000 | `SCAN_WINDOW_MIN` |
| `SCAN_OFFSET_MS` | 16,000 (port-parity: 17,000) | spec "Walk the cron's minutes"; `replay-day.ts` |
| `PER_CHAIN_MIN_PRINTS` | 5 | `detect-lottery-fires.ts` |
| `PRIOR_FIRE_LOOKBACK_MS` | 10 × 60,000, inclusive (`>=`) | `detect-lottery-fires.ts` seed query |
| cron minutes | open − 5 min through close + 5 min, inclusive, one a minute | `isMarketHours()` |
| `KNOWN_AT_DELAY_MS` | 5,000 | spec "Known-at entry" |
| `ENTRY_WAIT_CAP_MS` | 300,000 | spec "Wait cap" |
| path end | 16:15 ET on the session date | spec "The path" |
| `MIN_ALERT_ENTRY_PRICE` | 0.1 | `api/_lib/constants.ts` |
| exit | stop at −30%; trail arms at +30%, exits at running max − 10 pts | `stop_check.py` `exit_r` |
| `N_BOOT` | 10,000 | spec |
| `ALPHA` | 0.05 / 3, a 98.33% interval | spec |
| `MARGIN_PP` | 1.0 | owner decision |
| `POWER` | 0.80 | spec |
| `UNPRICED_FLAG_PP` | 2.0 | spec |
| `BOOTSTRAP_SEED` | 20261227 | this plan |
| `FIDELITY_BAR` | 0.95 contract-day Jaccard | spec |
| `LIVE_MAX_LAG` | 30 min | spec |
| fire-key tolerance | ±1 ms | spec |
| `STUDY_WINDOW` | 2026-09-08 → 2026-12-24 | spec |
| `FIDELITY_WINDOW` | 2026-12-01 → 2026-12-24 | spec |
| `ws-check` clock | 15:00–18:00 CT, Tue–Fri | spec |
| Neon clock | 05:00–18:00 CT | spec |
| `INDEX_ROOTS` | {SPXW, NDXP} | spec |
| `EXCLUDED_ROOTS` | {RUTW} | spec |
| ledger slug | `lottery-cumvol-gate` | spec |
| out dir | `docs/tmp/lottery-cumvol-gate/` | spec |

## Calls this plan makes that the spec left open

The builder follows these; the owner and the reviewer can correct them.

1. **Three helper modules beside the entry script** (`_cumvol_engine.py`, `_cumvol_pricing.py`, `_cumvol_stats.py`).
   - Reason 1: the day-file stamp hashes only the code that decides a day's output, so editing `report` never forces a re-replay.
   - Reason 2: each module is a unit a reviewer can pass or reject.
2. **What the day-file stamp is.** The stamp is a content hash of the replay code (the engine, pricing, the port and `uw-stream/src/market_calendar.py`, which sets the scan minutes) plus the `ws-check` settings it used. The git sha and the run id are recorded but not compared.
   - Why: `replay` runs in batches, so its run ids differ, and a docs-only commit would change the sha.
   - `report` and `fidelity` refuse files with mixed hashes.
3. **`port-parity` compares counts, not fire lists.** `replay-2026-10-2{6,7,8}.json` hold `summary.replayFires`, `perRun` (new fires per run minute, 401 entries) and a 200-fire `missingSample`, not every fire. So parity means:
   - the same total;
   - the same count in every run minute;
   - every sampled fire present.
   - It runs with `replay-day.ts`'s own settings (17 s offset, the ws `ticker` column, no root exclusions).
   - The trigger-tick spot check (`288269005`, 2026-05-22) predates those replays, so Phase 1's port should match exactly.
   - **10-27 is the reference that decides.** Its log matches the saved `replay-day.ts`. The 10-26 and 10-28 files came from an earlier, unsaved revision: their logs print a line the saved code doesn't, and the script was saved after they were written.
     - A mismatch on 10-26 or 10-28 alone points at the reference before the port.
     - Each `missingSample` fire's `firstRunMin` is compared too.
4. **The full-window re-check masks the cumulative gate.**
   - **Setup:** it re-runs the detector over the chain's ticks in (trigger − 5 min, trigger], with `cum_volume = 0` on every tick but the trigger. There it is set to the value the version used.
   - **Why:** without the mask an earlier tick could fire and its cooldown would block the trigger tick.
   - **Result:** `True` when a fire lands on the trigger tick, `False` when it doesn't, and `None` (unknown) when the first tick of that array has no usable spot.
5. **The streaming version's bounds use the same mask.** `cum_volume = 0` on ticks outside the cron's reach, so an out-of-reach trigger can't fire and start a cooldown, while its size still counts in every window and the day sum.
6. **The streaming cron-cadence entry:** first `scanEnd` ≥ trigger, then + 5 s. That is the windowed versions' own known-at rule applied to a detector with no clipping. The spec's words: "the next cron `scanEnd` after the trigger + 5 s".
7. **Streaming's open interest is the chain-day maximum**, as p14 took it. The windowed versions use the 7-minute window's maximum, as live does. A chain-day whose maximum is NaN or ≤ 0 gives no streaming fire. The detector's own `oi <= 0` check lets NaN through, and NaN then passes both volume/OI gates.
8. **Dedupe is a guard, not a measured path.** Each version stores a fire once per (chain, trigger time), keeping its first emitting `scanEnd`, as live's `ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING` does.
   - In practice the next scan seeds with that trigger and its cooldown blocks a re-emit, so the guard should never act.
   - Its test asserts that the next scan adds nothing.
9. **A null `volume` on a print** takes the chain's last non-null value, or 0 before the first one, because UW's counter is cumulative. Nulls are counted per day.
10. **`ws-check`'s join** is on tape `id` = `ws_trade_id`. When under 99% of websocket rows join that way, it falls back to (chain, millisecond time, price, size), keeping only unique matches, and says so.
    - The fallback tries both millisecond modes (truncate and round) and keeps the one with more unique matches. That avoids deriving the mode from rows joined by it.
11. **Where each run happens:**
    - **From the branch, before the yes:** `port-parity` and `ws-check` may run there. They compute no outcome.
      - `docs/tmp/` is gitignored and each checkout has its own, so `port-parity` from the branch passes `--tapes-dir F:/dev/strike-calculator/docs/tmp/lottery-tapes`.
      - After the merge, `ws_check.json` and `port_parity.json` are copied from the worktree's `docs/tmp/lottery-cumvol-gate/` into the main checkout's before the worktree is removed.
    - **From `main`, after the merge:** `replay`, `fidelity` and `report`.
12. **Streaming classifies a fire's mode against live's anchor.** It uses the spot of the chain's first print with a usable spot at or after `cron_scan_end_ms − 7 min`. That is the first tick of the window the run that emits it would read, which is what live's `spotAtFirst` is.
    - The day's first spot would mix a moneyness effect into "streaming vs `window7`" on the Mode B names. Example: a name opens at 40 and trades at 45 when a 45 call bursts. Against 40 the call is 12.5% out of the money and dropped; against 45 it is in play.
    - That print always exists: the trigger itself has a usable spot.
13. **The added cohort is reported descriptively.** Its difference, interval and day count are shown, but not labeled better, no worse or worse, because the spec defines the reading only for the whole-feed number. With one paired day, the interval collapses to a point.
14. **A session with no landed tape** gets a `days/{date}.no-tape.json` marker from `replay`. `fidelity` and `report` list those days as "no tape" and leave them out, rather than refusing for a day that can never be replayed.
15. **Duplicate tape ids are dropped** (the first kept), as live dedupes on `ws_trade_id`. They are counted per day, alongside rows with a null or ≤ 0 `size`, which are dropped too.

## Review Focus

1. **Daylight saving.** Sessions span the 2026-11-01 change, so a cron minute computed in fixed UTC would be off by an hour after it. Tested in Task 3 (`cron_scan_ends` on 10-30 and 11-02).
2. **Half days** (11-27, 12-24). The walk ends at 13:05 ET; the price path still runs to 16:15 ET. Tested in Tasks 2 and 3.
3. **A version with no priced first fire on a day, or in the whole window.**
   - The day leaves that comparison's pairs; nothing crashes or divides by zero.
   - A comparison with no paired days reads "inconclusive" with `n_days = 0`.
   - Tested in Tasks 5 and 8.
4. **Null fields on prints:** null `volume` (forward-filled), null OI (ignored in the max), null spot on the first tick. Tested in Tasks 3 and 4a.
5. **A trigger still in the next minute's scan** adds nothing there: its seed and cooldown block it. A seed exactly 10 minutes old still seeds. Tested in Task 4a.
6. **A Neon or R2 failure** in `ws-check`, `fidelity` or `replay` exits 1, names the exception class only and writes no result file. Tested in Tasks 6 and 7.

---

### Task 1: Bring the Python detector up to the live one (Phase 1)

**Files:**
- Modify: `scripts/lottery_detector_py.py` (header; `OptionTradeTick`, `LotteryFire`, `LotteryFireRecord`, `detect_chain_fires`, `enrich_fires`)
- Test: `scripts/test_lottery_detector_py.py`

**Interfaces:**
- Produces:
  - `OptionTradeTick.cum_volume: Optional[int] = None`, the last field;
  - `LotteryFire.spot_at_trigger: float`, right after `spot_at_first`, as in TS `LotteryFire`;
  - `LotteryFire.trigger_index: int = -1` and `LotteryFire.entry_index: int = -1`, the last fields;
  - `LotteryFireRecord.spot_at_trigger: float`, after `spot_at_first`, which `enrich_fires` passes through.

- [ ] **Step 1: Write the failing tests** in `scripts/test_lottery_detector_py.py`, beside the existing detector tests. The first three mirror `api/__tests__/lottery-finder.test.ts` by name; the last four test the Python-only extras.

```python
def test_detector_captures_trigger_tick_spot_distinct_from_first():
    ticks = [replace(t, underlying_price=1175.0) if i >= 3 else t for i, t in enumerate(fireable_stream())]
    [f] = detect_chain_fires(ticks, 1000, 0)
    assert f.spot_at_first == 1170.0 and f.spot_at_trigger == 1175.0

def test_detector_skips_fire_when_trigger_tick_has_null_spot():
    ticks = [replace(t, underlying_price=None) if i >= 4 else t for i, t in enumerate(fireable_stream())]
    assert detect_chain_fires(ticks, 1000, 0) == []

def test_detector_spot_at_trigger_per_cooldown_separated_burst():
    # first burst = fireable_stream() (spot 1170); second burst at 400..500 s,
    # sizes 50,30,30,30,30,30, price 0.3, spot 1185, exactly as the TS test
    fires = detect_chain_fires(first + second, 1000, 0)
    assert [f.spot_at_trigger for f in fires[:2]] == [1170.0, 1185.0]
    assert [f.spot_at_first for f in fires[:2]] == [1170.0, 1170.0]

def test_detector_skipped_null_spot_trigger_starts_no_cooldown():
    # fireable_stream() plus a 7th tick at 180 s; tick 4 has null spot, ticks 5 and 6 have spot
    fires = detect_chain_fires(ticks, 1000, 0)
    assert len(fires) == 1 and fires[0].trigger_index == 5

def test_detector_reports_trigger_and_entry_index():
    [f] = detect_chain_fires(fireable_stream(), 1000, 0)
    assert (f.trigger_index, f.entry_index) == (4, 5)
    [g] = detect_chain_fires(fireable_stream()[:5], 1000, 0)  # trigger is the last tick
    assert (g.trigger_index, g.entry_index) == (4, 4)

def test_detector_cum_volume_counts_the_morning():
    # oi 1000; six ask ticks of size 12, 30 s apart: window 60/1000 = 0.06 passes,
    # own running sum at tick 4 is 60/1000 = 0.06 and fails the 0.10 gate
    plain = [make_tick(30 * j, size=12) for j in range(6)]
    assert detect_chain_fires(plain, 1000, 0) == []
    morning = [replace(t, cum_volume=300 + 12 * (j + 1)) for j, t in enumerate(plain)]
    [f] = detect_chain_fires(morning, 1000, 0)
    assert f.trigger_index == 4 and isclose(f.trigger_vol_to_oi_cum, 0.36)

def test_detector_cum_volume_zero_blocks_every_fire():
    ticks = [replace(t, cum_volume=0) for t in fireable_stream()]
    assert detect_chain_fires(ticks, 1000, 0) == []
```

`replace` is `dataclasses.replace`. If an existing test builds `LotteryFire` or `LotteryFireRecord` directly, it passes `spot_at_trigger` the way the TS enrich tests do (1170 and 1182). Add one enrich test asserting `spot_at_trigger` passes through `enrich_fires` unchanged.

- [ ] **Step 2: Run** `PY -m pytest scripts/test_lottery_detector_py.py -q`. Expected: the new tests FAIL (`AttributeError`/`TypeError` on the new fields).

- [ ] **Step 3: Implement.**
  - **The trigger-tick check:** placed exactly where TS has it, after `if entry.price <= 0: continue`: `if cur.underlying_price is None or cur.underlying_price <= 0: continue`, then `spot_at_trigger = cur.underlying_price`. A skipped trigger does not set `last_fire_ts`.
  - **The cumulative gate's numerator:** `cum_vol` keeps its running sum; the gate reads `cur.cum_volume if cur.cum_volume is not None else cum_vol`.
  - **The indices:** set `trigger_index = i` and `entry_index = entry_idx` on each fire.
  - **The header:** add a paragraph after "DO NOT diverge…":

  > Python-only extras, used only by `scripts/lottery_cumvol_gate_study.py` (spec `docs/superpowers/specs/2026-12-27-lottery-cumvol-gate-study-design.md`): `OptionTradeTick.cum_volume`, which, when set, is the tick's cumVol for the cumulative vol/OI gate, and `LotteryFire.trigger_index` / `entry_index`, the positions in the array passed in. The TS detector has neither; with `cum_volume` unset the port is the TS algorithm.

  - **Also in the header:** the file also serves `scripts/ticker_discovery_audit.py` and the study, and both now skip null-spot triggers as live does.

- [ ] **Step 4: Run** `PY -m pytest scripts/test_lottery_detector_py.py -q`, then every `scripts/test_*.py` that imports `lottery_detector_py`, `backfill_lottery_fires_for_ticker` or `ticker_discovery_audit` (find them with `grep -l`). Expected: all PASS.

- [ ] **Step 5: Commit** `feat(lottery): Mirror the trigger-tick spot check in the Python detector and add the study's extras`.

---

### Task 2: Pricing (`_cumvol_pricing.py`)

**Files:**
- Create: `scripts/_cumvol_pricing.py`
- Test: `scripts/test_cumvol_pricing.py`

**Interfaces:**
- Produces:

```python
STOP_PCT = -30.0; TRAIL_ARM_PCT = 30.0; TRAIL_GIVEBACK_PTS = 10.0
KNOWN_AT_DELAY_MS = 5_000; ENTRY_WAIT_CAP_MS = 300_000
Status = Literal['priced', 'no_print', 'no_timely_entry', 'no_ask']

@dataclass(frozen=True)
class ExitResult:
    ret_pct: float; exit_offset: int; stopped: bool; peak_pct: float

@dataclass(frozen=True)
class Priced:
    status: Status
    entry_idx: int | None; entry_ms: int | None; entry_ask: float | None; delay_ms: int | None
    ret_pct: float | None; stopped: bool | None; stopped_on_entry: bool | None; peak_pct: float | None

def exit_return(prices: np.ndarray, entry_ask: float) -> ExitResult
def path_end_ms(day: date) -> int                      # 16:15 America/New_York on `day`, epoch ms
def price_at_index(t_ms, price, ask, idx: int, end_ms: int) -> Priced           # the detector entry
def price_known_at(t_ms, price, ask, known_ms: int, end_ms: int) -> Priced      # first print at or after known_ms
```

- **The arrays:** `t_ms`, `price` and `ask` are one chain-day's sorted arrays, from Task 3's `ChainDay`.
- **`exit_return`** is `stop_check.exit_r(series, entry, stop=True, trail=True)`:
  - `r = (prices − ask) / ask × 100`;
  - the exit is the first offset where (`runmax ≥ 30` and `r ≤ runmax − 10`) or `r ≤ −30`, else the last;
  - `stopped = r[i] ≤ −30 and not max(r[:i+1]) ≥ 30`;
  - `peak_pct = max(r)` over the whole path.
- **`price_known_at`'s order of checks:**
  - no print at or after `known_ms` → `no_print`;
  - entry time > `known_ms + ENTRY_WAIT_CAP_MS` → `no_timely_entry`;
  - entry time > `end_ms` → `no_print`;
  - ask NaN, ≤ 0 or infinite → `no_ask` (as built: the infinite case was added);
  - otherwise priced on the path, from the entry index (included) through the last print at or before `end_ms`.
  - `stopped_on_entry = stopped and exit_offset == 0`.
  - `delay_ms` = entry time − `known_ms` (`None` for `price_at_index`).

- [ ] **Step 1: Write the failing tests.** One table test of `exit_return`:

| Case | prices, ask | ret_pct | exit_offset | stopped | peak_pct |
|---|---|---|---|---|---|
| gap through the stop on the entry print | [0.10], 0.15 | −33.333… | 0 | True | −33.333… |
| trail exit | [1.0, 1.2, 1.5, 1.39, 1.0], 1.0 | 39.0 | 3 | False | 50.0 |
| neither, so last print | [1.0, 1.1, 1.05], 1.0 | 5.0 | 2 | False | 10.0 |
| stop, never armed | [1.0, 0.9, 0.7, 0.5], 1.0 | −30.0 | 2 | True | 0.0 |
| armed then crash: the trail exit, not the stop | [1.0, 1.3, 0.6], 1.0 | −40.0 | 2 | False | 30.0 |

  Also:
  - `test_known_at_waits_for_the_first_print_at_or_after` (a print exactly at `known_ms` is taken);
  - `test_known_at_over_five_minutes_is_no_timely_entry` (300,001 ms late);
  - `test_known_at_at_exactly_five_minutes_is_priced`;
  - `test_no_print_after_known_is_no_print`;
  - `test_entry_after_1615_is_no_print`;
  - `test_zero_or_nan_ask_is_no_ask`;
  - `test_path_stops_at_1615`: prints after 16:15 ET are ignored;
  - `test_path_end_on_a_half_day_is_still_1615`, with `path_end_ms(date(2026, 11, 27))` equal to the epoch ms of 2026-11-27 21:15 UTC;
  - `test_path_end_after_dst`: 2026-11-02 gives 21:15 UTC, 2026-10-30 gives 20:15 UTC.

- [ ] **Step 2: Run** `PY -m pytest scripts/test_cumvol_pricing.py -q`. Expected: FAIL (module missing).

- [ ] **Step 3: Implement** with numpy and `bisect`/`np.searchsorted` (`side='left'` for "at or after").

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Commit** `feat(scripts): Add the volume-gate study's ask entry and trail-plus-stop pricing`.

---

### Task 3: The day frame (`_cumvol_engine.py`, part 1)

**Files:**
- Create: `scripts/_cumvol_engine.py`
- Test: `scripts/test_cumvol_engine.py`

**Interfaces:**
- Consumes: `lottery_detector_py` (`LOTTERY_V3_TICKERS`, `LOTTERY_EXTENDED_TICKERS`, `SideLit`); `session_bounds` from `uw-stream/src/market_calendar.py`, loaded by path as `scripts/enrich_interval_ba_outcomes.py` loads it (`MARKET_CALENDAR_PATH`).
- Produces:

```python
INDEX_ROOTS = frozenset({'SPXW', 'NDXP'}); EXCLUDED_ROOTS = frozenset({'RUTW'})
SCAN_WINDOW_MS = 420_000; SCAN_OFFSET_MS = 16_000

@dataclass
class ChainDay:
    chain: str; root: str; option_type: Literal['C', 'P']; strike: float; expiry: date; dte: int
    group: Literal['main', 'index']
    t_ms: np.ndarray        # int64, live's millisecond time, ascending in the replay's order
    price: np.ndarray; size: np.ndarray            # float64, int64
    spot: np.ndarray; iv: np.ndarray; delta: np.ndarray; oi: np.ndarray   # float64, NaN for null
    side: np.ndarray        # object: 'ask' | 'bid' | 'mid' | 'no_side'
    ask: np.ndarray         # float64 nbbo_ask, NaN for null (all NaN from a ws jsonl tape)
    day_cum: np.ndarray     # int64 cumsum(size): the day's kept prints so far, pre-market included
    uw_cum: np.ndarray      # float64 UW `volume`, forward-filled, 0 before the first non-null

@dataclass
class DayFrame:
    day: date; chains: dict[str, ChainDay]
    rows_read: int; rows_kept: int; null_volume: int; off_date_rows: int; bad_size_rows: int; dup_id_rows: int

def occ_root(chain_id: str) -> str                         # chain_id[:-15]
def side_from_tags(tags: str | None) -> str                # '{ask_side,bearish}' -> 'ask'
def ms_time(t_us: np.ndarray, mode: Literal['truncate', 'round']) -> np.ndarray
def in_cut(root: str, dte: int, excluded: frozenset[str] = EXCLUDED_ROOTS) -> bool
def cron_scan_ends(day: date, offset_ms: int = SCAN_OFFSET_MS) -> list[int]
def load_tape_day(parquet: Path, day: date, *, ms_mode: str, ids_match: bool) -> DayFrame
def load_ws_jsonl_day(path: Path, day: date) -> DayFrame   # port-parity source
```

**Behavior the tests pin:**
- **`side_from_tags`:** strip the braces, split on `,`, and take the first of `ask_side`/`bid_side`/`mid_side` (uw-stream's `_TAG_TO_SIDE`). Otherwise `'no_side'`. A bare comma list works too.
- **`in_cut`:** `root not in excluded` and either
  - (`root in LOTTERY_V3_TICKERS` and `dte == 0`), or
  - (`root in LOTTERY_EXTENDED_TICKERS − {SPY, IWM}` and `1 ≤ dte ≤ 3`).
- **`cron_scan_ends`:** one value per minute from `open − 5 min` to `close + 5 min` inclusive, plus `offset_ms`, from `session_bounds(day)`, and `[]` on a closed day.
- **`load_tape_day`:**
  - **The read:** DuckDB (`threads=4`, `memory_limit='4GB'`, `temp_directory` under the out dir) reads `id, option_chain_id, option_type, strike, expiry, epoch_us(executed_at) AS t_us, price, size, underlying_price, tags, implied_volatility, delta, open_interest, volume, nbbo_ask, canceled` plus `file_row_number`.
  - **The cut runs in the query,** so a day never loads every underlying (a tape day is 1.1–1.7 GB over all of them). The `WHERE` holds:
    - `left(option_chain_id, length(option_chain_id) - 15) IN (<every root in_cut can accept>)`, never `option_chain_id[:-15]`, which in DuckDB keeps one character too many (`tape-facts.md` §3.4);
    - `date_diff('day', DATE '<day>', expiry) BETWEEN 0 AND 3`;
    - `price > 0` and `size > 0`.
    - Python's `in_cut` then applies the exact per-root DTE rule.
  - **What it drops:**
    - rows that are canceled (boolean true, or the strings `t`/`true`);
    - rows with a null `size` (counted in `bad_size_rows`);
    - a second row with an `id` already seen (first kept; counted in `dup_id_rows`);
    - rows whose America/New_York date of `t_us` isn't `day` (counted in `off_date_rows`).
  - **What it keys and maps:** `root = occ_root`, `dte = (expiry − day).days`, `group = 'index' if root in INDEX_ROOTS`, and `option_type` `call`/`put` → `C`/`P`.
  - **Order within a chain:**
    - when `ids_match`: (`t_ms`, lowercase `id`, `file_row_number`);
    - otherwise: (`t_ms`, `t_us`, `volume`, `file_row_number`).
- **`load_ws_jsonl_day`:**
  - **The source:** streams `[ticker, chain, type, strike, expiry, execMs, price, size, und, side, iv, delta, gamma, oi]` lines.
  - **Keys:** `root = ticker`, the cut with `excluded=frozenset()`.
  - **Order:** stable on (`execMs`, line number), as `replay-day.ts`'s stable sort.
  - **Empty columns:** `ask`, `uw_cum` all NaN/0.

- [ ] **Step 1: Write the failing tests.** Build tiny Parquet days with pyarrow in `tmp_path`, column types as the S1+ tape (TIMESTAMPTZ, DOUBLE, INTEGER, brace tags).
  - `test_side_from_tags_table`: braces, bare list, `no_side`, None, `{bullish}` → no_side.
  - `test_occ_root_strips_fifteen_characters`: `occ_root('SPXW300101C00001000') == 'SPXW'` (a made-up contract: 2030 expiry, strike 1).
  - `test_in_cut_table`:
    - SPY dte 0 → True; SPY dte 1 → False; META dte 2 → True; META dte 0 → False;
    - SPXW dte 0 → True; RUTW dte 0 → False; RUTW dte 0 with `excluded=frozenset()` → True; AAPL dte 4 → False.
  - `test_cron_scan_ends_full_day_edt`: `cron_scan_ends(date(2026, 10, 30))` has 401 values, the first 2026-10-30T13:25:16Z and the last 20:05:16Z.
  - `test_cron_scan_ends_after_dst`: 2026-11-02 starts 14:25:16Z.
  - `test_cron_scan_ends_half_day`: 2026-11-27 has 221 values and ends 18:05:16Z.
  - `test_cron_scan_ends_holiday_is_empty`: 2026-11-26 → [].
  - `test_load_drops_canceled_nonpositive_off_cut_and_off_date` (both canceled encodings; price 0; size 0 and null; a 4-DTE row; an off-date row).
  - `test_load_drops_a_duplicate_id_and_counts_it`.
  - `test_load_keys_on_occ_root_not_underlying_symbol`: a row whose `underlying_symbol` is `SPX` and chain is `SPXW…` lands under root SPXW, group `index`. It goes through `load_tape_day`'s SQL, so a wrong slice fails it.
  - `test_load_orders_same_ms_by_id_when_ids_match`, and `…_by_counter_otherwise`: two prints in one millisecond with `id` and `volume` in opposite orders.
  - `test_ms_time_truncate_and_round`: 1,234,567 µs → 1234 truncated, 1235 rounded.
  - `test_uw_cum_forward_fills_null_volume`: volumes [None, 5, None, 9] → [0, 5, 5, 9]; `null_volume == 2`.
  - `test_day_cum_counts_premarket`: a 08:00 ET print counts in `day_cum`.
  - `test_ws_jsonl_keeps_file_order_for_ties`.

- [ ] **Step 2: Run** `PY -m pytest scripts/test_cumvol_engine.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement** the signatures above.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): Load a Full Tape day for the volume-gate replay`.

---

### Task 4a: The cron walk for the windowed versions (`_cumvol_engine.py`, part 2)

**Files:**
- Modify: `scripts/_cumvol_engine.py`
- Test: `scripts/test_cumvol_engine.py`

**Interfaces:**
- Consumes: `ChainDay`, `DayFrame` and `cron_scan_ends` (Task 3); `detect_chain_fires`, `classify_mode`, `OptionTradeTick` and `VOL_TO_OI_WINDOW_MIN` (Task 1).
- Produces:

```python
WINDOWED = ('window7', 'uw-volume', 'day-sum')
PER_CHAIN_MIN_PRINTS = 5; PRIOR_FIRE_LOOKBACK_MS = 600_000

@dataclass
class Fire:
    version: str; chain: str; trigger_idx: int; entry_idx: int        # chain-day indices
    trigger_ms: int; entry_ms: int; entry_price: float
    oi: int; dte: int; mode: str; cum_used: float; vol_to_oi_cum: float
    scan_end_ms: int | None; cron_scan_end_ms: int | None; lag_ms: int
    recheck: bool | None = None

def ticks_for(chain: ChainDay, lo: int, hi: int) -> list[OptionTradeTick]
def walk_windowed(day: DayFrame, scan_ends: list[int], versions: Sequence[str] = WINDOWED) -> dict[str, list[Fire]]
```

**`walk_windowed`, for each `scanEnd`, for each chain:**
- **The slice:** `lo, hi` = the chain's prints with `scanEnd − SCAN_WINDOW_MS ≤ t_ms ≤ scanEnd` (both ends closed; zero ingest lag).
- **Skips:**
  - `hi − lo < 5`;
  - `oi = nanmax(oi[lo:hi])` is NaN or ≤ 0;
  - `size[lo:hi].sum() / oi < VOL_TO_OI_WINDOW_MIN`. That is exact: no 5-minute window inside the slice can pass the window gate.
- **The ticks:** `ticks_for` once per slice. `executed_at` is the UTC datetime of `t_ms`, `expiry` is UTC midnight, `side` is the given string, and NaN becomes None.
- **Per version:**
  - set each tick's `cum_volume`:
    - `window7`: None;
    - `uw-volume`: `int(uw_cum[lo+j])`;
    - `day-sum`: `int(day_cum[lo+j])`;
  - **the seed:** the version's last stored trigger on the chain, if it is ≥ `scanEnd − PRIOR_FIRE_LOOKBACK_MS`, else None;
  - **the detection:** `detect_chain_fires(ticks, oi, chain.dte, seed)`;
  - **mode:** `classify_mode(chain.root, chain.dte, f.trigger_ask_pct, chain.strike, f.spot_at_first)`, dropping `OUT_OF_UNIVERSE`;
  - **storage:** `(chain, trigger_ms)` not yet stored for this version → store with this `scanEnd` (`lag_ms = scanEnd − trigger_ms`); always raise the version's seed to the max trigger seen.
- **`cum_used`:**
  - `window7`: `day_cum[t] − day_cum[lo−1]`, or `day_cum[t]` when `lo == 0`;
  - otherwise the value given to the trigger tick.
- **Indices:** `trigger_idx = lo + f.trigger_index`, and likewise `entry_idx`.

- [ ] **Step 1: Write the failing tests** with hand-built `DayFrame`s (one or two `ChainDay`s, SPY 0DTE, ticks 30 s apart).
  - `test_window7_misses_and_day_sum_catches_the_morning_example`: OI 1,000; 300 contracts at 09:00 ET; a 60-contract ask burst of 6 prints at 11:00 ET.
    - Over the 11:00–11:07 scans, `window7` has no fire, while `day-sum` and `uw-volume` (volume = running count) fire once each.
    - The burst is six 10-lot prints; the 5th is the trigger, so the `day-sum` fire's `cum_used == 350` (300 plus the five burst prints up to it).
  - `test_next_scan_adds_nothing_for_a_stored_trigger`: a trigger seen by two consecutive scans → one stored fire, whose `scan_end_ms` is the earlier one. The second scan emits no new fire for it (call 8).
  - `test_seed_exactly_ten_minutes_old_still_seeds`: last trigger at `scanEnd − 600_000` blocks a new trigger 4 min later under the cooldown; at `− 600_001` it doesn't seed.
  - `test_prefilter_skip_matches_no_prefilter`: on a random synthetic day (fixed seed, 30 chains), monkeypatch the prefilter off and assert identical fire lists.
  - `test_out_of_universe_fire_is_not_stored_and_does_not_seed`: Mode B chain far out of the money.
  - `test_null_first_tick_spot_blocks_the_slice` (live's first-tick rule).
  - `test_lag_is_scan_end_minus_trigger`.
  - `test_versions_share_all_but_cum_volume`: with `uw_cum == day_cum`, `uw-volume` and `day-sum` give identical fires.

- [ ] **Step 2: Run** `PY -m pytest scripts/test_cumvol_engine.py -q`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): Walk the cron's minutes for the windowed volume-gate versions`.

---

### Task 4b: Streaming, the full-window re-check and a priced day (`_cumvol_engine.py`, part 3)

**Files:**
- Modify: `scripts/_cumvol_engine.py`
- Test: `scripts/test_cumvol_engine.py`

**Interfaces:**
- Consumes: Tasks 2, 3 and 4a; `MIN_ALERT_ENTRY_PRICE = 0.1`, a module constant here, pinned by a test that reads `api/_lib/constants.ts`, as `test_lottery_exit_study.py` does.
- Produces:

```python
STREAMING = 'streaming'; ALL_VERSIONS = WINDOWED + (STREAMING,)
RULES = {'window7': ('known_at', 'detector'), 'uw-volume': ('known_at', 'detector'),
         'day-sum': ('known_at', 'detector'), 'streaming': ('known_at', 'cron', 'detector')}
PRICE_FIELDS = ('status', 'entry_ms', 'ask', 'delay_ms', 'ret_pct', 'stopped', 'stopped_on_entry', 'peak_pct')

def streaming_fires(day: DayFrame, scan_ends: list[int]) -> list[Fire]
def full_window_recheck(chain: ChainDay, fire: Fire) -> bool | None
def replay_day(day: DayFrame, scan_ends: list[int], versions: Sequence[str] = ALL_VERSIONS) -> pd.DataFrame
```

**`streaming_fires`, per chain:**
- **The array:** from the first index whose `spot` is > 0, to the end of the day. No usable spot → no fires.
- **`cum_volume`:** `day_cum[k]` when `scan_ends[0] − SCAN_WINDOW_MS ≤ t_ms[k] ≤ scan_ends[-1]`, else 0 (call 5).
- **OI and DTE:** `oi = nanmax(chain.oi)` over the chain-day (call 7). NaN or ≤ 0 → no fires for the chain. `dte = chain.dte`; no seed.
- **Mode:** `classify_mode(chain.root, chain.dte, f.trigger_ask_pct, chain.strike, anchor)`, where `anchor` is the spot of the chain's first print with a usable spot at or after `cron_scan_end_ms − SCAN_WINDOW_MS` (call 12), not `f.spot_at_first`. Drop `OUT_OF_UNIVERSE`.
- **Times:** `cron_scan_end_ms` = the first `scanEnd` ≥ trigger; `scan_end_ms` = None; `lag_ms = cron_scan_end_ms − trigger_ms`.

**`full_window_recheck`** (call 4):
- **The array:** the chain's ticks with `t_ms > trigger_ms − 300_000` and index ≤ `trigger_idx`. If its first tick's `spot` is NaN or ≤ 0 → None.
- **`cum_volume`:** 0 on every tick but the last, where it is `fire.cum_used`.
- **The run:** `detect_chain_fires(ticks, fire.oi, fire.dte, None)`. True iff a fire has `trigger_index == len(ticks) − 1`.

**`replay_day`:**
- **Fires:** walk, streaming and re-check for every fire.
- **First fires:** per version, mark `is_first` on the earliest `trigger_ms` per chain among fires with `entry_price ≥ MIN_ALERT_ENTRY_PRICE`. Every fire carries `n_fires_contract_day`.
- **Pricing:** price each first fire under each of its rules (re-fires are not priced). `path_end_ms(day.day)` is the end.
  - `known_at`:
    - windowed: `price_known_at(…, scan_end_ms + 5_000, …)`;
    - streaming: `price_known_at(…, trigger_ms + 5_000, …)`;
  - `cron` (streaming only): `price_known_at(…, cron_scan_end_ms + 5_000, …)`;
  - `detector`: `price_at_index(…, entry_idx, …)`.
- **The frame:** one row per fire.
  - Columns: `version, group, date, root, option_chain_id, option_type, strike, expiry, dte, mode, trigger_ms, trigger_idx, entry_idx, entry_ms, entry_price, open_interest, cum_used, vol_to_oi_cum, scan_end_ms, cron_scan_end_ms, lag_s, recheck, is_first, n_fires_contract_day`, plus `{rule}_{field}` for every rule in `RULES` and every field in `PRICE_FIELDS`.
  - A rule a version doesn't use, or a row that isn't a first fire, holds null.

- [ ] **Step 1: Write the failing tests.**
  - `test_streaming_fires_where_the_clipped_window_cannot`: a burst whose 5-min window straddles a scan's 7-min edge.
  - `test_streaming_ignores_triggers_outside_the_cron_reach_and_they_start_no_cooldown`: a qualifying burst triggering at 09:16 ET, before the reach starts (09:25:16 − 7 min = 09:18:16 ET), then a second one triggering at 09:19:30 ET, inside the first's 5-minute cooldown. The first gives no fire; the second fires.
  - `test_streaming_starts_at_first_usable_spot_but_counts_earlier_size`.
  - `test_streaming_cron_scan_end_is_first_scan_end_at_or_after_trigger`.
  - `test_recheck_true_when_full_window_passes`.
  - `test_recheck_false_when_bid_prints_before_the_scan_window_sink_the_ask_share`: the spec's clipped-window example.
    - Bid prints at trigger − 4.5 min fall outside a lag-3-min scan's array, which starts, inclusive, at trigger − 4 min.
    - Over the full window (trigger − 5 min, trigger] the ask share is < 0.52.
  - `test_streaming_skips_a_chain_day_with_no_open_interest`: every `oi` NaN → no fire and no exception (the detector alone would fire).
  - `test_streaming_mode_uses_the_emitting_window_anchor`: a Mode B chain opens with spot 40, and its 45 call bursts at 14:00 ET with spot 45. Classified against 45 → kept as Mode B. The day's first spot (40) would have dropped it.
  - `test_recheck_earlier_tick_cannot_block_the_trigger` (the mask).
  - `test_recheck_none_when_first_tick_has_no_spot`.
  - `test_first_fire_filters_entry_floor_before_choosing`: fires at 10:00 (entry 0.08) and 10:06 (0.20) → the 10:06 one is first.
  - `test_refires_are_counted_not_priced`.
  - `test_replay_day_columns_and_rule_nulls`: windowed rows have null `cron_*`.
  - `test_min_alert_entry_price_matches_constants_ts`.

- [ ] **Step 2: Run** `PY -m pytest scripts/test_cumvol_engine.py -q`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): Add the streaming version, the full-window re-check and day pricing`.

---

### Task 5: The statistics (`_cumvol_stats.py`)

**Files:**
- Create: `scripts/_cumvol_stats.py`
- Test: `scripts/test_cumvol_stats.py`

**Interfaces:**
- Consumes: the `replay_day` frame's columns (Task 4b).
- Produces:

```python
ALPHA = 0.05 / 3; N_BOOT = 10_000; BOOTSTRAP_SEED = 20261227
MARGIN_PP = 1.0; POWER = 0.80; UNPRICED_FLAG_PP = 2.0
Reading = Literal['better', 'no worse', 'worse', 'inconclusive']

@dataclass(frozen=True)
class Comparison:
    n_days: int; diff: float; lo: float; hi: float; se: float; mde: float; reading: Reading
    pooled_diff: float; pooled_lo: float; pooled_hi: float

def first_fires(fires: pd.DataFrame, version: str, group: str = 'main') -> pd.DataFrame
def cohorts(x_first: pd.DataFrame, w_first: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]  # kept, added, dropped
def compare(x: pd.DataFrame, w: pd.DataFrame, rule: str, seed_key: int, n_boot: int = N_BOOT) -> Comparison
def mde(se: float, alpha: float = ALPHA, power: float = POWER) -> float
def reading(lo: float, hi: float, margin: float = MARGIN_PP) -> Reading
def unpriced_share(first: pd.DataFrame, rule: str) -> float
```

**Behavior:**
- **The unit:** `cohorts` keys on (`date`, `option_chain_id`). `kept` holds both sides' trigger times and returns.
- **`compare`:**
  - takes the priced rows (`{rule}_status == 'priced'`), `m(d)` = mean `{rule}_ret_pct` per date for each side, and pairs the days present on both;
  - `diff = mean(D)`;
  - **the bootstrap:** `rng = np.random.default_rng([BOOTSTRAP_SEED, seed_key])` draws `N_BOOT` resamples of the paired days with replacement. The interval is the `ALPHA/2` and `1 − ALPHA/2` percentiles of the resampled means; `se` is their standard deviation.
  - **the pooled difference:** the per-trade means over the paired days' fires, X minus W, with the same resampled day sets (a day-block bootstrap).
  - **No paired days:** `n_days = 0`, every number NaN, reading `inconclusive`.
- **`mde`:** `(norm.ppf(1 − alpha/2) + norm.ppf(power)) × se`.
- **`reading`:** `lo > 0` → better; else `lo > −margin` → no worse; else `hi < −margin` → worse; else inconclusive. A NaN bound → inconclusive.
- **Which frames each comparison takes** (Task 8 calls it):
  - the whole feed: `compare(first_fires(X), first_fires(window7), …)`;
  - the added fires: `compare(added, first_fires(window7), …)`.

- [ ] **Step 1: Write the failing tests.**
  - `test_reading_table`:

| lo, hi | Reading |
|---|---|
| (0.5, 2) | better |
| (−0.5, 2) | no worse |
| (−3, −1.5) | worse |
| (−2, 0.5) | inconclusive |
| (nan, nan) | inconclusive |

  - `test_mde_known_value`: `mde(1.0) == pytest.approx(3.2357, abs=1e-3)`.
  - `test_constant_difference_has_zero_width_interval`: every paired day `D = 2.0` → `diff == lo == hi == 2.0`.
  - `test_day_weighted_differs_from_pooled`: day 1 with X = [10] and W = [0]; day 2 with X = [0, 0, 0] and W = [0] → `diff == 5.0`, `pooled_diff == 2.5`.
  - `test_unpaired_and_unpriced_days_drop_out`: a day where X's only first fire is `no_ask` isn't paired.
  - `test_no_paired_days_is_inconclusive_with_nan`.
  - `test_cohorts_split_kept_added_dropped`.
  - `test_same_seed_same_interval`: two calls are identical, and a different `seed_key` differs.
  - `test_unpriced_share`.
  - The tests pass `n_boot=200`.

- [ ] **Step 2: Run** `PY -m pytest scripts/test_cumvol_stats.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement** with numpy; `scipy.stats.norm` for the quantiles.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): Add the volume-gate study's day-paired bootstrap and reading`.

---

### Task 6: The entry script, the ledger, `port-parity` and `replay`

**Files:**
- Create: `scripts/lottery_cumvol_gate_study.py`
- Create: `scripts/test_lottery_cumvol_gate_study.py`
- Modify: `ml/src/research_ledger/registry.py` (one `STUDIES` entry)

**Interfaces:**
- Consumes: Tasks 2–5; `TapeReader` (`scripts/_tape_reader.py`); the atomic writers from `lottery_exit_study`; `anchor_backfill_extract` (`resolve_env_file`, `load_env_local`) loaded as `lottery_exit_study._load_helpers` does.
- Produces:

```python
STUDY = 'lottery-cumvol-gate'
STUDY_WINDOW = ('2026-09-08', '2026-12-24'); FIDELITY_WINDOW = ('2026-12-01', '2026-12-24')
PORT_PARITY_DAYS = ('2026-10-26', '2026-10-27', '2026-10-28')
DEFAULT_OUT_DIR = REPO_ROOT / 'docs' / 'tmp' / 'lottery-cumvol-gate'
DEFAULT_TAPES_DIR = REPO_ROOT / 'docs' / 'tmp' / 'lottery-tapes'
REPLAY_CODE = ('scripts/_cumvol_engine.py', 'scripts/_cumvol_pricing.py', 'scripts/lottery_detector_py.py',
               'uw-stream/src/market_calendar.py')

def replay_stamp(ws_check: Mapping[str, Any]) -> str   # sha256 of REPLAY_CODE bytes, in order, + ms_mode + ids_match
def day_path(out_dir: Path, day: str) -> Path          # out_dir / 'days' / f'{day}.parquet'
def meta_path(out_dir: Path, day: str) -> Path         # out_dir / 'days' / f'{day}.meta.json'
def no_tape_path(out_dir: Path, day: str) -> Path      # out_dir / 'days' / f'{day}.no-tape.json'
def read_days(out_dir: Path, window: tuple[str, str]) -> tuple[pd.DataFrame, list[dict], list[str], list[str]]
    # (all fires, metas, trading days not replayed, trading days with no tape);
    # raises MixedStamps on mixed `stamp` values
def main(argv: Sequence[str] | None = None) -> int
```

**The CLI:**
- **Shared arguments:** `--out-dir` (default `DEFAULT_OUT_DIR`) and `--env-file`.
- **Subcommands:**
  - `ws-check`;
  - `port-parity [--tapes-dir]`;
  - `replay --from D --to D` (or `--dates D …`);
  - `fidelity --from D --to D --bad-runs PATH`;
  - `report --from D --to D`.
  - Dates are checked against `STUDY_WINDOW` at parse time (a usage error, exit 2, no record).
- **The run block** (rule 1): `with research_run(STUDY, params=…, declared_window=…, seed=…) as run:` after parsing.
  - `run.require_attachable_dir(args.out_dir)` comes first.
  - A nonzero code → `run.mark_error('ExitCode', str(code))`.
  - `seed` is `BOOTSTRAP_SEED` for `report`, else None.
  - The declared window: (`--from`, `--to`), or the first and last of `--dates`; port-parity's three days; `(None, None)` for `ws-check`.
- **Path:** append `REPO_ROOT / 'ml' / 'src'` to `sys.path` at module top, before `from research_ledger import research_run` (rule 8).

**`port-parity`:**
- **The walk:** for each of `PORT_PARITY_DAYS`, `load_ws_jsonl_day(tapes_dir / f'tape-{d}.jsonl.gz', d)`, then `walk_windowed(day, cron_scan_ends(d, 17_000), ('window7',))`. `run.observe_dates([d])`.
- **The comparison,** against `replay-{d}.json`:
  - total stored fires = `summary.replayFires`;
  - new fires per run minute (by `scan_end_ms − 17_000`, as `HH:MM` UTC) = `perRun`;
  - every `missingSample` (`chain`, `t`) is stored, first emitted in the minute its `firstRunMin` names.
- **Output:** a line per day; mismatched minutes are listed (the first 20).
  - Exit 1 on any mismatch. A mismatch only on 10-26 or 10-28 still exits 1, but the line says "reference from an earlier replay-day.ts; check 10-27 first" (call 3).
  - Writes `port_parity.json` (per day: totals, mismatched minutes, sample misses) and attaches it. No variants (a check, rule 4).

**`replay`:**
- **The prerequisite:** reads `out_dir/ws_check.json` (written by `ws-check`, Task 7); refuses with exit 2 when it's missing.
- **The days:** `TapeReader.from_env(out_dir / 'tape-cache')`; days = `landed_days()` ∩ [from, to] ∩ open sessions.
- **Declared variants,** before the first day:
  - `gate=<v>:entry=<rule>` for each version and each of its `RULES`, nine names;
  - params: `{'version': v, 'entry': rule, 'known_at': 'scanEnd + 5 s' | 'trigger + 5 s' | 'first scanEnd ≥ trigger, + 5 s' | None}`.
- **Resuming:** a day whose `meta.json` holds the current stamp is skipped. Any other day: fetch, `run.observe_dates([day])`, `load_tape_day`, `replay_day`, write the Parquet, then `meta.json` last, then `release(day)`.
  - `meta.json` keys: `date, stamp, git_sha, run_id, scan_offset_ms, ms_mode, ids_match, rows_read, rows_kept, null_volume, off_date_rows, bad_size_rows, dup_id_rows, fires_by_version, secs`.
  - An open session in the range with no landed tape gets `no-tape.json` (`{date, checked_at}`) and is not observed. A later run that finds the tape replaces it.
- **Output:** a line per day with `secs`. A failed day is reported by class and the run goes on, exiting 1 at the end. `run.metrics` gets `{days_replayed, fires_<version>…}`. The reader is closed in `finally`.

**Registry entry:**

```python
"lottery-cumvol-gate": Study(
    slug="lottery-cumvol-gate",
    entry_files=("scripts/lottery_cumvol_gate_study.py",),
    modules=(),
    make_targets=(),
),
```

- [ ] **Step 1: Write the failing tests** in `scripts/test_lottery_cumvol_gate_study.py`. Each test that calls `main()` goes through a `_recorded(ledger_store, argv)` helper shaped like `test_lottery_exit_study.py`'s: exactly one new run, finish `ok` for 0, `error`/`ExitCode` otherwise.
  - `test_replay_records_one_run_with_the_nine_variants_and_the_window`:
    - **Setup:** a fake reader replaces `TapeReader.from_env` and serves one synthetic Parquet day (2026-12-01, about 300 prints over 3 chains, one fireable under `day-sum` only); a `ws_check.json` fixture.
    - **Asserts:** `observed_window == ['2026-12-01', '2026-12-01']`, the nine variant names, `days/2026-12-01.parquet` and `.meta.json` exist with the stamp, and the `day-sum` row is first and priced.
  - `test_replay_skips_a_day_with_the_current_stamp_and_redoes_a_stale_one`.
  - `test_replay_refuses_without_ws_check` → exit 2, finish `error`.
  - `test_replay_reports_a_failed_day_by_class_and_exits_1`: the fake reader raises a `TapeReadError` on one of two days.
    - The other day is written; stderr names the class only.
    - The failed day leaves no `meta.json`.
  - `test_replay_marks_an_unlanded_session_no_tape`.
  - `test_replay_stamp_changes_with_engine_bytes_and_ws_settings` (monkeypatch `REPLAY_CODE` to temp files).
  - `test_read_days_refuses_mixed_stamps`.
  - `test_port_parity_matches_a_synthetic_ts_result`: a tiny jsonl tape plus a `replay-…json` built by the test from known fires → exit 0, with `port_parity.json` attached. Changing one `perRun` count → exit 1, with that minute listed. Changing one sample's `firstRunMin` → exit 1.
  - `test_dates_outside_the_study_window_are_a_usage_error_with_no_run`.

- [ ] **Step 2: Run** `PY -m pytest scripts/test_lottery_cumvol_gate_study.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement** the script and add the registry entry.
- [ ] **Step 4: Run the tests and the ledger's checks.**
  - `PY -m pytest scripts/test_lottery_cumvol_gate_study.py -q`;
  - `cd ml && PY -m pytest tests/test_research_ledger_registry.py tests/test_study_entrypoints.py -q`.
  - Expected: all PASS.
- [ ] **Step 5: Commit** the script, its test and `registry.py` together (rule 6): `feat(scripts): Add the volume-gate study's replay and port-parity runs`.

---

### Task 7: `ws-check` and `fidelity`

**Files:**
- Modify: `scripts/lottery_cumvol_gate_study.py`
- Test: `scripts/test_lottery_cumvol_gate_study.py`

**Interfaces:**
- Consumes: Task 6's CLI, `read_days` and stamps; `anchor_backfill_extract.connect_neon` (wrapped with `redirect_stdout`, as `lottery_exit_study._connect_neon` does); `frame_from_cursor` from `lottery_exit_study`.
- Produces: `out_dir/ws_check.json` (read by `replay`) and `out_dir/fidelity.json` (read by `report`):

```python
# ws_check.json
{"session", "chains", "n_ws_rows", "n_joined", "join": "id" | "fallback", "ids_match_share", "ids_match",
 "volume_present_share", "volume_equal_share", "ms_trunc_share", "ms_round_share", "ms_mode",
 "mismatch": {"price", "size", "side", "iv", "delta", "oi", "spot"}, "run_id"}
# fidelity.json
{"window", "bad_days", "days", "stamp", "replay_run_ids", "contract_day_jaccard", "passed",
 "per_day": [{"date", "jaccard", "live", "replay", "both"}], "fire_key_jaccard",
 "inserted_minus_scan_end_s": {"p10", "median", "p90"}, "first_fire_within_1min_share",
 "entry_price_match_rate", "run_id"}
```

**`ws-check`:**
- **The clock:** refuses (exit 2) unless the CT clock is 15:00–18:00, Tuesday to Friday. The clock is read through one module function, `_now_ct()`, which tests monkeypatch.
- **The session:** the latest landed tape day before today (CT) for which a one-minute probe of `ws_option_trades` at 10:00 ET returns a row (`LIMIT 1`). It probes at most the 3 latest landed days, since websocket rows last about three calendar days. None → exit 2.
- **The chains:** the session's tape day is fetched with `TapeReader` (released at the end). From it come the 10 SPY and 10 QQQ 0DTE chains with the most prints in 10:00–10:15 ET.
- **The query:** one bounded read, `executed_at` in that 15 minutes and `option_chain = ANY(chains)`, selecting `ws_trade_id::text, option_chain, executed_at, price, size, side, implied_volatility, delta, open_interest, underlying_price, canceled, raw_payload->>'volume' AS volume`.
- **The join:** on lowercase tape `id` = `ws_trade_id`, with the fallback of call 10 (both millisecond modes tried; the one with more unique matches kept).
- **The shares:**
  - `ms_mode`: `truncate` if `ms_trunc_share ≥ ms_round_share`, else `round`;
  - `ids_match`: `ids_match_share ≥ 0.99`;
  - numeric mismatch: |Δ| > 1e-4.
- **Recording:** `run.observe_dates([session])`; attach `ws_check.json`.

**`fidelity`:**
- **The prerequisites:** refuses (exit 2) outside 05:00–18:00 CT, when a trading day in the window has neither a day file nor a `no-tape.json`, or on mixed stamps.
  - "No tape" days are listed and left out, like bad days.
  - The clock is checked again before each day. A stop part-way exits 2 and writes no `fidelity.json`, so a partial result can never satisfy `report`.
- **`bad-runs.csv`:** columns `date,reason`. Its dates leave the Jaccard but are still observed.
- **The query,** per day: `SELECT date, option_chain_id, trigger_time_ct, inserted_at, entry_price FROM lottery_finder_fires WHERE date = %s AND inserted_at <= trigger_time_ct + INTERVAL '30 minutes' AND underlying_symbol NOT IN ('SPXW', 'NDXP', 'RUTW') ORDER BY id`. `run.observe_dates` on the returned `date`s.
- **The comparison,** against `window7` rows, group `main`, all stored fires (no 0.10 filter, as live stores all):
  - **contract-day Jaccard,** overall and per day;
  - **fire keys:** greedy nearest match per chain within ±1 ms;
  - **`inserted_at − scanEnd`** quantiles on matched keys;
  - **first-fire timing:** on contract-days in both, the share with |live minute − replay minute| ≤ 1. Live's minute is `floor_minute(inserted_at − 16 s)`; the replay's is `floor_minute(scan_end − 16 s)`.
  - **entry price:** the share of matched keys with |Δ`entry_price`| ≤ 0.005.
- **`passed`:** `contract_day_jaccard ≥ 0.95`. Exit 0 either way. Attach `fidelity.json` and `fidelity_days.csv`. No variants.
- **A Neon error on any day** fails the run (exit 1), names the class only, and writes no `fidelity.json`. A Jaccard over a silently shorter window would look like a result.

- [ ] **Step 1: Write the failing tests.** Fake the Neon connection the way `scripts/test_lottery_exit_study.py`'s `neon` fixture does; synthetic rows only.
  - `test_ws_check_refuses_on_monday_and_outside_1500_1800` (three clock cases) → exit 2, no Neon call.
  - `test_ws_check_refuses_when_no_session_has_ws_rows`.
  - `test_ws_check_writes_shares_and_picks_truncate`: ws times equal the truncated tape times.
  - `test_ws_check_falls_back_when_ids_differ`.
  - `test_ws_check_volume_absent_is_recorded_not_fatal`.
  - `test_fidelity_refuses_after_1800_ct`.
  - `test_fidelity_refuses_with_a_missing_day_file`.
  - `test_fidelity_jaccard_and_pass_flag`: a hand-made live set against replay files with a known overlap. Assert the per-day and overall Jaccard values, `passed`, and that the bad day is excluded but observed.
  - `test_fidelity_key_match_tolerates_one_ms_not_two`.
  - `test_fidelity_first_fire_minute_and_entry_match_rates`.
  - `test_fidelity_stopped_by_the_clock_part_way_writes_nothing`: the clock crosses 18:00 CT before day 2 → exit 2, no `fidelity.json`.
  - `test_fidelity_leaves_out_a_no_tape_day`.
  - **Failure modes (R4).** Each asserts exit 1, finish `error`, stderr naming the exception class and no connection text, and no result file written:
    - `test_ws_check_neon_connect_failure`;
    - `test_ws_check_neon_query_failure`;
    - `test_ws_check_tape_fetch_failure` (`TapeReadError`);
    - `test_fidelity_neon_query_failure_on_one_day` (no `fidelity.json`).

- [ ] **Step 2: Run** `PY -m pytest scripts/test_lottery_cumvol_gate_study.py -q`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): Add the volume-gate study's websocket check and fidelity run`.

---

### Task 8: `report`

**Files:**
- Modify: `scripts/lottery_cumvol_gate_study.py`
- Test: `scripts/test_lottery_cumvol_gate_study.py`

**Interfaces:**
- Consumes: `read_days` (Task 6); `fidelity.json`, `ws_check.json` and `port_parity.json` (Tasks 6–7); `_cumvol_stats` (Task 5).
- Produces: `out_dir/report.md` and `out_dir/summary.csv`. Both are attached.
  - `summary.csv` columns: `group, version, rule, first_fires, all_fires, priced, unpriced_share, mean_ret, median_ret, stopped_share, stopped_on_entry_share, share_ge_50, peak_mean`.

**The checks:**
- **Refusals (exit 2):**
  - `fidelity.json` or `ws_check.json` is missing, or `fidelity.json`'s `window` isn't `FIDELITY_WINDOW`;
  - its `stamp` differs from the day files';
  - the day files' stamps are mixed.
- **Recording:** `run.observe_dates` on the days read.
- **Variants,** declared before any number is computed:
  - the nine `gate=…:entry=…` names (as Task 6);
  - `test=<X>-vs-window7-feed` and `test=<X>-vs-window7-added` for X in (`uw-volume`, `day-sum`, `streaming`).
- **`compare`'s `seed_key`:** the comparison's ordinal in that order (0–5).

**`report.md` sections, in order:**
1. **Fidelity.** Its numbers, first.
   - When `passed` is false, every section after it runs under a "Low fidelity" heading, with the five largest per-day gaps.
   - The `fidelity` and `replay` run ids are listed.
2. **Data:**
   - the sessions read;
   - the trading days not replayed, and the days with no tape;
   - `ws-check` (if the websocket lacks `volume`: "a live fix could not read UW's counter");
   - the `port-parity` result, or "port-parity: not run" when `port_parity.json` is absent (no refusal: it checks the port, not this run's numbers);
   - the per-day drop counts (duplicate ids, bad sizes, null volumes, off-date rows);
   - zero ingest lag and the print-order limit;
   - "This is not the feed's default view" (the spec's "Unit" text).
3. **The decision.** Per X: the whole-feed `diff`, the 98.33% interval, `mde`, the reading, `n_days`, and the pooled difference with its interval.
   - Then the unpriced shares, flagged where two versions differ by more than 2 points.
4. **Added fires,** descriptive (call 13). Per X:
   - the `compare` on the added cohort: difference, interval and `n_days`, with no reading label;
   - the added counts split by lag (≤ 120 s, > 120 s) and by re-check (pass, fail, unknown);
   - the share of added fires failing the re-check.
5. **Kept and dropped.** On kept fires: the trigger-time shift (median and IQR, in minutes) and the return difference. Dropped fires by CT hour.
6. **Per version** (the `summary.csv` rows, main group).
   - First and all fires per day by ticker, mode and hour.
   - The distribution of known-at entry delays (`known_at_delay_ms`: median, p90, max) and the count of `no_timely_entry`.
   - `uw-volume` against `day-sum`: the contract-days each has alone, and the Jaccard.
7. **Streaming's entries.** `known_at` (trigger + 5 s) against `cron` against `detector`, so the effect of entering sooner is visible apart from the gate.
8. **Index group (SPXW, NDXP), descriptive.** Its own per-version table, and the spot caveat (the tape's UW spot, against live's Schwab bars after the index spec's Phase 1). Say so if either root has no fires.
9. **PEAK CEILING (no stop).** The diagnostic, under that exact label.

- **Metrics:**
  - `fidelity_jaccard`, `fidelity_passed`;
  - for each X: `<X>.feed_diff`, `<X>.feed_lo`, `<X>.feed_hi`, `<X>.feed_reading`, `<X>.feed_days`, `<X>.added_diff`, `<X>.added_days`.

- [ ] **Step 1: Write the failing tests.**
  - **Setup:** a module fixture writes three synthetic day files with one stamp. It uses `replay_day` on hand-built `DayFrame`s, so the schema can't drift. Plus `fidelity.json`, `ws_check.json` and `port_parity.json`.
  - `test_report_refuses_without_fidelity`, `…_without_ws_check`, `…_with_a_fidelity_window_other_than_dec`, `…_with_mixed_stamps`, `…_when_fidelity_stamp_differs` → exit 2, finish `error`.
  - `test_report_says_port_parity_not_run_when_absent`.
  - `test_report_gives_no_reading_for_added_fires`.
  - `test_report_records_fifteen_variants_metric_keys_and_two_attachments`: names exact; `seed` recorded.
  - `test_report_sections_in_order_and_peak_label`.
  - `test_report_low_fidelity_heading_when_failed`.
  - `test_report_decision_numbers_match_stats_compare`: recompute one comparison with `_cumvol_stats.compare` and find its numbers in the text.
  - `test_report_survives_a_version_with_no_fires`: streaming empty → "inconclusive", `n_days 0`, and no exception.
  - `test_report_says_when_an_index_root_is_empty`.
  - `test_summary_csv_columns`.

- [ ] **Step 2: Run** `PY -m pytest scripts/test_lottery_cumvol_gate_study.py -q`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the four new test files plus `scripts/test_lottery_detector_py.py`. Then, once, the whole suite: `PY -m pytest scripts/test_*.py -q`. Expected: all PASS, and the four new files under 10 s together (`--durations=10`).
- [ ] **Step 5: Commit** `feat(scripts): Add the volume-gate study's report`.

---

### Owner read (stop)

After Task 8's review passes, show the owner one message:
- what the study computes, in plain words, with one example;
- what goes wrong if it is mistaken;
- the diff of every file on the branch.

Hold the branch. Before the yes, `port-parity` and `ws-check` may run from the branch (call 11).

### Task 9 (only if the profile day is too slow): share the gate math across versions

Run only if Phase 3 step 3 measures more than 30 minutes for one day.
- **The change:** compute the per-tick window sums once per slice. Call `detect_chain_fires` only for versions whose cumulative gate can pass somewhere in the slice (`max(cum_volume over the slice) / oi ≥ 0.10`).
- **The test:** fire lists identical with and without it on the Task 4a random day.
- **The review:** it changes engine bytes, so the stamp changes and the owner reads the diff again.

### Phase 3: run and report (main session)

Times are CT. One heavy command at a time; `replay` runs in the background and ends on its own.

1. **`port-parity`,** any time, from the worktree: `PY scripts/lottery_cumvol_gate_study.py port-parity --tapes-dir F:/dev/strike-calculator/docs/tmp/lottery-tapes`. Exit 1 on 10-27 → fix the port before anything else; on 10-26 or 10-28 alone, see call 3.
2. **`ws-check`,** from the worktree, Tuesday 12-29 15:00–18:00 at the earliest (any Tue–Fri after): `PY scripts/lottery_cumvol_gate_study.py ws-check`.
3. **After the owner's yes:**
   - Merge the branch to `main`.
   - Copy `ws_check.json` and `port_parity.json` from the worktree's `docs/tmp/lottery-cumvol-gate/` into the main checkout's (call 11), then remove the worktree.
   - Push after 15:00 CT and outside 07:15–12:30 UTC (`registry.py` is a nightly watch path).
   - **Profile:** `replay --dates 2026-12-10`, and read its `secs`. Over 30 minutes → Task 9 first.
4. **The fidelity days:** `replay --from 2026-12-01 --to 2026-12-24` in the background, in weekly batches.
5. **The bad days:** pull the `detect-lottery-fires` monitor's failed, timed-out and missed check-ins for 12-01 → 12-24 from Sentry (the Sentry MCP) into `docs/tmp/lottery-cumvol-gate/bad-runs.csv`.
6. **`fidelity`,** 05:00–18:00 CT: `fidelity --from 2026-12-01 --to 2026-12-24 --bad-runs docs/tmp/lottery-cumvol-gate/bad-runs.csv`.
7. **The other sessions:** `replay --from 2026-09-08 --to 2026-11-30`, in weekly batches.
8. **`report`:** `report --from 2026-09-08 --to 2026-12-24`.
9. **Hand-off:** send the owner the report's decision section and its ledger run ids. The owner decides.

## As built (2026-12-28, branch `lottery-cumvol-gate-study`)

Where the build departs from the tasks above, or adds to them. Full rulings and their costs are in the build ledger and the owner read.

- **Task 2:** an infinite ask is also `no_ask`.
- **Task 3:**
  - The `WHERE` in `load_tape_day` keeps the root cut, the DTE range and `price > 0`, but not `size > 0`. Python drops a null or ≤ 0 size and counts it in `bad_size_rows`, as call 15 needs.
  - DuckDB's `temp_directory` is `.duckdb-tmp` beside the Parquet (`_TAPE_SPILL_DIR`). `load_tape_day` takes no out-dir parameter, and the tape cache sits under the out dir.
  - The `option_type` map (`_OPTION_TYPE`) is strict: anything but `call` or `put` raises.
- **Task 7:**
  - `measure_ws_check` and `compare_fidelity` live in a new `scripts/_cumvol_checks.py`, tested in `scripts/test_cumvol_checks.py`.
  - The tape-sample read is `read_tape_sample` in `_cumvol_engine.py`.
- **Task 8:** the report's builders live in a new `scripts/_cumvol_report.py`, tested in `scripts/test_cumvol_report.py`.
- **Provenance:**
  - `port_parity.json` carries `run_id` and `code_hash`. The hash is `replay_code_hash()`, taken over the `REPLAY_CODE` bytes alone; `replay_stamp` builds on it.
  - Each day meta carries `code_hash`.
  - `report` prints the port-parity run id and labels the run "same replay code as the days", "other replay code: rerun port-parity" or "unknown". It never refuses on it.
  - `report` also prints the ws-check run id and `sub_ms_share`.
- **Refusals added:**
  - `read_days` raises `MisdatedMeta` (exit 2) when a meta names another day than its file.
  - `replay` redoes such a day, because `_is_current` checks `meta['date']`.
  - `report` refuses (exit 2) when `ws_check.json`'s `ms_mode` or `ids_match` differ from the replayed days'.
  - An explicit `--env-file` that does not exist exits 2.
- **The Neon clock:**
  - Every Neon reader checks its window before it connects and again before each statement. The readers are ws-check's probe and sample read, and fidelity's day read; the window is ws-check's, or `neon_is_awake` for fidelity.
  - A closed window raises `ClockWindowClosed`, which ends the run with exit 2.
- **Printed figures:** the owner's rule (2026-12-07) is that a label agrees with its figure as printed, while verdicts, flags and gates stay on the raw value.
  - A figure printed beside a raw-value verdict that would read at or across its threshold prints as `under X` or `over X` instead. This covers:
    - the decision bounds;
    - the fidelity Jaccard;
    - `ids_match` (now with its bar);
    - the millisecond mode;
    - the `volume` and sub-millisecond shares;
    - the low-fidelity per-day gap.
  - The unpriced flags state their gap. When no pair is flagged, or a pair the table shows over 2 points apart is not flagged, a line names the widest such gap.
- **Constants:** `ET` lives in `_cumvol_pricing.py`, and `EPOCH` in `_cumvol_engine.py`.
- **Test time:** the six study test files (636 tests) run in about 14–15 s wall and 11 s CPU on a loaded machine, against Task 8 Step 4's 10 s. Nothing was trimmed. The constant's reason, the CI ML job near its 20-minute limit, went stale with c36b1fe21.

## Review log

**Adversarial review, 2026-12-27 (verdict "revise"; every finding the author's).** Changes:

- **Streaming:**
  - Mode B is classified against live's window anchor, not the day's first spot (call 12).
  - A chain-day with no open interest gives no fire. The detector alone lets NaN through both volume/OI gates (call 7).
- **Where runs happen:** `docs/tmp/` belongs to each checkout. So the plan names which runs happen on the branch, passes `--tapes-dir`, and copies `ws_check.json` and `port_parity.json` to `main` after the merge (call 11).
- **The universe cut** moved into the DuckDB query, with the root taken by `left(…, length − 15)`.
- **Failure-mode tests** for Neon and R2 in `ws-check`, `fidelity` and `replay`.
- **Smaller fixes:**
  - 10-27 decides `port-parity`, which also checks `firstRunMin`;
  - the re-check test's bid prints sit in (trigger − 5, trigger − 4) min;
  - dedupe is described as a guard;
  - the added cohort is shown without a reading;
  - `ws-check`'s fallback tries both millisecond modes and probes at most 3 days;
  - `--dates`' window;
  - `fidelity` writes nothing on a stop part-way;
  - no-tape markers;
  - drops of null or ≤ 0 size and of duplicate ids;
  - a made-up chain id in a test;
  - the day files carry the trigger and entry indices;
  - the stamp hashes the market calendar;
  - `port_parity.json` is attached.
