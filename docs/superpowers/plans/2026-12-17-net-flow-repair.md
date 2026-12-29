# Net-Flow Repair for `spy_flow` and `qqq_flow`: Implementation Plan

Raw market readings in this document are illustrative; aggregate statistics are real.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After each close, `fetch-net-flow-history` rebuilds the `spy_flow` and `qqq_flow` labels of today and of the three trading days before it (Task 10, 2026-12-24; the previous trading day only before that) from the websocket ticks plus UW's REST minutes for the minutes the websocket missed, and corrects a day whose gap moved a label by at least the per-column floor.

**Architecture:** A TypeScript port of the uw-stream label grid (`api/_lib/net-flow-labels.ts`), pinned to `_label_grid` by one JSON fixture both languages assert. A pure module (`api/_lib/net-flow-repair.ts`) classifies short minutes, computes the repaired value R per label and decides what trips. A store (`api/_lib/net-flow-repair-store.ts`) holds the two reads and, in Phase 3, the upsert with its revision CTEs and build-features' check of the repaired days (Task 10; the previous day only before it). The cron reuses today's SPY and QQQ REST responses, fetches the three earlier trading days' (Task 10; the previous trading day's before it), runs the repair per source and day, and folds the result into its status, message and metadata.

**Tech Stack:** TypeScript (Vercel Functions, vitest, pglite), Python 3.12 (uw-stream pytest), Neon Postgres, UW REST `/stock/{ticker}/net-prem-ticks`.

**Spec:** `docs/superpowers/specs/2026-12-16-net-flow-repair-design.md` (the authority; executors read it with this plan). Parent plan: `docs/superpowers/plans/2026-12-13-retire-ws-duplicated-crons.md`.

## Global Constraints

- **Worktree and branch.** All work in `F:/dev/strike-calculator/.worktrees/net-flow-repair`, branch `net-flow-repair`; Task 11 (2026-12-25) on branch `fix/net-flow-rest-incomplete`, cut from `origin/main` in the same worktree once Tasks 0–8 and 10 were on `main`. Commits stay on the branch; the main session moves a task group's commits onto `main` only inside that group's push window, then pushes at once.
- **Push windows.** Every group pushes after 15:00 CT (spec Phases 1 to 3; CLAUDE.md "Deployment" for `uw-stream/`). A group that redeploys uw-stream (Tasks 1–2 and 6–8, and Task 10 with them) pushes inside CLAUDE.md's uw-stream window (16:00–16:45 CT on a weekday, or Friday 16:00 to Sunday 16:45 CT; owner rule 2026-12-22, enforced by a pre-push hook, which supersedes the older bound here) and never before 15:06 CT: the pass writes the close label once a tick lands 5 s past its 15:01:30 CT cutoff (`ready` in `uw-stream/src/rollups.py`), and a redeploy before that can leave it short with no repair yet in place (the parent plan's Tasks 9 and 11 use the same bound). The uw-stream Railway service's watch path (`/uw-stream/**`) covers `uw-stream/`, so Task 2's pytest and Task 8's README redeploy uw-stream. No file in this plan is a `nightly` watch path (checked against the list of twenty-five in `nightly/README.md`), so the 07:15–12:30 UTC rule does not apply.
- **Time windows for prod reads (Task 0, Task 3's replay, Task 9).** UW REST fetches: one call at a time, outside 08:15–15:30 CT on weekdays (`marketHoursRefusal` in `scripts/_lib/backfill-cli.mjs`), and never between 20:55 and 21:55 UTC. Neon SQL: only 05:00–18:00 CT. A script checks its window before every call and stops outside it (memory `feedback_timed_runs_absolute_window`).
- **No migration, no env var, no `vercel.json` change.** One filter line in `.github/workflows/ci.yml`.
- **Constants (spec, "Constants").** `SHORT_GAP_S = 10`; `REPAIR_FLOOR` = 1% of the day's largest absolute R, per column (`ncp` and `npp` each against their own); `REPAIR_START_DELAY` = 15 min after the close label's cutoff; bucket width 30 s; grid: first label 07:30 ET, 5-minute step, cutoff 300 s when `label + 5 min ≤ 09:26 ET` else 90 s, session start ET midnight.
- **Money is integer cents** (`toCents`), volumes integers. "Differs" means differs in cents.
- **Writer names.** Repair rows and their revisions: `'fetch-net-flow-history'`. The seeded original: `'uw-stream-rollup'`.
- **Alerts.** One Sentry `captureMessage` per source and day, tags exactly `component: 'rollups'`, `alert: <kind>`, `source: <spy_flow|qqq_flow>`, `repair_day: <today|previous>`, plus `repair_look: <1|2|3>` on an earlier day's alert from Task 10 on (spec "Alerting", 2026-12-24). One exception: `net_flow_repair_unchecked` is one message per run, with `source` holding the lost sources joined by `,` (for example `spy_flow,qqq_flow`), `repair_day: previous`, and a fingerprint with no source. Workflow 6507899 emails every `component=rollups` event (spec "Alerting"; read back 2026-12-17, not re-checked by this plan). No new Sentry rule.
- **Tests never touch a real database or host.** api tests use `vi.mock` or pglite; uw-stream's `conftest.py` blocks asyncpg and sockets.
- **Gate.** `npm run review` before every commit. For Task 2 also, from `uw-stream/`: `ruff check src/ tests/ conftest.py`, `ruff format --check src/ tests/ conftest.py` and `pytest`, using the main checkout's venv (`F:/dev/strike-calculator/uw-stream/.venv/Scripts/python -m pytest`; the worktree has no `.venv`). The worktree has no `node_modules` either: before dispatching Task 1 the main session runs `npm ci` in it, as one heavy command with no gate running (memory `project_npm_ci_locked_native`: an EPERM there means VS Code holds a `.node` file).
- **One implementer at a time, in task order.** Tasks 0 and 9, the replay step of Task 3, the Railway and Sentry checks and the memory edit are the main session's.
- **Owner read.** Tasks 6, 7, 10 and 11 (Phases 3, 3b and 3c) are an owner read (CLAUDE.md "Owner reads"; spec Phase 3): review tier Strict, re-reviewed until `pass`, held on the branch until the owner says yes. The owner reads the rule that computes the written values too: `api/_lib/net-flow-repair.ts` (Task 3) ships in Phase 2 under a Full review, and its whole text goes into the Phase 3 owner message (Task 8). If any of those files change after the yes, ask again.
- **Gates stop the plan.** Task 0's gate failing stops everything after Task 2 (Phase 1 may be built meanwhile but is not pushed until the gate passes). Fewer than 5 clean Phase 2 sessions, or no owner yes, stops Tasks 6 to 8. A clean session is one where all four evaluations ran (`evaluated`) and none tripped on a healthy day; a day the repair was skipped (Neon unavailable, a fetch failure) does not count. A near miss goes back to the owner with the numbers, never a quiet threshold change.

### Where the plan departs from the spec's text, and why

- **Check order 0 and 1 (spec "Order of the checks").** The too-early check needs the close label's cutoff, which an empty grid does not have, so the empty grid comes first. The spec now says so too (updated 2026-12-17); both skips are silent and count `success`.
- **A zero floor.** When a column's largest absolute R is 0, the floor is 0, and "differs by at least the floor" would trip on equal values. The plan requires a nonzero difference; the spec now says so too.
- **Phase 0's "exact live rule".** The rule's code does not exist before Phase 2. Task 0 runs a scratch port of the spec's rule; Task 3 ends by replaying Task 0's saved inputs through the shipped module, and a different answer stops the plan before Task 4.
- **Phase 0's Neon reads.** About 64 reads of about 2,000 rows each overflow the read-only Neon MCP's output, so Task 0 uses a local SELECT-only script inside a `readOnly: true` transaction (an option of `sql.transaction` in `@neondatabase/serverless`, checked in `node_modules/@neondatabase/serverless/index.d.ts`). This uses the production credential from `.env.local`. Ruling (main session, 2026-12-17): the `readOnly` transaction gives the same no-write guarantee as the read-only MCP, and repo scripts already read production this way, so no separate owner confirmation is needed; the owner is told in the plan's handover and can veto. If the transaction option turns out not to enforce read-only (Task 0 checks it once with a rejected `CREATE TEMP TABLE`), fall back to the MCP for a smaller session list.

## Review Focus

1. **Early close.** On 2026-11-27 the close label is 13:00 ET, so today's repair starts at 12:16:30 CT, and the read window ends at 12:02:00 CT (18:02:00Z). A run at 12:16 CT skips today; one at 12:17 CT evaluates it. Task 5 tests both.
2. **A previous day across a DST change.** Monday 2026-11-02 (EST) re-checks Friday 2026-10-30 (EDT). ET midnight and every label come from each day's own date: the previous day's read is `[2026-10-30T04:00:00.000Z, 2026-10-30T20:02:00.000Z)`, today's `[2026-11-02T05:00:00.000Z, 2026-11-02T21:02:00.000Z)`. Task 5 tests it.
3. **A tick at exactly a label's cutoff** belongs to the next label: a 30-s bucket starting at `label + cutoff` is outside that label and inside the next. Task 3 tests it.
4. **Two spellings of one REST minute** (`…T15:00:00Z` and `…T15:00:00.000Z`) are one `tape_time`: the dedupe keys on the exact parsed instant, so the second counts as a duplicate, never summed. Two different instants in one minute (`…T15:00:00Z` and `…T15:00:30Z`) are both kept and summed into minute 15:00, and the second is counted as misaligned. Task 3 tests both.
5. **A manual "Run" on a weekend or holiday.** Today's grid is empty, so today stays silent whatever UW answers; the previous trading day is still re-checked. Task 5 tests Saturday 2026-12-19 (re-checks 2026-12-18) and Christmas 2026-12-25 (re-checks 2026-12-24).

---

### Task 0: Phase 0, measure the rule on history (main session, read-only, no code review)

**Files (scratch, gitignored under `docs/tmp/`):**

- Create: `docs/tmp/net-flow-repair/fetch-rest.mjs`, `read-ws.mjs`, `phase0-rule.mjs`
- Output: `docs/tmp/net-flow-repair/rest/<TICKER>-<date>.json`, `ws/<TICKER>-<date>.json`, `stored/<source>-<date>.json`, `phase0-<run date>.md`

- [x] **Step 1: List the sessions.** The 30 trading sessions ending 2026-12-16 (`tradingDaysInRange` in `scripts/_lib/backfill-cli.mjs`), plus every session since. Drop a session where `ws_net_flow_per_ticker` has no SPY or no QQQ ticks (`read-ws.mjs` reports it).
- [x] **Step 2: Fetch REST.** `fetch-rest.mjs`, run with `node --env-file=F:/dev/strike-calculator/.env.local`: for each session and ticker (SPY, QQQ), one awaited `GET https://api.unusualwhales.com/api/stock/<T>/net-prem-ticks?date=<d>` at a time, saving the body unchanged to `rest/`. Before each call it calls `marketHoursRefusal({ allowMarketHours: false, offerFlag: false })` and refuses 20:55–21:55 UTC; on a refusal it stops. A file already saved is skipped, so a stopped run resumes.
- [x] **Step 3: Read the websocket and the stored rows (05:00–18:00 CT).** `read-ws.mjs` runs, per session and ticker, the statement written out under Task 4 (`readWsNetFlow`; Task 4 ships the same text) (30-s bucket sums and every no-tick stretch of at least 10 s, with the window's start and end counted as ticks; window `[ET midnight, end of the minute holding the close cutoff)`), inside `sql.transaction([...], { readOnly: true })`. For sessions from 2026-12-16 on it also saves the `flow_data` rows of `spy_flow` and `qqq_flow`. It refuses outside 05:00–18:00 CT.
- [x] **Step 4: Run the rule.** `phase0-rule.mjs` ports the spec's "Label grid", "Short minutes" (neighbors included), "Repaired value R" and "Which labels are written" over the saved files, classifying from ET midnight through the close cutoff exactly as Task 3's `classifyShortMinutes` will (so Task 3's replay can match it), and reporting minutes from 06:30 CT on separately with any earlier ones counted on their own line. S is the plain websocket recompute before the cutover and the stored row from 2026-12-16 on (spec Phase 0).
- [x] **Step 5: Write `phase0-<run date>.md`.** Per ticker-session: short minutes split pre-open (before 08:30 CT), regular and close minute; whether the day trips under the per-column floor, and under the shared floor for reference; the largest label change. Edge shifts: of the minutes where a full websocket minute differs from REST, how many come in adjacent pairs with opposite differences. What UW's `date` field and full-day coverage look like for past dates.
- [x] **Step 6: Apply the gate and hand it to the owner.** Pass: 12-07 trips for QQQ under the per-column floor (SPY reported), and no other session trips unless a known uw-stream outage explains it (the ledger, memory or the Railway deploy log). Any other trip, pre-open included, stops the plan here: the rule or `REPAIR_FLOOR` goes back to the owner with the numbers. Send the result, pass or fail, before Task 3 starts.
- **As built (Task 0, 2026-12-17 05:23–05:31 CT): PASS.** 30 sessions (2026-11-04 to 12-16), 60 ticker-sessions, all evaluated. Every session had SPY and QQQ ticks, so none was dropped. Report: `docs/tmp/net-flow-repair/phase0-2026-12-17.md` in the main checkout (gitignored). Saved inputs: `ws/` (60 files) and `stored/` (12-16 only).
  - `read-ws.mjs` made 62 reads, each inside a `readOnly: true` transaction, after the `CREATE TEMP TABLE` probe was rejected.
  - **Two trips under the per-column floor.**
    - **QQQ 12-07 (expected).** 1 short minute (10:07 CT, a 33 s silence), 59 labels over the floor from 10:10 CT; largest change ncp −410,000 and npp +120,000, both at 10:10. SPY 12-07 has the same short minute but does not trip: largest change ncp −160,000, npp −180,000.
    - **QQQ 11-17, explained by a logged uw-stream outage.** SPY, QQQ and TSLA net-flow ticks stopped at 13:41:57.5–57.8 CT and came back at 13:42:13.7–14.6 CT. That gave 5 short minutes, 13:39–13:43 CT, on both tickers. QQQ has 16 labels over the floor from 13:45 CT to the close; largest change ncp −330,000 and npp +2,500,000, both at 13:45. SPY does not trip: largest change ncp 90,000, npp 40,000.
    - The cause is in the Railway log of deployment `dd184217` (the only uw-stream deploy that day, at 00:12 CT; every other entry was SKIPPED). From 13:42 to 13:45 CT every shard, conn0–conn7, dropped, more than 30 times in all, each a `ConnectionResetError`. conn5 logged "WS transport error" at 13:42:03 and reconnected at 13:42:13.53; the first SPY and QQQ ticks came 0.1–0.3 s later. This matches the RST clusters in memory `project_uw_stream_disconnects_2026_10_28`.
    - Neon cross-check: in that 16 s window, 54 of 86 net-flow tickers ticked (220 rows). The same 16 s five minutes earlier, five minutes later, and at the same time on 11-18 each had about 75 tickers and about 455 rows.
  - No other short minute in any session, pre-open included. Every session has a ~301 s no-tick stretch at 08:24–08:25 CT, matched by REST, which classifies 0 short minutes. No session without short minutes changes.
  - Edge shifts: 409 full websocket minutes differ from REST across the 60 ticker-sessions. None sits in an exact-cancel pair; 32 sit in pairs with opposite ncp differences. Under the rule only short minutes take REST values, so these move nothing.
  - UW REST: 60/60 files hold their own day (the `date` field equals the requested date), with no duplicate, misaligned, malformed or other-day ticks. Every file starts at 06:30 CT and ends at 15:14–15:15 CT; 11-27 (early close) ends at 12:15, QQQ 11-23 at 15:48 and QQQ 12-11 at 15:25.

### Task 1: The TypeScript label grid and its parity fixture (Phase 1)

**Files:**

- Create: `api/_lib/net-flow-labels.ts`
- Create: `api/__tests__/fixtures/net-flow-label-grid.json`
- Test: `api/__tests__/net-flow-labels.test.ts`
- Modify: `docs/superpowers/plans/2026-12-13-retire-ws-duplicated-crons.md` (Task 11, one line)

**Interfaces:**

- Consumes: `isTradingDay`, `getMarketCloseHourET` (`src/data/marketHours.ts`); `etWallClockToUtcIso` (`src/utils/timezone.ts`). Import with `.js`.
- Produces:

  ```ts
  export const NET_FLOW_SOURCES: Readonly<Record<string, string>>; // { SPY: 'spy_flow', QQQ: 'qqq_flow' }, the twin of rollups.NET_FLOW_SOURCES
  export const NET_FLOW_SESSION_START: 'et_midnight';
  export interface NetFlowGridLabel {
    label: string;
    cutoffS: number;
  } // label: UTC ISO from toISOString()
  export function netFlowLabelGrid(date: string): NetFlowGridLabel[]; // [] on a non-trading or malformed date
  export function netFlowSessionStartIso(date: string): string; // ET midnight as UTC ISO; throws on a malformed date
  ```

- [x] **Step 1: Write the failing test.** `// @vitest-environment node`. It reads the fixture with `new URL('./fixtures/net-flow-label-grid.json', import.meta.url)`, the way `futures-contracts.test.ts` reads `futures-roll-cases.json`.
  - `it('maps every fixture source to its ticker, both ways')`: `Object.fromEntries(Object.entries(fx.sources).map(([s, e]) => [e.ticker, s]))` `toEqual(NET_FLOW_SOURCES)`.
  - `it('starts every source at the fixture session start')`: each `e.sessionStart` is `NET_FLOW_SESSION_START`.
  - `it('covers the six spec days for every source')`: `Object.keys(e.days).sort()` equals `['2026-10-30','2026-11-02','2026-11-27','2026-12-15','2026-12-25','2027-03-15']`.
  - `it.each(<source, day>)('%s %s grid matches the fixture')`: `netFlowLabelGrid(day).map((g) => [g.label, g.cutoffS])` `toEqual(e.days[day])`.
  - Hand-computed pins (independent of the fixture):
    ```ts
    const d = netFlowLabelGrid('2026-12-15');
    expect(d).toHaveLength(103);
    expect(d[0]).toEqual({ label: '2026-12-15T12:30:00.000Z', cutoffS: 300 });
    expect(d.filter((g) => g.cutoffS === 300)).toHaveLength(23);
    expect(d.find((g) => g.label === '2026-12-15T14:20:00.000Z')?.cutoffS).toBe(
      300,
    ); // 09:20 ET
    expect(d.find((g) => g.label === '2026-12-15T14:25:00.000Z')?.cutoffS).toBe(
      90,
    ); // 09:25 ET
    expect(d.at(-1)).toEqual({
      label: '2026-12-15T21:00:00.000Z',
      cutoffS: 90,
    });
    expect(netFlowLabelGrid('2026-11-27')).toHaveLength(67);
    expect(netFlowLabelGrid('2026-11-27').at(-1)?.label).toBe(
      '2026-11-27T18:00:00.000Z',
    );
    expect(netFlowLabelGrid('2026-10-30')[0]?.label).toBe(
      '2026-10-30T11:30:00.000Z',
    );
    expect(netFlowLabelGrid('2027-03-15').at(-1)?.label).toBe(
      '2027-03-15T20:00:00.000Z',
    );
    expect(netFlowLabelGrid('2026-12-25')).toEqual([]);
    expect(netFlowLabelGrid('2026-12-19')).toEqual([]); // Saturday
    expect(netFlowLabelGrid('2026-13-01')).toEqual([]);
    expect(netFlowSessionStartIso('2026-10-30')).toBe(
      '2026-10-30T04:00:00.000Z',
    );
    expect(netFlowSessionStartIso('2026-11-02')).toBe(
      '2026-11-02T05:00:00.000Z',
    );
    expect(() => netFlowSessionStartIso('2026-13-01')).toThrow();
    ```
- [x] **Step 2: Run it.** `npx vitest run api/__tests__/net-flow-labels.test.ts`. Expected: FAIL, module not found.
- [x] **Step 3: Implement `net-flow-labels.ts`.** The grid rule, ported from `_label_grid` in `uw-stream/src/rollups.py`:
  ```ts
  if (!isTradingDay(date)) return [];
  const closeMin = getMarketCloseHourET(date)! * 60; // non-null once isTradingDay holds
  for (let m = 7 * 60 + 30; m <= closeMin; m += 5) {
    const label = etWallClockToUtcIso(date, m)!;
    const cutoffS = m + 5 <= 9 * 60 + 26 ? 300 : 90; // NET_FLOW_FIRST_LIVE_RUN
    grid.push({ label, cutoffS });
  }
  ```
  Module constants (unexported) name 07:30, 5, 09:26, 90 and 300 after their Python twins. The header comment says the fixture pins this module to `_label_grid` and `NET_FLOW_SOURCES`, so a rule changed on one side fails a test.
- [x] **Step 4: Write the fixture.** Shape: `{ "_comment": "<which tests read it, and that a change runs both suites>", "sources": { "spy_flow": { "ticker": "SPY", "sessionStart": "et_midnight", "days": { "<day>": [["<label ISO>", <cutoffS>], ...] } }, "qqq_flow": { ... } } }`, the six days for each source. Generate the `days` arrays once with a one-off `npx tsx -e` over `netFlowLabelGrid`; the Step 1 pins and Task 2's pytest are the independent checks (a TS mistake fails Task 2, and Tasks 1 and 2 ship together).
- [x] **Step 5: Add the Task 11 follow-on line** to Task 11 Step 2 of the parent plan, after its first sub-bullet: "Adding SPX to `NET_FLOW_SOURCES` fails `api/__tests__/fixtures/net-flow-label-grid.json` until the net-flow repair follows (`docs/superpowers/plans/2026-12-17-net-flow-repair.md`): add `spx_flow` to the fixture and to `NET_FLOW_SOURCES` in `api/_lib/net-flow-labels.ts`, with its own cutoff and session start if the refit gives them, and add `SPX` to `fetch-net-flow-history`'s REST fetch, which fetches `SPXW`, not `SPX`." Use Edit (a content line in an existing plan, not a new doc).
- [x] **Step 6: Verify.** `npx vitest run api/__tests__/net-flow-labels.test.ts` PASS, then `npm run review` PASS.
- [x] **Step 7: Commit.** `feat(net-flow): Port the net-flow label grid to TypeScript with a parity fixture`.

- **As built (2026-12-17 02:20–02:35 CT).** Commits `9ddd2759e` and `f30f9701e` (fix round: a non-trading day throws for the ET session start; the parity test is named). The fixture is generated from `netFlowLabelGrid`; the hand pins and Task 2's pytest are the independent checks. The reviewer ran the real `_label_grid` against the fixture: 0 mismatches over 12 pairs.

**Review tier:** Full. **Ships with:** Task 2, after 15:06 CT, once Task 0's gate passed.

### Task 2: The Python side of the parity fixture (Phase 1)

**Files:**

- Create: `uw-stream/tests/test_net_flow_grid_parity.py`
- Modify: `.github/workflows/ci.yml` (the `uw_stream` filter)

**Interfaces:**

- Consumes: the fixture from Task 1; `rollups._label_grid`, `rollups.NET_FLOW_SOURCES`, `rollups.NET_FLOW_SESSION_START`.

- [x] **Step 1: Write the test.** Module docstring names the fixture and the TS twin. `_FIXTURE = Path(__file__).resolve().parents[2] / "api/__tests__/fixtures/net-flow-label-grid.json"`, as `test_futures_front_month.py` does.
  - `test_fixture_sources_match_net_flow_sources`: `{e["ticker"]: s for s, e in fx["sources"].items()} == rollups.NET_FLOW_SOURCES`.
  - `test_fixture_session_start_matches`: every `e["sessionStart"] == rollups.NET_FLOW_SESSION_START`.
  - `test_fixture_has_the_six_days`: each source's days are the six spec dates (an emptied fixture fails, not runs zero cases).
  - `@pytest.mark.parametrize` over (source, day), `test_label_grid_matches_fixture`: `[(label, int(cutoff.total_seconds())) for label, cutoff in rollups._label_grid(date.fromisoformat(day))] == [(datetime.fromisoformat(iso), s) for iso, s in e["days"][day]]` (Python 3.12 parses the `…000Z` form).
- [x] **Step 2: Run it.** From `uw-stream/`: `F:/dev/strike-calculator/uw-stream/.venv/Scripts/python -m pytest tests/test_net_flow_grid_parity.py -v`. Expected: PASS. A FAIL means Task 1's TS rule differs from Python: fix Task 1 (Python is the live writer), regenerate the fixture, re-run both suites.
- [x] **Step 3: Add the CI filter line** under `uw_stream:` in `.github/workflows/ci.yml`, after `'api/__tests__/fixtures/futures-roll-cases.json'`, with the same style of comment: `uw-stream/tests/test_net_flow_grid_parity.py` asserts this file against `_label_grid`, so an edit to it alone must run this job.
- [x] **Step 4: Verify.** `ruff check src/ tests/ conftest.py`, `ruff format --check src/ tests/ conftest.py`, full `pytest` from `uw-stream/`, then `npm run review`.
- [x] **Step 5: Commit.** `test(uw-stream): Pin the net-flow label grid to the shared fixture`.

- **As built (2026-12-17 02:37–02:46 CT).** Commit `672edafbb`: 15 parity tests; full uw-stream pytest 3,026 passed; ruff clean. Light review: pass.

**Review tier:** Light. **Ships with:** Task 1, after 15:06 CT (redeploys uw-stream).

### Task 3: The pure repair module (Phase 2)

**Files:**

- Create: `api/_lib/net-flow-repair.ts`
- Test: `api/__tests__/net-flow-repair.test.ts`

**Interfaces:**

- Consumes: `netFlowLabelGrid`, `NetFlowGridLabel`, `netFlowSessionStartIso` (Task 1); `getETMarketOpenUtcIso`, `getCTTime` (`src/utils/timezone.ts`).
- Produces:
  ```ts
  export const SHORT_GAP_S = 10;
  export const REPAIR_FLOOR_PERCENT = 1;
  export const REPAIR_START_DELAY_MS = 15 * 60_000;
  export const BUCKET_S = 30;
  export type RepairDay = 'today' | 'previous';
  export type RepairAlertKind =
    | 'net_flow_repaired'
    | 'net_flow_repair_would_write'
    | 'net_flow_repair_failed'
    | 'net_flow_repair_skipped';

  /** Premiums in cents, volumes as integers. */
  export interface MinuteSums {
    ncp: number;
    npp: number;
    callVol: number;
    putVol: number;
  }
  export interface WsBucket extends MinuteSums {
    startMs: number;
  } // a 30-s bucket start
  export interface WsGap {
    startMs: number;
    endMs: number;
  } // one no-tick stretch ≥ SHORT_GAP_S
  export interface WsDayRead {
    buckets: WsBucket[];
    gaps: WsGap[];
  }
  export interface StoredLabel {
    labelMs: number;
    ncp: number | null;
    npp: number | null;
    netVolume: number | null;
  }
  export interface LabelValue {
    ncp: number;
    npp: number;
    netVolume: number;
  }
  export interface RepairRow extends LabelValue {
    label: string;
    cutoffS: number;
  }
  export interface RestTick {
    date?: unknown;
    tape_time?: unknown;
    net_call_premium?: unknown;
    net_put_premium?: unknown;
    net_call_volume?: unknown;
    net_put_volume?: unknown;
  }
  export interface RestSummary {
    minutes: Map<number, MinuteSums>; // minute start ms → the sum of the kept ticks in that minute (deduped by exact instant)
    ticks: number; // raw.length
    duplicates: number;
    misaligned: number; // kept ticks whose instant is not a minute start
    malformed: number; // tape_time missing, null or unparseable
    first: string | null; // earliest kept tape_time, ISO
    last: string | null;
    otherDay: string | null; // the first `date` that is not the requested day ('(missing)' for a tick with none), else null
  }
  export interface RepairDecision {
    tripped: boolean;
    missing: number; // grid labels with an R and no stored row
    inserts: RepairRow[]; // [] unless tripped
    updates: RepairRow[]; // [] unless tripped
    largestNcp: { label: string; cents: number } | null; // over present labels with an R
    largestNpp: { label: string; cents: number } | null;
    changedWithoutShort: boolean;
  }

  export function toCents(value: unknown): number;
  export function centsToText(cents: number): string;
  export function summarizeRest(
    raw: readonly RestTick[],
    day: string,
  ): RestSummary;
  export function repairWindow(
    grid: readonly NetFlowGridLabel[],
    date: string,
  ): { startIso: string; endIso: string; closeCutoffMs: number }; // throws on []
  export function classifyShortMinutes(a: {
    rest: ReadonlyMap<number, MinuteSums>;
    buckets: readonly WsBucket[];
    gaps: readonly WsGap[];
    startMs: number;
    closeCutoffMs: number;
  }): number[]; // sorted minute starts
  export function repairedValues(
    grid: readonly NetFlowGridLabel[],
    buckets: readonly WsBucket[],
    rest: ReadonlyMap<number, MinuteSums>,
    short: readonly number[],
  ): Map<string, LabelValue>; // key: label ISO; absent = no R
  export function decideRepair(a: {
    grid: readonly NetFlowGridLabel[];
    repaired: ReadonlyMap<string, LabelValue>;
    plain: ReadonlyMap<string, LabelValue>;
    stored: readonly StoredLabel[];
  }): RepairDecision;
  export function shortMinuteCounts(
    short: readonly number[],
    date: string,
    closeCutoffMs: number,
  ): { total: number; preOpen: number; regular: number; closeMinute: boolean };
  export function repairAlertText(a: {
    kind: 'net_flow_repaired' | 'net_flow_repair_would_write';
    source: string;
    date: string;
    day: RepairDay;
    inserted: number;
    updated: number;
    short: readonly number[];
    decision: RepairDecision;
  }): string;
  ```

**Rules the signatures do not settle:**

- `toCents`: a finite number is read through `String(v)`; a string is trimmed and must match `^-?\d+(\.\d+)?$`; anything else (null, `''`, `'n/a'`, `'12abc'`) is 0. More than two decimals round half away from zero, as `DECIMAL(14,2)` stores them. A result past `Number.MAX_SAFE_INTEGER` throws `RangeError` (it surfaces as `net_flow_repair_failed`). Note: `parseRow`'s `parseFloat` reads `'12abc'` as 12; this module reads it as 0, which only matters for a malformed payload.
- `summarizeRest`: the dedupe key is the exact instant `Date.parse(tape_time)`, kept in response order, first wins, as `ON CONFLICT (ticker, ts, source) DO NOTHING` in `storeRows` keys it. Each kept tick is then summed into its minute (the instant floored to the minute). A kept tick whose instant is not a minute start is counted in `misaligned` (add `misaligned: number` to `RestSummary` and to the metadata); Phase 0a found every stamp at a minute start, so a nonzero count is a payload change worth seeing. Volumes: a finite integer, else 0.
- `repairWindow`: `startIso = netFlowSessionStartIso(date)`; `closeCutoffMs` = last label + its cutoff; `endIso` = the end of the minute holding it, `floor(closeCutoffMs / 60_000) * 60_000 + 60_000`.
- `classifyShortMinutes`: only minutes `M` with `startMs ≤ M < closeCutoffMs` are classified. A missing REST minute counts as all zeros.
  ```ts
  const cond1 = (M) => any of rest.get(M)'s four fields ≠ 0;
  const cond2 = (M) => ws sums of M (its two buckets) ≠ rest(M) in any of the four fields;
  const cond3 = (M) => gaps.some((g) => g.endMs - g.startMs >= SHORT_GAP_S * 1000 && g.startMs < M + 60_000 && g.endMs > M);
  short = { M : cond1 && cond2 && cond3 };
  // Neighbors: repeat until nothing changes.
  do { added = false;
    for (const M of minutes where cond2(M) && !short.has(M))
      if (short.has(M - 60_000) || short.has(M + 60_000)) { short.add(M); added = true; }
  } while (added);
  ```
  Candidate minutes are the union of REST minutes and bucket minutes in range (cond2 is false elsewhere).
- `repairedValues`, for a label with `cutoffMs = Date.parse(label) + cutoffS * 1000`:
  ```ts
  // A short minute that ends by the cutoff is REST's; every other bucket before the cutoff is the websocket's.
  replaced = short.filter((M) => M + 60_000 <= cutoffMs);
  wsPart   = buckets.filter((b) => b.startMs < cutoffMs && !replaced.includes(minuteOf(b.startMs)));
  // The one short minute that holds the cutoff keeps its buckets before the cutoff (no look-ahead).
  R exists iff wsPart.length > 0 || replaced.length > 0;
  R = sum(wsPart) + sum(replaced.map(rest or zeros)); netVolume = Σ callVol + putVol.
  ```
  `plain` (for `decideRepair`) is `repairedValues(grid, buckets, rest, [])`.
- `decideRepair`: `maxNcp` = max `|R.ncp|` over labels with an R, likewise `maxNpp`. A column trips a label when `diff !== 0 && Math.abs(diff) * 100 >= max` (integer compare; a zero diff never trips, so an all-zero day cannot trip on equal values). A null stored `ncp` or `npp` reads as 0 for the floor and as different for the update; a null stored `net_volume` never trips (the floor covers `ncp` and `npp` only) but reads as different for the update. `largestNcp.cents` and `largestNpp.cents` are signed R − S at the label with the largest `|R − S|`, so a short stored value gives a positive number; `repairAlertText` prints the sign, and prints "no ncp change" (or npp) when the field is null. The day trips on a missing label with an R, or on any tripping column. When tripped: `inserts` = every missing label with an R; `updates` = every present label whose R differs from S at all in `ncp`, `npp` or `net_volume`. Stored rows off the grid, and grid labels with no R, are ignored. `changedWithoutShort` = some insert or update whose R equals its `plain` value.
- `shortMinuteCounts`: pre-open is `M < getETMarketOpenUtcIso(date)` (08:30 CT); the close minute is `floor(closeCutoffMs / 60_000) * 60_000`.
- **Picks made in Task 0's scratch port, which this module must match for the Step 6 replay** (recorded 2026-12-17):
  - when every difference in a column is 0, `largestNcp` (or `largestNpp`) is `null`;
  - for the edge-shift report, a "full websocket minute" has at least one tick and no no-tick stretch of 10 s or more overlapping it.
- **What UW's REST answer looked like in Task 0 (60 calls, 2026-11-04 to 12-16):** stamps like `2026-12-15T12:30:00.000000Z` (six decimals, which `Date.parse` reads); every `date` equal to the requested day; every file starting at 06:30 CT; full days ending about 15:14 CT and 2026-11-27 at 12:15 CT; no duplicate, off-minute, malformed or other-day stamp in 30,901 ticks.
- `repairAlertText` (times in CT, `HH:MM CT` via `getCTTime`): `net-flow repair <wrote|would write> <source> <date>[ (next-day re-check)]: <i> inserted, <u> updated; <n> short minutes (<first>–<last> CT); largest ncp change <centsToText> at <label CT>; largest npp change <centsToText> at <label CT>[; some changes came without a short minute (a rollup bug, not a feed gap)][; report only; nothing written]`.

Test helpers: `const at = (et: string) => Date.parse(`2026-12-15T${et}-05:00`)`; `GRID = netFlowLabelGrid('2026-12-15')`; `bucket(et, ncpCents, …)`; `rest(map)`.

- [x] **Step 1: Write the failing tests** (`// @vitest-environment node`):
  - `toCents` / `centsToText` table: `'123.45'→12345`, `'-0.01'→-1`, `'500'→50000`, `1.5→150`, `'0.285'→29`, `'-0.285'→-29`, `null→0`, `''→0`, `'n/a'→0`, `'12abc'→0`; `toCents('100000000000000')` throws `RangeError`; `centsToText(12345)==='123.45'`, `(-1)==='-0.01'`, `(0)==='0.00'`.
  - `summarizeRest`: `'keeps the first tick of a repeated tape_time and counts the rest'`; `'treats …T15:00:00Z and …T15:00:00.000Z as one tape_time'` (duplicates 1, minutes.size 1); `'sums two different instants in one minute and counts the second misaligned'` (`…T15:00:00Z` and `…T15:00:30Z`: duplicates 0, misaligned 1, minute 15:00 holds both premiums); `'counts a null or unparseable premium as 0'`; `'drops a missing, null or unparseable tape_time and counts it malformed'`; `'reports the first date that is not the requested day'` (`otherDay === '2026-12-14'`; a tick with no `date` gives `'(missing)'`); `'reports the earliest and latest kept tape_time'`.
  - `repairWindow`: 2026-12-15 → `{ startIso: '2026-12-15T05:00:00.000Z', endIso: '2026-12-15T21:02:00.000Z', closeCutoffMs: Date.parse('2026-12-15T21:01:30Z') }`; 2026-11-27 → end `'2026-11-27T18:02:00.000Z'`; `repairWindow([], d)` throws.
  - `classifyShortMinutes`:
    - `'a no-tick minute'`: REST 10:03 = 500.00, no bucket in 10:03, gap `[10:02:55, 10:04:05]` → `[at('10:03:00')]`.
    - `'a 33 s stretch inside a minute'`: ws 10:03 = 300.00, REST 776.00, gap `[10:03:12, 10:03:45]` → `[at('10:03:00')]`.
    - `'a 9 s + 9 s stretch across a minute edge marks both minutes'`: gap `[10:02:51, 10:03:09]`, both minutes differ → both; same gap with 10:02 equal → only 10:03.
    - `'an edge-shift pair with no stretch is not short'`: ws 10:03 = REST + 50.00, ws 10:04 = REST − 50.00, no gap → `[]`.
    - `'the neighbors rule takes an edge-shift minute next to a short minute'`: 10:03 short by gap; 10:04 differs with no gap; 10:05 equal → `[10:03, 10:04]`.
    - `'a minute REST shows as zero is never a seed'`: REST absent at 10:03, ws bucket and a gap there → `[]`.
    - `'the close minute is not short on a healthy day'`: REST 16:01 ET = 1000.00, buckets 16:01:00 + 16:01:30 sum to 1000.00, no gap → `[]`.
    - `'a minute at or after the close cutoff is not classified'`: REST 16:02 ET, no bucket, gap → `[]`.
    - `'the first ticked minute meets condition 3 through the stretch from ET midnight'`: gap `[00:00, 06:31:40]`, REST 06:31 ≠ ws → `[at('06:31:00')]`.
  - `repairedValues`:
    - `'the label whose cutoff falls inside a short minute keeps the websocket ticks before its cutoff'`: buckets 09:58:00 = 100.00, 10:01:00 = 100.00, 10:02:30 = 50.00; REST 09:58 = 100.00, 10:01 = 400.00, 10:02 = 50.00; gap `[10:01:20, 10:02:35]`; short `[10:01]`. Expect R(`…T15:00:00.000Z`, the 10:00 ET label) `ncp === 20000`, R(10:05 ET label) `ncp === 55000`, and no R for the 09:55 ET label.
    - `'the neighbors pair is counted once'`: REST 10:03 = 120.00, 10:04 = 20.00; ws 10:03 = 30.00, 10:04 = 70.00; short `[10:03, 10:04]` → R(10:05 ET label) `ncp === 14000` (not 19000).
    - `'REST stands in for labels before the first websocket tick'`: no bucket before 09:00 ET; REST 07:36 = 10.00, 07:37 = 5.00; short `[07:36, 07:37]` → no R for the 07:30 ET label (cutoff 07:35), R(07:35 ET label) `ncp === 1500`.
    - `'a bucket starting at label + cutoff belongs to the next label'`: bucket 10:01:30 = 100.00 → not in R(10:00 ET), in R(10:05 ET).
    - `'with no short minutes R is the plain websocket recompute'`.
  - `decideRepair`:
    - `'a missing label with an R trips the day and is inserted'` (`missing 1`, `inserts[0].cutoffS`, `updates`).
    - `'a day under the floor writes nothing'`: max |R ncp| 100,000.00, one label off by 999.99 → `tripped false`, `inserts []`, `updates []`, `largestNcp.cents === 99999`.
    - `'a difference of exactly the floor trips'`: off by 1,000.00 → tripped.
    - `'each column has its own floor (QQQ 2026-12-07)'`: max |ncp| 32,000,000.00, max |npp| 60,000,000.00, one label's ncp off by 410,000.00 → tripped.
    - `'a tripped day updates every differing label, below the floor and volume-only included'`.
    - `'compares in cents: 0.10 + 0.20 + 0.30 equals a stored 0.60'` → no update.
    - `'an all-zero day with equal stored rows does not trip'`.
    - `'flags a change that no short minute explains'` (`changedWithoutShort true` when R equals plain and differs from S).
    - `'ignores a stored label off the grid and leaves a stored label with no R alone'`.
  - `shortMinuteCounts`: one minute each at 07:00, 10:00 and 16:01 ET → `{ total: 3, preOpen: 1, regular: 1, closeMinute: true }`.
  - `repairAlertText`: for `day: 'previous'` and kind would-write the text contains `'2026-12-15'`, `'next-day re-check'`, `'1 inserted, 2 updated'`, the first and last short minute in CT, both largest changes with their CT labels, and `'report only; nothing written'`; with `changedWithoutShort` it contains `'without a short minute'`.
- [x] **Step 2: Run** `npx vitest run api/__tests__/net-flow-repair.test.ts`. Expected: FAIL, module not found.
- [x] **Step 3: Implement `api/_lib/net-flow-repair.ts`** to the rules above. No I/O, no Sentry, no db import. Header comment: what it decides, the spec path, and that `toCents` is the one place money is parsed.
- [x] **Step 4: Run the test** (PASS), then `npm run review` (PASS).
- [x] **Step 5: Commit.** `feat(net-flow): Classify short minutes and compute the repaired net-flow labels`.
- [x] **Step 6 (main session): Replay Task 0 through the module.** `npx tsx docs/tmp/net-flow-repair/replay.ts` reads Task 0's saved files and runs `summarizeRest` → `classifyShortMinutes` → `repairedValues` → `decideRepair` per ticker-session. Every session's short-minute counts, trip decision and largest change must equal `phase0-<run date>.md`. A difference stops the plan before Task 4 until it is explained (scratch port or module wrong).

- **As built (2026-12-17 05:34–06:04 CT).** Commits `dff125d7b` and `2a4ba64aa` (fix round: the header defines a label's cutoff; `toCents` throws `RangeError` past `Number.MAX_SAFE_INTEGER` cents; other-day ticks from malformed or duplicate rows pinned). 91 tests. Step 6 replay over all 60 ticker-sessions, on both commits: 0 mismatches with `phase0-2026-12-17.md`; the trips are QQQ 11-17 and QQQ 12-07, as in Task 0.

**Review tier:** Full. **Ships with:** Tasks 4 and 5.

### Task 4: The repair reads (Phase 2)

**Files:**

- Create: `api/_lib/net-flow-repair-store.ts`
- Test: `api/__tests__/net-flow-repair-store-pglite.test.ts`

**Interfaces:**

- Consumes: `toCents`, `SHORT_GAP_S`, `WsDayRead`, `StoredLabel` (Task 3); `getDb`, `withDbRetry` (`api/_lib/db.ts`).
- Produces:
  ```ts
  export async function readWsNetFlow(
    ticker: string,
    startIso: string,
    endIso: string,
  ): Promise<WsDayRead>;
  export async function readStoredLabels(
    date: string,
    source: string,
  ): Promise<StoredLabel[]>;
  ```
  Both wrap their query in `withDbRetry(() => …, 2, 10_000)`, as `storeRows` in the cron does, and throw on rejection.

`readWsNetFlow`'s statement (one per ticker and day; the covering unique index `ws_net_flow_per_ticker_cov_uq (ticker, ts) INCLUDE (…)` from migration #210 serves it). Every parameter carries an explicit cast:

```sql
WITH t AS (
  SELECT ts, net_call_prem, net_put_prem, net_call_vol, net_put_vol
  FROM ws_net_flow_per_ticker
  WHERE ticker = $ticker::text AND ts >= $start::timestamptz AND ts < $end::timestamptz
), edges AS (
  SELECT ts FROM t UNION ALL SELECT $start::timestamptz UNION ALL SELECT $end::timestamptz
), stretch AS (
  SELECT LAG(ts) OVER (ORDER BY ts) AS a, ts AS b FROM edges
)
SELECT 'bucket' AS kind, (floor(extract(epoch FROM ts) / 30) * 30000)::float8 AS start_ms, NULL::float8 AS end_ms,
       SUM(net_call_prem)::text AS ncp, SUM(net_put_prem)::text AS npp,
       SUM(net_call_vol)::float8 AS call_vol, SUM(net_put_vol)::float8 AS put_vol
FROM t GROUP BY 2
UNION ALL
SELECT 'gap', (extract(epoch FROM a) * 1000)::float8, (extract(epoch FROM b) * 1000)::float8, NULL, NULL, NULL, NULL
FROM stretch WHERE a IS NOT NULL AND b - a >= $shortGapS::int * interval '1 second'
```

`readStoredLabels` selects `(extract(epoch FROM timestamp) * 1000)::float8 AS label_ms, ncp::text, npp::text, net_volume` from `flow_data WHERE date = $1::date AND source = $2::text`, and maps `ncp`/`npp` through `toCents` (null stays null).

- [x] **Step 1: Write the failing pglite test.** Harness as `flow-bucket-store-pglite.test.ts`: `vi.mock('../_lib/db.js', () => ({ getDb: () => holder.sql, withDbRetry: (fn) => fn() }))`; `applyMigration(pg, 121)` (`ws_net_flow_per_ticker`), `4` and `48` (`flow_data`); `SET TimeZone = 'America/Chicago'` (nothing may depend on the session zone); `TRUNCATE` in `beforeEach`. Insert ticks with `raw_payload '{}'`.
  - `readWsNetFlow`:
    - `'sums each 30-s bucket in exact cents'`: ticks 10:00:05 (0.10), 10:00:25 (0.20), 10:00:31 (0.30) ET on SPY → buckets `[{ startMs: at('10:00:00'), ncp: 30, … }, { startMs: at('10:00:30'), ncp: 30, … }]`; call and put volumes summed separately.
    - `'reads [start, end): a tick at start is in, a tick at end is out, another ticker is out'`.
    - `'returns the stretch from the window start to the first tick, between ticks, and from the last tick to the end'`.
    - `'keeps a stretch of exactly 10 s and drops one of 9.999 s'`.
    - `'a window with no ticks is one stretch from start to end and no buckets'`.
    - `'throws when the read is rejected (R4)'`: `DROP TABLE ws_net_flow_per_ticker` then expect rejection; re-apply #121 in `finally`.
  - `readStoredLabels`:
    - `'returns the date and source asked for, in cents, with label_ms'`.
    - `'keeps a NULL ncp, npp or net_volume as null'`.
- [x] **Step 2: Run** `npx vitest run api/__tests__/net-flow-repair-store-pglite.test.ts`. Expected: FAIL, module not found.
- [x] **Step 3: Implement** the two reads. The statement text must be the one Task 0's `read-ws.mjs` ran (copy it), so the replay and production read the same thing. Header comment: what each read returns, the index it uses, that the two writes come in Phase 3.
- [x] **Step 4: Run** the test (PASS), then `npm run review` (PASS).
- [x] **Step 5: Commit.** `feat(net-flow): Read the websocket buckets, gaps and stored labels for the repair`.

- **As built (2026-12-17 06:06–06:29 CT).** Commits `60007d00e` and `bad2f62d0` (fix round: the header names the indexes from production EXPLAINs; volumes must be integers). The websocket read is byte-identical to Phase 0's statement and runs as an Index Only Scan on `ws_net_flow_per_ticker_cov_uq` (~10,700 rows for SPY 12-16); the stored-label read is an Index Scan Backward on `idx_flow_data_date_source_ts_desc` (~62 rows). 32 pglite tests.

**Review tier:** Full. **Ships with:** Tasks 3 and 5.

### Task 5: Run the repair report-only from the cron (Phase 2)

**Files:**

- Modify: `api/cron/fetch-net-flow-history.ts`
- Test: `api/__tests__/fetch-net-flow-history.test.ts`

**Interfaces:**

- Consumes: Tasks 1, 3 and 4; `priorTradingDay` (`src/data/marketHours.ts`); `TransientDbError` from `api/_lib/transient-db-error.ts` (not `db.js`: the cron test's `db.js` factory does not export it); `deriveCronStatus`, `CronStatus` (`api/_lib/cron-instrumentation.ts`).
- Produces (metadata, read by Task 6's tests and by Phase 4): `netFlowRepair: Record<source, Record<RepairDay, RepairReport>>` with
  ```ts
  interface RepairReport {
    date: string;
    outcome:
      | 'before_close'
      | 'holiday'
      | 'fetch_failed'
      | 'no_rest_ticks'
      | 'other_day'
      | 'neon_unavailable'
      | 'failed'
      | 'evaluated';
    restTicks: number;
    restDuplicates: number;
    restMisaligned: number;
    restMalformed: number;
    restFirst: string | null;
    restLast: string | null;
    restOtherDay: string | null; // the first tick `date` that is not the requested day
    shortMinutes?: number;
    shortMinutesWithoutRest?: number; // short minutes REST has no row for
    preOpenShortMinutes?: number;
    closeMinuteShort?: boolean;
    tripped?: boolean;
    wouldInsert?: number;
    wouldUpdate?: number;
    largestNcp?: { label: string; cents: number } | null;
    largestNpp?: { label: string; cents: number } | null;
    changedWithoutShort?: boolean;
    error?: string;
  }
  ```

**What changes in the cron:**

1. **History part.** `fetchAndStore` keeps its fetch handling and now also returns `raw: NetPremTick[] | null` (null when the fetch failed) and `storeError: unknown` (null when the insert worked). `storeRows` moves inside a `try`; a rejection is recorded, not captured per ticker. **After the first store rejection that is a `TransientDbError`, later tickers skip `storeRows`** (a flag that is a local inside the handler, created per run and passed to `fetchAndStore`; never module state, which would outlive the request under Fluid Compute and stop every later run's stores, R1) and are recorded as transient store failures. Why: `storeRows` retries for about 33 s (`withDbRetry(…, 2, 10_000)`), so a hung Neon across the 86 tickers (`TICKERS` on 2026-12-17) at concurrency 3, which is 29 rounds, would take about 950 s and the function would be killed at its 300 s limit before the repair or the rethrow; with the flag, at most the 3 in-flight stores wait out their retries. `failedTickers` counts fetch and store failures together, so the message stays `` `${n} of ${TICKERS.length} tickers failed` `` and `deriveCronStatus(n, TICKERS.length)` gives `partial` or `error`.
2. **Previous-day fetch.** After the history `mapWithConcurrency`, `previous = priorTradingDay(today)` and a second `mapWithConcurrency(Object.keys(NET_FLOW_SOURCES), 3, …)` calls `withRetry(() => uwFetch(apiKey, `/stock/${t}/net-prem-ticks?date=${previous}`))`, catching to `null` with a `logger.warn` (no capture: check 2's alert is the capture). Nothing is stored for that day.
3. **Repair, per source in `NET_FLOW_SOURCES`, previous day first, then today (SPY previous, QQQ previous, SPY today, QQQ today; owner, 2026-12-17 12:06 CT),** each in its own `try`; `nowMs = Date.now()`. Yesterday goes first because its check is that day's last look (tomorrow's run moves on a day), while tomorrow's run checks today again:
   - any history store failed with a `TransientDbError` → `neon_unavailable` for all four (Neon is down; its reads would only wait out their own retries). Today's two are silent, because the next run's re-check covers today; the previous day's two are lost re-checks, see the last bullet;
   - today, `netFlowLabelGrid(today)` empty → `holiday`, silent;
   - today, `nowMs < closeCutoffMs + REPAIR_START_DELAY_MS` → `before_close`, silent;
   - raw null → today: `fetch_failed`, silent (history already captured it); previous: `fetch_failed`, alert `net_flow_repair_failed`, partial;
   - `summarizeRest(raw, date)`; `minutes.size === 0` → `no_rest_ticks`, alert `net_flow_repair_skipped`, partial;
   - `otherDay !== null` → `other_day`, alert `net_flow_repair_skipped`, partial;
   - else `readWsNetFlow(ticker, startIso, endIso)`, `readStoredLabels(date, source)`, classify, R, plain, decide → `evaluated`; on trip alert `net_flow_repair_would_write` with `repairAlertText(...)`;
   - a read (`readWsNetFlow` or `readStoredLabels`) rejected with a `TransientDbError` → `neon_unavailable` (one `logger.warn` naming the source, date, day and error); for today's check it is silent, with no alert and not partial (the previous day's check lost this way is a problem and alerts once, see the lost re-check bullet below); and every later check in the run is `neon_unavailable` without a read (a per-run local in `runRepair`, R1; the owner's answers of 2026-12-17 08:46 and 12:06 CT, see "Open for the owner");
   - any other throw anywhere in the evaluation → `failed`, alert `net_flow_repair_failed` with the error message, partial; it does not stop the later checks.
     Every outcome records the REST counts (zeros and nulls when raw is null).
   - **A lost re-check.** After both passes, every source whose `previous` report is `neon_unavailable`, whatever caused it (its own blip, an earlier check's blip, or the history store's skip), is a problem (`<source> <previous date> previous: not re-checked (Neon unavailable)`, so the repair is `partial`) and the run sends ONE `net_flow_repair_unchecked` message for all of them (not one per source). A previous day that ended `failed` or `fetch_failed` already alerts through its own path and is not added. Today's `neon_unavailable` stays silent and is no problem. `runRepair` runs before `reportStoreFailures`, so the rethrow on the history-gate path cannot cost the message.
4. **Alerts.** `Sentry.captureMessage(text, { level: kind === 'net_flow_repair_failed' ? 'error' : 'warning', tags: { component: 'rollups', alert: kind, source, repair_day: day }, fingerprint: ['net-flow-repair', kind, source] })`. The lost re-check message is the one per-run alert: kind `net_flow_repair_unchecked` (added to `RepairAlertKind` in `api/_lib/net-flow-repair.ts`), level `warning`, tags `component: 'rollups'`, `alert: 'net_flow_repair_unchecked'`, `repair_day: 'previous'`, `source` the lost sources joined with `,`, fingerprint `['net-flow-repair', 'net_flow_repair_unchecked']`, text `net-flow repair: the next-day re-check of <date> did not run for <sources joined ", ">: Neon unavailable. <date> stays as its own run left it. To retry, run fetch-net-flow-history again in Vercel before 23:00 CT today.`
5. **Store failures, after the repair.** If any history insert failed: when every one is `instanceof TransientDbError`, rethrow the first (the wrapper's db-timeout path); otherwise one `Sentry.captureException(firstNonTransientError, { tags: { cron: 'fetch-net-flow-history' }, extra: { storeFailedTickers } })`, never a `TransientDbError` (the wrapper's rule in `reportThrownError`).
6. **Status and message.** `status = worse(history, repair)` with `error > partial > success` (a local `worseStatus`). Repair problems become `net-flow repair: <source> <date> <today|previous>: <repair failed|REST fetch failed|no REST ticks|REST tick dated <d>>`, joined with `, `; when the repair was skipped for a Neon outage the repair message is `net-flow repair skipped: Neon unavailable` (its status is now `partial`, from the lost previous-day re-checks); when a blip on a repair read stopped the later checks, `stopped early: Neon unavailable` is the last item, after the problems and the lost re-checks' `<source> <date> previous: not re-checked (Neon unavailable)` items (`net-flow repair: stopped early: Neon unavailable` on its own, `net-flow repair: <problems>, stopped early: Neon unavailable` after problems), and the status still comes from the problems alone, so a blip on a today check alone is `success`; the run message is the history message and the repair message joined with `; `, each only when present.
7. **Header comment.** Add a paragraph on the report-only repair (spec path); fix the schedule note: 21:25 UTC is 15:25 CT in winter and 16:25 CT under daylight time.

**Test harness changes (keep every existing test passing unchanged in its assertions):**

- `vi.mock('../_lib/net-flow-repair-store.js', () => ({ readWsNetFlow: mockReadWs, readStoredLabels: mockReadStored }))`, both from `vi.hoisted`.
- The `api-helpers.js` mock's `uwFetch` becomes a router: a path whose `date=` is the current guard's `today` goes to `mockUwFetch` (so existing `mockUwFetch.mockResolvedValue(…)` lines keep working and their call assertions see only today's calls); any other date goes to `mockUwPrevious`.
- `primeHealthyDay(date)`: `mockUwPrevious` (or today's route) answers `[restTick(date, 10:03 ET)]` with `makeTick`'s values and `date` set; `mockReadWs` answers, for that date's window, one bucket at 10:03 ET with the same sums and no gaps; `mockReadStored` answers, for each grid label whose cutoff is after 10:04 ET, the stored `{ ncp: 50000, npp: -20000, netVolume: 15 }`. Such a day is evaluated, does not trip and sends nothing. `beforeEach` primes the default previous day (`priorTradingDay('2026-05-02')` = `2026-05-01`; the default guard date is a Saturday, so today is a silent `holiday`).
- The four `formatToParts`-stub tests (`'drops a tick whose formatted CT time has %s'`) stub every `Intl.DateTimeFormat`, which breaks `etWallClockToUtcIso` in the grid. Narrow the stub: return the test's parts only when `this.resolvedOptions().timeZone === 'America/Chicago'`, `timeZoneName` is unset and `weekday` is unset (the formatter `isInSessionCT` builds; `weekday` keeps out `ctFormatter` in `src/utils/timezone.ts`, which `getCTTime` and so `repairAlertText` use), and call the original otherwise.
- New-test dates: `TODAY = '2026-12-15'`, `PREVIOUS = '2026-12-14'`, `AFTER_CLOSE = new Date('2026-12-15T22:00:00Z')` (16:00 CT), `BEFORE_CLOSE = new Date('2026-12-15T21:15:00Z')` (15:15 CT), set with `vi.setSystemTime` and `mockCronGuard.mockReturnValue({ apiKey: 'test-key', today: TODAY })`.

- [x] **Step 1: Write the failing tests** (spec Phase 2 list, plus Review Focus 1, 2 and 5):
  - `'evaluates both sources on both days and records it in the metadata'`: after close, both days primed → `netFlowRepair.spy_flow.today.outcome === 'evaluated'`, `…previous.outcome === 'evaluated'`, `tripped false`, `mockReadStored` called with `(TODAY,'spy_flow')`, `(TODAY,'qqq_flow')`, `(PREVIOUS,'spy_flow')`, `(PREVIOUS,'qqq_flow')`; no `captureMessage`; `status 'success'`.
  - `'a failed SPY fetch skips spy_flow today and still evaluates qqq_flow'`: today's SPY path rejects → `spy_flow.today.outcome 'fetch_failed'`, no repair alert, `qqq_flow.today.outcome 'evaluated'`, `status 'partial'`, `message` exactly `` `1 of ${tickers} tickers failed` ``.
  - `'a REST tick dated another day gives net_flow_repair_skipped'` and `'a trading day with no REST ticks gives net_flow_repair_skipped'`: tags `{ component: 'rollups', alert: 'net_flow_repair_skipped', source: 'qqq_flow', repair_day: 'today' }`, `status 'partial'`, message names `qqq_flow 2026-12-15 today`.
  - `'a holiday stays silent and still records the REST answer'`: guard today `2026-12-25`, time `2026-12-25T22:00:00Z`, today's answer two ticks dated `2026-12-24` → no `captureMessage`, `today.outcome 'holiday'`, `today.restTicks 2`, `restFirst`/`restLast` set; previous (`2026-12-24`) evaluated.
  - `'a rejected repair read gives partial with net_flow_repair_failed (R4)'`: `mockReadWs` rejects with a plain `Error` for QQQ today → tags with `alert: 'net_flow_repair_failed'`, `level: 'error'`, `qqq_flow.today.error` is the message, `status 'partial'`, spy_flow still evaluated.
  - `'one ticker's rejected history insert gives partial, the repair still runs, and the run captures once'`: `mockSql.mockRejectedValueOnce(new Error('insert rejected'))` → `status 'partial'`, `captureException` called once with `extra.storeFailedTickers` of length 1, `mockReadStored` called four times.
  - `'history inserts that fail with TransientDbError stop the later stores, skip the repair, alert once that yesterday was not re-checked and are rethrown'`: `mockSql.mockRejectedValue(new TransientDbError(new Error('fetch failed')))` → `res._status === 500`, the store mock called at most 3 times (the in-flight ones), `mockReadWs` and `mockReadStored` not called, `captureException` not called with a `TransientDbError`, and exactly one repair message, `net_flow_repair_unchecked` for `spy_flow, qqq_flow` and `PREVIOUS`, sent before the rethrow. The mixed-failure test and the unreadable-answer-plus-outage test assert the same one message (and no `net_flow_repair_failed`).
  - `'checks the previous day first: the reads go SPY previous, QQQ previous, SPY today, QQQ today'`: a healthy run → `mockReadWs` calls (ticker, window start) and `mockReadStored` calls (date, source) in exactly that order, the metadata keeps `{ today, previous }` per source, no alert, `status 'success'`.
  - `'a Neon blip on the first check (spy_flow previous) loses both re-checks, alerts once and stops the rest'`: `mockReadWs.mockRejectedValueOnce(new TransientDbError(new Error('fetch failed')))` → all four outcomes `neon_unavailable` (no `error` field, REST counts recorded), `mockReadWs` called once, `mockReadStored` never, exactly one `net_flow_repair_unchecked` message (text, `warning`, tags with `source: 'spy_flow,qqq_flow'`, the two-part fingerprint), no `captureException`, one `logger.warn` with `{ err, source: 'spy_flow', date: PREVIOUS, day: 'previous' }`, `status 'partial'`, message `net-flow repair: spy_flow <PREVIOUS> previous: not re-checked (Neon unavailable), qqq_flow <PREVIOUS> previous: not re-checked (Neon unavailable), stopped early: Neon unavailable`, `mockSql` called `tickers` times.
  - `'a Neon blip on the second check (qqq_flow previous) loses only that re-check'`: spy_flow previous `evaluated`, the other three `neon_unavailable`, two ws reads and one stored read, one unchecked message naming `qqq_flow` only, `status 'partial'`.
  - `'a Neon blip on the third check (spy_flow today) is silent: today's re-check comes tomorrow'`: both previous checks `evaluated`, both today checks `neon_unavailable`, reads in the order previous, previous, spy today, no alert, `status 'success'`, message `net-flow repair: stopped early: Neon unavailable`.
  - `'a Neon blip on the last check (qqq_flow today) is silent and still shows in the run message'`: the first three `evaluated`, the fourth `neon_unavailable`, `mockReadStored` called 4 times, no alert, one `logger.warn` naming `qqq_flow`, `TODAY`, `today`, `status 'success'`, the stop in the message.
  - `'a plain read failure on the first check is reported, then a Neon blip on the second loses that re-check and stops the rest'`: `mockReadWs` rejects first with a plain `Error('ws read rejected')`, then with a `TransientDbError` → spy_flow previous `failed`, the other three `neon_unavailable`, two ws reads and no stored read, two repair messages in order (the `net_flow_repair_failed` for spy_flow previous, then the unchecked one for `qqq_flow` only), `status 'partial'`, message `net-flow repair: spy_flow <PREVIOUS> previous: repair failed, qqq_flow <PREVIOUS> previous: not re-checked (Neon unavailable), stopped early: Neon unavailable`.
  - `'a non-transient store failure lets the other stores and the repair run'`: one ticker's store rejects with a plain `Error` → every other ticker's store called, the repair evaluated, `status 'partial'`, one `captureException`.
  - `'before the close cutoff plus 15 min, today is skipped, the previous day runs, and history is stored'`: `BEFORE_CLOSE` → `today.outcome 'before_close'`, no `mockReadStored` call with `TODAY`, previous evaluated, `mockSql` called `tickers` times.
  - `'an early close starts today's repair at 12:16:30 CT'`: guard today `2026-11-27`; at `2026-11-27T18:16:00Z` today is `before_close`; at `2026-11-27T18:17:00Z` `mockReadWs` is called with `('SPY', '2026-11-27T05:00:00.000Z', '2026-11-27T18:02:00.000Z')`.
  - `'a Monday run re-checks the Friday before'`: guard today `2026-12-14` at `2026-12-14T15:00:00Z` → `mockUwPrevious` called with `/stock/SPY/net-prem-ticks?date=2026-12-11` and the QQQ twin.
  - `'today's repair gets the raw REST answer, before the in-session filter'`: today's SPY answer holds ticks at 07:00 CT (13:00Z), 10:03 ET and 15:01 CT (21:01Z), and `mockReadWs` has no bucket in 15:01 CT and a gap over it → `spy_flow.today.restTicks === 3`, `restFirst` is the 07:00 CT tick, and `shortMinutes` counts the 15:01 CT minute. Passing the in-session `kept` rows instead (08:30–14:59 CT) fails it: the 07:00 and 15:01 CT minutes would read as zeros.
  - `'a holiday run re-checks the day before the holiday'`: guard today `2026-12-25` → `date=2026-12-24`.
  - `'a Saturday manual run is silent for today and re-checks Friday'`: guard today `2026-12-19` → `today.outcome 'holiday'`, `date=2026-12-18`.
  - `'a previous day across a DST change reads its own window'`: guard today `2026-11-02` at `2026-11-02T22:00:00Z` → `mockReadWs` called with `('SPY', '2026-10-30T04:00:00.000Z', '2026-10-30T20:02:00.000Z')` and `('SPY', '2026-11-02T05:00:00.000Z', '2026-11-02T21:02:00.000Z')`.
  - `'the previous day's fetches write no history rows'`: `mockSql` called exactly `tickers` times, every call's ts array from today.
  - `'a failed previous-day fetch gives partial with net_flow_repair_failed for that day only'`: `mockUwPrevious` rejects for SPY → `spy_flow.previous.outcome 'fetch_failed'`, alert tags `repair_day: 'previous'`, today still evaluated, `status 'partial'`.
  - `'a healthy previous day writes nothing and sends no alert'`.
  - `'a day that trips emails net_flow_repair_would_write naming the date and the re-check'`: previous day primed with one stored label 410,000.00 short on a day whose max ncp is 32,000,000.00 → one `captureMessage` with tags `{ component: 'rollups', alert: 'net_flow_repair_would_write', source: 'qqq_flow', repair_day: 'previous' }`, text containing `'2026-12-14'`, `'next-day re-check'` and `'report only; nothing written'`; metadata `tripped true`, `wouldUpdate 1`.
  - `'the run's status is the worse of the two parts'`: history success + repair partial → `'partial'`; every history fetch failing + repair partial → `'error'`.
- [x] **Step 2: Run** `npx vitest run api/__tests__/fetch-net-flow-history.test.ts`. Expected: the new tests FAIL; the existing ones still PASS on the old code once the harness changes are in.
- [x] **Step 3: Implement** the seven changes above.
- [x] **Step 4: Run** the file (PASS), then `npm run review` (PASS).
- [x] **Step 5: Commit.** `feat(net-flow): Evaluate the net-flow repair after the close, report only`.
- **As built (2026-12-17 06:30–07:09 CT).** Commits `9133b4565` and `deac23b20`. The fix round pins a REST answer that `summarizeRest` cannot read to `failed` for that source, not a failed run; it also adds the exact cutoff-plus-15-minute early-close case and makes the first test loop over `NET_FLOW_SOURCES`. 45 tests at that build (15 existing, unchanged); the file has 55 after the later rounds (the ship-review wave and the two owner decisions). The four evaluations run one after another, the previous day's first (SPY previous, QQQ previous, SPY today, QQQ today). The run message carries one `net-flow repair:` prefix. While Neon is down, the previous day's two REST fetches still run, and a ticker with no rows is not counted as a store failure. A Neon blip on the repair's own reads (plan review 1, finding 6, below) was built as written (`failed`, with an error email) until the owner answered on 2026-12-17 at 08:46 CT (silent, and stop after the first failure), then amended at 12:06 CT ("yes, build it with yesterday's checks first"). It is built so: a `TransientDbError` from a repair read is `neon_unavailable` and stops the run's later checks, with `stopped early: Neon unavailable` closing the run message. Today's is silent and no problem. A previous-day check lost to Neon (its own blip, an earlier blip, or the history store's skip) is a problem, so the run is `partial`, and one `net_flow_repair_unchecked` message names every lost source. A plain read failure is unchanged: `failed`, with its own alert, and the later checks still run.

**Review tier:** Full. **Ships with:** Tasks 3 and 4, one push after 15:00 CT. **After the push (main session):** watch the next scheduled run's response metadata (Vercel log or Axiom `parse_json(meta)`) for all four `netFlowRepair` entries.

**Phase 3 gate:** at least 5 sessions of Phase 2 reports with no trip on a healthy day, then the owner's yes on Tasks 6 to 8.

- **`spx_flow` (added 2026-12-21; owner: "SPX joins the repair").** The parent plan's Task 11 commit B1 enrolls `spx_flow` in the report-only run, with the websocket read on `SPX` and `SPXW`. Until its rollup cutover day the check runs in shadow (owner, 2026-12-22: live SPX checks first): its stored side is the websocket-only rebuild, not `flow_data`, and it writes nothing. Its reports sit beside SPY's and QQQ's, and don't count toward the 5 sessions above. Phase 3 writes `spx_flow` only after 5 clean shadow sessions, Task 0's replay run on SPX's sessions, and the owner's yes to that source on its own (owner, 2026-12-22: "5 sessions"): the rule was measured on SPY and QQQ, and SPX ticks are 3–4 times larger. The replay must include a stall on `SPX` alone, which the summed websocket read can't see while `SPXW` still ticks. The rollup's stale alarm needs 120 s of silence, so a 10–120 s `SPX`-only stall is neither repaired nor alarmed: each shadow session's check also counts its in-session `SPX`-only quiet stretches (10 s or more) and compares REST with the websocket in the minutes they overlap. A session is clean only if the websocket is never below REST there (owner, 2026-12-22). _Superseded 2026-12-29 (owner: "Show all mismatches"):_ the quiet-stretch test is dropped, because websocket-vs-REST mismatches land in quiet and ordinary minutes at the same rate (11 of 49 differing minutes on the replay days vs 31% by chance), so it measured coincidence. A shadow session counts as clean when its repair check is clean (12-23, 12-24, 12-28 and 12-29: 4 of 5). The write question at 5 carries every `SPX` minute where the summed websocket differs from REST on any of the four sums, in either direction, since the repair never changes such a minute and they would stay in `spx_flow` after the switch (example: 12-29 14:26 CT, websocket ncp $2,832,082 above REST, i.e. a missed call sale). The `fetch-net-flow` cron stays until then (owner, 2026-12-21 17:40 CT): the parent plan's commit B2 waits on that yes.

### Task 6: Write the repair (Phase 3, owner read)

**Files:**

- Modify: `api/_lib/net-flow-repair-store.ts`
- Test: `api/__tests__/net-flow-repair-store-pglite.test.ts`
- Modify: `api/cron/fetch-net-flow-history.ts`
- Test: `api/__tests__/fetch-net-flow-history.test.ts`
- ~~Modify: `api/_lib/net-flow-repair.ts` and `api/__tests__/net-flow-repair.test.ts`, only to remove the report-only variant: `'net_flow_repair_would_write'` leaves `RepairAlertKind` and `repairAlertText`'s `kind`, with the `'report only; nothing written'` suffix and its assertion.~~ Not done: rulings P3-1/P3-2 (see "As built" below) keep the kind for shadow checks, so neither file changes.

**Interfaces:**

- Consumes: `RepairRow`, `centsToText` (Task 3).
- Produces:

  ```ts
  export const REPAIR_WRITER = 'fetch-net-flow-history';
  export const SEED_WRITER = 'uw-stream-rollup';
  export interface WriteOutcome {
    inserted: string[];
    updated: string[];
  } // label ISOs from RETURNING
  export async function writeNetFlowRepair(
    date: string,
    source: string,
    rows: readonly RepairRow[],
  ): Promise<WriteOutcome>; // [] → no query
  ```

  `RepairReport` gains `inserted`/`updated` (counts from `WriteOutcome`, on an evaluated real check only). ~~It loses `wouldInsert`/`wouldUpdate`.~~ It keeps both on every evaluated report (what the decision calls for; on a shadow check, all that is reported), so the Axiom reads of them keep working (rulings P3-1/P3-2).

  **No `withDbRetry` on the write**, unlike the reads. `withDbRetry` abandons an attempt at its timeout without cancelling it, so a first attempt that commits after 10 s would leave the retry to find every value equal and return no rows: the rows and revisions would be written but no `net_flow_repaired` email sent. `upsertClosedBuckets`, the pattern this follows, doesn't retry either. A rejected write is `failed` and alerts `net_flow_repair_failed`; the next run's re-check retries it.

The statement (one per source and day, batched arrays: R5; data-modifying CTEs share one snapshot, so `before` holds the values as they were and the seed's `NOT EXISTS` does not see `logged`'s rows). Arrays: labels `::timestamptz[]`, `ncp`/`npp` as `centsToText` strings `::numeric[]`, volumes `::int[]`, `created_at` (= label + cutoffS, ISO) `::timestamptz[]`:

```sql
WITH input AS (
  SELECT * FROM unnest($labels::timestamptz[], $ncp::numeric[], $npp::numeric[], $vol::int[], $created::timestamptz[])
    AS t(label, ncp, npp, net_volume, created_at)
), before AS (
  SELECT f.timestamp, f.ncp, f.npp, f.net_volume, f.otm_ncp, f.otm_npp, f.created_at
  FROM flow_data f
  WHERE f.date = $date::date AND f.source = $source::text AND f.timestamp IN (SELECT label FROM input)
), up AS (
  INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume, created_at)
  SELECT $date::date, label, $source::text, ncp, npp, net_volume, created_at FROM input
  ON CONFLICT (date, timestamp, source) DO UPDATE
    SET ncp = EXCLUDED.ncp, npp = EXCLUDED.npp, net_volume = EXCLUDED.net_volume
    WHERE (flow_data.ncp, flow_data.npp, flow_data.net_volume)
      IS DISTINCT FROM (EXCLUDED.ncp, EXCLUDED.npp, EXCLUDED.net_volume)
  RETURNING timestamp, ncp, npp, net_volume, otm_ncp, otm_npp, (xmax = 0) AS is_first
), seed AS (
  INSERT INTO flow_data_revisions (date, timestamp, source, ncp, npp, net_volume, otm_ncp, otm_npp, seen_at, writer, is_first)
  SELECT $date::date, b.timestamp, $source::text, b.ncp, b.npp, b.net_volume, b.otm_ncp, b.otm_npp,
         b.created_at, $seedWriter::text, true
  FROM up JOIN before b ON b.timestamp = up.timestamp
  WHERE NOT up.is_first
    AND NOT EXISTS (SELECT 1 FROM flow_data_revisions r
                    WHERE r.date = $date::date AND r.timestamp = up.timestamp AND r.source = $source::text)
), logged AS (
  INSERT INTO flow_data_revisions (date, timestamp, source, ncp, npp, net_volume, otm_ncp, otm_npp, writer, is_first)
  SELECT $date::date, timestamp, $source::text, ncp, npp, net_volume, otm_ncp, otm_npp, $writer::text, is_first FROM up
)
SELECT (extract(epoch FROM timestamp) * 1000)::float8 AS label_ms, is_first FROM up
```

Insert sets `created_at = label + cutoff`, as `NET_FLOW_INSERT_SQL` stamps it, because `formatPriorDayFlowForClaude`'s reader (`DISTINCT ON (source) … ORDER BY created_at DESC` in `api/_lib/analyze-context-formatters.ts`) takes the newest `created_at` as the terminal value. The update never sets `created_at`. Pattern: `upsertClosedBuckets` in `api/_lib/flow-bucket-store.ts` (there one statement per bucket inside `sql.transaction`; here one batched statement).

- [x] **Step 1: Write the failing pglite tests** (add `applyMigration(pg, 206)`):
  - `'an insert stamps created_at = label + cutoff'` (a 90-s and a 300-s row).
  - `'an update changes ncp, npp and net_volume and leaves created_at and id alone'`.
  - `'an update seeds the original once, as uw-stream-rollup at its old created_at, then logs the new row'`: the log for that label, ordered by `(seen_at, id)`, is `[{ writer: 'uw-stream-rollup', is_first: true, seen_at: <old created_at>, ncp: <old> }, { writer: 'fetch-net-flow-history', is_first: false, ncp: <new> }]`. Do not assert id order: Postgres runs data-modifying CTEs the final SELECT doesn't read in an unspecified order, and a pglite probe showed the logged row taking a lower id than the seed. The as-of index is `(source, timestamp, seen_at)`, so `seen_at` is the order readers use.
  - `'an insert is logged with is_first true and seeds nothing'`.
  - `'a row that already has a revision is not seeded again'`.
  - `'a second run with the same rows writes and logs nothing'` (`WriteOutcome` `{ inserted: [], updated: [] }`, log length unchanged).
  - `'an unchanged row in the batch writes no revision'`.
  - `'a rejected log insert rejects the write and flow_data does not change (R4)'`: `DROP TABLE flow_data_revisions` → rejects `/flow_data_revisions/`; re-apply #206 in `finally`.
  - `'returns the labels the statement inserted and updated'` (ISO strings).
  - `'an empty batch runs no query'`.
- [x] **Step 2: Write the failing cron tests**, and convert Task 5's would-write test to the written path (as built: the SPY/QQQ test is converted; `net_flow_repair_would_write` stays in the cron and its tests for SHADOW checks, which never write, rulings P3-1/P3-2):
  - `'a tripped day writes the inserts and updates and emails net_flow_repaired from the returned rows'`: `mockWrite` resolves `{ inserted: [a], updated: [b, c] }` → called with `(PREVIOUS, 'qqq_flow', rows)`, tag `alert: 'net_flow_repaired'`, text contains `'1 inserted, 2 updated'` and no `'report only'`; metadata `inserted 1`, `updated 2`.
  - `'a tripped day whose statement writes nothing sends no alert'`: `mockWrite` resolves `{ inserted: [], updated: [] }` → no `captureMessage`.
  - `'a rejected write gives partial with net_flow_repair_failed'`.
  - `'a day that does not trip never calls the write'`.
- [x] **Step 3: Run both files.** Expected: FAIL.
- [x] **Step 4: Implement** `writeNetFlowRepair`, and in the cron replace the would-write alert (a real check's; a shadow check keeps it) with: on trip, `writeNetFlowRepair(date, source, [...inserts, ...updates])`; alert `net_flow_repaired` only when the outcome holds a row. Rewrite the cron's header paragraph: the repair now writes, how (one upsert per source and day, revisions with the seeded original), and the two days per run.
- [x] **Step 5: Run both files** (PASS), then `npm run review` (PASS).
- [x] **Step 6: Commit** on the branch: `feat(net-flow): Write the net-flow repair with its revision log`. **Do not push.**

**Review tier:** Strict (re-review until `pass`). **Owner read: HOLD on `net-flow-repair` until the owner says yes** (with Tasks 7 and 8, below).

- **As built (Task 6, 2026-12-23).** Commits `625e26fbb` (the write, its cron wiring and tests), `8a06ccab6` (fix round 1: the "next run retries" comments hold only for a failed TODAY write; the `docs/ARCHITECTURE.md` row) and `8ba30a378` (fix round 2: the rerun sentence on a real previous-day failed alert). Strict review `pass`. Rulings P3-1/P3-2 (progress ledger, 2026-12-23): `net_flow_repair_would_write` stays for SHADOW checks (`spx_flow` before its start date), which never call the write; a real check that trips writes and sends `net_flow_repaired`. So `net-flow-repair.ts` and its test did not change, and `RepairReport` keeps `wouldInsert` and `wouldUpdate` on every evaluated report (on a shadow check they are all that is reported) and adds `inserted` and `updated` on an evaluated real check. Fix wave after the whole-branch review (this fix wave, commits after `80b3a9b59`): the rerun sentence became `rerunNote(date)` and names the build-features `?date=` run (the alert's rerun leaves the day's features built from the short labels otherwise); an empty error message reads "unknown error"; the write has a 60 s request abort (`fetchOptions.signal`, checked against @neondatabase/serverless 1.2.2).

### Task 7: Rebuild the previous day's features after a next-day repair (Phase 3, owner read)

**Files:**

- Modify: `api/_lib/net-flow-repair-store.ts`
- Test: `api/__tests__/net-flow-repair-store-pglite.test.ts`
- Modify: `api/cron/build-features.ts`
- Test: `api/__tests__/build-features.test.ts`

**Interfaces:**

- Consumes: `REPAIR_WRITER` (Task 6); `NET_FLOW_SOURCES` (Task 1); `priorTradingDay` (`src/data/marketHours.ts`).
- Produces: `export async function previousDayRepairedAfterIt(previousDay: string): Promise<boolean>;` in the store:
  ```sql
  SELECT EXISTS (
    SELECT 1 FROM flow_data_revisions
    WHERE date = $previous::date AND source = ANY($sources::text[]) AND writer = $writer::text
      AND seen_at >= (($previous::date + 1)::timestamp AT TIME ZONE 'America/New_York')
  ) AS repaired
  ```
  (the ET-midnight cast through `::timestamp`, postgres-pro section 3), wrapped in `withDbRetry`. The bound is the ET midnight that ends the previous day, not today's ET midnight. Ruling (main session, 2026-12-17): a repair made on a holiday's run lands a day before the next build-features run, and today's midnight would miss it. The previous day's own same-day repair (`seen_at` before that midnight) is excluded, because build-features already ran after it that day.

**What changes in `build-features.ts`:** only the `mode = 'daily'` branch. After `dates = [getETDateStr(new Date())]`, compute `previous = priorTradingDay(dates[0])` and `await previousDayRepairedAfterIt(previous)`; `true` → `dates = [previous, dates[0]]` (previous first, so `completeness` is today's), metadata `previousDayRebuilt: previous`. Under daylight time both daily runs (20:45 and 21:45 UTC) can rebuild it; the upserts are idempotent. A rejection: a `log.warn`, metadata `previousDayCheck: 'failed'`, and the status is lowered from `success` to `partial` the way `readFailed` lowers it; today still builds. `Sentry.captureException(err)` only when it is not a `TransientDbError`, matching the wrapper's own rule for those (`reportThrownError` in `cron-instrumentation.ts`). Known limit, accepted: a repair made by a manual run after build-features' last daily run of the same day (21:45 UTC) is seen before the midnight that ends that day, so it is not rebuilt; rerun build-features with `?date=` for that day. The date runs through the existing loop (`buildFeaturesForDate`, `upsertFeatures`, `extractLabelsForDate`), the path a `?date=` run takes.

- [x] **Step 1: Write the failing pglite tests** for `previousDayRepairedAfterIt`, in the same file and under its existing `SET TimeZone = 'America/Chicago'` (the SQL names its zone, so the session zone must not matter):
  - `'true for a repair revision of the previous day seen at the ET midnight that ends it'` (previous `2026-11-02`, `seen_at '2026-11-03T05:00:00Z'`, EST).
  - `'false for its own same-day repair, seen a second before that midnight'` (`seen_at '2026-11-03T04:59:59Z'`).
  - `'true for a repair made on a holiday's run'` (previous `2026-11-25`, `seen_at '2026-11-26T21:30:00Z'`, Thanksgiving).
  - `'false for another writer (the seed) or another date'`.
  - `'uses the EDT midnight in summer'` (previous `2026-10-29`, `seen_at '2026-10-30T04:00:00Z'` true, `'2026-10-30T03:59:59Z'` false).
- [x] **Step 2: Write the failing build-features tests.** Mock the store at its module (`vi.mock('../_lib/net-flow-repair-store.js', () => ({ previousDayRepairedAfterIt: mockPrevRepaired }))`, default `mockResolvedValue(false)`), so no existing `mockSql` queue shifts.
  - `'a daily run adds the previous trading day when a net-flow repair of it landed after it'`: `POST_CLOSE_TIME`, `mockPrevRepaired` true → called with `('2026-03-23')`, the two dates built in order `2026-03-23` then `2026-03-24` (feature upserts' `date` values), metadata `dates: 2`, `previousDayRebuilt: '2026-03-23'`.
  - `'a daily run with no repair of the previous day builds today only'`: false → `dates: 1`, no `previousDayRebuilt`.
  - `'a rejected repair check still builds today and reports it by name (R4)'`: rejects with a plain `Error` → today built, `status 'partial'`, `previousDayCheck: 'failed'`, `captureException` called with the error.
  - `'a transient rejection of the repair check is reported but not captured'`: rejects with a `TransientDbError` → today built, `status 'partial'`, `previousDayCheck: 'failed'`, `captureException` not called.
  - `'a ?date= or backfill run never asks'`: `mockPrevRepaired` not called.
- [x] **Step 3: Run** `npx vitest run api/__tests__/net-flow-repair-store-pglite.test.ts api/__tests__/build-features.test.ts`. Expected: FAIL.
- [x] **Step 4: Implement** the read and the daily-branch change.
- [x] **Step 5: Run** both (PASS), then `npm run review` (PASS).
- [x] **Step 6: Commit** on the branch: `feat(build-features): Rebuild the previous day after a next-day net-flow repair`. **Do not push.**

**Review tier:** Strict. **Owner read: HOLD** with Task 6.

- **As built (Task 7, 2026-12-23).** Commits `246b80336` (the read and the daily-branch change) and `cf206d639` (fix round 1: a rebuilt previous day reports apart, as a `?date=` rebuild does, so its no-pick warning has its own fingerprint and the daily error-level event stays for a new day; the lookup of the previous day sits inside the `try`; the failed-check warning names the `?date=<previous day>` recovery). Strict review `pass`. Fix wave after the whole-branch review (this fix wave): a `TransientDbError` on the check sends one Sentry warning (fingerprint `['build-features', 'previous-day-check']`) naming the day and the `?date=` rerun, since the run's `partial` files nothing; a failed build of today is `error` even when the rebuilt previous day succeeded (`deriveCronStatus(1, 2)` alone said `partial`), while a failed previous-day rebuild alone stays `partial`. The known limit (a repair after build-features' last daily run is not seen) is now what the rerun a failed or unchecked alert asks for: those alerts end by naming the `?date=` run, and build-features' lookback is not widened.

### Task 8: Phase 3 docs (owner read group)

**Files:**

- Modify: `uw-stream/README.md` (section "Rollups", the "Net flow into `flow_data`" bullets)
- Modify: `docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md` (open question 2, "Gap repair")

- [x] **Step 1: README.** Add a bullet "**After an outage.**": the pass never rewrites a label (`DO NOTHING`); `fetch-net-flow-history` re-derives today's and the previous trading day's labels after the close from these ticks plus UW REST minutes, corrects a day that trips the per-column floor, logs the original to `flow_data_revisions`, and emails; spec path.
- [x] **Step 2: Parent spec.** Mark open question 2 answered by `docs/superpowers/specs/2026-12-16-net-flow-repair-design.md` (owner reversed the default on 2026-12-16). Use Edit (a status edit, no re-review).
- [x] **Step 3: Verify** `npm run review`, then **commit**: `docs(net-flow): Describe the after-close net-flow repair`.
- [ ] **Step 4 (main session): Memory.** Update `project_cron_ws_audit_2026_12_13`, section "If uw-stream loses part of a session".

**Review tier:** None (`.md` only). **Ships with:** Tasks 6 and 7.

- **As built (Task 8, 2026-12-23).** Commit `80b3a9b59`: the README "After an outage." bullet, the README "Deploy handoff" bullet (it no longer says nothing repairs a short label), the retire spec's open question 2 marked answered, the repair spec's "Alerting" as-built line on the rerun sentence, and the `docs/ARCHITECTURE.md` rows for `fetch-net-flow-history` and `build-features`. Step 4 (memory) is the main session's. Fix wave after the whole-branch review (this fix wave): the README bullet and the cron header say a day also trips when a label is missing, and the rerun note now ends with the build-features `?date=` run; the repair spec's known-limit bullet, its `would_write` bullet ("Phase 2 only" no longer true: rulings P3-1/P3-2) and the alert texts were updated to match.

**Owner read (main session), after Tasks 6 to 8 pass review:** one message: what changes (on an outage day, `spy_flow` and `qqq_flow` labels from the gap on are corrected at 15:25 CT, 16:25 CT under daylight time, or the next afternoon if that run could not; the first live run also corrects the three sessions before it if they trip (Task 10); originals stay in `flow_data_revisions`; every correction emails; build-features rebuilds a day repaired the next afternoon), one example (QQQ 2026-12-07's 33 s gap: 410k of `ncp` restored from that minute on), what goes wrong if mistaken (a wrong R rewrites the analyze prompt's and the charts' net flow for a whole session, and build-features retrains on it), the rule that decides the written values in plain words (short minutes, the neighbors rule, R, the per-column floor) walked through on that example, the whole text of `api/_lib/net-flow-repair.ts`, and the diff of Tasks 6 and 7. **Push after the yes, in the uw-stream window** (16:00–16:45 CT on a weekday, or Friday 16:00 to Sunday 16:45 CT; the README redeploys uw-stream). Task 10 changed these files after the owner's 2026-12-24 yes, so its diff goes to the owner again before the push.

### Task 10: Look back three days (Phase 3b, owner read)

Owner, 2026-12-24 ~13:55 CT: "make sure this is automated and not manual", then "A: look back 3 days". Spec sections marked 2026-12-24: "Four days per run", "Build-features after a later repair", "Order of the checks" (the order, the metadata, "A failed write stops the run's checks", "A lost last look emails once"), check 2, "Alerting", "Status", Constants, Phase 3b. It replaces the manual rerun of Tasks 6-7 and the fix wave (`rerunNote`); the push waits for the owner's yes to this diff and Phase 3 ships with it.

**Files:**
- Modify: `src/data/marketHours.ts` (add `tradingDaysBefore`), `src/__tests__/data/marketHours.test.ts`
- Modify: `api/_lib/net-flow-labels.ts` (add `REPAIR_LOOKBACK_DAYS`)
- Modify: `api/_lib/net-flow-repair-store.ts` (replace `previousDayRepairedAfterIt` and `PREVIOUS_DAY_REPAIRED_SQL`; header), `api/__tests__/net-flow-repair-store-pglite.test.ts`
- Modify: `api/cron/fetch-net-flow-history.ts` (`runRepair`, `fetchPreviousDay`, `sendUncheckedAlert`, `problemAlert`/`repairAlertText` endings, `RepairOutcome`, `RepairReport`, header), its tests
- Modify: `api/cron/build-features.ts` (daily branch), `api/__tests__/build-features.test.ts`
- Docs (same task, separate commit): `uw-stream/README.md` "After an outage." bullet, `docs/ARCHITECTURE.md` rows for fetch-net-flow-history and build-features

**Review tier:** Strict (owner read), Sonnet, re-reviewed until `pass`. **Owner read: HOLD on `net-flow-repair`** until the owner says yes to Tasks 6, 7 and 10 together. **Commits (5-file rule):** 10a `src/data/marketHours.ts`, its test, `api/_lib/net-flow-labels.ts`, the store and its pglite test, ADDING `repairedDaysToRebuild` and KEEPING `previousDayRepairedAfterIt` (build-features still imports it, so 10a type-checks; spec review 2, finding 1); 10b `api/cron/build-features.ts`, its test, the store and its pglite test: switch build-features to `repairedDaysToRebuild`, then delete `previousDayRepairedAfterIt`, `PREVIOUS_DAY_REPAIRED_SQL` and their pglite `describe`; 10c the cron and its test; 10d the docs.

**Interfaces:**
- Produces `tradingDaysBefore(day: string, n: number): string[]` in `src/data/marketHours.ts`: the n trading days before `day`, nearest first, by repeated `priorTradingDay`. Throws on a malformed `day` as `priorTradingDay` does; `n <= 0` gives `[]`.
- Produces `REPAIR_LOOKBACK_DAYS = 3` (exported const) in `api/_lib/net-flow-labels.ts`.
- Produces `repairedDaysToRebuild(sinceDay: string, today: string): Promise<string[]>` in `api/_lib/net-flow-repair-store.ts`, replacing `previousDayRepairedAfterIt`. SQL (positional, every parameter cast): `SELECT DISTINCT to_char(date, 'YYYY-MM-DD') AS day FROM flow_data_revisions WHERE source = ANY($3::text[]) AND writer = $4::text AND date < $2::date AND seen_at >= (($1::date + 1)::timestamp AT TIME ZONE 'America/New_York') ORDER BY day`, with $3 `Object.keys(NET_FLOW_SOURCES)` and $4 `REPAIR_WRITER`; no lower bound on `date` (spec review 2026-12-24, finding 1); `withDbRetry(…, 2, 10_000)`; a row whose `day` is not a `YYYY-MM-DD` string throws an Error naming the column. `sinceDay` is look 3 (`tradingDaysBefore(today, REPAIR_LOOKBACK_DAYS).at(-1)`).
- `RepairOutcome` gains `'write_uncertain'` and `'out_of_time'`. `RepairAlertKind` gains `'net_flow_repair_write_uncertain'`. `RepairReport` gains `look?: 1 | 2 | 3` (set on earlier days only) and `lastLook?: true` (set only on a last look: today is a trading day, the run is at or after today's close cutoff plus `REPAIR_START_DELAY`, and the check is real on look 3 or shadow on look 1). `REPAIR_TIME_BUDGET_MS = 150_000` (module const in the cron, with its reason in a comment; spec Constants); `runRepair` takes the handler's start time `startedMs`, and the run metadata gains `repairStartMs` (ms after `startedMs` when the repair began). A rejected write is classified with `isRetryableDbError` (`api/_lib/db.ts`): retryable → `write_uncertain`, one `net_flow_repair_write_uncertain` warning, and every later check `neon_unavailable` (the read blip's stop); otherwise `failed` with `net_flow_repair_failed`, and the later checks still run. `runRepair`'s `reports` becomes `Record<string, { today: RepairReport; previous: RepairReport[] }>`, `previous` look 1 first. `RepairDay` stays `'today' | 'previous'`.
- build-features metadata: `previousDayRebuilt` becomes `repairedDaysRebuilt: string[]` (omitted when empty) and `previousDayCheck: 'failed'` becomes `repairedDaysCheck: 'failed'`. The no-pick split keys on that list: a rebuilt earlier day goes to `reportNoPickDates(…, 'date')`, today stays under daily.

- [ ] **Step 1: Write the failing tests.**
  - `marketHours.test.ts`: `tradingDaysBefore('2026-12-28', 3)` = `['2026-12-24', '2026-12-23', '2026-12-22']` (skips the weekend and the Friday 12-25 holiday); `tradingDaysBefore('2026-11-27', 2)` = `['2026-11-25', '2026-11-24']`; `n = 0` gives `[]`; a malformed day throws.
  - pglite (`SET TimeZone = 'America/Chicago'`, `applyMigration(pg, 206)`), `repairedDaysToRebuild('2026-12-17', '2026-12-22')`: a repair revision of 12-18 seen 2026-12-22 21:30 UTC is returned; one of 12-17 seen 12-18 05:00 UTC (the ET midnight ending 12-17, the bound) is returned and one seen 12-18 04:59 UTC is not; one of 12-15 seen 2026-12-18 21:30 UTC (a look-3 repair by 12-18's run) IS returned (finding 1); one of 12-22 (today) is not; a revision by `uw-stream-rollup` is not; days come back oldest first; a row whose `day` is not a `YYYY-MM-DD` string (mocked at the `getDb` boundary in the store's unit test) throws an Error naming the column (R4); a holiday-run case (today Friday 2026-11-27, look 3 = 11-23): `repairedDaysToRebuild('2026-11-23', '2026-11-27')` returns 11-25 for a revision seen 2026-11-26 21:30 UTC (Thanksgiving's run).
  - Cron (`fetch-net-flow-history` tests): (a) a run on 2026-12-28 fetches `?date=` 12-24, 12-23 and 12-22 for SPY and QQQ and 12-24 only for SPX, and checks in the order SPY look 3, QQQ look 3, SPX look 1, SPY look 2, QQQ look 2, SPY look 1, QQQ look 1, SPY today, QQQ today, SPX today; (b) with no write: a look-2 `fetch_failed` and a Neon blip on SPY look 1 (which makes the later non-last checks `neon_unavailable`) send no alert, the status is `success`, and the run message ends `stopped early: Neon unavailable`; (c) two separate runs, each losing a last look one way, each send ONE `net_flow_repair_unchecked` naming the source, date and reason, with neither "23:00" nor "?date=" in its text: SPY look 3's read blips (QQQ look 3 and SPX look 1 join it as `Neon unavailable`); SPY look 3's REST fetch fails (only it); (d) a write on SPY look 2 rejected outright is `failed` with `net_flow_repair_failed` ending "The next run re-checks <date>.", the later checks still run (QQQ look 2 is evaluated), the status is `partial`; (e) a write on SPY look 2 aborted at 60 s (an error `isRetryableDbError` accepts) is `write_uncertain` with ONE `net_flow_repair_write_uncertain` warning ("…it may have landed. The next run re-checks <date>."), later checks are `neon_unavailable` without a read, the status is `success`, and the run message ends `stopped early: Neon unavailable`; (e2) the same abort on SPY look 3 sends the warning ending "This was the last re-check of <date>; no later run looks at it.", counts `partial`, and QQQ look 3 and SPX look 1 join one `net_flow_repair_unchecked` (`Neon unavailable`), which does not list SPY; (e3) `net_flow_repair_failed` endings on today ("The next run re-checks <today>.") and on look 1, and a `net_flow_repair_skipped` (no REST ticks) on look 3 ending "This was the last re-check of <date>; no later run looks at it."; (f) a holiday's run (2026-12-25) and a manual run on 2026-12-28 before 15:16:30 CT have no last look: a look-3 `fetch_failed` is silent in both; (g) the time budget: with the clock past 150 s before SPY look 2, every later check is `out_of_time` (a look-1 `fetch_failed` included), silent, message ends `stopped early: out of time`; with it past before the first check, the three last looks are one `net_flow_repair_unchecked` (`out of time`); the metadata carries `repairStartMs`; (h) `repair_look` is tagged on earlier-day alerts. Rewrite the existing tests that pin the two-day rules (spec Phase 3b, "Tests that change").
  - build-features (store mocked at its module, `repairedDaysToRebuild` default `mockResolvedValue([])`): two returned days are built oldest first, then today, and `repairedDaysRebuilt` lists them; it is called with look 3 and today; a rebuilt earlier day with no pick is reported under `reportNoPickDates(…, 'date')`, not under daily; a rejected call still builds today, the run is `partial`, `repairedDaysCheck: 'failed'`, and the warning text (a `TransientDbError`) says the next daily run checks again and contains no "?date=".
- [ ] **Step 2: Run** the four test files. Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces above and the spec's 2026-12-24 rules; delete `rerunNote`, and (in 10b) `previousDayRepairedAfterIt` and `PREVIOUS_DAY_REPAIRED_SQL` (no other caller: search `api/`, `src/`, `scripts/`). Rename `fetchPreviousDay` to `fetchEarlierDay`. Rewrite the cron's, the store's (including `writeNetFlowRepair`'s doc comment: a timeout is now `write_uncertain`, not `failed`) and build-features' header comments for three earlier days and no manual rerun.
- [ ] **Step 4: Run** the four files (PASS), then `npm run review` (PASS).
- [ ] **Step 5: Commit** on the branch, as 10a `feat(net-flow): List the days a net-flow repair rewrote since look 3`, 10b `feat(build-features): Rebuild every day a recent net-flow repair rewrote` (and drop the previous-day check), 10c `feat(net-flow): Re-check three earlier days so a failed repair retries itself` (each after its own green `npm run review`). **Do not push.**
- [ ] **Step 6: Docs**, then `npm run review`, then commit `docs(net-flow): Describe the three-day re-check`. **Do not push** (the README edit is under `uw-stream/`: the push goes in its window).

### Task 11: Skip a check that would write zeros for lack of REST flow (Phase 3c, owner read)

Owner, 2026-12-25: 22:31 CT "Skip incomplete REST (Recommended)", refined at 23:05 CT after spec review 2026-12-25 to "Skip only when it would zero (Recommended)". The spec sections marked 2026-12-25 are:
- check 5 in "Order of the checks", and the line it adds to "Short minutes";
- "A lost last look emails once";
- Alerting (`net_flow_repair_unchecked`);
- Status and the metadata list;
- Phase 3c and open question 9.

It closes the 2026-12-17 review's recommendation 1, which was deferred to the Phase 3 gate and not asked there.

**Files:**
- Modify: `api/_lib/net-flow-repair.ts` (add `zeroFilledMinutes`), `api/__tests__/net-flow-repair.test.ts`
- Modify: `api/cron/fetch-net-flow-history.ts` (`evaluateRepair` check 5, `RepairOutcome`, `LostReason`, `RepairReport`, `notChecked`, the header), `api/__tests__/fetch-net-flow-history.test.ts`
- Modify: `docs/ARCHITECTURE.md`, the `fetch-net-flow-history` row's "a check that could not run (Neon, out of time, REST fetch)", which gains "REST incomplete"
- Comments that name the three old reasons or say the neighbors rule writes zeros, all in 11a: in the cron, the doc comments on `evaluateRepair`, `RepairResult.lost`, `sendUncheckedAlert` and `runRepair`, and the `shortMinutesWithoutRest` field comment (now: always 0 on `evaluated`, since check 5 skips first); in the module, `classifyShortMinutes`' docstring ("and is then replaced with zeros" becomes "and check 5 then skips the check").
- Docs (separate commit, pushed in the uw-stream window): `uw-stream/README.md`, the repair paragraph's "A check that could not run" sentence

**Review tier:** Strict (owner read), Sonnet, re-reviewed until `pass`. **Owner read: HOLD on `fix/net-flow-rest-incomplete`** until the owner says yes to this diff. **Commits:** 11a, the module and the cron with their tests plus `docs/ARCHITECTURE.md` (5 files); 11b, the README.

**Push timing.** 11a touches no uw-stream file and no nightly watch path, so it can push any time after the owner's yes. On Monday 12-28 it must be pushed by about 15:10 CT so CI's Deploy Gate (about 7–8 minutes) clears before the 15:25 CT run. Missing that run does no lasting harm. If the old code zero-fills a day, the next look on the new code with a complete REST answer trips and writes REST's values back (heal probe, `docs/tmp/net-flow-repair/probe-rest-ends-early-heal.ts`). So a late yes waits for the next run rather than rushing a push. 11b redeploys uw-stream: it goes alone in a uw-stream window (the Friday 16:00 to Sunday 16:45 CT window, or a weekday 16:00–16:45 CT). It never rides on another session's push.

**Interfaces:**
- Produces `zeroFilledMinutes(rest: ReadonlyMap<number, MinuteSums>, short: readonly number[]): number[]` in `api/_lib/net-flow-repair.ts`. It returns, sorted, the minutes of `short` where `rest` has no entry or an entry with `ncp`, `npp`, `callVol` and `putVol` all 0. It applies no time window. These are the short minutes `repairedValues` would fill with zeros, except the minute holding the close cutoff (15:01 CT on a full day, 12:01 CT on a half day). `repairedValues` replaces only minutes that end by the cutoff, so it never writes that minute, but `zeroFilledMinutes` still lists it.
  - Ruling, 2026-12-25 second spec review: the close minute stays in the list. It matches the owner's 23:05 CT wording ("a short minute has no REST flow"). It is also the sign that REST's answer ended inside the minute before.
  - Cost if wrong: a day whose REST lacks only the close minute, with a short 15:00 CT, is skipped instead of repaired. It heals on a later look if UW fills the minute, and otherwise its last look emails.
  - Test (a)'s count of 11 pins this; 10 of those 11 minutes would be zeroed. Don't "fix" the function to drop the close minute without asking the owner.
- `RepairOutcome` gains `'rest_incomplete'`, and `LostReason` gains `'REST incomplete'`. `RepairReport` gains `restMissingMinutes?: number` and `restFirstMissing?: string` (ISO), both set on `rest_incomplete` only. That outcome also carries the existing `shortMinutes`. Then a skipped day shows whether a real outage was lost (a large `shortMinutes`) or only an edge (a `shortMinutes` near `restMissingMinutes`). `notChecked` takes the new outcome and its three fields.
- Check 5 runs in `evaluateRepair` after `classifyShortMinutes` and before `readStoredLabels`, on real and shadow checks alike. When `zeroFilledMinutes(summary.minutes, short)` is non-empty, it first logs one `logger.warn` with `{ source, date, day, shortMinutes, restMissingMinutes, restFirstMissing }` and the message `fetch-net-flow-history: REST has no flow in a short minute; net-flow repair check skipped`. Then it returns `notChecked('rest_incomplete', 'REST incomplete')` with the three fields. It never sets `stop`: the run's later checks go on. `readStoredLabels` and `writeNetFlowRepair` are not called.

- [ ] **Step 1: Write the failing tests.**
  - `net-flow-repair.test.ts`, `zeroFilledMinutes`, as an input/output table:
    - no short minutes gives `[]`;
    - short minutes that all have REST flow give `[]`;
    - a short minute with no REST entry is listed;
    - a short minute whose REST entry is all zeros is listed;
    - a mix lists only those, sorted;
    - a short minute at 08:09 CT with no REST entry is listed, since there is no time window.
  - The same file, on the probe's case: 2026-12-23, buckets every minute 08:30–15:01 CT, REST full until a half-size 14:50 CT minute and nothing after, and a 12 s gap inside 14:50. `classifyShortMinutes` gives 14:50–15:01 CT. `zeroFilledMinutes` of that gives 14:51–15:01 CT, 11 minutes: the cutoff is 15:01:30 CT, so 15:01 is the minute that holds it (listed, though `repairedValues` never writes it; see the ruling above).
  - `fetch-net-flow-history.test.ts` (2026-12-28 run unless named):
    - (a) SPY today on the probe's case ends `rest_incomplete`, with `shortMinutes` 12, `restMissingMinutes` 11 and `restFirstMissing` 14:51 CT. There is no stored read, no write call and no Sentry message for SPY today. `logger.warn` is called once with the source and the count. The status is `success`.
    - (b) SPY look 1, 2026-12-24, a half day with close cutoff 12:01:30 CT: REST is full until a half-size 11:50 CT minute and has nothing after, with a 12 s gap inside 11:50. It asserts `outcome: 'rest_incomplete'`, silent, no problem.
    - (c) SPY look 3 (2026-12-22) on the probe's case: the status is `partial`. There is one `net_flow_repair_unchecked`, whose text contains `spy_flow 2026-12-22 (REST incomplete)`, and the problem item reads `spy_flow 2026-12-22 look 3: not re-checked (REST incomplete)`. The run's later checks still run: QQQ look 3 (complete REST) and SPX look 1 end `evaluated`, and the run message has no `stopped early`.
    - (d) `spx_flow` look 1 (shadow), on (b)'s 12-24 case, is named `spx_flow (shadow) 2026-12-24 (REST incomplete)`, with the shadow note.
    - (e) SPY today before the open: REST has no tick at 08:10 CT where the websocket has flow, and 08:09 CT has a 12 s gap with REST half-size. It ends `rest_incomplete`.
    - (f) SPY today with REST rows of all zeros from 14:51 CT, plus (a)'s half-size 14:50 CT minute and its 12 s gap, ends `rest_incomplete`. The half-size minute matters: if REST's 14:50 equals the websocket's, no minute is short and the check ends `evaluated` (probe case A2).
    - (g) a complete REST answer with (a)'s gap is `evaluated`, so check 5 does not fire on a gap alone.
    - (h) SPY today with a websocket outage at 09:00 CT (a 12 s gap, REST full there and larger) and REST lacking 13:00 CT, where the websocket has flow and no gap is near: `evaluated`, it trips, and the write's rows carry REST's 09:00 value and the websocket's 13:00 flow.
    - (i) On a holiday's run (2026-12-25), a look-3 `rest_incomplete` is silent.
    - (j) The existing test "counts the short minutes REST has no row for, and nothing else changes" changes. Its case (REST stamps the flow at 10:03 ET, the websocket at 10:04 ET, and REST has no row for 10:04) now asserts `outcome: 'rest_incomplete'` with `restMissingMinutes` 1, and no write.
- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces above. Update the cron's header list of checks that could not run.
- [ ] **Step 4: Run** the two files (PASS), then `npm run review` (PASS).
- [ ] **Step 5: Commit** 11a `fix(net-flow): Skip a repair check that would write zeros for lack of REST flow`. **Do not push.**
- [ ] **Step 6: Docs**, then commit 11b `docs(uw-stream): Name a short minute REST has no flow for among the checks that could not run`. **Do not push.**

### Task 12: Give check 5's counts in the lost-last-look email (Phase 3c follow-up, owner read)

Owner, 2026-12-26 (AskUserQuestion "Add counts to the email (Recommended)"). A side note pointed out that one minute with no REST flow at the edge of a websocket outage skips that whole outage's repair: the neighbors rule in `classifyShortMinutes` pulls the minute into the outage's run, and check 5 (`zeroFilledMinutes`) then skips the check. The owner kept the rule. What changes is the email: its reader should see whether a real outage went unrepaired without opening a log. Task 11 already put the three counts on the report; this carries them into `net_flow_repair_unchecked`. Spec: "A lost last look emails once" and the `net_flow_repair_unchecked` bullet, both marked 2026-12-26.

**Files:**
- Modify: `api/cron/fetch-net-flow-history.ts` (`RepairResult.lost` and `LostReason`, `notChecked`, `LostLook`, the `lost.push` in `runRepair`, `sendUncheckedAlert` and its doc comment), `api/__tests__/fetch-net-flow-history.test.ts`
- Docs, by the main session in a separate commit: the spec lines above and Task 9's readout below.

**Review tier:** Strict (owner read), Sonnet, re-reviewed until `pass`. **Owner read: HOLD on `fix/net-flow-unchecked-counts`** until the owner says yes to this diff. **Commit:** one, the cron and its test. **Push timing:** no uw-stream file and no nightly watch path, so any time after the yes. To be live for the Mon 12-28 15:25 CT run, push by about 15:10 CT.

**Interfaces:**
- A lost last look whose reason is `REST incomplete` carries check 5's `shortMinutes`, `restMissingMinutes` and `restFirstMissing` to `sendUncheckedAlert`. The types tie them to that reason: a `REST incomplete` loss always has all three, and the other three reasons have none. So there is no fallback text for missing counts, and no branch that can't be reached. One way: make `RepairResult.lost` a union keyed on `reason`. The implementer picks the shape.
- That email item reads `<source> <date> (REST incomplete: <shortMinutes> short minutes, <restMissingMinutes> without REST flow, first <HH:MM> CT)`. Example: `spy_flow 2026-12-22 (REST incomplete: 12 short minutes, 11 without REST flow, first 14:51 CT)`.
  - `HH:MM` is `restFirstMissing` in America/Chicago, 24-hour, two digits each: `08:10`, `00:05`, `14:51`.
  - "short minutes" is always plural. A minute with no REST flow can never start a short run (`classifyShortMinutes`), so the set also holds a short minute that has REST flow, and `shortMinutes` is at least 2 whenever this reason is set.
  - A shadow item keeps its mark: `spx_flow (shadow) 2026-12-24 (REST incomplete: …)`.
- Unchanged: the items for the other three reasons, the run's problem item (`<source> <date> look <n>: not re-checked (REST incomplete)`), the report fields, the alert's level, tags and fingerprint, and the rest of the text.

- [ ] **Step 1: Write the failing tests** in `fetch-net-flow-history.test.ts` (2026-12-28 run unless named):
  - Task 11's (c) (SPY look 3, 2026-12-22, the probe's case): the `net_flow_repair_unchecked` text contains `spy_flow 2026-12-22 (REST incomplete: 12 short minutes, 11 without REST flow, first 14:51 CT)`. The problem item is still `spy_flow 2026-12-22 look 3: not re-checked (REST incomplete)`.
  - Task 11's (d) (`spx_flow` look 1, shadow, the 12-24 half-day case): the item reads `spx_flow (shadow) 2026-12-24 (REST incomplete: 12 short minutes, 11 without REST flow, first 11:51 CT)`, with the shadow note. The counts must equal that check's report fields; if the case's numbers differ, assert the report's and say so in the report.
  - (k) A mixed run: SPY look 3 is `rest_incomplete` on the probe's case, and QQQ look 3's REST fetch fails. The one message lists `spy_flow 2026-12-22 (REST incomplete: 12 short minutes, 11 without REST flow, first 14:51 CT), qqq_flow 2026-12-22 (REST fetch failed)` in that order. Only the REST incomplete item gains counts.
  - (l) SPY look 3 on Task 11's (e) pre-open shape: REST has no tick at 08:10 CT where the websocket has flow, and 08:09 CT has a 12 s gap with REST half-size. The item ends `first 08:10 CT)`. This pins the two-digit 24-hour hour.
  - The existing `Neon unavailable` texts stay as they are, byte for byte.
- [ ] **Step 2: Run** the test file. Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run** the file (PASS), then `npm run review` (PASS).
- [ ] **Step 5: Commit** `fix(net-flow): Give check 5's counts in the lost-last-look email`. **Do not push.**

### Task 9: Phase 4, first live week with writes (main session, read-only)

- [ ] Each run's metadata (Axiom `cron-runs`, `parse_json(meta).netFlowRepair`) shows all ten evaluations (Task 10: SPY and QQQ today and looks 1-3, SPX today and look 1).
- [ ] On a healthy day: 0 rows written, no alert.
- [ ] The first run that trips: hand-check one label against the websocket ticks and the REST minutes (memory `feedback_spot_check_backfill_output`), Neon reads in 05:00–18:00 CT.
- [ ] After the first build-features run following a later-look repair, `repairedDaysRebuilt` lists the day (Task 10).
- [ ] Once Task 11 is live, a `rest_incomplete` check:
  - On today or looks 1–2 it is silent. Record it in the ledger with `shortMinutes`, `restMissingMinutes` and `restFirstMissing`. It passes if a later look of the same day ends `evaluated`.
  - On a last look it sends `net_flow_repair_unchecked`, whose item gives the three counts once Task 12 is live. Tell the owner the same day: with those three fields, the day stays as stored.
  - If `shortMinutes` is well above `restMissingMinutes`, a real outage went unrepaired. Look at REST for that day (outside 08:15–15:30 CT) to see whether UW's answer is still short.

---

## Open for the owner

- ~~**A Neon blip on the repair's own reads (plan review 1, finding 6).**~~ **Answered 2026-12-17, 08:46 CT: (c), silent, and the first one stops the rest of the run's checks** ("yes, make it silent and stop after the first failure"). As first written, Task 5 sent an error-level `net_flow_repair_failed` for any throw in an evaluation, so one blip after the history stores succeeded could email up to 4 times (2 sources × 2 days). Asked 2026-12-17 01:55 CT; the options were (a) email every failure, as written; (b) a `TransientDbError` on today's evaluation logs a warning with no email (the next run's re-check covers today), while one on the previous day's still emails; (c) never email a `TransientDbError`. The whole-branch review also recommended stopping early. Built: a read rejected with a `TransientDbError` is `neon_unavailable` (no alert, not partial, one `logger.warn`), and every later check in the run is `neon_unavailable` without a read; the run message ends `stopped early: Neon unavailable`. Task 5's item 3 carries it, and four tests pin it (a blip on the first check, on the third, on the last, and after a plain failure).
  - **Amended 2026-12-17, 12:06 CT: yesterday's checks first, and a re-check lost to Neon emails once per run** ("yes, build it with yesterday's checks first"). Why: the previous day's check is that day's last look (tomorrow's run moves on a day), so a silent `neon_unavailable` there left the day unchecked for good with no one told, which broke the spec's "Both failures email". Rule: stay quiet while a retry is still coming, email when the last chance is lost. Built: the order is SPY previous, QQQ previous, SPY today, QQQ today; each source whose previous-day check ended `neon_unavailable` (own blip, earlier blip, or the history store's skip) is a problem (`partial`), and one `net_flow_repair_unchecked` message (kind added to `RepairAlertKind`) names them all. Today's blip stays silent. Six tests pin it: the read order, a blip on each of the four checks, and a plain failure then a blip; the history-gate tests assert the same one message. This supersedes the "four tests" above, which were rewritten for the new order.

## Settled while writing

- **A repair that lands on a holiday's run.** On holiday Thursday 2026-11-26 the cron re-checks Wednesday 11-25; build-features does not run on the holiday (`isPostClose` returns false when `getMarketCloseHourET` is null), and Friday's daily run asks about `priorTradingDay('2026-11-27')` = 11-25. A bound at Friday's ET midnight would miss the Thursday revision. Ruling (main session, 2026-12-17; the rule was an author's call, so no owner question): the bound is the ET midnight that ends the previous day. Task 7 and the spec carry it.

Plan complete and saved to `docs/superpowers/plans/2026-12-17-net-flow-repair.md`. Please review the plan. Does it capture what you want?
