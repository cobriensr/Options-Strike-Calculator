# Lottery GEX Current-Reading Check Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** No Periscope lottery fire while the GEX feed is missing, late or bad at the fire time, and none on a strike row that a bad ladder wrote.

**Architecture:** Two rules in `api/_lib/periscope-lottery-finder.ts`. The strike rule lives in `fetchGexTarget`: one query returns the strike's latest `oi` row with a count of its ladder's non-zero `oi` rows. The feed check is a new `checkGexReadingCurrent`. A per-detector-call step object runs the feed check once per slot, just before the strike lookup, and logs and counts refusals.

**Tech Stack:** TypeScript (Vercel Functions), Neon over the tagged-template driver, vitest with pglite for real SQL, `vi.mock` for the mocked-SQL suite.

**Spec:** `docs/superpowers/specs/2026-12-31-lottery-gex-current-check-design.md`

## Global Constraints

- `MAX_LADDER_AGE_SEC = 300`, a top-level key of `PERISCOPE_LOTTERY_THRESHOLDS` (`api/_lib/periscope-lottery-types.ts`), next to `CALL` and `PUT`.
- A good ladder: at one `timestamp`, at least `GEX_TARGET_CONFIG.universeSize` (10) `gex_target_features` rows with `mode = 'oi'` and `gex_dollars <> 0`.
- d is the fire's ET date: `getETDateStr(fireTime)`.
- Current: G (the newest good ladder with `date = d` and `timestamp <= fireTime`) exists and `fireTime − G <= 300 s`.
- Feed reasons: `'no_good_ladder_today' | 'good_ladder_too_old'`. Strike reason: `'strike_row_bad_ladder'`.
- Metric: `periscope_lottery.gex_not_current`, via `Sentry.metrics.count(name, 1, { attributes: { reason, fire_type } })`, live detectors only. The `AllForDate` variants only log.
- The per-slot memo is a `Map` keyed `fireTime.getTime()`, created inside one detector call. Never module state (R1).
- No `math_version` filter anywhere (spec open question 4).
- No fallback for the strike: a bad-ladder or zero latest row gives no fire, even when G has a row for the strike (owner decision 4). The any-day lookup stays for rows from good ladders.
- A refusal is a correct no-fire: the detectors' cron status stays `success`.
- `.js` extensions on every relative import in `api/` and on `src/` files `api/` imports.
- No test touches a real database. Test data is made up.
- Trade math: `periscope-lottery-finder.ts` and `periscope-lottery-types.ts` are an owner read. Hold the branch until the owner says yes.

## Review Focus

1. **Driver types.** Neon returns `TIMESTAMPTZ` as a `Date` and a bigint `COUNT` as text. Cast the counts `::int` in SQL and still read them through `toNum`; read timestamps through `toDate`. The mocked tests feed both a string and a `Date` timestamp, and the count as a string (`'9'`).
2. **Exact edges.** A ladder stamped exactly at the fire is current at age 0. One stamped 1 ms after the fire is not seen.
3. **The memo holds the feed check only.** If the first candidate of a slot is refused by the strike rule, the second candidate of that slot still fires on its own good row, and the feed check runs once.
4. **Older good rows still answer.** A strike whose latest row is from an earlier good ladder of the same day, so not at G, still fires (the any-day lookup kept).
5. **Once per slot per call.** A refused slot with three candidates logs once and counts once in one detector call.

Each line has its test in the task that owns the code: Tasks 1 and 2 for 1, Task 2 for 2, Task 3 for 3, 4 and 5.

## Where the plan departs from the spec's text

- **Three commits, one push.** The spec calls Phase 1a "one commit". Here it is Tasks 1–3: each implementer commits on the branch, and the task review (`code-reviewer`) and its fix loop finish before the next task starts. All three ship in one push, after one owner read of the whole diff.
- **The 5-file rule is soft here.** Task 1 touches six files, four of them tests (spec Phase 1a).
- **The delete-span risk is smaller than the spec first said.** All 341 deleted fires are put fires, and the put filter refuses a fire with no entry price. `ws_option_trades` keeps 2 days (`WS_OPTION_TRADES_RETENTION_DAYS`); its oldest row was 2026-12-29 when read on 2026-12-31 at 17:20 CT. So a re-run over 2026-05-01 – 07-17 re-creates none today. It could if those days' trades were ever restored. The warning stays (owner decision 3), and its wording says this.
- **Not in this plan:** the spec's probe for "one UW response carries one `time`". The spec puts any fix in the writer; it is a follow-up for the owner.
- **The zero guard gets a test.** The spec calls the explicit zero check's mutant equivalent. Task 1 seeds a zero row inside a ladder with 10 non-zero rows, a case only a second `math_version` could make. Only the zero check refuses it, so the mutant is caught.
- **Two more files.** `api/__tests__/helpers/gex-ladder-pglite.ts` is a new seeding helper that the three pglite files share. The spec's six files become seven, plus the two Task 4 comments.

---

### Task 1: The strike rule in `fetchGexTarget`

**Files:**
- Modify: `api/_lib/periscope-lottery-finder.ts` (`fetchGexTarget`, its docblock's opening contract, `applyCallFilter`, `applyPutFilter`)
- Create: `api/__tests__/helpers/gex-ladder-pglite.ts`
- Create: `api/__tests__/periscope-lottery-current-check-pglite.test.ts`
- Modify: `api/__tests__/periscope-lottery-finder.test.ts`
- Modify: `api/__tests__/periscope-lottery-gex-zero-pglite.test.ts`
- Modify: `api/__tests__/periscope-lottery-spot-session-pglite.test.ts`

**Interfaces:**
- Produces:

```ts
export type GexTargetReading =
  | { kind: 'row'; gexDollars: number; callRatio: number; rowTs: Date }
  | { kind: 'none' }
  | { kind: 'bad_ladder'; rowTs: Date };
async function fetchGexTarget(strike: number, ts: Date): Promise<GexTargetReading>; // stays in the bottom export list
const GOOD_LADDER_MIN_NONZERO_OI_ROWS = GEX_TARGET_CONFIG.universeSize; // module-level, not exported

// api/__tests__/helpers/gex-ladder-pglite.ts
export interface LadderRow { strike: number; gex: number | string; callRatio?: number }
/**
 * One ladder at `at`: `rows` plus filler strikes (5000, 5005, …), so the
 * ladder holds exactly `nonZero` non-zero rows of `mode`. `date` is the
 * ET date of `at` unless `date` is given. Throws if `rows` alone has
 * more than `nonZero` non-zero rows.
 */
export async function seedLadder(
  pg: PGlite,
  opts: { at: string; nonZero: number; rows?: LadderRow[]; mode?: 'oi' | 'vol' | 'dir'; date?: string },
): Promise<void>;
```

- [ ] **Step 1: Rebase the branch onto `origin/main`.** In `.worktrees/lottery-gex-current-spec`: `git fetch origin && git rebase origin/main`. Expected: clean (on 2026-12-31 none of this plan's files differed between the branch base and `origin/main`).

- [ ] **Step 2: Write the helper and the failing strike-rule tests.**
  - Write `seedLadder` per its Interfaces block. It inserts with the columns `gexRow` in `periscope-lottery-gex-zero-pglite.test.ts` already uses (`date, timestamp, mode, math_version 'v1', strike, gex_dollars, call_ratio, dist_from_spot 0, spot_price 7050, minutes_after_noon_ct 0`). The ET date comes from `getETDateStr` (`src/utils/timezone.js`).
  - In the new `periscope-lottery-current-check-pglite.test.ts`, set up pglite exactly as `periscope-lottery-gex-zero-pglite.test.ts` does (same migrations and fixture tables). Add `describe('fetchGexTarget — the strike rule', …)` with `FIRE_AT = '2026-07-22T15:00:00.000Z'` and `STRIKE = 7000`:

```ts
it('gives bad_ladder when the latest row sits in a ladder with 9 non-zero oi rows, though an older good row lies under it', …)
  // seedLadder({ at: iso(FIRE_AT, -30), nonZero: 10, rows: [{ strike: 7000, gex: -5e8 }] })
  // seedLadder({ at: iso(FIRE_AT, -1),  nonZero: 9,  rows: [{ strike: 7000, gex: -6e8 }] })
  expect(await fetchGexTarget(7000, new Date(FIRE_AT)))
    .toEqual({ kind: 'bad_ladder', rowTs: new Date(iso(FIRE_AT, -1)) });
it('reads the same latest row when its ladder has 10 non-zero oi rows', …)
  // as above but nonZero: 10 at -1
  // → { kind: 'row', gexDollars: -6e8, callRatio: 0.8, rowTs: new Date(iso(FIRE_AT, -1)) }
it("counts only oi rows in the row's ladder", …)
  // at -1: oi nonZero 4 (incl. 7000), plus vol nonZero 10 and dir nonZero 10 at the same timestamp
  // → kind 'bad_ladder'
it('gives bad_ladder on a zero latest row, with an older good row under it', …)
  // good ladder at -30 with 7000 at -5e8; at -1 a ladder of 9 non-zero fillers plus { strike: 7000, gex: 0, callRatio: 0 }
  // → kind 'bad_ladder'
it('gives bad_ladder on a zero latest row even inside a ladder with 10 non-zero rows (the zero guard)', …)
  // at -1: nonZero 10 fillers plus { strike: 7000, gex: 0 } → kind 'bad_ladder'
it('reads a row from a good ladder 3 days old (the any-day lookup kept)', …) // → kind 'row'
it("counts the ladder on the row's own ET date, not the UTC date", …)
  // ladder at '2026-07-22T03:30:00.000Z' (23:30 EDT on 07-21), date '2026-07-21', nonZero 10 with 7000
  // fetchGexTarget(7000, new Date(FIRE_AT)) → kind 'row' with that rowTs
it('gives none when the strike has no oi row', …) // vol and dir rows only → { kind: 'none' }
```

  - In `periscope-lottery-finder.test.ts`, rewrite the `describe('fetchGexTarget', …)` cases to the new return:
    - A mocked row is `{ gex_dollars, call_ratio, timestamp, ladder_nonzero }`.
    - `ladder_nonzero: '9'` (text, as Neon sends a bigint) gives `bad_ladder`; `'10'` gives `row`.
    - A `Date` and an ISO string `timestamp` both give the same `rowTs`.
    - Each zero case in the `it.each` gives `{ kind: 'bad_ladder', … }`.
    - Empty gives `{ kind: 'none' }`.
    - A rejected query still rejects.
  - Delete the text-pin test `'reads the latest oi row at or before the fire from any day, with no zero or date filter'`. The behavior it guarded is now the pglite test "counts the ladder on the row's own ET date" plus the 3-day test.
  - Every other mocked GEX response in that file gains `timestamp` and `ladder_nonzero: 10`. Add a local helper `gexHit(gex: string, ratio: string | null, nonZero = 10)` for it.

- [ ] **Step 3: Run the new tests and watch them fail.**
  Run: `npx vitest run api/__tests__/periscope-lottery-current-check-pglite.test.ts api/__tests__/periscope-lottery-finder.test.ts`
  Expected: FAIL. `fetchGexTarget` still returns the raw row, and the 9-row cases still read a row.

- [ ] **Step 4: Implement the strike rule.**
  - `fetchGexTarget` runs one query:

```sql
WITH latest AS (
  SELECT date, timestamp, gex_dollars, call_ratio
  FROM gex_target_features
  WHERE strike = ${strike} AND mode = 'oi' AND timestamp <= ${ts}
  ORDER BY timestamp DESC
  LIMIT 1
)
SELECT latest.gex_dollars, latest.call_ratio, latest.timestamp,
       (SELECT COUNT(*)::int FROM gex_target_features l
         WHERE l.date = latest.date AND l.timestamp = latest.timestamp
           AND l.mode = 'oi' AND l.gex_dollars <> 0) AS ladder_nonzero
FROM latest
```

  - No row: `{ kind: 'none' }`.
  - `toNum(gex_dollars) === 0` or `toNum(ladder_nonzero) < GOOD_LADDER_MIN_NONZERO_OI_ROWS`: `{ kind: 'bad_ladder', rowTs }`.
  - Otherwise: `{ kind: 'row', gexDollars: toNum(gex_dollars), callRatio: toNum(call_ratio), rowTs: toDate(timestamp) }`.
  - Import `GEX_TARGET_CONFIG` from `'../../src/utils/gex-target/config.js'`.
  - `applyCallFilter` and `applyPutFilter`: `if (gex.kind !== 'row') return null;` then read `gex.gexDollars` / `gex.callRatio`. In the put gate, `callRatio === null` becomes unreachable. Keep the `Number.isNaN(callRatio) || Math.abs(callRatio) > 1` refusal, so `call_ratio` null still gives no fire.
  - Rewrite only the docblock's opening contract (what it returns, the count rule, the zero check kept as a guard, no fallback per owner decision 4). The "Known gap" section waits for Task 3.

- [ ] **Step 5: Re-seed the two pglite files the rule touches.**
  - `periscope-lottery-gex-zero-pglite.test.ts`:
    - `gexRow` writes `date` as the ET date (`getETDateStr`), and its comment no longer says "the lookup does not read it".
    - Every row a lookup case expects to read sits in a `seedLadder` with `nonZero: 10`.
    - `lookup()` returns `{ kind: 'row', gex, callRatio } | { kind: 'bad_ladder' } | { kind: 'none' }`, and the `toBeNull()` expectations become `bad_ladder` or `none` as fits.
    - Every "rejects" / "does not fire" detector case: the zero row sits in a ladder of 9 non-zero fillers at `iso(FIRE_AT, -1)`. A good ladder at `iso(FIRE_AT, -2)` holds the strike's real row with values that pass the gate. So the slot is current once Task 3 lands, and a build that steps back to the older row would fire. Rename cases whose names now lie (e.g. "whose only row is a zero row").
    - Every "fires" case: the strike row sits in a good ladder at `iso(FIRE_AT, -1)`.
  - `periscope-lottery-spot-session-pglite.test.ts`:
    - Replace its hand-made `gex_target_features` table with migrations 51, 55 and 58 (as the gex-zero file applies them).
    - `seedEvent` writes the strike's row with `seedLadder({ at: iso(-1), nonZero: 10, date: expiry, rows: [{ strike: 7000, gex: 500000000, callRatio: 0.8 }] })`. `expiry` is the event's ET date in every case of that file.

- [ ] **Step 6: Run the four files and the gate.**
  Run: `npx vitest run api/__tests__/periscope-lottery-current-check-pglite.test.ts api/__tests__/periscope-lottery-finder.test.ts api/__tests__/periscope-lottery-gex-zero-pglite.test.ts api/__tests__/periscope-lottery-spot-session-pglite.test.ts`, then `npm run review`.
  Expected: PASS, gate green.

- [ ] **Step 7: Mutants.** Each must fail a named test. Apply and undo each mutant with Edit (never `git restore` or `git checkout --`, which prompt):
  - drop the count (`< GOOD_LADDER_MIN_NONZERO_OI_ROWS` check) → "gives bad_ladder when the latest row sits in a ladder with 9…";
  - drop `l.mode = 'oi'` in the count → "counts only oi rows in the row's ladder";
  - count on `getETDateStr(ts)` instead of `latest.date` → "counts the ladder on the row's own ET date";
  - drop the explicit zero check → "…even inside a ladder with 10 non-zero rows (the zero guard)";
  - step back: `AND gex_dollars <> 0` in the `latest` WHERE → "gives bad_ladder on a zero latest row, with an older good row under it".

- [ ] **Step 8: Commit.** `fix(lottery): Refuse a strike row that a mostly-zero ladder wrote`, by path (the six files).

---

### Task 2: The feed check `checkGexReadingCurrent`

**Files:**
- Modify: `api/_lib/periscope-lottery-finder.ts` (new function and type, export list)
- Modify: `api/_lib/periscope-lottery-types.ts` (`MAX_LADDER_AGE_SEC: 300` and its comment: the 99% / 99.9% gap points 213 s / 366 s and the live-race room, from the spec's "The feed check")
- Modify: `api/__tests__/periscope-lottery-current-check-pglite.test.ts`
- Modify: `api/__tests__/periscope-lottery-finder.test.ts`

**Interfaces:**
- Consumes: `GOOD_LADDER_MIN_NONZERO_OI_ROWS` (Task 1).
- Produces:

```ts
export type GexReadingCheck =
  | { current: true; ladderTs: Date; ageSec: number }
  | { current: false; reason: 'no_good_ladder_today' | 'good_ladder_too_old'; ladderTs: Date | null; ageSec: number | null };
async function checkGexReadingCurrent(fireTime: Date): Promise<GexReadingCheck>; // in the bottom export list
```

- [ ] **Step 1: Write the failing tests.**
  - pglite, `describe('checkGexReadingCurrent — the newest good ladder on the fire\'s ET date, at most 300 s old', …)`, `FIRE_AT = '2026-07-22T15:00:00.000Z'`:

```ts
it("no_good_ladder_today when only the previous ET day has a good ladder", …)
  // good ladder at FIRE_AT − 1 day → { current: false, reason: 'no_good_ladder_today', ladderTs: null, ageSec: null }
it.each([[300, true], [301, false]])('a good ladder %i s old: current is %s', …)
  // false case → reason 'good_ladder_too_old', ladderTs set, ageSec 301
it('passes over a 9-row ladder 30 s before the fire for a good one 120 s before', …)
  // → { current: true, ladderTs: new Date(FIRE − 120 s), ageSec: 120 }
it('no_good_ladder_today when the day has only mostly-zero ladders', …) // three ladders, nonZero 4, 9, 1
it.each([[9, false], [10, true]])('%i non-zero oi rows at one timestamp: good is %s', …)
it('counts only oi rows', …) // oi nonZero 4 + vol 10 + dir 10 at FIRE − 60 s → no_good_ladder_today
it('ignores a good ladder after the fire', …)
  // good at FIRE − 600 s and at FIRE + 4 h → good_ladder_too_old, ladderTs FIRE − 600 s, ageSec 600
it('is current at age 0 for a ladder stamped exactly at the fire', …)
it('does not see a ladder stamped 1 ms after the fire', …) // only ladder at FIRE + 1 ms → no_good_ladder_today
it('does not count a good ladder at 23:59 ET the day before', …)
  // fire '2026-07-22T04:02:00.000Z' (00:02 EDT 07-22), good ladder '2026-07-22T03:59:00.000Z' (date '2026-07-21')
  // → no_good_ladder_today
```

  - Mocked, in `periscope-lottery-finder.test.ts`, `describe('checkGexReadingCurrent', …)`:
    - `[{ timestamp: '2026-05-18T18:42:12Z' }]` and `[{ timestamp: new Date('2026-05-18T18:42:12Z') }]` at fire `18:43:12Z` both give `{ current: true, ageSec: 60 }`.
    - `[]` gives `no_good_ladder_today`.
    - The bound values are `['2026-05-18', fire, 10]`: date, `timestamp <=` and the count, in the order the SQL interpolates them.
    - A rejected query rejects.
  - In the `'constants are locked'` describe: `expect(PERISCOPE_LOTTERY_THRESHOLDS.MAX_LADDER_AGE_SEC).toBe(300)`.

- [ ] **Step 2: Run them and watch them fail.** Same command as Task 1 Step 3. Expected: FAIL, `checkGexReadingCurrent` is not exported.

- [ ] **Step 3: Implement.** One query:

```sql
SELECT timestamp
FROM gex_target_features
WHERE date = ${getETDateStr(fireTime)}::date
  AND mode = 'oi'
  AND timestamp <= ${fireTime}
GROUP BY timestamp
HAVING COUNT(*) FILTER (WHERE gex_dollars <> 0) >= ${GOOD_LADDER_MIN_NONZERO_OI_ROWS}
ORDER BY timestamp DESC
LIMIT 1
```

  `ageSec = (fireTime.getTime() − toDate(row.timestamp).getTime()) / 1000`. The slot is current when `ageSec <= PERISCOPE_LOTTERY_THRESHOLDS.MAX_LADDER_AGE_SEC`.

- [ ] **Step 4: Run the two files and the gate.** Expected: PASS, gate green.

- [ ] **Step 5: Mutants.** Each must fail a named test; apply and undo each with Edit:
  - drop the `HAVING` → "9 non-zero oi rows … good is false";
  - drop the age limit → "a good ladder 301 s old";
  - drop the date bound → "does not count a good ladder at 23:59 ET the day before";
  - drop `timestamp <= fireTime` → "ignores a good ladder after the fire";
  - drop `mode = 'oi'` → "counts only oi rows".

- [ ] **Step 6: Commit.** `feat(lottery): Add the GEX feed check for Periscope lottery slots`, by path (four files).

---

### Task 3: Wire both rules into the four detectors, with logs, metric and docblock

**Files:**
- Modify: `api/_lib/periscope-lottery-finder.ts`
- Modify: `api/__tests__/periscope-lottery-finder.test.ts`
- Modify: `api/__tests__/periscope-lottery-current-check-pglite.test.ts`
- Modify: `api/__tests__/periscope-lottery-gex-zero-pglite.test.ts` (header text only)

**Interfaces:**
- Consumes: `fetchGexTarget` → `GexTargetReading` (Task 1); `checkGexReadingCurrent` → `GexReadingCheck` (Task 2).
- Produces (module-private):

```ts
/** One detector call's GEX-step state. Never module state (R1). */
interface GexStep {
  fireType: PeriscopeLotteryFireType;
  /** Live detectors count refusals in Sentry; the AllForDate variants only log. */
  live: boolean;
  /** Feed-check result per slot, keyed by fireTime.getTime(). */
  slotChecks: Map<number, GexReadingCheck>;
}
function newGexStep(fireType: PeriscopeLotteryFireType, live: boolean): GexStep;
/** The strike's reading at the slot, or null: slot not current, no row, or a bad-ladder row. */
async function readGexForCandidate(
  step: GexStep, strike: number, fireTime: Date,
): Promise<{ gexDollars: number; callRatio: number } | null>;
// applyCallFilter(c, expiry, step) and applyPutFilter(c, expiry, step)
```

- [ ] **Step 1: Write the failing tests.**
  - Mocked (`periscope-lottery-finder.test.ts`):
    - Add `vi.mock('../_lib/sentry.js', () => ({ Sentry: { metrics: { count: vi.fn() } } }))`, and clear it in `beforeEach`.
    - Every test whose candidate reaches the GEX step now queues a feed-check response before its GEX response. Use a helper `currentSlot(fireTime)` → `[{ timestamp: new Date(fireTime − 60 s) }]`.
    - The two `toHaveBeenCalledTimes(2)` "no GEX row" tests become 3.
    - New `describe('the GEX step — feed check, then the strike rule', …)`:

```ts
it('runs the feed check once per slot, not per candidate, with Date captured_at', …)
  // AllForDate, two candidates with distinct Date instances of the same instant;
  // the feed-check SQL (text contains 'HAVING') is called once
it('a candidate dropped by a cheaper filter costs no feed check', …) // strike <= spot → mockSql called once
it('a slot that is not current drops its candidates before the strike lookup', …) // feed [] → no GEX query, no fire
it('a strike refused by the strike rule does not poison its slot', …)
  // same slot, first candidate ladder_nonzero '9', second '10' → one feed query, second fires
it('a failed feed-check read throws from the detector', …)
it('a failed strike-rule read throws from the detector', …)
it.each([
  ['no_good_ladder_today', 'call_lottery'], ['good_ladder_too_old', 'call_lottery'], ['strike_row_bad_ladder', 'call_lottery'],
  ['no_good_ladder_today', 'put_lottery'],  ['good_ladder_too_old', 'put_lottery'],  ['strike_row_bad_ladder', 'put_lottery'],
])('a live %s refusal (%s) counts periscope_lottery.gex_not_current', …)
  expect(Sentry.metrics.count).toHaveBeenCalledWith(
    'periscope_lottery.gex_not_current', 1, { attributes: { reason, fire_type } });
it('an AllForDate refusal logs its reason but counts nothing', …)
  // logger.info called with objectContaining({ reason }); Sentry.metrics.count not called
it('a refused slot with three candidates logs once and counts once in one detector call', …)
```

  - pglite (`periscope-lottery-current-check-pglite.test.ts`), `describe.each` over the live put and `detectPutLotteryAllForDate(DAY, { includeGexbot: true })` (plus the call pair where named):
    - **Seeding.** Copy `seedPutEvent` / `seedCallEvent` from the gex-zero file into this file, with a slot argument. Each slot the test expects to be able to fire needs all of these, or it is dropped before the GEX step and the test proves nothing:
      - a closed SPX bar before the slot (`index_price_at` prices only bars that ended at least a minute before it);
      - a trade under $1 at the trade strike inside the slot's 5-minute entry window;
      - the strike's passing row in that slot's G ladder.

```ts
it('fires as before on a current slot whose strike row is good', …) // put and call controls
it("gives no fire when the fire's ET date has no good ladder, though the previous day's row passes both gates", …)
it('in one AllForDate call, fires only the current slot of two', …)
  // charm at 7000: 1000 → 3000 → 5000 at FIRE − 20 min, FIRE − 10 min, FIRE (equal deltas, so both
  // pass the day's top-5% cut); bars and trades for both slots; good ladders with 7000 at
  // FIRE − 16 min and FIRE − 1 min; FIRE − 10 min is 360 s past its G → only the FIRE slot fires
it('fires both slots when a good ladder sits 60 s before the earlier one (control)', …)
  // the same seed plus a good ladder with 7000 at FIRE − 11 min → two fires
it('fires a current slot on a strike row older than G (the any-day lookup kept)', …)
  // G at FIRE − 1 min without 7000; 7000's passing row in a good ladder at FIRE − 30 min → fires;
  // it.each also over a good ladder 3 days earlier
it('does not let a good ladder later in the day make an earlier slot current', …)
  // AllForDate: slot 10:40 ET with its bar and trade; the 10:30 ET ladder is good and holds 7000's
  // passing row; good ladders at 14:59 ET → no fire at 10:40
it('fires that 10:40 slot once a good ladder sits at 10:38 ET (control)', …)
```

- [ ] **Step 2: Run them and watch them fail.** Expected: FAIL. No feed-check query runs yet, and nothing is counted.

- [ ] **Step 3: Implement.**
  - `newGexStep` / `readGexForCandidate` per Interfaces. The detectors each create one step: the live ones with `live: true`, `AllForDate` with `live: false`. They pass it to `applyCallFilter` / `applyPutFilter`, which call `readGexForCandidate` where they now call `fetchGexTarget`.
  - On a memo miss whose check is not current, run `logger.info({ fireType, fireTime: fireTime.toISOString(), reason, ladderTs: ladderTs?.toISOString() ?? null, ageSec }, 'periscope lottery slot refused: GEX reading not current')`. If `live`, also count the metric. A memo hit logs and counts nothing.
  - On `bad_ladder`, run `logger.info({ fireType, fireTime: fireTime.toISOString(), reason: 'strike_row_bad_ladder', strike, rowTs: rowTs.toISOString() }, 'periscope lottery candidate refused: strike row from a bad ladder')`, and count it if `live`.
  - Direct imports: `logger` (`./logger.js`, default export) and `{ Sentry }` (`./sentry.js`).
  - Rewrite `fetchGexTarget`'s "Known gap" section:
    - It becomes "Closed by checkGexReadingCurrent and the strike rule", with the spec's gap table in short form, (a) to (f).
    - The "This must be closed before …" paragraph narrows to row (d): a backfill re-run must not cover 2026-05-01 – 07-17 (owner decision 3, 2026-12-31). Both rules pass for 337 of the 341 fires deleted on 2026-12-28 (the other 4 are `good_ladder_too_old`), so the re-run could re-create deleted fires if those days' option trades were ever restored. Today `ws_option_trades` keeps 2 days, so the put filter finds no entry price and no fire is written. The un-pause stays an owner decision.
  - Update the file header's step list (step 4 names the feed check).
  - The gex-zero pglite file's header follows the docblock.

- [ ] **Step 4: Run the four lottery files, then `npm run review`.** Expected: PASS, gate green.

- [ ] **Step 5: Mutants.** Each must fail a named test; apply and undo each with Edit:
  - key the memo on the `Date` → "once per slot … with Date captured_at";
  - memoize the strike reading with the slot → "does not poison its slot";
  - count in the AllForDate variants → "an AllForDate refusal … counts nothing";
  - skip the feed check → "fires only the current slot of two";
  - drop `timestamp <= fireTime` from the feed check → "does not let a good ladder later in the day…";
  - refuse a strike row older than G → "fires a current slot on a strike row older than G".

- [ ] **Step 6: Commit.** `fix(lottery): Refuse Periscope lottery fires on a stale or bad GEX reading`, by path (four files).

---

### Task 4: Comments that point at the gap (spec Phase 1b)

**Files:**
- Modify: `src/utils/uw-tuned-pause.ts` (the docblock paragraph "Before the Periscope lottery filters are un-paused, close the GEX lookup gap …")
- Modify: `scripts/refine_spy_qqq_and_oos.py` (the comment above `fetch_gex_target`)

- [ ] **Step 1: Edit both comments.**
  - `uw-tuned-pause.ts`: the gap at `fetchGexTarget` is closed by `checkGexReadingCurrent` and the strike rule. One part stays open: a backfill re-run over 2026-05-01 – 07-17 must not happen (owner decision, 2026-12-31), since it could re-create deleted fires if those days' trades were ever restored. The un-pause stays an owner decision.
  - The Python comment: a research copy of the live lookup with neither the feed check nor the strike rule, in which a `gex_dollars = 0` row counts.
- [ ] **Step 2: `npm run review`.** Expected: green. Review tier: none (comments only).
- [ ] **Step 3: Commit.** `docs(lottery): Say the GEX lookup gap is closed except the delete span`, by path. It ships in the same push as Tasks 1–3, never before.

---

### Task 5: Branch review, Astra, owner read, push

- [ ] **Step 1: Strict review.** Run `code-reviewer` on Sonnet over the whole branch since `origin/main`. Fix and re-review until `pass`.
- [ ] **Step 2: Astra.** In the worktree, after committing: `node .claude/scripts/astra-review.mjs diff`, with a 10-minute timeout. Then one `verifier` labels each claim; fix the `real` ones and `record` the labels.
- [ ] **Step 3: Owner read.** One message with:
  - what the lottery does today and what it will do, with one example (a 10:02:30 slot behind an all-zero 10:01 ladder: fires today on the 10:00 row; after the change, fires while 10:00 is under 300 s old and is refused at 10:05:01);
  - what goes wrong if the change is mistaken;
  - the diff of `periscope-lottery-finder.ts` and `periscope-lottery-types.ts`;
  - Task 6's headline numbers if they are in by then.

  Hold the branch until the owner says yes.
- [ ] **Step 4: Push on yes.** `git fetch origin && git rebase origin/main`. Re-run `npm run review` if the rebase touched an imported module; otherwise use the disjoint-rebase rule. Then `git push origin HEAD:main`.
  - Check that CI succeeds and that Vercel production reaches READY.
  - Add an "As built" note to the spec (Edit, status only).

---

### Task 6: What the rules remove from stored fires (spec Phase 2, read-only)

Runs once Task 3 passes review, in the first allowed window: a weekday 15:15–18:00 CT, or a weekend or market holiday 05:00–18:00 CT. It needs the built code, not the push, so its numbers can go with the owner read.

**Files (untracked):**
- Create: `.worktrees/lottery-gex-current-spec/docs/tmp/lottery-gex-current-2026-12-31/report.ts`
- Output: `F:/dev/strike-calculator/docs/tmp/lottery-gex-current-2026-12-31/` (the main checkout, so it outlives the worktree), with a copy of `report.ts`.

- [ ] **Step 1: Cost first.** EXPLAIN (Neon MCP `explain_sql_statement`, read-only) the `fetchGexTarget` query for one stored fire.
  - Under 200 ms: the report calls `fetchGexTarget` for every fire.
  - Slower: read each distinct strike's `oi` rows once and pick the latest at or before each fire in code. Then check that pick against `fetchGexTarget` on 200 random fires, which must agree exactly.
- [ ] **Step 2: Deleted fires.** Convert the local backup `F:/dev/strike-calculator/docs/tmp/p22-dryrun-2026-12-27/2026-12-28-zero-batch-periscope_lottery_fires.parquet` to JSON (`fire_type`, `fire_time`, `event_strike`) with `ml/.venv/Scripts/python.exe -I`, into the session scratchpad.
- [ ] **Step 3: Write and run `report.ts`.**
  - It loads `F:/dev/strike-calculator/.env.local` the way `scripts/backfill-periscope-lottery-fires.ts` does, and imports the finder from the worktree.
  - It runs `checkGexReadingCurrent` and the strike lookup on every `periscope_lottery_fires` row and on the 341 deleted fires.
  - It writes no row and runs at most 4 reads at a time.
  - It writes `report.md` and `report.json` with:
    - refused fires by reason, day and fire type, with their outcomes, set beside the spec's SQL figures (call 92 + 4, put 75);
    - the share of fires whose row isn't at G, and those rows' ages by fire type;
    - how many of the 341 pass both GEX rules, split by `fire_time < PERISCOPE_GEXBOT_CUTOVER` (70, the backfill's default reach) and the rest. Label it "pass both GEX rules": a re-run also needs those days' trades, which are gone, so it re-creates none today;
    - the cross-check of stored `gex_dollars` / `call_ratio` against today's row, with a relative tolerance of 1e-5.
- [ ] **Step 4: Report** the headline lines to the owner, with the file path.
