# Pin analysis: read each checkpoint on the market clock, and never a prior session's snapshot

**Goal:** Make `ml/src/pin_analysis.py` read every checkpoint at its stated market time on every day, standard time and daylight time alike, and never take a snapshot from an earlier session for day D's. Then redraw the pin charts and re-run their write-ups.

**Status:** APPROVED 2026-12-22 ~17:15 CT ("Approve, CT labels"), with every default pick. The owner chose to fix this (dialog 2026-12-22 ~16:40 CT, "Checkpoint DST fix"). It resolves open question 7 of `2026-12-21-pin-max-pain-oi-0dte.md`. The adversarial review (2026-12-22) returned "revise" with eight author findings, all settled in this doc: minute-floored matching (D3), the fixture shift inside `_snapshot_rows`, the committed goldens as the baseline, the six-snapshot cut, Phase 3's "before", Phase 1 split into 1a and 1b, where D comes from, and the approvals list. It raised no owner findings.

**Follows:** `2026-12-21-pin-max-pain-oi-0dte.md` (open question 7) and `2026-12-20-plot-writeup-test-reading-and-pin-charts.md` (the chart and write-up re-run steps reused in Phase 3).

## Today (read 2026-12-22)

### Bug 1: checkpoints are fixed UTC times

The verifier confirmed this 2026-12-22 with a probe on synthetic frames. It was first confirmed 12-21 (open question 7).

- **The constants.** `CHECKPOINTS` holds fixed UTC times labeled in ET as if daylight time held all year:
  - `"T-4hr (12:00 ET)": "16:00"`
  - `"T-2hr (2:00 PM ET)": "18:00"`
  - `"T-1hr (3:00 PM ET)": "19:00"`
  - `"T-30min (3:30 PM ET)": "19:30"`
  - `"Final snapshot": "20:00"`
  - `SNAP_CASCADE` is `("19:30", "19:00", "20:00", "20:15")`. `SNAPSHOT_TIMES` is the union of the two.
- **The matcher.** `_nearest_timestamp` compares `hour * 60 + minute` of a UTC-aware timestamp against the target. It applies a 15-minute tolerance (`best_diff > 15` → None) and strict `<`, so the first in row order wins a tie. `find_nearest_snapshot` and `_read_snapshots` (the per-day cut in `reduce_strike_chunks`) both go through it.
- **No timezone handling.** `reduce_strike_chunks` only does `pd.to_datetime(..., utc=True)`. Nothing in the file converts to a market timezone.
- **The effect.** On a standard-time day every checkpoint reads one hour early on the market clock. "T-30min" is 1:30 PM CT, 90 minutes before the close. "Final snapshot" is 2:00 PM CT.
- **The query is not the problem.** `load_strike_data`'s query has no time-of-day filter. The cut is what drops the right snapshots.
- **Hard-coded lookups.** `find_nearest_snapshot` is called with literal UTC targets as well: "18:00", "19:30", "19:00" and "20:00". So are the comment at the top of the checkpoints ("Market hours: 13:30-20:00 UTC"), the "~20:10 UTC backfill" comments, the "(HH:MM UTC)" docstrings, and the printed KEY FINDINGS line "Compute the proximity-weighted gamma centroid at 3:30 PM ET:".
- **Other scripts.** A search of `ml/src/` for quoted "16:00", "18:00", "19:00", "19:30", "20:00" and "20:15" finds them only in `pin_analysis.py`.

### Bug 2: a prior session's snapshot can stand in for day D's

Production data was read 2026-12-22. The verifier confirmed the matcher side the same day.

- **The stray snapshots.** On 124 of the 184 analysis days, the SPX 0DTE rows for date D (`ticker = 'SPX' AND expiry = date`) include exactly one snapshot stamped on an earlier date: the previous session's, taken after its close or before its open. Examples:
  - date 2026-11-02 has 81 rows at 2026-10-30 20:15Z;
  - date 2026-06-01 has rows at 2026-05-29 20:00Z.
  - The times seen are 10:30, 10:35, 12:00, 20:00, 20:10, 20:15, 21:10 and 21:15 UTC.
  - No day consists only of such a snapshot, and no day has two.
- **The 1DTE rows have strays too.** The rows with `expiry > date`, which the 1DTE and combined modes read, carry one stray on 114 of 176 days. The times seen are 10:30 to 10:45, 20:00, 20:10, 20:15, 21:10 and 21:15 UTC.
- **Production timestamps are whole minutes.** No SPX timestamp in the 0DTE to 3-day window has seconds or sits off a 5-minute boundary: 12,143 snapshots, read 2026-12-22.
- **Why they win.** The query orders by `se.date, se.timestamp`, so the stray comes first in each day. `_nearest_timestamp` ignores the calendar date.
- **What they hijack.** A stray at 20:00Z wins the "20:00" lookups ("Final snapshot" and section 5's) on a tie, and it displaces the real 20:00 snapshot from the cut. A stray at 20:10Z or 20:15Z wins "20:15".
- **What they feed.** The stray's rows feed `compute_gamma_profile`, so the profile uses the previous session's price and gamma.
- **Why both fixes ship together.** Fixing bug 1 alone would move the hijack into winter: 21:10Z and 21:15Z are 3:10 and 3:15 PM CT on standard-time days.

### Production snapshot shape (2026-12-22)

- **Standard-time analysis days:** 53.
  - 2026-02-11 to 03-06: 17 days with a single backfilled snapshot at 21:10Z (3:10 PM CT).
  - 2026-11-02 to 12-22: 36 days, 30 of them a full live day from 14:30Z to 21:00Z (8:30 AM to 3:00 PM CT). The winter snapshots this spec needs exist.
- **Daylight-time analysis days:** 131.
  - Backfilled days sit at 20:10Z, which is also 3:10 PM CT.

### What reads the labels or the UTC wording

- **The write-up prompts.** `api/_lib/plot-analysis-prompts.ts` quotes them:
  - `SRC_PIN_TIME_DECAY` copies `CHECKPOINTS` with its UTC values.
  - The `pin_settlement` focus text says "T-30min (19:30 UTC) snapshot … falls back to the 19:00 UTC snapshot".
  - The `pin_time_decay` description and focus text explain the fixed UTC times and the "hour earlier on standard-time days" caveat.
  - `api/__tests__/plot-analysis-prompts.test.ts` pins that text.
- **The goldens.** `ml/tests/fixtures/pin_analysis_golden.json` holds the labels in captured stdout.
- **`findings.json`.** It holds no checkpoint label (searched 2026-12-22).

## Design

- **D1. One market clock: Central.**
  - Every lookup target is a Central-time clock time.
  - A lookup on day D targets the instant "D at that time, America/Chicago": the day's `date` column localized to `America/Chicago`. That instant is compared against each snapshot's UTC-aware `timestamp` (D3 says how).
  - Timestamps stay UTC-aware in the frames. Nothing else in the frames changes.
  - **Where D comes from.** `find_nearest_snapshot` takes D from its frame's `date` column. Every call site passes a one-date frame (`df[df["date"] == date]`). The loader stores datetime64; some `test_pin.py` helpers store `datetime.date`, and both are accepted. Test frames with no `date` column (`TestFindNearestSnapshot._make_day_data`) gain one.
  - **Tests that cross the clock change.** Test builders that start at 2026-03-01 cross the 03-08 change. Their fixed-UTC times must be written per day's clock.
- **D2. The targets, on the Central clock.**
  - `CHECKPOINTS`:
    - `"T-4hr (11:00 AM CT)": "11:00"`
    - `"T-2hr (1:00 PM CT)": "13:00"`
    - `"T-1hr (2:00 PM CT)": "14:00"`
    - `"T-30min (2:30 PM CT)": "14:30"`
    - `"Final snapshot": "15:00"`
  - `SNAP_CASCADE` is `("14:30", "14:00", "15:00", "15:15")`.
  - The literal lookups move the same way: "18:00" → "13:00", "19:30" → "14:30", "19:00" → "14:00", "20:00" → "15:00".
  - On a daylight-time day each target is the same UTC instant as today, so no daylight-time figure moves.
- **D3. How the matcher compares, and what it keeps.**
  - Floor each timestamp to its minute, then take the absolute difference in whole minutes from the target instant. This matches today's minute-of-day compare, which ignores seconds, and keeps its window, from 15 minutes before the target to the end of the 15th minute after it.
  - Production timestamps are whole minutes, so the floor matters only for test data with seconds. The golden fixture has some, and its `GAPPY` day tests a tie inside one minute.
  - The 15-minute tolerance is unchanged: a difference of exactly 15 is accepted.
  - The tie rule is unchanged: the first in row order wins.
- **D4. Strays are never a candidate.**
  - A snapshot an earlier session took is more than 15 minutes from any target on day D, so D1 alone keeps it out of every lookup and out of the cut's kept set.
  - `_read_snapshots`' fallback (a day with no snapshot near any target keeps one snapshot so it still counts as a day) keeps the day's first snapshot whose Central date is D. Only if there is none does it keep the day's first snapshot.
  - Per the `StrikeData` docstring, an analysis reads a day only through these lookups and its first row (settlement and day_open, the same on every row of the day). So a stray then reaches nothing.
- **D5. Labels and text in Central time.**
  - The checkpoint labels are as in D2.
  - The KEY FINDINGS line becomes "Compute the proximity-weighted gamma centroid at 2:30 PM CT:".
  - Comments and docstrings say Central time. The "backfilled days have only a ~20:10 UTC snapshot" comments become "a 3:10 PM CT snapshot".
- **D6. What moves in production.**
  - Daylight-time days: nothing moves, except days with a stray at 20:00Z, 20:10Z or 20:15Z, which now read their own session. That holds in every mode, so sections 6 to 8, which read the 1DTE and combined rows, can move on daylight-time days too.
  - Standard-time days: they now read the hour their label names.
  - The 17 winter backfilled days, now at 3:10 PM CT, gain "Final snapshot" and the cascade's 15:15 step. Today no lookup reads them.

## Phases

### Phase 1: the module and its tests (`ml/` only, no deploy)

Two commits, pushed together. The first leaves `test_pin_golden.py` red until the second re-captures, and CI's `ml` job runs on `ml/**`.

**1a files** (module, tests, fixture):
- `ml/src/pin_analysis.py`: D1 to D5.
- `ml/tests/test_pin.py` and `ml/tests/test_pin_loading.py`: the UTC-literal tests move to the Central clock.
- `ml/tests/pin_fixtures.py`: the snapshot timestamps move to the market clock, as below.

**1b files** (re-capture):
- `ml/tests/fixtures/pin_analysis_golden.json`.
- `ml/tests/test_pin_golden.py`: the provenance.

**Tests, failing first:**
- **A standard-time day** (for example 2026-01-14) with live snapshots every 5 minutes from 14:30Z to 21:05Z:
  - each `CHECKPOINTS` lookup returns the snapshot at its Central time (T-30min → 20:30Z);
  - the cut keeps 17:00, 19:00, 20:00, 20:30, 21:00 and 21:05Z: the five checkpoints plus the cascade's 15:15 step, which takes 21:05Z.
- **The same lookups on a daylight-time day** return today's UTC snapshots.
- **A stray at D-1 20:00Z ahead of a daylight-time live day:**
  - "15:00" returns D's 20:00Z snapshot;
  - the cut keeps D's 20:00Z snapshot, not the stray.
- **A stray at D-1 21:10Z ahead of a standard-time day** is returned by no lookup.
- **A stray at D-1 20:10Z** is not returned by "15:15".
- **The fallback:** a day whose own snapshots are all far from every target, with a stray first, keeps its own first snapshot.
- **Tolerance:** exactly 15 minutes away is accepted, 16 is not, on both clocks.
- **The tie rule** still keeps the first in row order.
- **Still true:** `test_every_lookup_time_in_the_module_is_kept` holds with the new times.

**Fixture:**
- `pin_fixtures` today writes fixed UTC "HH:MM:SS" strings (`_every_15_min`, `LATE_ONLY`, `MORNING_ONLY`, `GAPPY`, `AFTER_CLOSE`). These model a daylight-time session, 15:30Z to 20:10Z.
- Golden days 2026-03-02 to 03-06 are standard time, and 03-09 to 03-23 are daylight time.
- Keep every string as it is. In `FakeStrikeDb._snapshot_rows`, read each string as a daylight-time session's UTC time and write the stored `timestamp` at the same market-clock time on its own day. A standard-time day's snapshots then sit an hour later in UTC.
- The random draws stay as they are. `_snapshot_rows` seeds them from the date and the "HH:MM:SS" string, and `golden_days` keys `zero_gamma` on `full[-3]`. So the strings and seeds must not change, or every standard-time figure moves.
- Doing it there also moves the `test_pin.py` days built through `FakeStrikeDb` (the `_day_at` days, 2026-03-02 to 03-04).
- Nothing else in the fixture changes.

**Golden check:**
1. Commit 1a.
2. The baseline is the committed `ml/tests/fixtures/pin_analysis_golden.json`: the old module on the old fixture, which `test_pin_golden.py` passes on the base. `capture_pin_goldens.py` takes only `pin_analysis.py` from the named commit and imports `pin_fixtures` from the working tree, so a capture of the base after 1a would be the old module on the new fixture. Don't use it.
3. Capture the new module (the 1a commit) to scratch, and diff it against the baseline.
4. Expected: every figure, the findings and the plot data identical in all three scenarios. Each standard-time golden day reads the same synthetic snapshot as before, now at its true market time.
5. Allowed to differ: the four checkpoint labels wherever they print, the KEY FINDINGS clock line, and any printed UTC time a section shows.
6. Anything else moving is a stop: report it.
7. Then 1b: re-capture the goldens and update the provenance.

**Review:** Light (`code-reviewer`, Sonnet), as the pin phases before it.

### Phase 2: the write-up prompts (`api/`, deploys Vercel)

**Files:** `api/_lib/plot-analysis-prompts.ts`, `api/__tests__/plot-analysis-prompts.test.ts`.

**Changes:**
- In the `pin_settlement`, `pin_time_decay` and `pin_composite` blocks, and in their `SRC_PIN_*` copies, every checkpoint time becomes its Central time. Search `UTC|PM ET|12:00 ET|standard-time|daylight` in those blocks.
- `SRC_PIN_TIME_DECAY`'s `CHECKPOINTS` copy matches D2.
- The `pin_time_decay` text drops these, since they are no longer true:
  - the "fixed UTC times … an hour earlier on standard-time days" explanation;
  - "on daylight-time days the final snapshot is taken at the 4:00 PM ET close";
  - "each checkpoint falls at a different ET time on standard-time and daylight-time days".
- Each item's other caveats stay. Examples: no day count per checkpoint; the checkpoints need not cover the same days; the final snapshot is at the 3:00 PM CT close, so it says little about a time you could act on.
- Add a sync-log entry in the file's existing format, and update the tests that pin the old text.

**Review:** Full (`code-reviewer`).

**Push:** after Phase 1 is on `main`. Before Phase 3, check that Vercel has deployed it.

### Phase 3: redraw, re-run and check (production)

**When:** a window after Phases 1 and 2 are live that avoids Neon's overnight sleep (18:00–05:00 CT) and the owner's trading hours: 05:00–08:15 CT or 15:15–17:45 CT. The cache fill makes UW calls, so it never runs 08:30–15:00 CT.

**Steps** (the 2026-12-20 spec's Phase 2 and 3 steps, with copies of its `docs/tmp` scripts):
1. **Cache.** Run the pin cache fill for the newest analysis day: `pin_0dte_cache`, one UW call a day, skipped 08:30–15:00 CT.
2. **Run.** Run `pin_analysis --plot` through a copy of `docs/tmp/run-pin-capped-2026-12-22.ps1`. It upserts `pin_analysis` in production `ml_findings`, as every run does, and writes `ml/findings.json` and the three `ml/plots/pin_*.png`.
3. **Compare.** Compare the new run with the last one.
   - **The "before".** For stored values, `ml/findings.json` as committed in 6624a4b40 (`pin_accuracy_by_method` and `n_days`). For printed tables, that run's stdout, `docs/tmp/pin-plot-run-2026-12-22.out.log` (183 days, through 12-21).
   - **The table for the owner:** section 1's methods at each checkpoint, section 4's rows, the time-decay averages and the n at each checkpoint. Each shows Avg, ±10 and n, before and after.
   - **Days covered.** State how many days each run covers. The new run adds 12-22 and any later day, so part of a change can come from the added days.
4. **Upload.** Upload the three PNGs to `ml-plots/latest/<name>.png`, then run the SHA-256 checks against the origin and `/api/ml/plot-image`.
5. **Commit.** Commit the PNGs and `ml/findings.json` together, then push. Vercel skips `ml/`.
6. **Re-run the write-ups.** POST `{"plots": ["pin_settlement", "pin_composite", "pin_time_decay"]}` to `/api/ml/analyze-plots` with the CRON_SECRET bearer. Then run the pin check script and read every flagged sentence.
7. **Record.** Report each plot to the owner, and add an "As run" note here. There is no second re-run without the owner's go.

**Approvals:** the owner's approval of this spec is the go for Phase 3's steps as written, and for nothing beyond them. That covers:
- step 2's `ml_findings` upsert;
- step 4's overwrite of the three public `ml-plots/latest/pin_*.png`;
- step 5's commit and push;
- step 6's write-up re-run (Anthropic calls, three rows in `ml_plot_analyses`).

**As run (2026-12-23):** this phase ran as Phase 2 of `2026-12-22-pin-fallback-before-close.md`, one re-run carrying both fixes, published in 7f35a9eb1. The "Clock fix" column of `docs/tmp/pin-phase2-table-2026-12-23.md` is this spec's change alone, on 184 days. At T-30min the prox-weighted centroid moves 11.1 → 10.1 pts, within ±10 61% → 64%, n 142 → 143. The Final snapshot now reads the 3:00 PM CT close on 172 days (3.5 pts), the closing-time reading in Q2.

## Data dependencies

- **Tables:**
  - `strike_exposures`: SPX, `expiry = date` (and the 1DTE and combined filters).
  - `outcomes`: read.
  - `ml_findings` (`pin_analysis` row): upserted in Phase 3.
  - `ml_plot_analyses`: three rows rewritten in Phase 3.
- **No migration and no new environment variable.**
- **Blob:** `ml-plots/latest/pin_settlement.png`, `pin_composite.png` and `pin_time_decay.png`.
- **Unusual Whales:** `/stock/SPXW/option-contracts` through the existing pin cache fill, one call a day.
- **Secrets** are read from the main checkout's `.env` / `.env.local` and never printed: `DATABASE_URL`, `UW_API_KEY`, `BLOB_READ_WRITE_TOKEN` and `CRON_SECRET`.

## Constants agreed

- **Clock:** America/Chicago. The targets are those in D2.
- **Tolerance:** 15 minutes inclusive, on the absolute time difference.
- **Ties:** the first in row order.

## Open questions (default picks)

1. **Central or Eastern labels?** Default: Central, the clock the owner uses everywhere else. Eastern would keep the old label text ("T-30min (3:30 PM ET)") with the targets on the Eastern clock. The figures are the same either way, since the two clocks are always one hour apart.
2. **Half-day sessions** (close 12:00 CT, for example 11-27 and the coming 12-24). Default: leave them. Their checkpoints after 11:00 AM CT find no snapshot, and those days drop out of the later checkpoints. Today, in winter, the "T-2hr" lookup reads the half-day close. A half-day-aware schedule would be its own change.
3. **Who writes the stray snapshots?** Something files the previous session's expiry-D rows under date D. Default: a separate verifier check after this spec, then a decision on a writer fix and a cleanup. This spec only stops the analysis from reading them.
4. **Write-up re-run scope.** Default: the three pin write-ups. No other write-up quotes a pin checkpoint. Phase 2 confirms that with a search of the prompt file.
