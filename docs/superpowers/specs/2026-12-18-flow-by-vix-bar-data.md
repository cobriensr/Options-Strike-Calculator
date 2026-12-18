# flow_by_vix Bar Data Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Claude write-up of `flow_by_vix.png` quotes each bar's correct count, scored days and Wilson 95% interval from the findings data instead of reading bar heights off the image, and that one write-up is re-run.

**Architecture:** One helper in `ml/src/utils/__init__.py` counts each source's hits per VIX bucket. `plot_flow_by_vix` draws from it, and `eda.save_findings` stores the same counts, plus Wilson intervals, as `eda.flow_by_vix`. `/api/ml/analyze-plots` already sends the `eda` section with this plot. Its prompt block is told to quote those figures, and the endpoint gains an optional body that names the plots to analyze, so a single write-up can be re-run.

**Tech Stack:** Python 3.14 in the ml venv (pandas 3.0.2, statsmodels 0.14.6 `proportion_confint`), pytest; TypeScript Vercel Function, Zod 4, Vitest.

**Spec:** this document. Owner request 2026-12-18 14:10 CT: "yes, feed the per-bar figures and re-run flow_by_vix".

## Context (why)

The 2026-12-18 05:13 CT re-run of all 27 write-ups (after the guidance fix 41bba9d0f) still says SPY ETF is 33% at VIX 20-25. The chart prints 44%, and the write-up's own count ("SPY ETF (12/22) = 6+4+2") gives 4 of 9. It also calls its intervals Wilson but quotes Clopper–Pearson (exact) ones: it gives 6/7 as about 42–99%, which is the exact interval (42.1–99.6%), while the Wilson interval is 48.7–97.4%. (Corrected in review: this line first called the 42–99% figure loose.) The model reads the bar labels off the PNG because the data it is sent (`getPlotFindings` in `api/ml/analyze-plots.ts`, sections `eda` and `dataset`) holds no per-bucket figures: `eda.save_findings` stores only the overall `flow_reliability`.

Production state (read-only SQL, 2026-12-18): `day_labels` has 51 rows with `settlement_direction`, the latest dated 2026-04-20, so the 22 labeled days behind the chart have not changed since the 2026-12-17 regeneration (72fb0f0e2). Regenerating the findings changes no bar.

## Decisions

1. **One counting helper, two readers.** The chart and the findings both call `flow_hits_by_vix`, so the stored figures cannot drift from the bars. No change to the counting rule: the same `pd.cut` bins `[0, 15, 20, 25, inf]` (right-closed, so VIX 15.0 is `<15`, as today), the same T1 call from `flow_leans_up`, the same days (those with a `settlement_direction`), and the same 3-day minimum for a bar.
2. **Stored shape**, keyed by the chart's own source labels so the model can match a bar to its figures:
   `eda.flow_by_vix = {"Mkt Tide": {"15-20": {"correct": 5, "total": 7, "rate": 0.714, "wilson_95": [0.359, 0.918]}, ...}, ...}`.
   The keys `correct`, `total` and `rate` are the ones `eda.flow_reliability` uses; `wilson_95` is `proportion_confint(correct, total, method="wilson")`, each end rounded to 3 places. Only buckets the chart draws (3+ scored days) are stored. A source with no NCP column is left out, the same way the chart draws no labeled bar for it. A source whose buckets all fall short of 3 days maps to `{}`.
3. **The prompt points at the data.** The flow_by_vix guidance tells Claude to take each bar's n, correct count and interval from `eda.flow_by_vix`, and to use a bar label only to find its bar. It also says the stored interval is a Wilson interval, and that any other interval it quotes must name its method. That replaces "the plot does not print it, so bound it from dataset.total_days and say it is an estimate".
4. **Single-plot re-run.** `POST /api/ml/analyze-plots` takes an optional JSON body `{"plots": ["flow_by_vix"]}`. With no body, `''`, `{}`, or no `plots` key, every plot is analyzed as today.
   - **Callers today:** the GitHub workflow and the 2026-12-18 script send `Content-Type: application/json` with no body, which arrives as `{}`. The UI trigger, `api/ml/trigger-analyze.ts`, sends neither, and its body arrives as `''`.
   - **A malformed body** gets a plain JSON 400 (`{ error: 'Invalid body', details }`). It is sent before the NDJSON headers are set and before `list`, so no keepalive timer starts.
   - **A named plot with no PNG under `ml-plots/latest/`** is found after `list`, inside the existing `try`. By then the response is NDJSON, as it is for today's list-failure line, so the handler clears the keepalive and sets status 400 if no header has gone out yet. It writes the NDJSON line `{"error":"Unknown plot","plots":[...]}` and ends, before any Anthropic call. This check runs before today's empty-listing branch (200, `analyzed: 0`), so naming a plot against an empty listing is a 400.
   - **Nothing is deleted.** The endpoint only upserts the rows it analyzes (`ON CONFLICT (plot_name) DO UPDATE`), so the other 26 write-ups stay as they are.
5. **Not in scope:** the flow_reliability write-up's loose figures (15 of 22 said to clear chance, where 16 is needed; ±21 pp said, where it is ±19), the wording of 13 other plots, and the plot image (unchanged).

## Global Constraints

- Python runs with the main checkout's venv: `F:/dev/strike-calculator/ml/.venv/Scripts/python.exe`. The worktree has no venv of its own.
- The worktree's `node_modules` is installed (`npm ci`, 2026-12-18 14:15 CT).
- `npm run review` is the gate for each task; one heavy command at a time.
- No test touches a real database or Blob store (`ml/tests/test_no_database_guard.py`; the api suite's setup guards).
- The api change is Full-tier review; nothing here is an owner read (no auth, migration or trade math).
- Bars must not change: every existing `plot_flow_by_vix` test in `ml/tests/test_visualize.py` passes unedited.

## Review Focus

- A request body that is not an object (`"x"`, `[]`), or `plots` that is empty or not a list of strings: expect a 400 and no Anthropic call. Task 2 pins this.
- A request with no body, which the workflow and the 2026-12-18 script send (arriving as `{}`), or with `''`, which the UI trigger `api/ml/trigger-analyze.ts` sends: expect every plot analyzed. Task 2 pins this.
- A day with a VIX but no NCP/NPP call, or with a NaN VIX: expect it in no bucket's `total`. Task 1 pins this.
- VIX exactly 15, 20 or 25: expect the lower bucket (`<15`, `15-20`, `20-25`), as `pd.cut` puts it today. Task 1 pins this.
- A frame with no `vix` column (the `save_findings` fixtures may lack one): expect `eda.flow_by_vix == {}`, not a KeyError. Task 1 pins this.

---

### Task 1: Count each flow source's hits per VIX bucket once, and store them with the findings

**Files:**

- Modify: `ml/src/utils/__init__.py` (beside `flow_hits`, in the "Flow Direction" section)
- Modify: `ml/src/visualize.py` (`plot_flow_by_vix`)
- Modify: `ml/src/eda.py` (`save_findings`)
- Test: `ml/tests/test_utils.py`, `ml/tests/test_eda.py`, `ml/tests/test_visualize.py`

**Interfaces:**

- Produces, in `ml/src/utils/__init__.py`:
  - `FLOW_VIX_BUCKETS: tuple[str, ...] = ("<15", "15-20", "20-25", "25+")`
  - `FLOW_BY_VIX_SOURCES: tuple[tuple[str, str], ...] = (("mt", "Mkt Tide"), ("qqq", "QQQ Flow"), ("spy_etf", "SPY ETF"), ("spx", "SPX Flow"))`
  - `FLOW_BY_VIX_MIN_DAYS = 3`
  - `flow_hits_by_vix(df: pd.DataFrame, prefix: str) -> dict[str, tuple[int, int]] | None`: `{bucket: (correct, total)}` for every bucket in `FLOW_VIX_BUCKETS`, in that order, with `total` possibly 0. A day counts when it has a `settlement_direction`, a VIX in a bucket and a call from `flow_leans_up(df, prefix, "t1")`. `None` when `<prefix>_ncp_t1` is not a column. An NCP column without its NPP column raises `KeyError`, as `flow_hits` does.
- Produces, in the saved `eda` section: `flow_by_vix`, the shape in Decision 2.

- [ ] **Step 1: Write the failing helper tests** in `ml/tests/test_utils.py`, next to the `flow_hits` tests:
  - `test_flow_hits_by_vix_counts_each_bucket`: days at VIX 12, 17, 22 and 30, each settled UP with NCP − NPP > 0, plus one 22-VIX day settled DOWN with NCP − NPP > 0. Expect `{"<15": (1, 1), "15-20": (1, 1), "20-25": (1, 2), "25+": (1, 1)}`.
  - `test_flow_hits_by_vix_puts_each_edge_in_the_lower_bucket`: VIX 15.0, 20.0 and 25.0 land in `<15`, `15-20` and `20-25`.
  - `test_flow_hits_by_vix_skips_days_with_no_call_no_vix_or_no_direction`: NCP == NPP, NaN NPP, NaN VIX and NaN `settlement_direction` each add to no `total`.
  - `test_flow_hits_by_vix_is_none_without_the_ncp_column` and `test_flow_hits_by_vix_raises_without_the_npp_column` (`pytest.raises(KeyError)`).
- [ ] **Step 2: Run them and watch them fail** (`ImportError` on `flow_hits_by_vix`):
      `F:/dev/strike-calculator/ml/.venv/Scripts/python.exe -m pytest ml/tests/test_utils.py -k flow_hits_by_vix -v`
- [ ] **Step 3: Implement the constants and `flow_hits_by_vix`** in `ml/src/utils/__init__.py` with the bins from Decision 1.
- [ ] **Step 4: Run the helper tests; they pass.**
- [ ] **Step 5: Draw `plot_flow_by_vix` from the helper.** Its `top_sources`, `vix_labels`, `pd.cut` and the `n >= 3` check give way to `FLOW_BY_VIX_SOURCES`, `FLOW_VIX_BUCKETS`, `flow_hits_by_vix` and `FLOW_BY_VIX_MIN_DAYS`. Keep `VIX_COLORS`, the early return when every VIX is NaN, and the zero-height, unlabeled bar for a source with no NCP column. The label stays `f"{acc:.0%}"` of `correct / total`. Update its docstring to say the counts come from `flow_hits_by_vix`, the same counts `eda.save_findings` stores as `flow_by_vix`.
- [ ] **Step 6: Run the chart tests unedited; they pass:**
      `F:/dev/strike-calculator/ml/.venv/Scripts/python.exe -m pytest ml/tests/test_visualize.py -k "vix" -v`
- [ ] **Step 7: Write the failing findings tests** in `ml/tests/test_eda.py`, using the `saved_sections` fixture:
  - `test_flow_by_vix_stores_each_drawn_bar_with_its_interval`: 9 days at VIX 22 for SPY ETF, 4 called right and 5 wrong; expect `saved_sections["eda"]["flow_by_vix"]["SPY ETF"]["20-25"] == {"correct": 4, "total": 9, "rate": 0.444, "wilson_95": [0.189, 0.733]}`.
  - `test_flow_by_vix_leaves_out_a_bucket_under_three_days`: a bucket with 2 scored days is absent from that source's dict.
  - `test_flow_by_vix_is_empty_without_a_vix_column`: `saved_sections["eda"]["flow_by_vix"] == {}`.
  - In `ml/tests/test_visualize.py`, beside `test_the_chart_and_the_saved_flow_reliability_agree` and built the same way (it monkeypatches `eda.save_section_findings`, and that file's `PLOT_DIR` redirect and `saved` fixture keep the tracked PNG untouched): `test_the_chart_and_the_saved_flow_by_vix_agree`. On one frame, every stored `rate * 100` equals the height of the same (bucket, source) bar from `plot_flow_by_vix` within 0.05, and every drawn bar has an entry.
- [ ] **Step 8: Run them and watch them fail** (`KeyError: 'flow_by_vix'`).
- [ ] **Step 9: Store `eda_data["flow_by_vix"]` in `save_findings`**, beside `flow_reliability`, in the shape of Decision 2. Store `{}` when `settlement_direction` or `vix` is not a column.
- [ ] **Step 10: Run `ml/tests/test_utils.py`, `test_eda.py` and `test_visualize.py`; they pass.** Then run `npm run review` from PowerShell at `F:\dev\strike-calculator\.worktrees\flow-by-vix-data`.
- [ ] **Step 11: Commit**: `feat(ml): Store the flow_by_vix bars' counts and intervals with the findings`.

### Task 2: Point the write-up at the stored figures, and let the endpoint re-run named plots

**Files:**

- Modify: `api/_lib/plot-analysis-prompts.ts` (`SRC_FLOW_BY_VIX`, the flow_by_vix `plotRefBlock` guidance, the "Last synced" comment above the source blocks)
- Modify: `api/ml/analyze-plots.ts` (`handler`)
- Modify: `api/_lib/validation/common.ts` (new `analyzePlotsBodySchema`, re-exported the way `alertAckSchema` is)
- Test: `api/__tests__/plot-analysis-prompts.test.ts`, `api/__tests__/analyze-plots.test.ts`

**Interfaces:**

- Consumes: the `eda.flow_by_vix` shape from Task 1 (Decision 2).
- Produces: `POST /api/ml/analyze-plots` body `{ plots?: string[] }`, with each name a PNG basename such as `flow_by_vix`.

- [ ] **Step 1: Write the failing prompt tests** in the `describe('flow_by_vix')` block:
  - The guidance contains `take the n, correct count and Wilson 95% interval of each bar from eda.flow_by_vix in the underlying data` and `use a bar label only to find its bar`.
  - The guidance says `the stored interval is a Wilson interval` and `name the method of any other interval you quote`.
  - The guidance no longer contains `bound it from dataset.total_days and say it is an estimate` or `the plot prints no n per bar`. The test that pins the first phrase today flips to `not.toContain`.
  - Point (1) says `take the value of each bucket from eda.flow_by_vix` and no longer contains `read the value of each bucket from its own bar label`. The test `focus reads the value of each bucket from its own bar label before saying a source stays above 55%` flips to match.
  - The source block says the counts come from `flow_hits_by_vix`, and that `eda.save_findings` stores them as `flow_by_vix` with `correct`, `total`, `rate` and `wilson_95`.
  - The tests that pin the bar labels and the legend, and the 7-of-10 Wilson example, keep passing.
- [ ] **Step 2: Run and watch them fail:** `npx vitest run api/__tests__/plot-analysis-prompts.test.ts`.
- [ ] **Step 3: Edit `SRC_FLOW_BY_VIX`, the guidance's points (1), (3) and (4), and the sync comment.** Point (4) keeps the 7-of-10 example as a rule of thumb, but tells Claude to quote the stored interval for each bar.
- [ ] **Step 4: Run them; they pass.**
- [ ] **Step 5: Write the failing endpoint tests** in `api/__tests__/analyze-plots.test.ts`:
  - `analyzes only the named plot when the body names one`: three blobs and body `{ plots: ['flow_by_vix'] }`. One Anthropic call, one INSERT whose `plot_name` is `flow_by_vix`, and progress `1/1`.
  - `analyzes every plot when the body is absent, empty, or has no plots key`: bodies `undefined`, `''` and `{}`; three analyses each.
  - `400s a named plot with no PNG, naming it, before any Anthropic call`: body `{ plots: ['nope'] }` → status 400, an NDJSON line `{ error: 'Unknown plot', plots: ['nope'] }`, and no Anthropic call. Add this case to the `clears the keepalive timer when %s` table.
  - `400s a named plot when the listing is empty`: no blobs and body `{ plots: ['flow_by_vix'] }` → the same 400, not today's 200 `analyzed: 0`.
  - `400s a malformed body as plain JSON before streaming`: `'x'`, `[]`, `{ plots: [] }`, `{ plots: 'flow_by_vix' }` and `{ plots: [3] }` → `res._json.error === 'Invalid body'`, no NDJSON `Content-Type` set, and no `list` call.
- [ ] **Step 6: Run and watch them fail.**
- [ ] **Step 7: Implement.**
  - `analyzePlotsBodySchema = z.object({ plots: z.array(z.string().min(1).max(64)).min(1).max(64).optional() }).strict()`.
  - `handler` treats `undefined`, `null` and `''` as `{}`. It `safeParse`s the body after the auth and API-key checks, before the NDJSON headers and the keepalive. A failure gets `done({ status: 400 })` and a plain JSON 400, `{ error: 'Invalid body', details }`.
  - Inside the existing `try`, right after `list`, `handler` checks the named plots first, before the empty-listing branch. If any named plot has no blob, it runs `clearInterval(keepalive)` and `done({ status: 400 })`, calls `res.status(400)` when `!res.headersSent`, writes the NDJSON line `{ error: 'Unknown plot', plots: [...] }` and ends.
  - Otherwise it keeps only the blobs whose `plotNameFromPath` is named, and progress counts the plots kept.
- [ ] **Step 8: Run both test files, then `npm run review`; they pass.**
- [ ] **Step 9: Commit**: `feat(api): Point the flow_by_vix write-up at its stored bar figures, and re-run named plots`.

### Task 3 (main session, after review, push and a green Vercel deploy): regenerate the findings and re-run the write-up

- [ ] **Step 1:** From the worktree's `ml/`, run `src/eda.py` against production with the main venv. The worktree has no `.env`, and `load_env()` falls back to `os.environ`, so the run loads the main checkout's `F:/dev/strike-calculator/.env` into the process environment first, through a Python wrapper that never prints it. The run writes the `eda` and `dataset` sections to the worktree's `ml/findings.json` and to the `ml_findings` row. It reads and writes Neon, so it runs only between 05:00 and 18:00 CT.
- [ ] **Step 2:** Check `ml/findings.json` against all 11 bars of the live chart, as (`15-20`, `20-25`, `25+`):
  - Mkt Tide: 5/7, 5/9, 4/6
  - QQQ Flow: 6/7, 3/9, 2/6
  - SPY ETF: 6/7, 4/9, 2/6
  - SPX Flow: 1/7, 7/9, 1/6

  There is no `<15` entry. Every other `eda` value must equal the committed file's; only the `dataset` date range and day total may change. On any mismatch, stop: commit nothing, re-run nothing, and report the difference to the owner, since the PNG in Blob would no longer match its data.

- [ ] **Step 3:** Commit `ml/findings.json`: `chore(ml): Regenerate the findings with the flow_by_vix bar figures`. Push.
- [ ] **Step 4:** Re-run only flow_by_vix with a one-off script, `docs/tmp/rerun-flow-by-vix-2026-12-18.mjs` in the main checkout. It is a copy of the 2026-12-18 script that sends `{"plots":["flow_by_vix"]}` and runs only before 17:45 CT on 2026-12-18 (Neon sleeps at 18:00). If that window passes, run it after 05:05 CT on 2026-12-19.
- [ ] **Step 5:** Read the new write-up from `ml_plot_analyses`.
  - SPY ETF at 20-25 must be quoted as 44% (4 of 9).
  - Any interval it calls Wilson must equal the stored `wilson_95`, and any other interval must name its method.
  - Nothing may be called validated or significant at p ≥ 0.05.

  Then report to the owner, and update memory `project_tide_reader_sign_bugs_2026_12_12.md` and its index line. The report also says two things. `/api/ml/plots` is cached (`s-maxage=3600`), so the carousel can show the old write-up for up to an hour. And `eda.flow_by_vix` is now in the public findings row, an aggregate of the same kind as `eda.flow_reliability`, which the 2026-10-25 carousel exception covers.
