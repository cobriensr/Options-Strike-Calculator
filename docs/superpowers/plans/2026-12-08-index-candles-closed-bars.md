# Index Candles: The Closed-Bar Rule Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every price-at-time lookup on `index_candles_1m` reads closed regular bars only, with the opening print inside the session's first minute, and the two `ml/` scripts stop querying the dropped `spx_candles_1m` view (spec Phases 5–6).

**Architecture:** The rule lives once, as a SQL function `index_price_at(symbol, day, t)` created by a migration. Every SQL caller (the lottery finder, the lottery-spot repair, `fetchSpxSpot`, Interval B/A) calls it in place of its own `timestamp <= t` subquery. The three readers that need a bar window or a past day's close apply the same rule in their own query or JS, where a bar counts once `timestamp + 1 minute <= t`:
- the `get_spx_candles` backtest clamp applies the time cutoff only, with no `market_time` filter;
- the Periscope grader also keeps only `market_time = 'r'` SPX bars;
- the pin settle also keeps only `market_time = 'r'` bars.

**Tech Stack:** TypeScript on Vercel Functions, Neon Postgres (`@neondatabase/serverless` tagged templates), Node `.mjs` scripts, Python (`ml/`), Vitest with pglite, pytest.

**Spec:** `docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md` (approved 2026-12-07): §6, §7 and decisions 3, 7 and 8. Plan 1 (`docs/superpowers/plans/2026-12-07-index-candles-schwab-live.md`, released 12-08) covered Phases 1–4. History (Phases 7–8) is `docs/superpowers/plans/2026-12-08-index-candles-history.md`.

**Rulings this plan makes** (the spec leaves them open, or the code moved since it was written):
- **The shared helper is a SQL function, not a TS fragment plus a `scripts/_lib` twin** (spec §6 says "a SQL fragment, plus its twin"). With a function, one definition serves `api/`, the `.mjs` scripts and every pglite test. It is plain SQL text, so it works with every test double (`neonOverPglite` and the bare `mockSql` mocks have no `sql.unsafe`), and there is no twin to drift. If this is wrong, a TS fragment and a twin replace it, and the six callers' SQL changes once more.
- **The function takes the day as an argument.** Each caller keeps its own day bound. Interval B/A keeps `a.expiry`, so a non-0DTE alert still gets no spot fill, as today.
- **The function also returns `price_at`, when the price was set:** the bar's close time, or 09:30:00 ET for the opening print. The spot repair's stale-bar check uses it.
- **`fetchSpxSpot`'s `asOf` becomes required.**
  - The branch with no time bound, which returned the day's latest bar of any `market_time`, goes.
  - `periscope-map.ts:355` and `gex-landscape.ts:438` always pass a time.
  - `periscope-strikes.ts:139` and `periscope-exposure.ts:119` leave `asOf` undefined on a live read with no `?time`/`?date` (`:105`, `:79`). They pass `asOf ?? new Date().toISOString()`. The live cron stores only closed bars, so "now" gives the same answer as today's latest-bar read.
- **The `get_spx_candles` backtest clamp** keeps bars that closed by `asOf` (`timestamp <= asOf − 60 s`). A window read gets no opening print: a backtest inside 09:30 ET sees no bars.
- **The grader's bar-close rule applies to SPX, ES and NQ alike,** because `clampToEod` is shared (`periscope-grader.ts:80-81`, applied at 518-528). A bar counts toward the day only if it closes by the EOD instant (15:00 CT). New grades take the ES and NQ EOD close from the 14:59 bar instead of the 15:00 bar. Stored grades stay as they are (decision 2).
- **The grader loads `r` SPX bars only.** That also narrows the pre-slot ATR window (`spxPriorCandles`, `grade-periscope-day.mjs:357-364, 419-421`). A re-grade of a pre-switch day's 08:30–08:59 CT slots computes ATR from fewer bars, or falls back to the fixed threshold. Post-switch days have no pre-market rows, so this makes old and new days alike.
- **The pin settle keeps its CT-date filter,** which its comment says defends against a mis-tagged `date` column. Its `<= TIME '15:00'` bound is replaced by `market_time = 'r'`.
- **Order with the history plan:** this plan runs first. The history plan's Task 2 moves `lottery-spot-repair.mjs`'s imports, and this plan's Task 3 rewrites its SQL. One implementer stream at a time, so the history worktree starts from a main that already has Task 3.
- **Phase 6 is only the two `ml/` scripts.** `get_spx_candles` (spec §7) shipped in Plan 1 Task 13. The scripts keep the dropped view's meaning: `index_candles_1m` with `symbol = 'SPX'` and every `market_time` (migration at `db-migrations.ts:3440-3444`).
- **Checked, not changed:**
  - `api/_lib/es-spx-basis.ts:178-225` already applies a closed-bar cutoff with `market_time = 'r'`.
  - The dark-pool same-minute join (spec §6) never needed pre-market index rows, because `off_lit_trades` stores prints only from 08:30 to 15:00 CT (`uw-stream/src/handlers/off_lit_trades.py:104`). On a half day, prints after the 12:00 CT close lose their level now that the cron writes no `po` rows. That is accepted: they are after-close prints.

## Global Constraints

- Execute in a new worktree off `origin/main`: `.worktrees/index-candles-closed-bars`, branch `fix/index-candles-closed-bars`. Line numbers below are from `6545c8431`.
- **The rule** (spec §6, decision 8): the price at `t` on day `D` is the close of the latest `market_time = 'r'` bar of `D` with `timestamp + interval '1 minute' <= t`. When no such bar exists and `t` is inside `D`'s first regular minute (`[09:30:00, 09:31:00)` ET), the price is the open of `D`'s 09:30 ET bar, if that bar is stored. Otherwise there is no price (NULL). Pre- and post-market rows are never used.
- **The function:** `index_price_at(p_symbol TEXT, p_day DATE, p_t TIMESTAMPTZ) RETURNS TABLE (price NUMERIC, price_at TIMESTAMPTZ)`, `LANGUAGE sql STABLE`, at most one row.
- **The migration** takes the next free id: 218 at `6545c8431`. Another session's work, such as the Neon night-sleep plan, may take it first, so re-check at execution.
- Stored lottery fires, grades and spots stay as they are (decision 2). The lottery-spot re-run is the history plan's Runbook step 6.
- No test touches a real database. Use pglite through `api/__tests__/pglite-migrations.ts` (`applyMigration`, `neonOverPglite`) or `vi.mock`.
- Every task ends green on `npm run review`, run from PowerShell at `F:\`, then commits by explicit path in the `commit` skill's format. Task 8 also runs `npm run review:ml`. Nothing is pushed by an implementer.

## Review Focus

1. **A lookup exactly on a minute boundary:** at `t = 10:05:00.000` ET, the 10:04 bar has just closed, so the answer is its close, never the 10:05 bar's. Test: Task 1, `takes the bar that closes exactly at t`.
2. **The first minute:**
   - `t = 09:30:00.000` and `09:30:59.999` give the 09:30 bar's open;
   - `09:31:00` gives that bar's close;
   - a missing 09:30 bar gives NULL for the whole first minute, never the 09:31 bar's open.
   - Test: Task 1, `opening print` cases.
3. **A pre-switch day with `pr` and `po` rows:**
   - before the open, the answer is NULL, not the 09:29 `pr` bar;
   - after the close, it is the 15:59 ET (14:59 CT) bar's close, not the 16:00 ET (15:00 CT) `po` bar.
   - Tests: Task 1; Task 7's pin settle and grader.
4. **A half day (13:00 ET close):** after the close, the answer is the 12:59 ET (11:59 CT) bar's close, and so is the pin settle and the grader's SPX EOD close. Tests: Task 1, `half day`; Task 7, the pin settle's `half day` case. The grader's half day rests on the script's `r` filter (Task 7). Release step 2 checks how the stored 2026-11-27 rows after 13:00 ET are tagged.
5. **The database session's time zone:** the function finds the day's open in ET whatever the session `TimeZone` is (UTC, or Asia/Tokyo as in the existing finder test). Test: Task 1, `describe.each` over two session zones.

## File Structure

| File | Change | Task |
|---|---|---|
| `api/_lib/db-migrations.ts`, `api/__tests__/db.test.ts` | migration: `index_price_at` | 1 |
| `api/__tests__/index-price-at-pglite.test.ts` (new) | the rule's truth table | 1 |
| `api/_lib/periscope-lottery-finder.ts` | live and backfill spot | 2 |
| `scripts/_lib/lottery-spot-repair.mjs` | the repair's spot and stale check | 3 |
| `api/_lib/periscope-query.ts` | `fetchSpxSpot` | 4 |
| `api/interval-ba-alerts.ts`, `api/interval-ba-feed.ts` | NULL spot fill | 5 |
| `api/_lib/db-claude-tools.ts` | backtest clamp | 6 |
| `api/_lib/periscope-grader.ts`, `scripts/grade-periscope-day.mjs`, `api/_lib/db-pin-setup.ts` | a past day's close | 7 |
| `ml/src/load_flow_alerts.py`, `ml/extract-iv-anomaly-leadership.py` | off the dropped view | 8 |

---

### Task 1: Migration: the `index_price_at` function

**Files:**
- Modify: `api/_lib/db-migrations.ts` (append the migration after #217 at `:6359`)
- Modify: `api/__tests__/db.test.ts` (the five updates CLAUDE.md lists: applied ids, expected output, `mockSql` total +2, `mockSql.transaction` total +1, the breakdown comments)
- Create: `api/__tests__/index-price-at-pglite.test.ts`

**Interfaces:**
- Produces: `index_price_at(p_symbol TEXT, p_day DATE, p_t TIMESTAMPTZ) RETURNS TABLE (price NUMERIC, price_at TIMESTAMPTZ)`. Callers use `(SELECT price FROM index_price_at(...))` or `LEFT JOIN LATERAL (SELECT price ... FROM index_price_at(...)) x ON TRUE`.

The migration is one `statements:` entry. The body is spec-fixed copy; write it as given, as a range predicate on `timestamp` so the `(symbol, date, timestamp)` unique index serves it:

```sql
CREATE OR REPLACE FUNCTION index_price_at(p_symbol TEXT, p_day DATE, p_t TIMESTAMPTZ)
RETURNS TABLE (price NUMERIC, price_at TIMESTAMPTZ)
LANGUAGE sql STABLE
AS $$
  SELECT b.px, b.px_at FROM (
    (SELECT c.close::numeric AS px, c.timestamp + interval '1 minute' AS px_at
       FROM index_candles_1m c
      WHERE c.symbol = p_symbol AND c.date = p_day AND c.market_time = 'r'
        AND c.timestamp >= (p_day + time '09:30') AT TIME ZONE 'America/New_York'
        AND c.timestamp <= p_t - interval '1 minute'
      ORDER BY c.timestamp DESC
      LIMIT 1)
    UNION ALL
    (SELECT c.open::numeric, c.timestamp
       FROM index_candles_1m c
      WHERE c.symbol = p_symbol AND c.date = p_day AND c.market_time = 'r'
        AND c.timestamp = (p_day + time '09:30') AT TIME ZONE 'America/New_York'
        AND p_t >= c.timestamp AND p_t < c.timestamp + interval '1 minute')
  ) b
  LIMIT 1
$$
```

The first branch's lower bound at the 09:30 ET open makes the two branches mutually exclusive by construction: a bar tagged `r` before the open is never a price. So the outer `LIMIT 1` with no `ORDER BY` is safe.

The description names the spec section and decision 8, and says the function is the one definition of the closed-bar rule.

Callers that bind JS values cast them, `${date}::date` and `${asOf}::timestamptz`, so the call resolves to this signature whatever type the driver sends.

- [ ] **Step 1: Write the failing test** `api/__tests__/index-price-at-pglite.test.ts`. Apply migrations `[52, 54, 112, 113, 114, <id>]` and seed SPX `r` bars plus a `pr` 09:29 bar and a `po` 16:00 ET bar on an EST full day, and SPX `r` bars on a half day (2026-11-27). Wrap the cases in `describe.each` over session `TimeZone` `'UTC'` and `'Asia/Tokyo'`.
  - `it('takes the bar that closes exactly at t')`: at 10:05:00.000 ET the answer is the 10:04 bar's close, with `price_at` 10:05:00 ET.
  - `it('never takes the forming bar')`: at 10:05:30 ET, the same answer.
  - `it('gives the opening print at 09:30:00.000 and 09:30:59.999 ET')`: the 09:30 bar's open, `price_at` 09:30:00 ET.
  - `it('gives the 09:30 close at 09:31:00 ET')`.
  - `it('gives no price in the first minute when the 09:30 bar is missing')`: 09:31 bar stored, 09:30 missing, `t` 09:30:30 gives zero rows.
  - `it('gives no price before the open')`: at 09:29:30 ET, with the `pr` 09:29 bar stored, zero rows.
  - `it('takes the last regular bar after the close')`: at 16:30 ET, the 15:59 bar's close, never the `po` bar.
  - `it('takes the last regular bar of a half day after its close')`: 2026-11-27 at 13:30 ET, the 12:59 bar's close.
  - `it('stays inside the given day')`: day D+1 at 09:29 ET gives zero rows even though D has bars.
  - `it('reads only the given symbol')`: an NDX bar at the same minute is never returned for `'SPX'`.
  - `it('never takes a regular-tagged bar before the open')`: an `r`-tagged 09:29 bar plus the 09:30 bar, `t` 09:30:30, gives the 09:30 bar's open.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/index-price-at-pglite.test.ts`. Expected: FAIL (function does not exist).
- [ ] **Step 3: Implement** the migration and the `db.test.ts` updates.
- [ ] **Step 4: Run** the new test and `npx vitest run api/__tests__/db.test.ts`. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(db): Add index_price_at, the closed-bar price lookup (migration <id>)`.

### Task 2: The lottery finder's spot

Decision 7: the live finder applies the rule too. The live crons stay paused on GEXBot data (`isUwTunedRulePausedForDay`), so live fires don't change until that pause lifts.

**Files:**
- Modify: `api/_lib/periscope-lottery-finder.ts:133-137` (`fetchCandidates`) and `:512-516` (`fetchAllCandidatesForExpiry`)
- Modify: `api/__tests__/periscope-lottery-spot-session-pglite.test.ts`
- Modify: `api/__tests__/periscope-lottery-finder.test.ts:572-598`. It pins the old subquery text for all four variants; re-pin it to the new text.

**Interfaces:**
- Consumes: `index_price_at` (Task 1).
- Both subqueries become `(SELECT price FROM index_price_at('SPX', (c.captured_at AT TIME ZONE 'America/New_York')::date, c.captured_at)) AS spot_at_event`. The `WHERE spot_at_event IS NOT NULL` filters at `:141` and `:520` stay.

- [ ] **Step 1: Update the tests.**
  - In the pglite test, add `<id>` to the applied migrations.
  - The fixture event is a put at strike 7000, and `applyPutFilter` (`periscope-lottery-types.ts:107`) passes only a spot of 7010 or more. So every expected spot below is at least 7010, and the test asserts it through `fires[0].spotAtEvent`.
  - Inside the existing `describe.each` (live `detectPutLottery` and backfill `detectPutLotteryAllForDate`), add:
    - `it('prices a slot from the last closed bar, not the forming one')`: bars at 10:04 (close 7020) and 10:05 (close 7040) ET, slot at 10:05:10 ET; the fire's spot is 7020.
    - `it('prices a 09:30:10 slot at the opening print')`: 09:30 bar open 7060, close 7080; the fire's spot is 7060.
    - `it('ignores pre-market bars')`: only a `pr` 09:29 bar, close 7050, slot at 09:30:10; no fire.
  - The existing same-day, hole-day and session-zone cases must still pass. Move any fixture that relied on the forming bar to the bar before it, keep its expected spot, and say so in the commit body.
  - In `periscope-lottery-finder.test.ts`, change the four pinned strings to the `index_price_at(...)` subquery.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/periscope-lottery-spot-session-pglite.test.ts`. Expected: FAIL on the new cases.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** that test and `npx vitest run api/__tests__/periscope-lottery-finder.test.ts`. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `fix(api): Price lottery-finder slots from closed bars`.

### Task 3: The lottery-spot repair's spot

**Files:**
- Modify: `scripts/_lib/lottery-spot-repair.mjs:154-162` (`planLotterySpots`), plus the header line that says "any market_time"
- Modify: `scripts/_lib/lottery-spot-repair-pglite.test.mjs` (the case at `:564`)

**Interfaces:**
- Consumes: `index_price_at` (Task 1).
- The lateral becomes `LEFT JOIN LATERAL (SELECT price, price_at FROM index_price_at('SPX', (f.fire_time AT TIME ZONE 'America/New_York')::date, f.fire_time)) bar ON TRUE`.
  - `new_spot = round(bar.price, 4)`.
  - `stale_bar` is `f.fire_time − bar.price_at > STALE_BAR_MINUTES` (5), the time since the price was set. Before, it measured from the bar's start.
  - The `stale_bar` entry's `bar_time` key (`lottery-spot-repair.mjs:124-127, 186-191`) is renamed `price_at` and holds the function's `price_at`. `lotterySpotLines` prints it as "price set more than 5 minutes before the fire" (was `:588`).
  - `no_bar` is unchanged when `bar.price` is NULL.

- [ ] **Step 1: Update the test.** Add `<id>` to its applied migrations.
  - Replace `'takes the bar of any market_time'` (`:564`) with `it('takes only closed regular bars')`: a `pr` bar and the forming `r` bar are both ignored, and the spot is the previous `r` bar's close.
  - Add `it('takes the opening print for a fire in the first minute')`.
  - Add `it('reports stale_bar from the time the price was set')`: a fire at 10:10:30 with the newest closed bar starting at 10:04 (price set at 10:05) is stale. With a bar starting at 10:05, it is not.
  - **Existing cases that change.** Move each fixture so the bar it expects is closed at the fire, keep its expected value, and say so in the commit body:
    - `uses the same-day bar…` (`:528`): its fires at 13:33:30Z and 13:34:00Z took the forming bar;
    - `lists a fire whose bar is more than 5 minutes older` (`:657`): bar 13:30, fires 13:30:30, 13:35:00 and 13:35:01. Re-time it against `price_at`. The 13:30:30 fire now gets the opening print, and staleness counts from 13:31.
  - Check every other case for a fire inside its bar's own minute.
- [ ] **Step 2: Run:** `npm run test:scripts -- scripts/_lib/lottery-spot-repair-pglite.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `fix(scripts): Correct lottery spots from closed bars`.

### Task 4: `fetchSpxSpot`

**Files:**
- Modify: `api/_lib/periscope-query.ts:30-60` and its header line `:11`
- Modify: `api/periscope-strikes.ts:139` and `api/periscope-exposure.ts:119`: pass `asOf ?? new Date().toISOString()`
- Modify: `api/__tests__/periscope-query.test.ts`, which calls `fetchSpxSpot('2026-05-18')` with one argument at `:75, 80, 105, 118, 124`
- Modify: `api/__tests__/periscope-strikes.test.ts` and `api/__tests__/periscope-exposure.test.ts`

**Interfaces:**
- Consumes: `index_price_at` (Task 1).
- Produces: `fetchSpxSpot(date: string, asOf: string): Promise<number | null>`, now with `asOf` required.
  - The query is `SELECT price AS close FROM index_price_at('SPX', ${date}::date, ${asOf}::timestamptz)`. The `close` alias keeps the row shape the four endpoint tests already queue (`[{ close: '7515' }]`).
  - The finite and greater-than-0 check stays.

- [ ] **Step 1: Update the tests.**
  - `periscope-query.test.ts`:
    - asserts the template contains `index_price_at('SPX'` and binds `[date, asOf]`;
    - gives every call an `asOf`;
    - `it('returns null when the lookup finds no price')` (empty rows);
    - `it('returns null for a non-positive price')`;
    - remove the no-`asOf` case.
  - Strikes and exposure: `it('reads the live spot at the current time when no time is given')`, with fake timers, asserts the spot read binds the current ISO time.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/periscope-query.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The new docstring says: the price at `asOf` under the closed-bar rule, NULL before the open, and the opening print inside 09:30 ET.
- [ ] **Step 4: Run** it plus `periscope-map`, `gex-landscape`, `periscope-strikes` and `periscope-exposure` tests. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `fix(api): Read the Periscope spot from closed bars`.

### Task 5: Interval B/A's NULL spot fill

**Files:**
- Modify: `api/interval-ba-alerts.ts:225,253` and `api/interval-ba-feed.ts:300,356`, four copies of the same lateral
- Modify: `api/__tests__/interval-ba-alerts.test.ts` (`:262`) and `api/__tests__/interval-ba-feed.test.ts` (`:336`)

**Interfaces:**
- Consumes: `index_price_at` (Task 1).
- Each lateral becomes `LEFT JOIN LATERAL (SELECT price AS close FROM index_price_at('SPX', a.expiry, a.fired_at) WHERE a.ticker = 'SPXW') spx ON TRUE`. `a.expiry` is a `DATE` and `a.fired_at` a `TIMESTAMPTZ`, so no cast is needed.
- The `COALESCE(a.underlying_price, spx.close)` expressions and the feed's `effective_spot` alias stay as they are.

- [ ] **Step 1: Update both tests.** They assert the template contains `index_price_at('SPX', a.expiry, a.fired_at)` and `a.ticker = 'SPXW'`, and no longer contains `c.timestamp <= a.fired_at`. Keep the `COALESCE(a.underlying_price` and `effective_spot AS underlying_price` assertions.
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement** all four copies.
- [ ] **Step 4: Run** both. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `fix(api): Fill Interval B/A spots from closed bars`.

### Task 6: The `get_spx_candles` backtest clamp

**Files:**
- Modify: `api/_lib/db-claude-tools.ts` (the `get_spx_candles` case, about `:245`)
- Modify: `api/__tests__/claude-tools.test.ts`

**Interfaces:**
- Produces: a module-private `closedBarCutoff(asOf: string | undefined): string | undefined`.
  - It returns the ISO string of `asOf − 60_000 ms`.
  - It returns `undefined` for `undefined`, and `asOf` itself when that doesn't parse.
- The case becomes `effectiveTo = clampToAsOf(inp.to, closedBarCutoff(asOf))`. `getSpxCandles` and its `timestamp <= to` predicates (`:75`, `:99`) don't change.

- [ ] **Step 1: Write the failing tests.**
  - `it('clamps a backtest candle window to bars closed by asOf')`: `asOf` `2026-12-03T15:05:30.000Z` binds `to` `2026-12-03T15:04:30.000Z`.
  - `it('clamps a later supplied to the same way')`.
  - `it('leaves a live request without asOf unclamped')`.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/claude-tools.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `fix(api): Give backtest candle reads closed bars only`.

### Task 7: A past day's close (the grader pair and the pin settle)

**Files:**
- Modify: `scripts/grade-periscope-day.mjs:150-158` (`loadSpxCandles`: add `AND market_time = 'r'`)
- Modify: `api/_lib/periscope-grader.ts:80-81` (`clampToEod`), `:447` (the trade loop's break) and `:543-549` (the EOD close)
- Modify: `api/_lib/db-pin-setup.ts:210-217` (the settle)
- Modify: `api/__tests__/periscope-grader.test.ts`, `api/__tests__/db-pin-setup-pglite.test.ts` and, if it asserts the settle SQL, `api/__tests__/endpoint-pin-setup-status.test.ts`

**Interfaces:**
- Produces: in `periscope-grader.ts`, `closesBy(c: Candle, at: Date): boolean`, true when `c.ts.getTime() + 60_000 <= at.getTime()`. All three places use it:
  - `clampToEod` keeps the candles that close by the EOD;
  - the trade loop breaks at the first that doesn't;
  - the EOD close is the last SPX candle that does.
- The settle query keeps `symbol = 'SPX'` and the CT-date filter. It replaces `(timestamp AT TIME ZONE 'US/Central')::time <= TIME '15:00'` with `market_time = 'r'`.

- [ ] **Step 1: Write the failing tests.**
  - Grader:
    - **move every fixture bar at `hourCT: 15, minute: 0` to 14:59 CT and keep its expected values.** There are 35 of them (`grep -c "hourCT: 15, minute: 0"`), `openThenEod` (`:99-103`) among them. A failure after the move is a real change to explain, never a reason to edit an expected value;
    - add `it('does not take a bar starting at 15:00 CT as the EOD close')`;
    - add `it('drops ES and NQ bars that close after the EOD')`.
    - The pure grader gets no `market_time`, so it can't see the half-day case. Review Focus 4's grader half is guarded by `grade-periscope-day.mjs`'s `r` filter and the review; the pin settle's pglite case tests the same rule against real rows.
  - Pin settle, pglite: apply `[52, 54, 112, 113, 114]` plus the file's own migrations.
    - `it('settles on the last regular bar, not the 15:00 post-market bar')`;
    - `it('settles a half day on its last regular bar')`;
    - `it('gives a null settle with no regular bars')`.
- [ ] **Step 2: Run** `npx vitest run api/__tests__/periscope-grader.test.ts api/__tests__/db-pin-setup-pglite.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the three files.
  - `grade-periscope-day.mjs` connects to the database when it loads and has no test of its own (`scripts/_lib/grade-periscope-day.test.ts` covers only its pure helpers).
  - Its one-line filter is covered by the review, not by a test. That is a ruling. If it's wrong, the fix is to extract `loadSpxCandles` into `scripts/_lib` and test it there.
- [ ] **Step 4: Run** the tests plus `api/__tests__/endpoint-pin-setup-status.test.ts`. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `fix(api): Take a past day's close from its last regular bar`.

### Task 8: The two `ml/` scripts read `index_candles_1m`

**Files:**
- Modify: `ml/src/load_flow_alerts.py:156` (the query), plus the docstring at `:6` and the warning text at `:164`
- Modify: `ml/extract-iv-anomaly-leadership.py:76`
- Create: `ml/tests/test_load_flow_alerts_spx_closes.py`

**Interfaces:** both queries become `FROM index_candles_1m WHERE symbol = 'SPX' AND <their existing time bounds>`, with the same columns and order. This is the dropped view's definition: all `market_time` values. Research lookups are out of scope (spec Non-goals), so `attach_forward_returns`' `merge_asof` stays as it is.

- [ ] **Step 1: Write the failing test** `test_load_spx_1m_closes_reads_index_candles`.
  - Monkeypatch `load_flow_alerts._engine` to a stub with `dispose()`, and `pd.read_sql_query` to capture the SQL and return an empty frame.
  - Assert the SQL contains `index_candles_1m` and `symbol = 'SPX'` and does not contain `spx_candles_1m`.
- [ ] **Step 2: Run:** `ml/.venv/Scripts/python -m pytest ml/tests/test_load_flow_alerts_spx_closes.py`. Expected: FAIL.
- [ ] **Step 3: Implement both files.**
  - `extract-iv-anomaly-leadership.py` is a one-off April extract with a hyphenated name that can't be imported, so it gets no test. That is a ruling. If it's wrong, the cost is one importlib-based test.
- [ ] **Step 4: Run** the test, then `npm run review:ml`. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `fix(ml): Read SPX closes from index_candles_1m`.

---

## Release steps (controller, each with the owner's OK)

1. **Push Task 1** (and this plan's docs commit if it is not on main yet) after 15:00 CT. Vercel builds. Nothing applies the migration, and no code calls the function yet.
2. **Apply the migration in production after the close.**
   - First check `schema_migrations` for other sessions' pending ids, because migrate applies all of them.
   - Read back on the last session, by hand:
     - `SELECT * FROM index_price_at('SPX', '<D>', '<D 09:30:10 ET>')` returns the 09:30 bar's open;
     - `'<D 10:05:10 ET>'` returns the 10:04 bar's close;
     - compare both with a direct `SELECT` of those rows.
   - Two read-only checks the plan's tests assume:
     - no stored `r` row starts before 09:30 ET or at or after the close;
     - 2026-11-27's rows after 13:00 ET are not tagged `r`.
     - Either one failing goes to the owner before step 3.
3. **Push Tasks 2–8 after 15:00 CT,** and only after step 2's read-back. Without the function in production, `fetchSpxSpot` and the Interval B/A reads would fail on every request.
4. **After the next session:**
   - The Periscope map, strikes and exposure endpoints and the Interval B/A feed answer with a spot. The live cron stores the 09:30 bar about 09:31:03–06 ET (decision 9), so expect no new `no_spot` after about 09:31:10 ET, and the 09:30 slot to show the opening print.
   - Sentry has no `function index_price_at` errors.
5. **Hand-off:** the history plan's Runbook step 6 (the lottery-spot re-run) needs Tasks 1 and 3 live and H1 done.

## Review history

- **12-08, spec-reviewer pass on this plan: "revise"** (1 blocker, 4 should-fix, 6 minor). Settled here:
  - strikes and exposure pass the current time on a live read, since `asOf` is required (finding 1);
  - the finder tests' spots clear the put filter, and the finder's text pins are re-pinned (2, 3);
  - every 15:00 CT grader fixture moves to 14:59 with its expected values kept, and the half-day guarantee is stated where it lives (4);
  - the repair's changed tests and its `price_at` key are named (5);
  - the function's two branches are mutually exclusive, and binds are cast (6);
  - the architecture's `market_time` wording, the ATR note, the 09:31 timing and the plan order (7, 8, 9, 11).
- **Finding 10 is for the owner:** on a half day, dark-pool prints after the 12:00 CT close lose their SPX level. This comes from the shipped switch (no `po` rows), not from this plan. The next half day is 2026-12-24. Left as it is unless the owner wants after-close levels.
