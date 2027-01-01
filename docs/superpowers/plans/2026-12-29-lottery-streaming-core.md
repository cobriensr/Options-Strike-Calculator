# Lottery streaming detector, Plan A: the shared core (spec Phases 1–3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the shared pieces the streaming Lottery Finder service will run on, with no change to anything live:
- the cron's per-fire pipeline, moved out of its handler;
- the detector as a stepper with a `slice` mode (today) and a `streaming` mode (the study's);
- the migration that adds the new columns and the shadow table.

**Architecture:**
- **Phase 1 (Tasks 1–5)** moves code out of `api/cron/detect-lottery-fires.ts` into `api/_lib/lottery-macro-snapshot.ts` and `api/_lib/lottery-fire-pipeline.ts`. The cron keeps its exact behavior; its existing tests are the oracle. Before Task 1, record the count vitest reports for `detect-lottery-fires.test.ts` (its `it.each` rows make it larger than the number of `it(` lines).
- **Phase 2 (Tasks 6–10)** turns `detectChainFires`' loop into `createChainDetector`:
  - a frozen copy of today's loop and a property test hold `slice` mode to today's output;
  - a Python-generated fixture and a by-hand run on saved tapes hold `streaming` mode to the study's `streaming_fires`.
- **Phase 3 (Task 11)** is migration 220.

**Tech Stack:** TypeScript (Vercel Functions code in `api/_lib`), Vitest, pglite, Python 3 in `ml/.venv` for the study engine.

**Spec:** `docs/superpowers/specs/2026-12-29-lottery-streaming-detector-design.md` (approved by the owner 2026-12-29). Executors read both. This plan covers the spec's Phases 1–3. Plan B (Phases 4–5: the service and its deploy) and Plan C (Phases 6–8: shadow, cutover, delivery) follow. Each gets its own review.

## Global Constraints

- **Branch.** Build in worktree `.worktrees/lottery-streaming-core` on branch `lottery-streaming-core`, created from `origin/main` (which holds the spec).
  - Every code task is an **owner read**: `api/_lib/lottery-*`, the cron that writes the scores, and the migration.
  - There are three owner-read stops: after Task 5 (Phase 1), after Task 10 (Phase 2) and after Task 11 (Phase 3). At each, show the owner the CLAUDE.md "Owner reads" message, and keep building the next phase on the branch while they read.
  - Nothing reaches `main` before the owner's yes for that phase. Phases land in order.
- **Push and apply.**
  - A push that changes `api/cron/detect-lottery-fires.ts` or the modules it calls goes out after 15:10 CT or before 08:00 CT on a session day.
  - Migration 220 is applied after the close, by the path in `docs/LOCAL_DEV.md`, and only when no other session's migration is waiting (memory `others-migrations`).
- **No live change.** The cron's inserts, logs, Sentry events and counters stay identical. Nothing under `uw-stream/`, `src/`, `nightly/`, `sidecar/` or `vercel.json` changes, with one exception (as built, Task 11): `nightly/src/stored_values_tables.py` lists the shadow table and the new columns. It is a `nightly` watch path, so the push that carries it redeploys nightly and goes after 15:00 CT and outside 07:15–12:30 UTC. `detectChainFires` keeps its signature and output.
- **Gate.** Run `npm run review` in the worktree before every commit; the commit gate enforces it. Python runs on `F:/dev/strike-calculator/ml/.venv/Scripts/python`, written `PY` below (so `PY -m pytest <files> -q`).
- **Coverage.** Code moving from `api/cron/**` (floors 93 branches / 96 lines) into `api/_lib/**` (95 / 98, `vite.config.ts`) must meet the `api/_lib` floors. Add unit tests until it does; never lower a floor.
- **Imports.** `.js` extensions on relative imports. The new modules and `api/_lib/uw-stock-candles.ts` never import `api/_lib/api-helpers.ts`, `@vercel/functions` or `api/_lib/cron-instrumentation.ts`, so the Plan B service can bundle them.
- **Tests.** No test touches a real database, R2 or an outside host (pglite and `vi.mock`). Test data is made up; synthetic option symbols are fine.
- **Constants**, from the spec or the live code they mirror:

| Name | Value | Source |
|---|---|---|
| `LOTTERY_SPEC_V4` | `volToOiWindowMin 0.05, volToOiCumMin 0.1, ivMin 0.35, absDeltaMin 0.13, askPctMin 0.52, dteMax 7, cntWindowMin 5, cooldownMin 5` | `api/_lib/lottery-finder.ts` (unchanged) |
| window | `(t − 5 min, t]`; a tick evicts when `t − t_old >= 300_000` | `detectChainFires` |
| cooldown | blocked while `t − lastFire < 300_000`; exactly 5:00.000 later fires | `detectChainFires` |
| `SCAN_WINDOW_MIN` | 7 | `api/_lib/lottery-finder.ts` (re-exported by `lottery-tick-scan.ts`) |
| `PER_CHAIN_MIN_PRINTS` | 5 | moves to `lottery-tick-scan.ts` (Task 1) |
| `PRIOR_FIRE_LOOKBACK_MIN` | 12 (SCAN_WINDOW_MIN + cooldownMin, since the cooldown seed fix, live 2026-12-31) | moves to `lottery-tick-scan.ts` (Task 1) |
| `SCAN_OFFSET_MS` | 16_000 | the study's `SCAN_OFFSET_MS` |
| scan ends | every minute from open − 5 min through close + 5 min, inclusive, plus `SCAN_OFFSET_MS`; none on a non-trading day | the study's `cron_scan_ends` |
| reach | `[scanEnds[0] − 420_000, scanEnds.at(-1)]`, closed; 08:18:16 → 15:05:16 CT on a full day | spec Phase 2 |
| `ENTRY_WAIT_MS` | 10_000 | owner decision 3 |
| `ENTRY_REPLACE_CAP_MS` | 60_000 | owner decision 3 (cap) |
| streaming sequence fields | `alertSeq 1`, `minutesSincePrevFire 0`; `enrichFires` on a one-fire array gives null ratios and `reloadTagged false` | owner decision 6 |
| migration id | 220, or the next free id if another session takes 220 first | `api/_lib/db-migrations.ts` |

## Calls this plan makes that the spec left open

1. **The plan split.** This plan covers spec Phases 1–3. Phase 1 cuts the pipeline into per-fire functions that the service can call one fire at a time, in any order and at any delay:
   - Pass 1's scoring of one record;
   - the macro fetch;
   - the direction gate with Take-It;
   - the GexBot snapshot;
   - `range_pos`;
   - the anchors;
   - the cluster helpers;
   - the Take-It lookbacks, which take an `asOf`.

   The deadlines come from the context, so the service can supply per-fire ones. The cron keeps its two loops and its INSERT as a thin caller, so its row stays byte-identical.

   Plan B adds the rest beside these functions, as new code with its first caller:
   - the service's INSERT (the target table, the write rule, the three new columns, `fills_pending`);
   - the day-lived flow series, with its 60 s overlap re-read, which the service keeps itself and hands to the context as its `tickerFlowCache`;
   - `addStoredFire`;
   - a test that binds the same value to every column the cron's INSERT and the service's share, for one made-up fire, so the two writers can't drift apart.

   If Plan B has to change a Phase 1 function, that is a new owner read. The Phase 1 read message says so.
2. **The stepper's OI.** The spec writes `push(tick, oi)`. Here `slice` mode takes its fixed OI in the config, and `streaming` mode keeps the running maximum of `tick.openInterest` itself, so `push(tick)` takes one argument. The behavior is the spec's, and no caller can pass a wrong OI.
3. **Size ≤ 0 prints.** `streaming` mode drops them, as the study's loader does (`bad_size_rows` in `scripts/_cumvol_engine.py`). `slice` mode keeps today's behavior, since `scanLotteryTicks` doesn't filter size.
4. **An OI of 0 at a trigger.** In `streaming` mode the running maximum can still be 0 when the first prints carry no OI. Then `size / 0 = Infinity` would pass both volume gates. The stepper emits nothing while its OI is ≤ 0.
5. **Resolve before evaluate.** A fire waiting for its entry is resolved by the next pushed tick before that tick is evaluated. If that entry's price is ≤ 0, the fire is cancelled and the cooldown goes back to what it was, as the batch loop never set it. With kept prints the price is always > 0, but `slice` mode must match the oracle on any input.
6. **The parity run's tools are new.** The study's port-parity covered only `window7`. Its `replay-day.ts` lives in the main checkout, opens the production database and overwrites its outputs, so Task 10 never uses it.
7. **The shadow-table parity test picks its migrations by text.** The full chain can't run in pglite: migration 1 needs `market_snapshots` from `initDb()`, and migration 2 needs the `vector` extension, which pglite 0.5.17 lacks. So the test applies every migration whose statement text names `lottery_finder_fires`, plus their prerequisites, in id order. A future migration that alters the live table is then picked up by itself.
8. **The replacement cap counts trade time.** The stepper's only clock is the prints' `executedAt` (and `expire`'s `nowMs`), so the 60 s cap compares the next print's execution time with the trigger. A print executed within 60 s but committed late can still replace the entry more than 60 s after the trigger by the wall clock. Plan B decides whether the service also bounds a replacement by arrival time.
9. **The sequence fields rest on a count the plan runs.** Owner decision 6 takes the cron's values, which the spec reads as first-of-run (`alertSeq 1`). The spec notes that the production distribution is unchecked. Before Task 8, the controller runs the count in Task 8's Step 0. If it finds that live rows often carry `alert_seq` > 1, decision 6 goes back to the owner before any streaming code is written.

## Review Focus

1. **The cooldown boundary.** A trigger exactly 300,000 ms after the last fire fires, in both modes; one at 299,999 doesn't. Tasks 7 and 8.
2. **Equal timestamps.** Several prints with the same `executedAt` evict and count exactly as the batch loop's add-then-evict order does. The property generator in Task 6 draws zero gaps often, and Task 7's explicit test pins one case.
3. **The day's last print triggers.** `finish()` gives the trigger print as the entry. With `expire`, the fire goes out provisional, and nothing replaces it later. Task 9.
4. **OI that arrives late.** A chain whose first prints carry no OI can't fire until one does. Then the gates use the running maximum, not a later larger one. Task 8.
5. **Calendar edges.**
   - A half day's reach ends at 12:05:16 CT, and a trigger at 12:06 CT doesn't fire.
   - A holiday has no scan ends and no fires.
   - Dates before and after the November DST change both start at 08:18:16 CT.

   Task 8.

---

## Phase 1: extract the per-fire pipeline (no change in behavior)

### Task 1: Move the walk constants

**Files:**
- Modify: `api/_lib/lottery-tick-scan.ts`, `api/cron/detect-lottery-fires.ts`, `scripts/test_cumvol_engine.py`, `.github/workflows/ci.yml`

**Interfaces:**
- Produces: `export const PER_CHAIN_MIN_PRINTS = 5;` and `export const PRIOR_FIRE_LOOKBACK_MIN = 10;` in `api/_lib/lottery-tick-scan.ts`, beside `SCAN_WINDOW_MIN`, written in exactly that form, because `_ts_const` in `scripts/test_cumvol_engine.py` matches `const NAME = (\d+);`. Superseded 2026-12-31 by the cooldown seed fix: `PRIOR_FIRE_LOOKBACK_MIN` is now `SCAN_WINDOW_MIN + LOTTERY_SPEC_V4.cooldownMin` (12), and `SCAN_WINDOW_MIN` is declared in `lottery-finder.ts`; see the constants table.

- [ ] **Step 1:** Point `test_walk_constants_are_lives` at `REPO_ROOT / 'api' / '_lib' / 'lottery-tick-scan.ts'`. Run `PY -m pytest scripts/test_cumvol_engine.py -q -k walk_constants`. Expect FAIL, since the constants aren't there yet.
- [ ] **Step 2:** Move both constants, with their comments, into `lottery-tick-scan.ts`, and import them in the cron.
- [ ] **Step 3:** Add `'api/_lib/lottery-tick-scan.ts'` to the `ml` job's path filter in `.github/workflows/ci.yml`, with a one-line comment that `test_cumvol_engine.py` reads it. The `ml` filter doesn't cover `api/**`, so without this the Python check would go stale silently. `ci.yml` is a guarded file, so this commit needs the seal.
- [ ] **Step 4:** Run `PY -m pytest scripts/test_cumvol_engine.py -q` (expect PASS), then `npx vitest run api/__tests__/detect-lottery-fires.test.ts api/__tests__/lottery-tick-scan.test.ts` (expect PASS, unchanged) and `npm run review`.
- [ ] **Step 5:** Commit: `refactor(lottery): Move the walk constants beside the scan window`.

### Task 2: Cut the barrel import from the candle client

**Files:**
- Modify: `api/_lib/uw-stock-candles.ts`, `api/__tests__/detect-lottery-fires.test.ts`

**Interfaces:**
- Produces: `uw-stock-candles.ts` imports `uwFetch` from `./uw-fetch.js`. `api-helpers.ts` re-exports `./uw-fetch.js` with `export *`, so callers see the same function.

- [ ] **Step 1:** Change the import. Then run `npx vitest run api/__tests__/detect-lottery-fires.test.ts`. Expect the four `describe('UW candle fetch for range_pos')` cases that use the real `fetchStockCandles1m` over `mockUwFetch` to FAIL, because the call now bypasses the `api-helpers` mock.
- [ ] **Step 2:** In the cron test, add `vi.mock('../_lib/uw-fetch.js', async (importOriginal) => ({ ...(await importOriginal()), uwFetch: mockUwFetch }))`. Drop `uwFetch` from the `api-helpers.js` factory only if nothing else the test runs still needs it there. Keep `cronGuard` there.
- [ ] **Step 3:** Run `npx vitest run api/__tests__/detect-lottery-fires.test.ts api/__tests__/uw-stock-candles.test.ts` (expect PASS, with the same counts as before), then `npm run review`.
- [ ] **Step 4:** Commit: `refactor(lottery): Import uwFetch directly in the candle client`.

### Task 3: `api/_lib/lottery-macro-snapshot.ts`

**Files:**
- Create: `api/_lib/lottery-macro-snapshot.ts`, `api/__tests__/lottery-macro-snapshot.test.ts`
- Modify: `api/cron/detect-lottery-fires.ts`, `api/__tests__/lottery-finder.test.ts`, `scripts/_lib/gate-plan.mjs`

**Interfaces:**
- Produces, moved unchanged from the cron:
  - `export const TICKERS_WITH_GEX_STRIKE = new Set([...])`, with the same six tickers: SPX, SPXW, NDX, NDXP, SPY, QQQ;
  - `export interface MacroSnapshot`, `export const EMPTY_MACRO`, the row types (`FlowMacroRow`, `SpotMacroRow`, `StrikeMacroRow`, `DbNumeric`, `DbNullableNumeric`), `export type DbClient`;
  - `export async function fetchMacroSnapshot(db: DbClient, rec: LotteryFireRecord, asOf: Date): Promise<MacroSnapshot>`.

- [ ] **Step 1: Write the failing tests** in `lottery-macro-snapshot.test.ts`, with a `mockSql` routed by SQL text (the `createSqlRouter` pattern in `api/__tests__/helpers/sql-router.ts`):
  - `parses the three queries into a MacroSnapshot`: `flow_data`, `spot_exposures` (`ticker = 'SPX'`) and `strike_exposures`, with the values mapped as the cron maps them;
  - `skips the strike query for a ticker outside TICKERS_WITH_GEX_STRIKE`;
  - `bounds every read by asOf`: `timestamp <= asOf` and `>= asOf − 30 min`;
  - `rejects when a query rejects after its retries`. The cron maps that to `EMPTY_MACRO` and a warning (R4).
- [ ] **Step 2:** Run `npx vitest run api/__tests__/lottery-macro-snapshot.test.ts`. Expect FAIL (no module).
- [ ] **Step 3:** Move the code. The cron imports it.
- [ ] **Step 4:** In `lottery-finder.test.ts`, replace the source parse in `tickersWithGexStrike` with `import { TICKERS_WITH_GEX_STRIKE } from '../_lib/lottery-macro-snapshot.js'`. Then re-point the `gate-plan.mjs` rule whose pattern is `api/cron/detect-lottery-fires.ts` and whose test is `lottery-finder.test.ts`. Its `pattern` becomes `'api/_lib/lottery-macro-snapshot.ts'`, and its `why` now says that the test imports `TICKERS_WITH_GEX_STRIKE` from that file and checks `classifyMode` against it. (The gate has no dry-run flag, since `scripts/review-gate.mjs` accepts only `--full`, so the plan keeps the explicit rule instead of relying on import-based selection.)
- [ ] **Step 5:** Run `npx vitest run api/__tests__/lottery-macro-snapshot.test.ts api/__tests__/lottery-finder.test.ts api/__tests__/detect-lottery-fires.test.ts` (expect PASS), then `npm run review`.
- [ ] **Step 6:** Commit: `refactor(lottery): Move the macro snapshot out of the cron`.

### Task 4: `api/_lib/lottery-fire-pipeline.ts`, part 1: the context, Pass 1 and the Take-It lookbacks

**Files:**
- Create: `api/_lib/lottery-fire-pipeline.ts`, `api/__tests__/lottery-fire-pipeline.test.ts`
- Modify: `api/cron/detect-lottery-fires.ts`

**Interfaces:**
- Produces:

```ts
export interface LotteryRunCounters { /* every counter the cron keeps today, same names:
  totalFires, inserted, skippedShort, skippedNoOi, gexHits, gexMisses, gexOutOfUniverse,
  gexLookupFailures, macroSnapshotFailures, takeitScoreFailures, flowSeriesFailures,
  flowSeriesSkippedBreaker, flowSeriesGenuineFailures, flowSeriesSpentMs,
  firstFlowSeriesError, firstFlowSeriesGenuineError, candleFetchFailures, candleFetchEmpty,
  candleFetchSkippedIndex, candleFetchSkippedBreaker, candleFetchSkippedCutoff,
  candleBreakerOpen, firstCandleFetchError, firstCandleFetchEmpty, anchorsFound,
  anchorsMissing, anchorsNoCode */ }
export function createLotteryRunCounters(): LotteryRunCounters;

export interface LotteryScoringContext {
  db: DbClient;
  apiKey: string;
  logger: typeof logger;   // the default export of ./logger.js; never import a type from cron-instrumentation.js
  source: string;   // 'detect-lottery-fires' in the cron: every moved log message's prefix
                    // and every moved Sentry `cron` tag's value, so the cron's stay byte-identical
  deadlines: {
    flowSeriesMs: () => number | null;  // the cron: nextFlowSeriesDeadlineMs(counters.flowSeriesFailures,
                                        //   counters.flowSeriesSpentMs, Date.now() - ctx.startTimeMs)
    candlesAllowed: () => boolean;      // the cron: Date.now() - ctx.startTimeMs < CANDLE_RUN_CUTOFF_MS
  };
  weights: { active: /* loadLotteryWeights().active */; takeit: /* .takeit */ };
  takeitCtx: TakeitDetectContext | null;
  tickerFlowCache: Map<string, TickerFlowSeries>;   // key `${ticker}_${date}`, as today
  candleCache: Map<string, UWStockCandle[]>;         // key `${ticker}_${date}`, as today
  counters: LotteryRunCounters;
  stageMs: { pass1Flow: number; anchors: number; pass2: number; insert: number; candles: number };
}

export interface PreparedFire {   // moved from the handler, same fields and types
  rec: LotteryFireRecord; score: number | null; takeitScore: number | null;
  isAligned: boolean; cumNcpAtFire: number | null; cumNppAtFire: number | null;
}

// One record's Pass 1: the flow series under ctx.deadlines.flowSeriesMs(), flowAtFireTime,
// isAlignedFire, scoreLotteryV2 for `active`, and again for `takeit` when the versions differ.
export async function scoreFireRecord(ctx: LotteryScoringContext, rec: LotteryFireRecord): Promise<PreparedFire>;

// The cron's group loop: the filters and PER_CHAIN_MIN_PRINTS, detectChainFires, enrichFires,
// dropping OUT_OF_UNIVERSE, re-stamping rec.date / rec.dte, then scoreFireRecord per record.
export async function prepareFires(
  ctx: LotteryScoringContext,
  groups: ReadonlyMap<string, ChainGroup>,
  priorByChain: ReadonlyMap<string, number>,
): Promise<PreparedFire[]>;

// The two lookback closures the cron passes to loadTakeitDetectContext, with the same SQL,
// bounded by asOfIso where the cron used scanEndIso, and with fetchRecentSameType reading
// firesTable (spec Phase 4: same-day cross-fire reads go to the target table). The cron passes
// scanEndIso and 'lottery_finder_fires'; the service (Plan B) passes the fire's trigger and its
// target. Pick one of two literal queries by firesTable: never interpolate an identifier.
export type LotteryFiresTable = 'lottery_finder_fires' | 'lottery_finder_fires_shadow';
export function lotteryTakeitLookbacks(db: DbClient, today: string, asOfIso: string, firesTable: LotteryFiresTable):
  Pick<TakeitContextDeps, 'fetchRecentSameType' | 'fetchRecentOtherTypeByChain'>;
```

  Take the field types from the cron as it is; the comments above name where. Setup stays in the cron: the scan, the seeds, the win-rate warm-up and `fetchPriorSessionWinRateByTicker`, the Take-It prefetch, `loadLotteryWeights`, the empty-scan branch and the tier monitor.

- [ ] **Step 1: Write the failing tests** (R4):
  - `scoreFireRecord: a flow-series fetch error leaves the fire with null flow and counts flowSeriesFailures`;
  - `scoreFireRecord: a null flowSeriesMs deadline skips the fetch and counts flowSeriesSkippedBreaker`;
  - `scoreFireRecord: scores with the takeit weights only when their version differs`;
  - `prepareFires: an OUT_OF_UNIVERSE fire counts in totalFires but gets no flow fetch, no score and no PreparedFire` (the cron adds `fires.length` to `totalFires` before it filters the mode);
  - `lotteryTakeitLookbacks: both reads are bounded by asOfIso minus the lookback, not by the clock`;
  - `lotteryTakeitLookbacks: fetchRecentSameType reads lottery_finder_fires_shadow when firesTable names it, and the co-fire read stays on silent_boom_alerts`.
- [ ] **Step 2:** Run `npx vitest run api/__tests__/lottery-fire-pipeline.test.ts`. Expect FAIL.
- [ ] **Step 3:** Move Pass 1, `PreparedFire` and the two lookback closures. The cron builds one `LotteryScoringContext` per run from the values it creates today, passes `lotteryTakeitLookbacks(db, ctx.today, scanEndIso, 'lottery_finder_fires')` into `loadTakeitDetectContext`, and calls `prepareFires`.
- [ ] **Step 4:** Run `npx vitest run api/__tests__/lottery-fire-pipeline.test.ts api/__tests__/detect-lottery-fires.test.ts`. Expect PASS, with the cron test count recorded before Task 1 and no test changed. Then run `npm run review`.
- [ ] **Step 5:** Commit: `refactor(lottery): Move Pass 1 and the Take-It lookbacks into the fire pipeline`.

### Task 5: `lottery-fire-pipeline.ts`, part 2: Pass 2's per-fire steps

**Files:**
- Modify: `api/_lib/lottery-fire-pipeline.ts`, `api/__tests__/lottery-fire-pipeline.test.ts`, `api/cron/detect-lottery-fires.ts`

**Interfaces:**
- Consumes: Task 4's context and `PreparedFire`, and `fetchMacroSnapshot` (Task 3).
- Produces, each callable for one fire, in any order and at any delay:

```ts
export function anchorKey(rec: LotteryFireRecord): string;   // moved unchanged
export interface FireAnchors { byKey: Map<string, AnchorLegs | null>; error: unknown | null }
export async function lookupFireAnchors(ctx: LotteryScoringContext, recs: readonly LotteryFireRecord[]): Promise<FireAnchors>;

export async function fetchFireMacro(ctx: LotteryScoringContext, rec: LotteryFireRecord): Promise<MacroSnapshot>;
export async function fetchFireRangePos(ctx: LotteryScoringContext, rec: LotteryFireRecord): Promise<number | null>;
export interface FireTakeitResult {
  directionGated: boolean; takeitProb: number | null;
  takeitVersion: string | null; takeitFeaturesJson: string | null;
}
export function scoreFireTakeit(ctx: LotteryScoringContext, prepared: PreparedFire, macro: MacroSnapshot): FireTakeitResult;
export async function fetchFireGexbot(ctx: LotteryScoringContext, rec: LotteryFireRecord): Promise<FireTimeGexbotSnapshot | null>;

export interface CommittedFireEntry { /* moved unchanged */ }
export function buildCofireEntries(fires: readonly PreparedFire[]): CommittedFireEntry[];  // the cron's allCofireEntries pre-pass
export function computeClusterSize(entries: readonly CommittedFireEntry[], ticker: string, triggerMs: number, tier1Cutoff: number): number;
export function applyClusterBonus(size: number): number;
export const LOTTERY_DIRECTION_GATE_T = 150_000_000;
export const CANDLE_FETCH_DEADLINE_MS = 5_000;
export const CANDLE_RUN_CUTOFF_MS = 45_000;
// CLUSTER_WINDOW_MS and CLUSTER_BONUS_* move unchanged.
```

  Each function is the matching block of the cron's Pass 2, moved without change:
  - `lookupFireAnchors` is the anchor step: requests at trigger ± 30 s, through `withDbRetry(() => lookupAnchorLegs(...), 1, 5_000)`, with the batch's warning on a reject.
  - `fetchFireMacro` calls `fetchMacroSnapshot` at `rec.triggerTimeCt`. A reject goes to `EMPTY_MACRO`, with the counter, the warning and Sentry.
  - `fetchFireRangePos` covers the candle cache, the index-root skip, the breaker, `ctx.deadlines.candlesAllowed()`, the fetch under `CANDLE_FETCH_DEADLINE_MS`, and `computeRangePos`.
  - `scoreFireTakeit` is the direction gate (calls only, strictly below −T), the Take-It row and `scoreLottery`, plus the failure counter.
  - `fetchFireGexbot` is the mapped-ticker snapshot, with its counters and Sentry.

  The cron's Pass 2 loop keeps today's order and stays the only writer: `fetchFireMacro`, `fetchFireRangePos`, the anchor from `FireAnchors`, the cluster bonus, `scoreFireTakeit`, `fetchFireGexbot`, then its 69-column INSERT inline. That INSERT keeps `ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING RETURNING id` and `withDbRetry(..., 2, 10_000)`. The column list and every log line stay byte-for-byte.

- [ ] **Step 1: Write the failing tests** (R4):
  - `lookupFireAnchors: a lookup reject leaves every anchor null, records the error and warns once`;
  - `fetchFireMacro: a reject returns EMPTY_MACRO, counts macroSnapshotFailures and reports to Sentry with cron = ctx.source`;
  - `fetchFireRangePos: an index root is skipped and counted, and nothing is fetched`;
  - `fetchFireRangePos: a 5xx opens the breaker, and the next ticker's fetch is skipped and counted`;
  - `fetchFireRangePos: candlesAllowed false skips the fetch, counts it and caches [] for the ticker-day`;
  - `fetchFireRangePos: an empty candle answer counts candleFetchEmpty and gives null`;
  - `scoreFireTakeit: a call with mkt_tide_otm_diff −150,000,001 is gated; −150,000,000 is not; a put is never gated`;
  - `scoreFireTakeit: a null takeitCtx gives null prob, version and features and counts no failure`;
  - `fetchFireGexbot: an unmapped ticker gives null and counts gexOutOfUniverse; a lookup reject gives null, counts gexLookupFailures and reports to Sentry`;
  - `computeClusterSize` and `applyClusterBonus` table cases: 1 → 0, 2 → 1, 3–4 → 2, 5+ → 1.
  - In `detect-lottery-fires.test.ts`, if no test already covers it: `an INSERT reject fails the run instead of reporting success`.
- [ ] **Step 2:** Run `npx vitest run api/__tests__/lottery-fire-pipeline.test.ts`. Expect FAIL.
- [ ] **Step 3:** Move the code. The cron's handler now reads:
  - setup;
  - `prepareFires`;
  - `lookupFireAnchors`;
  - `buildCofireEntries`;
  - its Pass 2 loop, which calls the steps above;
  - the tier monitor and the completed log, which reads `ctx.counters`.
- [ ] **Step 4:** Run `npx vitest run api/__tests__/lottery-fire-pipeline.test.ts api/__tests__/detect-lottery-fires.test.ts`. Expect PASS, with the cron test count recorded before Task 1 and no test changed.
- [ ] **Step 5:** Run `npm run test:coverage`. The two new modules meet the `api/_lib` floors (95 / 98). Add unit tests for any branch the cron tests don't reach.
- [ ] **Step 6:** Check that the import rule holds. `grep -n "api-helpers\|@vercel/functions\|cron-instrumentation" api/_lib/lottery-fire-pipeline.ts api/_lib/lottery-macro-snapshot.ts api/_lib/uw-stock-candles.ts` prints nothing.
- [ ] **Step 7:** Run `npm run review`, then commit: `refactor(lottery): Move Pass 2's per-fire steps into the fire pipeline`.
- [ ] **Step 8: Owner-read stop (Phase 1).** The message:
  - what the cron does today and after the move: the same work, in the same order, from two modules, with the INSERT still in the cron;
  - one example: a fire's row is byte-identical;
  - what goes wrong if the move is wrong: a missed column, or a counter or log that changed;
  - that Plan B's service will call these functions one fire at a time and add its own INSERT beside them, and that a change to these functions there comes back as a new read;
  - the diff of Tasks 1–5.

  Go on to Phase 2 on the branch.

## Phase 2: the stepper

### Task 6: Freeze today's loop as a test oracle

**Files:**
- Create: `api/__tests__/fixtures/detect-chain-fires-oracle.ts`, `api/__tests__/lottery-detector-property.test.ts`

**Interfaces:**
- Produces: `export type OracleFire = Omit<LotteryFire, 'triggerVolToOiDay'>;` and `export function detectChainFiresOracle(ticks: OptionTradeTick[], oi: number, dte: number, priorLastFireMs: number | null): OracleFire[]`. It is a verbatim copy of `detectChainFires` and its non-exported helpers as they stand at this task's base commit, with a header comment naming that commit and saying the file must never change. The copy also types its own fire list and its pushes as `OracleFire`, which is its one departure from the verbatim body. `Omit` with a key the type doesn't have yet compiles, so the file needs no edit when Task 8 adds the field.
- Produces: `makeRandomTickStream(seed: number): { ticks: OptionTradeTick[]; oi: number; dte: number; priorLastFireMs: number | null }`, local to the property test. It uses a seeded PRNG written in the test (mulberry32), with no new dependency. It draws:
  - 5–80 ticks, with gaps of 0–90 s, a zero gap one time in five;
  - sizes 1–400; prices 0.05–5.00, with 0 one time in 25;
  - sides weighted to the ask: the ask 60% of the time, and the other three values sharing the rest;
  - iv 0.20–1.20 and |delta| 0.05–0.45 (the sign follows the option type), so the IV, delta and ask-share gates often pass; iv, delta and gamma each null one time in ten;
  - `underlyingPrice` null one time in eight, the first tick included;
  - OI 0–3,000, with 0 one time in twenty, and DTE 0–8;
  - `priorLastFireMs` null, or a time within the stream's span.

- [ ] **Step 1:** Write `property: detectChainFires equals the frozen oracle on 2,000 seeded streams`, a deep equality, seeds 1..2000. It passes now, which proves the harness. It must run in under 2 s.
- [ ] **Step 1b:** Write `property: the streams reach the cases that matter`, so the equality can't pass on streams that never fire. Over the oracle's output on the same 2,000 seeds, assert at least:
  - 400 seeds with a fire;
  - 100 seeds with two or more fires;
  - 50 seeds whose output changes when `priorLastFireMs` is set to null (the seed blocked a trigger);
  - 20 seeds whose last tick's time is unique in the stream and equals a fire's trigger time, so the trigger is the last tick and its entry is the trigger print (the `finish()` path);
  - 20 seeds whose output changes when every price-0 tick is repriced to 0.05.

  If a floor fails, tune the generator. Never lower a floor.
- [ ] **Step 2:** Run `npx vitest run api/__tests__/lottery-detector-property.test.ts`. Expect PASS. Then `npm run review`.
- [ ] **Step 3:** Commit: `test(lottery): Freeze the detector loop as an oracle with a property test`.

### Task 7: `createChainDetector`, `slice` mode

**Files:**
- Modify: `api/_lib/lottery-finder.ts`, `api/__tests__/lottery-finder.test.ts`

**Interfaces:**
- Produces, in `api/_lib/lottery-finder.ts`:

```ts
export type ChainDetectorConfig =
  | { mode: 'slice'; dte: number; oi: number; priorLastFireMs: number | null }
  | { mode: 'streaming'; dte: number; scanEndsMs: readonly number[];
      canFire?: (triggerMs: number) => boolean };     // Task 8; default () => true

export type ChainDetectorEvent =
  | { kind: 'fire'; fire: LotteryFire; entryProvisional: boolean }
  | { kind: 'entry'; fire: LotteryFire };  // Task 9: the same fire, re-made with this entry

export interface ChainDetector {
  push(tick: OptionTradeTick): ChainDetectorEvent[];
  expire(nowMs: number): ChainDetectorEvent[];     // Task 9; a no-op in slice mode
  finish(): ChainDetectorEvent[];
}
export function createChainDetector(config: ChainDetectorConfig): ChainDetector;
```

  An `entry` event carries the whole fire, with every field `detectChainFires` takes from the entry tick now taken from the new one, and every trigger field unchanged. That way Plan B can rewrite each entry-dependent column from one value. In `slice` mode:
  - the first pushed tick's spot is `spotAtFirst`;
  - the volume count runs from the first pushed tick;
  - the seed works as today: a tick blocks while `t − priorLastFireMs < 300_000`, including ticks before the seed;
  - a triggered fire waits for the next pushed tick as its entry, resolved before that tick is evaluated (call 5). `finish()` resolves a waiting fire with the trigger print.

  `detectChainFires` keeps its early returns (`dte > 7 || oi <= 0`, fewer than 5 ticks, and a first tick with no spot). It pushes every tick, calls `finish()`, keeps the `fire` events, then sets `alertSeq` and `minutesSincePrevFire` as today.

- [ ] **Step 1: Write the failing tests** in `lottery-finder.test.ts`, on `fireableStream()` and `makeTick`:
  - `createChainDetector slice: emits the fire on the tick after the trigger, not before`;
  - `slice: a trigger on the last tick resolves at finish() with the trigger print as entry`;
  - `slice: a tick exactly 300_000 ms after a fire fires; one at 299_999 does not` (Review Focus 1);
  - `slice: three ticks with one executedAt evict and count as detectChainFires does` (Review Focus 2);
  - `slice: an entry tick with price 0 cancels the waiting fire and restores the cooldown` (call 5).
- [ ] **Step 2:** Run `npx vitest run api/__tests__/lottery-finder.test.ts`. Expect FAIL.
- [ ] **Step 3:** Implement the stepper and rebuild `detectChainFires` on it.
- [ ] **Step 4:** Run `npx vitest run api/__tests__/lottery-finder.test.ts api/__tests__/lottery-detector-property.test.ts api/__tests__/detect-lottery-fires.test.ts`. Expect PASS, with every existing `lottery-finder.test.ts` test and the property test unchanged. Then `npm run review`.
- [ ] **Step 5:** Commit: `refactor(lottery): Run the detector as a stepper in slice mode`.

### Task 8: `streaming` mode and the cron's scan ends

**Files:**
- Modify: `api/_lib/lottery-finder.ts`, `api/_lib/lottery-tick-scan.ts`, `api/__tests__/lottery-tick-scan.test.ts`, `api/__tests__/lottery-detector-property.test.ts`, and `api/__tests__/lottery-finder.test.ts` (its `enrichFires` tests build `LotteryFire` literals, which gain `triggerVolToOiDay: null`)
- Create: `api/__tests__/lottery-chain-detector-streaming.test.ts`

- [ ] **Step 0 (the controller, before dispatching this task):** Run this read-only count in production, between 05:00 and 18:00 CT, and write the result in the SDD ledger:

  ```sql
  SELECT (alert_seq > 1) AS later_in_run, count(*)
  FROM lottery_finder_fires WHERE date >= '2026-10-01' GROUP BY 1
  ```

  If more than 1% of rows are `later_in_run`, stop. Owner decision 6 ("the cron's values", read as first-of-run) rests on "almost always the first of its run", so bring it back to the owner before this task (call 9).

**Interfaces:**
- Produces, in `lottery-tick-scan.ts`:
  - `export const SCAN_OFFSET_MS = 16_000;`
  - `export function cronScanEnds(date: string): number[]`: UTC milliseconds, ascending, for every minute from the open − 5 min through the close + 5 min, inclusive, plus `SCAN_OFFSET_MS`. It returns `[]` when `isTradingDay(date)` is false. The open is 09:30 ET (`CASH_OPEN_MIN_ET`), and the close is `getMarketCloseHourET(date)`, which is 16 or 13 (`src/data/marketHours.js`). It converts through `etWallClockToUtcIso` (`src/utils/timezone.js`). `getMarketCloseHourET` returns 16 on a weekend, so check `isTradingDay` first.
- Produces: `LotteryFire` gains `triggerVolToOiDay: number | null`. It is null in `slice` mode. `enrichFires` spreads it into `LotteryFireRecord` with no other change, and the cron's INSERT doesn't list it. The property test (Task 6) now compares against `oracle.map((f) => ({ ...f, triggerVolToOiDay: null }))`; the oracle file doesn't change.
- `streaming` mode, per chain-day, the spec's "Streaming semantics":
  - **Kept prints.** Every pushed tick with `size > 0` (call 3) and `price > 0` (the spec's kept print). The caller pushes only uncanceled prints, in `(executed_at, id)` order; the stepper drops the rest.
  - **OI.** The running maximum of non-null `openInterest` over the kept prints so far, the pre-spot ones included. No fire while it is ≤ 0 (call 4).
  - **The day count.** The sum of `size` over every kept print. It feeds the gate only for a tick inside the reach; outside the reach the gate sees 0.
  - **The start.** Prints before the first one with a usable spot (non-null, > 0) add to the day count and the OI only. The detector's window, its print count and its ticks start at that print.
  - **The cooldown.** A trigger at `t` is emitted only when:
    - (a) the stepper's own last emitted fire is at least 300,000 ms before `t`;
    - (b) `canFire(t)` is true.

    Every emitted fire starts (a) from its trigger, including one later dropped as `OUT_OF_UNIVERSE`, as the study's fires do. A trigger that (b) blocks starts nothing.
  - **The virtual slice.** `vscan` is the first of `scanEndsMs` at or after the trigger. The slice is every kept print of the chain with `vscan − 420_000 ≤ t ≤ trigger`, pre-spot ones included. It is read from a buffer of the chain's last 7 minutes of kept prints, kept apart from the detector's window; since `vscan ≥ trigger`, 7 minutes always suffice.
    - `triggerVolToOiCum` = the slice's size / OI.
    - `triggerVolToOiDay` = the day count / OI.
    - `spotAtFirst` = the spot of the first usable-spot print in the slice. The trigger print always qualifies.
    - `triggerVolToOiWindow`, `openInterest` and the window fields use the running OI.
  - **Sequence fields.** `alertSeq = 1` and `minutesSincePrevFire = 0` on every streaming fire.
  - **DTE.** Nothing fires when `dte > LOTTERY_SPEC_V4.dteMax`.

- [ ] **Step 1: Write the failing tests** in `lottery-chain-detector-streaming.test.ts`, on made-up ticks, a full-day `cronScanEnds('2026-11-04')` and a half-day `cronScanEnds('2026-11-27')`:
  - `streaming: pre-spot prints count toward the day gate but not the window or print count`;
  - `streaming: a gate-passing tick at 08:18:15 CT does not fire; one at 08:18:16 does` (reach start);
  - `streaming: on 2026-11-27 a tick at 12:06 CT does not fire` (Review Focus 5);
  - `streaming: with scanEndsMs [] (a holiday) a stream that passes every gate never fires`;
  - `streaming: a trigger 300_000 ms after the last emitted fire fires; one at 299_999 does not` (Review Focus 1);
  - `streaming: a chain whose first prints carry no OI fires only after one does, on the running maximum` (Review Focus 4);
  - `streaming: a size-0 print and a price-0 print are both dropped`;
  - `streaming: canFire false at the trigger emits nothing and starts no cooldown, and the next passing tick fires`;
  - `streaming: a fire classified OUT_OF_UNIVERSE still holds the cooldown`;
  - `streaming: triggerVolToOiCum, triggerVolToOiDay and spotAtFirst match a hand-worked case`. One chain has prints before the slice and inside it, one of those inside it coming before the chain's first usable spot, and the trigger at 10:02:41.300 gives `vscan` 10:03:16.000. Write the expected numbers into the test.
  - `streaming: alertSeq 1 and minutesSincePrevFire 0 on a second fire 5 min after the first`.

  In `lottery-tick-scan.test.ts`:
  - `cronScanEnds: a full day runs 08:25:16 → 15:05:16 CT, 401 ends`;
  - `cronScanEnds: a half day ends 12:05:16 CT`;
  - `cronScanEnds: a holiday and a Saturday give []`;
  - `cronScanEnds: 2026-10-30 (CDT) and 2026-11-04 (CST) both start at 08:25:16 CT` (Review Focus 5).
- [ ] **Step 2:** Run `npx vitest run api/__tests__/lottery-chain-detector-streaming.test.ts api/__tests__/lottery-tick-scan.test.ts`. Expect FAIL.
- [ ] **Step 3:** Implement `cronScanEnds` and `streaming` mode. Keep the window code shared with `slice` mode: one loop, two configs.
- [ ] **Step 4:** Run those tests together with `lottery-finder.test.ts` and `lottery-detector-property.test.ts`. Expect PASS. Then `npm run review`.
- [ ] **Step 5:** Commit: `feat(lottery): Add the detector's streaming mode and the cron's scan ends`.

### Task 9: The entry wait in `streaming` mode

**Files:**
- Modify: `api/_lib/lottery-finder.ts`, `api/__tests__/lottery-chain-detector-streaming.test.ts`

**Interfaces:**
- Produces: `export const ENTRY_WAIT_MS = 10_000;` and `export const ENTRY_REPLACE_CAP_MS = 60_000;`. In `streaming` mode:
  - `expire(nowMs)` emits a waiting fire as `{ kind: 'fire', entryProvisional: true }`, with the trigger print as its entry, once `nowMs − triggerMs >= ENTRY_WAIT_MS`;
  - after that, the chain's next pushed tick emits `{ kind: 'entry', fire }` when `tick time − trigger <= ENTRY_REPLACE_CAP_MS` (trade time, call 8). A later next tick emits nothing, and the provisional entry is final;
  - a waiting fire whose next print comes before `expire` is emitted with that entry, `entryProvisional: false`;
  - `finish()` emits a waiting fire with the trigger print, `entryProvisional: false`;
  - the cooldown runs from the trigger throughout.

- [ ] **Step 1: Write the failing tests**:
  - `streaming: the next print 4 s after the trigger is the entry, not provisional`;
  - `streaming: expire at trigger + 10 s emits a provisional fire with the trigger print`;
  - `streaming: expire at trigger + 9.999 s emits nothing`;
  - `streaming: a next print 45 s after the trigger emits one entry event, whose fire has the new entry and the same trigger fields`;
  - `streaming: a next print exactly 60_000 ms after the trigger emits the entry event`;
  - `streaming: a next print 61 s after the trigger emits no entry event` (Review Focus 3);
  - `streaming: a tick that passes every gate 3 s after a waiting trigger does not fire` (the cooldown holds while the fire is waiting);
  - `streaming: finish() emits a waiting fire with the trigger print` (Review Focus 3).
- [ ] **Step 2:** Run `npx vitest run api/__tests__/lottery-chain-detector-streaming.test.ts`. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx vitest run api/__tests__/lottery-chain-detector-streaming.test.ts api/__tests__/lottery-finder.test.ts api/__tests__/lottery-detector-property.test.ts`. Expect PASS. Then `npm run review`.
- [ ] **Step 5:** Commit: `feat(lottery): Add the streaming entry wait and the replacement cap`.

### Task 10: Parity with the study's `streaming_fires`

**Files:**
- Create:
  - `scripts/gen_streaming_parity_fixture.py`
  - `scripts/test_streaming_parity_fixture.py`
  - `api/__tests__/fixtures/lottery-streaming-parity.json`
  - `api/__tests__/lottery-streaming-parity.test.ts`
  - `scripts/streaming-parity-dump.ts`
  - `scripts/streaming_parity_check.py`
  - `scripts/test_streaming_parity_check.py`
  - `scripts/_lib/streaming-parity-cut.ts` and `scripts/_lib/streaming-parity-cut.test.ts`: the dump's print cut. `inCutStudy(root: string, dte: number): boolean` is ported from `in_cut`, with the ticker sets taken from `api/_lib/lottery-finder.ts`. The test checks `inCutStudy` against every row of the fixture's `inCut` table, so the port can't drift from Python;
- Modify:
  - `.github/workflows/ci.yml`: add `'api/__tests__/fixtures/lottery-streaming-parity.json'` to the `ml` job's path filter, beside `lottery-score-parity.json`, with a comment that `scripts/test_streaming_parity_fixture.py` reads it;
  - `tsconfig.scripts.json`: add `scripts/streaming-parity-dump.ts` to `include`, since it imports production logic (AUD-M32);
  - `scripts/_lib/gate-plan.mjs`: add `api/__tests__/lottery-streaming-parity.test.ts` to the rule whose pattern is `api/__tests__/fixtures/*.json`, since it reads the fixture with `readFileSync`. `scripts/_lib/streaming-parity-cut.test.ts` reads the same fixture, so it gets a rule with that pattern in the form the file's scripts rules use.
- Split at the commit line below:
  - first the fixture: 6 files, with `ci.yml` and the parity test's `gate-plan.mjs` entry;
  - then the tape run: 7 files, with the cut module, its test, `tsconfig.scripts.json` and the cut test's `gate-plan.mjs` rule.

**Interfaces:**
- `gen_streaming_parity_fixture.py` writes made-up prints in the 14-slot jsonl.gz form that `load_ws_jsonl_day` reads, `[ticker, chain, type, strike, expiry, execMs, price, size, und, side, iv, delta, gamma, oi]`, to a file in a fresh temporary directory. It loads them with `load_ws_jsonl_day(path, day)`, runs `streaming_fires(day, cron_scan_ends(day))` for 2026-11-04 and 2026-11-27, and writes `lottery-streaming-parity.json`:

```json
{ "inCut": [[root, dte, bool]], "days": [ { "date": "2026-11-04", "scanEndsMs": [...],
    "chains": [ { "chain": "...", "ticker": "...", "optionType": "C", "strike": 0, "expiry": "YYYY-MM-DD", "dte": 0,
                  "prints": [[execMs, price, size, spotOrNull, ivOrNull, deltaOrNull, gammaOrNull, oiOrNull, side]] } ],
    "fires": [ { "chain": "...", "triggerMs": 0, "entryMs": 0, "entryPrice": 0, "oi": 0,
                 "volToOiDay": 0, "mode": "A" } ] } ] }
```

  `prints` hold the raw generated prints, every line written to the jsonl.gz, before any filter. That way the TS side meets the size-0 and price-0 prints that `load_ws_jsonl_day` drops. `inCut` holds `[root, dte, in_cut(root, dte, frozenset())]` for every root in `LOTTERY_V3_TICKERS | LOTTERY_EXTENDED_TICKERS` and every DTE from 0 to 4. The Python `Fire.vol_to_oi_cum` is the day count / OI. It goes in as `volToOiDay`, which matches the spec's `trigger_vol_to_oi_day`. Each chain keeps one OI value on every print, so the study's whole-day maximum equals the running maximum.
- The made-up chains cover:
  - a plain Mode A fire;
  - pre-spot prints that carry the day count past 0.10;
  - gate-passing prints before the reach and after it;
  - two fires exactly 5 min apart;
  - a Mode B chain whose first fire is `OUT_OF_UNIVERSE` but holds the cooldown;
  - a size-0 print and a price-0 print;
  - the half day's end.
- `streaming-parity-dump.ts <tape.jsonl.gz> <out.json>` reads a saved tape (14-slot lines, gzip). It keeps exactly the prints `load_ws_jsonl_day` keeps:
  - the root is the ticker slot;
  - `in_cut(root, dte, frozenset())` holds. In `scripts/_cumvol_engine.py` that means a `LOTTERY_V3_TICKERS` name at 0 DTE, or a `LOTTERY_EXTENDED_TICKERS` name outside `_MODE_B_EXCLUDED` at 1–3 DTE, with nothing excluded, so RUTW stays in;
  - size > 0 and price > 0;
  - the execution time falls on the tape's ET day (`day_start_ms <= exec_ms < day_end_ms`, the loader's `off_date_rows` cut).

  Port `in_cut` and its sets by reading that file; the check script's Jaccard catches a mismatch. The dump runs each chain through `streaming` mode with `cronScanEnds(date)`, calling only `push` and `finish()`, never `expire`, because Python's entry is always the next print. It drops `OUT_OF_UNIVERSE` by `classifyMode`, and writes the same fire fields. It reads only the given file and writes only `<out.json>`: no database, no `.env` file.
- `streaming_parity_check.py --tape <tape> --ts <out.json> --out-dir <dir>` runs the Python side on the same tape and prints the fire-key Jaccard on `(chain, triggerMs)`, with each difference listed. `compare_fire_sets(py: list[dict], ts: list[dict]) -> dict` is pure and tested. Exit 0 when the sets are equal, 1 otherwise.

- [ ] **Step 1:** Write `scripts/test_streaming_parity_fixture.py::test_fixture_is_current`. It regenerates the fixture in memory and compares it to the committed JSON, and it must run in under 2 s. Run `PY -m pytest scripts/test_streaming_parity_fixture.py -q`. Expect FAIL (no generator).
- [ ] **Step 2:** Write the generator, run it once, then rerun the test. Expect PASS.
- [ ] **Step 3:** Write `lottery-streaming-parity.test.ts`:
  - `cronScanEnds matches the study's cron_scan_ends on both fixture days`;
  - `streaming mode reproduces every fixture fire`: chain, `triggerMs`, `entryMs`, `entryPrice`, `oi`, `volToOiDay` within 1e-12, and the mode after `classifyMode` on the fire's `spotAtFirst`. `vscan` isn't compared: `LotteryFire` doesn't carry it, and `cronScanEnds` is pinned by the test above;
  - `streaming mode emits no fire the fixture lacks`.

  Both tests call only `push` and `finish()`, never `expire`.

  Run `npx vitest run api/__tests__/lottery-streaming-parity.test.ts`. Expect PASS. Then `npm run review`.
- [ ] **Step 4:** Commit: `test(lottery): Pin streaming mode to the study's streaming_fires`.
- [ ] **Step 5:** Write `scripts/_lib/streaming-parity-cut.test.ts` and watch it fail. Then write the cut module, and run `npm run test:scripts -- scripts/_lib/streaming-parity-cut.test.ts` (expect PASS). Write `test_streaming_parity_check.py`: equal sets give Jaccard 1.0 and exit 0; one missing fire and one extra fire are both listed; an empty pair gives 1.0. Then write the two scripts. Run `PY -m pytest scripts/test_streaming_parity_check.py -q` (expect PASS), then `npm run review`.
- [ ] **Step 6:** Commit: `feat(scripts): Add the streaming parity run on saved tapes`.
- [ ] **Step 7: The by-hand run.** One command at a time, on the three saved tapes in `F:/dev/strike-calculator/docs/tmp/lottery-tapes/` (`tape-2026-10-26/27/28.jsonl.gz`). Run `npx tsx scripts/streaming-parity-dump.ts <tape> <out>`, then `PY scripts/streaming_parity_check.py`, with outputs under `docs/tmp/lottery-streaming-parity/` in the worktree. Write the three Jaccards and any differences in the SDD ledger.
  - First count, on each tape, the chains whose OI varies within the day or starts null. On 10-26 there are none: 0 of 2,853 chains. The study uses the whole-day maximum and the stepper the running one, so on such a chain a difference is the gap the spec expects (Phase 2, "OI"). Record it with its chain; it isn't a failure.
  - The bar is Jaccard 1.0 on all three, apart from those chains.
  - Any other difference stops the plan for a ruling: a float edge can be accepted with its evidence; a semantic one gets fixed in Tasks 8–9.
- [ ] **Step 8: Owner-read stop (Phase 2).** The message:
  - what the detector does today and with the stepper: the same fires in `slice` mode, and the study's fires in `streaming` mode;
  - one example: a trigger at 10:02:41.300 with `vscan` 10:03:16;
  - what goes wrong if it is wrong: the cron's fires change, or the service's fires drift from the study;
  - the property and parity results;
  - the diff of Tasks 6–10.

  Go on to Phase 3.

## Phase 3: the migration

### Task 11: Migration 220

**Files:**
- Modify: `api/_lib/db-migrations.ts`, `api/__tests__/db.test.ts`
- Create: `api/__tests__/lottery-fires-shadow-pglite.test.ts`

**Interfaces:**
- Produces: migration 220, with `statements: (sql) => [...]`, in this order:
  1. `SET LOCAL lock_timeout = '5s'`;
  2. `ALTER TABLE lottery_finder_fires ADD COLUMN IF NOT EXISTS trigger_vol_to_oi_day NUMERIC, ADD COLUMN IF NOT EXISTS entry_provisional BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS fills_pending TEXT[]`;
  3. `CREATE SEQUENCE IF NOT EXISTS lottery_finder_fires_shadow_id_seq`;
  4. `CREATE TABLE IF NOT EXISTS lottery_finder_fires_shadow (LIKE lottery_finder_fires INCLUDING ALL)`;
  5. `ALTER TABLE lottery_finder_fires_shadow ALTER COLUMN id SET DEFAULT nextval('lottery_finder_fires_shadow_id_seq')`;
  6. `ALTER SEQUENCE lottery_finder_fires_shadow_id_seq OWNED BY lottery_finder_fires_shadow.id`.

  The description names the spec and says what each column is for. `LIKE … INCLUDING ALL` copies the defaults, CHECKs, the generated `combined_score` and the indexes, with new names. It doesn't copy autovacuum settings (#199), which an empty table doesn't need.
- Produces: in `db.test.ts`, per `docs/LOCAL_DEV.md` "Adding a migration":
  - `{ id: 220 }` in the applied-ids mock;
  - `'#220: <description>'` in the expected output;
  - `mockSql` 800 → 807 (6 statements + 1);
  - `mockSql.transaction` 206 → 207, with both breakdown comments extended.

  If 220 is taken by the time this task runs, use the next free id and adjust the counts from the current file.

- [ ] **Step 1: Write the failing pglite test** `lottery-fires-shadow-pglite.test.ts`, on `PGlite`, `applyMigration` and `resetPublicSchema` from `api/__tests__/pglite-migrations.ts`:
  - **The migration list.** Collect every entry of the exported migration list whose statement texts name `lottery_finder_fires`, recording texts as `statementTexts` in `migration-209-pglite.test.ts` does. Add the prerequisites those need (for example #134 for `silent_boom_alerts`), and apply them in id order.
  - **An exception list.** A migration that can't run in pglite goes on it, with its reason, and the test fails if the list names an id that no longer needs it.
  - `the shadow table has the live table's columns and types`. Compare the `(attname, format_type(atttypid, atttypmod), attnotnull, attgenerated)` rows of both tables, with `attnum > 0 AND NOT attisdropped`, because #209 left dropped columns on the live table and `LIKE` doesn't copy them.
  - `the shadow table has the live table's indexes`. Compare each table's `pg_indexes.indexdef`, with the table and index names replaced by placeholders. It must include the unique index on `(option_chain_id, trigger_time_ct)` that `ON CONFLICT` relies on.
  - `shadow ids come from their own sequence`. Insert one minimal row into each table: both get id 1.
  - `the new columns default as specified`: `entry_provisional` is false, `trigger_vol_to_oi_day` and `fills_pending` are NULL.
  - `migration 220 is idempotent`: applying it twice raises nothing.
- [ ] **Step 2:** Run `npx vitest run api/__tests__/lottery-fires-shadow-pglite.test.ts`. Expect FAIL.
- [ ] **Step 3:** Add the migration and the `db.test.ts` updates.
- [ ] **Step 4:** Run `npx vitest run api/__tests__/lottery-fires-shadow-pglite.test.ts api/__tests__/db.test.ts` (expect PASS), then `npm run review`.
- [ ] **Step 5:** Commit: `feat(db): Add the streaming detector's columns and the shadow fires table`.
- [ ] **Step 6: Owner-read stop (Phase 3).** The message:
  - the three columns and the empty table, in plain words;
  - that the owner-only export (`api/lottery-export.ts`, `SELECT f.*`) gains the three columns, so the columns after them shift right by three;
  - what goes wrong if it is wrong: a failed migration or a broken insert;
  - the diff.

  After the yes: push after the close, then apply.

---

## Review log

- **Review 1 (spec-reviewer, opus, 2026-12-30 00:10 CT): revise, no blockers.** It found 13 issues (4 should-fix, 9 minor), all settled in the plan:
  - Phase 1 now cuts per-fire functions the service can call one fire at a time. That covers macro, `range_pos`, the direction gate with Take-It, GexBot, anchors, cluster, and the Take-It lookbacks with an `asOf`. The deadlines come from the context. The cron keeps its loops and its INSERT (call 1, Tasks 4–5).
  - The property generator now draws passing IV, delta and ask-share values and price-0 ticks, and Step 1b asserts coverage floors.
  - The OUT_OF_UNIVERSE test matches `totalFires` as the cron counts it.
  - The `alert_seq` count is the controller's Step 0 of Task 8, with a stop back to the owner (call 9).
  - The dump's universe now matches `load_ws_jsonl_day` (RUTW kept), and the fixture joins CI's `ml` filter. The dump script is type-checked. The gate rule is re-pointed, since there is no dry-run flag.
  - The pglite test uses `statementTexts`, filters dropped columns and compares indexes. `PreparedFire` scores are nullable. The `entry` event carries the whole fire.
  - New tests: a holiday, the streaming 299,999 ms cooldown, a replacement at exactly 60 s. `vscan` was dropped from the parity comparison.
  - The cap counts trade time; Plan B decides about arrival time (call 8). The by-hand run allows for chains whose OI varies.

- **Review 2 (spec-reviewer, opus, 2026-12-30 00:36 CT): revise, no blockers, no owner items.** It found 13 issues (4 should-fix, 9 minor), all settled. This was the last review the rule allows.
  - Task 8 now lists `lottery-finder.test.ts`, whose `LotteryFire` literals gain the new field. The oracle types its internals as `OracleFire`.
  - `lotteryTakeitLookbacks` takes the target table, as spec Phase 4 decided, so Plan B needn't reopen Phase 1.
  - The fixture holds the raw prints, before any filter, plus an `in_cut` table. The dump's cut lives in a tested module checked against that table. The dump also applies the ET-day cut and never calls `expire`.
  - The parity tests joined the gate rule for fixtures.
  - Test counts are recorded before Task 1, not hard-coded. The `finish()` coverage floor needs a unique last tick. The logger type comes from `./logger.js`.
  - The virtual slice reads its own 7-minute buffer of kept prints, pre-spot included, and the hand-worked case puts a pre-spot print inside it.
  - `PY` is the interpreter. Plan B pins the columns both writers share (call 1).
