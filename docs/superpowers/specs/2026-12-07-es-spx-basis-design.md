# ES-SPX basis in the analyze context and the pre-market form

Status: draft, 2026-12-07, revised after spec reviews 1 (~11:35 CT), 2 (~12:05 CT) and 3. Phase 1 approved by the owner 2026-12-07 ~11:09 CT ("go with your pick on the overnight basis fix"). Since that approval, review 2 changed its previous-close source and review 3 changed its Cash Open from the 8:30 bar's open to its close (see Phase 1). Phase 2 approved by the owner 2026-12-07 ~16:25 CT: option A, with Claude changing only the prompt's basis lines (Open questions 2). Phases 3-4 wait on the owner.

## Goal

Stop comparing ES futures prices with SPX index prices as if they were the same instrument. Every place that sets an ES level beside an SPX price either converts the ES level by the measured ES-SPX basis or says it is in ES terms.

## Why

ES trades above SPX by its carry (interest minus dividends to expiry). Measured at the 8:30 CT open (ES front-month 1-min bar open minus the SPX 1-min candle open), 68 sessions from 2026-09-01 to 2026-12-07:

- mean +34.2 pts, median +33.6, range +3.5 to +71.4;
- it decays from about +60 after a quarterly roll to about +10 near expiry (ESZ6: 59.9-66.9 the week of 09-21; 7.4-13.3 the week of 11-30), then jumps back at the next roll;
- over 5 pts on 66 of 68 sessions.

Within a session the basis barely moves. Its same-minute close basis, every RTH minute of those 68 sessions (26,115 minutes, same contract only), sits this far from the 8:30 minute's close basis: p50 1.06, p90 3.37, p99 5.60, p99.9 7.04 pts. Measured from the 8:30 open basis instead, the spec review got p50 0.97, p90 3.03, p99 4.89. A single 8:30 bar gives a fair estimate of the session's basis. Against that session's median minute basis, the bar's open basis sits a mean 1.17 pts off (max 4.14, bias +0.61) and its close basis 1.36 (max 5.36). The median of the 8:30-8:34 closes does better, at 1.03 (max 4.29). Phase 1 uses the close (see Phase 1 for why).

All of these are measured on today's SPX candles, which are SPY bars times a live SPX/SPY ratio. That ratio is wrong at the session's final bar every day, and now and then mid-session (memory and recon: `docs/tmp/spx-candle-repair/ratio-cleanup/`). The final-minute basis is off the session median by a mean 3.5 pts and up to 34 on 11-20. Every basis reader below therefore takes a median, never a single minute at the close. The index-candles-schwab design (`.worktrees/index-candles-schwab`, `docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md`, not yet approved) replaces these candles with Schwab's real 1-minute SPX bars. Thresholds are re-measured on those bars before Phase 2 ships.

Four places get it wrong today:

1. **Overnight gap block** (`api/_lib/overnight-gap.ts`, fed by `fetchPreMarketContext` in `api/_lib/analyze-context-fetchers.ts`). The SPX "Cash Open" is compared with raw ES Globex high, low and VWAP:
   - the percentile at `overnight-gap.ts` ~L147 is `((cashOpen - gl) / globexRange) * 100`;
   - the VWAP distance at ~L171 and ~L216 is `cashOpen - gv`;
   - the levels come from ES `futures_bars` (`queryGlobex` in `api/cron/auto-prefill-premarket.ts`).

   The result, using the 8:30 open as the cash open: on 106 auto-filled days since June, 83% sit below the unconverted overnight VWAP and 59% print a negative percentile (e.g. "-27th percentile"). Below VWAP reads differently by gap side:
   - on a gap UP it prints "likely to fade" and adds OVERSHOOT +20 to the fill score;
   - on a gap DOWN it prints "likely to extend" and adds SUPPORTED −15.

   So most gap-up days read as fades and most gap-down days as extensions, whatever the night did. Converted by the 8:30 basis, every auto-filled day from 09-30 to 12-07 lands between the 0th and 100th percentile, and the ES 8:30 open sits within 0.5 pts of the Globex close.

   "Cash Open" is also not the open. It is `context.spx`, the live spot at analysis time (`analyze-context-fetchers.ts` ~L461, and again in the retry at `analyze-context.ts` ~L301-315).

   The retry's "Prev Close" is not the previous close either. It is `candles.previousClose`, which `fetchSPXCandles` takes from the open of the first premarket bar, at 03:00 CT (`spx-candles.ts` ~L335-339). Over 16 sessions from 11-13 to 12-07 that bar sat from 1.6 to 211.6 pts off the prior session's `outcomes.settlement` (11-20: 6965.99 against 7177.56). The same figure prints as `Previous Close` in the SPX candles block (`spx-candles.ts` ~L525-535) and draws the previous-close line on the GEX Target chart (`api/gex-target-history.ts` → `PriceChart.tsx` ~L438). The index-candles-schwab design already fixes that source (its §7, item 6). Phase 1 doesn't touch it, and its own fallback reads the settlement instead (see Phase 1).
2. **Futures block basis label** (`api/_lib/futures-context.ts` ~L166-175). It prints `ES-SPX Basis: +N pts (normal | slightly wide | STRESS)` from the absolute basis, with `<= 2` normal, `<= 5` slightly wide and `> 5` STRESS. Given the numbers above, it prints STRESS on nearly every analysis. The prompt (`analyze-prompts.ts` ~L799-802) says "Normal range: ±2 pts" and "Widening beyond ±5 pts signals liquidity stress — reduce confidence by one tier".
3. **Pre-market form gap preview** (`src/components/PreMarketInput.tsx` ~L180-190). It computes `globexClose - (prevClose ?? spxPrice)`, which is ES against SPX, so a flat night shows a gap of about +34 pts UP.
4. **Prior-day volume profile** (`api/_lib/volume-profile.ts`, `formatVolumeProfileForClaude`). It prints ES POC/VAH/VAL unconverted (the module comment says so on purpose). The prompt (`analyze-prompts.ts` ~L918-922) tells Claude to "Convert ES levels to SPX mentally using the ES/SPX basis (usually within 2-3 pts)" and to treat an ES POC within ±5 pts of an SPX gamma wall as compound support.

No data is derived from these blocks: no `ml/`, `scripts/`, `nightly/`, `sidecar/` or `build-features` code reads `pre_market_data` levels (grep of `globexHigh`/`globex_high`/`globexVwap`). So there is no data to backfill, and past analyses' responses can't be regenerated.

Two stored lessons encode the old block's readings, and both are active:
- `lessons` id 190 (from analysis 191, 2026-03-30): "EXTREME GAP DOWN … WITH ZERO FILL PROBABILITY + GLOBEX LOW OPEN … enter CCS at full size at market open".
- `lessons` id 211 (from analysis 209, 2026-04-02): "EXTREME OVERNIGHT GAP + LOW FILL PROBABILITY IS THE HIGHEST-CONVICTION EARLY SIGNAL … weighted as a PRIMARY directional signal … upgrade to HIGH confidence immediately".

Their Globex-low opens and low fill scores were read against unconverted ES levels. See Open questions.

## Phases

Each phase ships on its own, in this order. Phase 1 builds on batch B2c of the coverage work (`overnight-gap.ts` printed-figure labels and ordinal helper), so it starts after B2c lands on main.

### Phase 1 — overnight block in SPX terms (approved)

**The 8:30 prints.** A new module, `api/_lib/es-spx-basis.ts`, exports `readFirstMinute(sql, date, asOf?)`. It returns `{ spx830: number | null; es830: number | null }`, the closes of that session's 8:30 CT bars:
- `spx830` is the `close` of the `index_candles_1m` row with `symbol = 'SPX'`, `market_time = 'r'` and `timestamp = getETMarketOpenUtcIso(date)`.
- `es830` is the `close` of the `futures_bars` row with `symbol = 'ES'` and `ts` at the same instant.
- **Why the closes, not the opens.** Schwab's real SPX 8:30 bar opens on the index's first calculation, which still carries prior closes for stocks that haven't traded yet. On the 38 saved Schwab sessions (10-13 to 12-04):
  - its open sat a mean 7.0 pts (max 33.6) from the SPY-derived open, while its close sat a mean 1.3 (max 4.5) from the SPY-derived close;
  - the SPY-derived first-minute move matched ES's (mean 5.84 against 5.80 pts).

  Today's SPY-derived open is fine, but the index-candles-schwab switch would put that stale print into the basis and the gap. Both bars' closes are the same instant, after a minute of trading on both sides.

  The cost today is small. Against the session median, the 8:30 close basis errs by a mean 1.36 pts (max 5.36, bias +0.64), against 1.17 (max 4.14) for the open on today's candles.
- **Closed bars only.** With `asOf` set, a bar counts only if `ts + 1 minute <= asOf`, the closed-bar rule the index-candles-schwab design adopts. An "8:30 AM" entry (asOf 8:30:59) therefore sees neither bar; an 8:31 entry does.
- **Live timing.** The SPX 8:30 row is written at about 08:31:50 CT (`created_at`, every session since 10-27), and uw-stream writes the ES 8:30 bar when the minute closes. A live analysis before about 08:32 prints the missing-group lines below. The Schwab switch will change the SPX row's arrival time; its probe of 2026-12-07 measures it.
- `getETMarketOpenUtcIso` returning null (a bad date) gives both null.
- **Basis** = `es830 − spx830`, when both are present.

**One formatting call.** Today the block is formatted in `fetchPreMarketContext` (with `cashOpen = context.spx`), then formatted again by the retry in `analyze-context.ts` ~L301-315 when the first pass returned null and the candles carry a `previousClose` (tested at `analyze-context.test.ts` ~L3420-3537). Both use live spot. The new flow:
- `fetchPreMarketContext` stops formatting. It returns `preMarketRow`, the cone bounds as today, and `firstMinute` (the result of `readFirstMinute`).
- `analyze-context.ts` formats once, after the candles load, and passes the two 8:30 prints and `prevClose`. The retry is deleted.
- **`prevClose`** is `numOrUndef(context.prevClose)`, the client's Schwab previous close, when the client sends one. Otherwise it is `getPriorSettlement(analysisDate)`, a new reader in `api/_lib/db-analyses.ts` beside `saveOutcome`:
  - It returns `outcomes.settlement` for `priorTradingDay(analysisDate)` (`src/data/marketHours.ts`), or null when that row is missing.
  - `fetch-outcomes` writes the row at 20:25 and 21:25 UTC from the last of Schwab's 5-minute SPX bars (Schwab's daily bars only on its `?backfill=true` path), so it is there by the next morning.
  - The client gates its `prevClose` on `quotesMarketOpen` (`useComputedSignals.ts` ~L274), so pre-open and after-close runs take the settlement.
  - It never falls back to `candles.previousClose`, which is the 03:00 CT premarket open (see Why).
  - `analyze-context.ts` imports it through `./db.js` like its other db readers (`db.ts` re-exports `db-analyses.js`).
  - The read runs only when the client sent no value. A rejected read logs at error, goes to Sentry, and leaves `prevClose` null, which prints the "Previous close not available" line.
- The 8:30 read sits in its own try. A rejected query logs at error, goes to Sentry, and degrades to `{ spx830: null, es830: null }`. It no longer drops the whole block, which matters because the pre_market row read keeps its own try as today.

**What the block prints.** `formatOvernightForClaude({ preMarket, spx830, es830, prevClose, coneUpper, coneLower })` returns `{ text: string; complete: boolean } | null`. It returns null only when Globex high, low or close is missing, as today. The lines fall into four groups:

| Group | Lines | Needs |
|---|---|---|
| Levels and range | header, High/Low/Close/VWAP, Range, cone consumed, cone remaining | Globex H/L/C (the cone lines also need the cone) |
| Gap | `Cash Open (SPX 8:30 CT bar close): … \| Prev Close: … \| Gap: …`, gap size | `spx830` and `prevClose` |
| Position | the percentile in the range, distance from VWAP | `es830` |
| Reading | the VWAP reading (uses the gap side), the fill probability line, the gap-direction line | Gap and Position both |

- **Levels.** When both prints are present, high, low, close and VWAP are shifted down by the basis.
  - The header prints the basis to two decimals, the precision of the levels, so the printed basis reproduces every printed level (the printed-figure rule), e.g. `ES Overnight Session (Globex 5:00 PM – 8:30 AM CT), in SPX terms (ES − 10.14 pt basis at the 8:30 CT bar close):`.
  - Otherwise the levels print unshifted and the header says `in ES terms (8:30 basis unavailable; ES trades above SPX by its carry, so these levels are not comparable to SPX prices)` (wording added after the Phase 1 prompt review, 2026-12-07).
  - The range and the cone shares don't depend on the basis.
- **Position** is computed in ES terms: `(es830 − globexLow) / range` and `es830 − globexVwap`. This equals the SPX print against the shifted levels, so it needs only `es830`, and the printed figures match the SPX-terms levels when both prints are present.
  - In a block with the ES-terms header, the two lines name the price they read: `Open Position (ES 8:30 CT bar close):` and `Open vs VWAP (ES 8:30 CT bar close):`. A block with the SPX-terms header keeps `Open Position:` and `Open vs VWAP:`.
- **Cash Open** is `spx830` and prints as `Cash Open (SPX 8:30 CT bar close)`. It no longer comes from `context.spx`. The SPX candles block's `Open:` line prints the 8:30 bar's open, so the two differ by the first minute's move (a mean of about 6 pts).
- The percentile, the VWAP distance, their labels and the fill score keep their formulas and B2c's printed-figure reads. Only their inputs change.
- **Implication for 0DTE.** The `Implication for 0DTE:` header prints when at least one line under it prints.
  - The cone-remaining line belongs to Levels. It takes the `coneWidth > 0` guard the consumed line has (~L114); today's ~L256-262 lacks it, so a zero-width cone prints "0%" or "NaN%".
  - The gap-direction line belongs to Reading.
- **A missing group** prints one line instead:
  - `Cash open (SPX 8:30 CT bar) not available — gap lines omitted.`
  - `Previous close not available — gap lines omitted.`
  - `ES 8:30 CT bar not available — position and VWAP lines omitted.`
  - The Reading group needs no line of its own; the line for its missing input covers it.
- **The VWAP line without the Reading group.** Today the distance and its reading are one line, `Open vs VWAP: 1.0 pts below (Gap UP but open below VWAP — …)`. With the Gap group missing it prints the distance alone, `Open vs VWAP: 1.0 pts below`.
- **Row gaps stay as today.**
  - A null `globexVwap` drops the VWAP line, the VWAP distance and the VWAP fill factor.
  - A zero range drops the percentile line.
  - Both are properties of the Globex row, not of the 8:30 reads, so they don't affect `complete`.
- `complete` is true when the Gap group's inputs (`spx830`, `prevClose`) and the Position group's input (`es830`) are all present.
- **Unavailable list** (`analyze-context.ts` ~L395). When the block is null or `complete` is false, `Overnight Gap Analysis` stays in the list, so the prompt's missing-secondary-signal rule (`analyze-prompts.ts` ~L1106) still applies.
  - No `pre_market_data` row exists before the 8:30 auto-fill (`auto-prefill-premarket.ts` runs only past the cash open; the last hand save was 2026-08-03). So before 8:30 there is no block at all, as today.
  - From 8:30 until both 8:30 rows land, the block shows the levels in ES terms with the missing-group lines, and the list names the analysis as unavailable.

**Tests:**
- The conversion. With a 40 pt range, a +34 pt basis turns the old "-25th percentile, 35.0 pts below VWAP" into "60th percentile, 1.0 pts below VWAP".
- Both headers, and the two-decimal basis reproducing a shifted level.
- Each missing-group line, and `complete` for each combination.
- The closed-bar cutoff: an 8:30:59 asOf sees no 8:30 bar, and an 8:31:59 asOf sees it.
- `readFirstMinute`'s two lookups, with a fixture whose open differs from its close, so the close is shown to be read; and its null date.
- A rejected 8:30 read, asserting the error log, the Sentry capture and the range-only block.
- The Implication header with only one of its lines, and a zero-width cone.
- The single formatting call, replacing the retry tests:
  - the client's `prevClose` wins;
  - with none, `getPriorSettlement`'s value is used;
  - with neither, the "Previous close not available" line prints;
  - a rejected settlement read logs, captures and prints that line;
  - a fixture whose `candles.previousClose` differs from the settlement shows the settlement printed.
- `getPriorSettlement`: the prior trading day across a weekend and across a holiday; a missing row gives null.
- The VWAP line without the Reading group. A null VWAP and a zero range each leave `complete` true.
- The unavailable-list entry when `complete` is false.

`analyze-context.test.ts` queues mockSql in query order. The new 8:30 read shifts that order (vol_realized → cone_levels → pre_market_data → 8:30 bars). `getPriorSettlement` arrives through the test's `../_lib/db.js` mock factory (~L262-273), which gains `getPriorSettlement: vi.fn()`. It never touches mockSql, so each test sets its value on that mock.

### Phase 2 — futures basis label (approved: option A)

**The measurement.** Today the basis is `futures_snapshots.price` (the 5-min `fetch-futures-snapshot` cron, read at or before `asOf`, `futures-context.ts` ~L409-433) minus `context.spx` (the click-time quote rounded to whole points). The two prices are typically 1-7 minutes apart. Against the 8:30 basis, the share of minutes past a threshold grows fast with that lag (68 sessions, ES close at minute t vs SPX close at t+d):

| SPX lag | > 3.5 pts | > 6 pts |
|---|---|---|
| 0 min | 6.5% | 0.2% |
| 2 min | 28% | 12% |
| 5 min | 42% | 23% |
| 10 min | 54% | 33% |

So any label needs the current basis from same-minute bars. It also needs medians, so that one bad SPX minute can't move it.

`es-spx-basis.ts` adds two readers. Both pair SPX `market_time = 'r'` minutes with ES bars at the same `ts`, as `computeEsBasisChange5m` does in `api/_lib/gamma-detector.ts` (~L452-512), and take the basis as `esClose − spxClose`:
- **`readCurrentBasis(sql, asOf)`** is the median basis over the paired closed bars of the 5 minutes ending at `asOf`, plus its newest bar's minute. It is null with fewer than 3 pairs.
  - Closed bars only, Phase 1's rule: a bar counts when `ts + 1 min <= asOf`, so the window is bar starts in `(asOf − 6 min, asOf − 1 min]`. A replay then can't see a bar that was still open at `asOf`. It also counts one more SPX bar on a live run, whose newest SPX row lands about 1:50 after its minute.
  - The session's final minute, which today's candles get wrong, can't decide it.
  - On the 68 sessions, the raw final minute was past 6 pts from the reference on 16% of sessions; the median, on none.
- **`readOpeningBasis(sql, date, asOf?)`** is the median basis over the session's first 5 paired minutes (8:30-8:34 CT bars, closed by `asOf` under the same rule). It is null with fewer than 3 pairs. The third pair is the 8:32 bar, which lands at about 8:34-8:35 CT, so there is no reference before then.

Measured on the 68 sessions (09-01 to 12-07, 25,802 minutes after 8:34 CT), the 5-minute median against the 8:30-8:34 reference:
- p50 0.85 pts, p90 2.28, p99 4.48, p99.9 5.25;
- 2.4% of minutes past 3.5 pts and none past 6. Against the 8:30 open basis instead, 6.1% were past 3.5.
- Two sessions still read past 3.5 for most of the day, because the reference itself was off the session's level:
  - 10-01: 90% of minutes, reference 4.3 pts off;
  - 11-05: 54% of minutes, reference 3.6 pts off.

  No other session passed 5% of its minutes.

**My pick (A):** print the current basis and label it by its change since the opening reference, e.g. `ES-SPX Basis: +10.1 pts at 10:13 CT (8:30-8:34 CT reference +10.3, change -0.2: normal)`.
- The current basis and the reference print to one decimal, and the change is the difference of the two printed figures, so the line's own numbers add up (the printed-figure rule). The label reads that printed change.
- `|change| <= 3.5` normal, `<= 6` wide, `> 6` STRESS. **Re-measured 2026-12-07 on Schwab's real SPX bars and kept:** over 39 sessions (10-12 to 12-04, all ESZ6), 1.57% of minutes past 3.5 and none past 6 (max 5.03); today's candles gave 1.68% and none (max 5.74). Two sessions carry the wide share, 10-29 and 11-05, both real basis moves of about 3 pts from the reference. Report: `docs/tmp/es-spx-basis/2026-12-07/threshold-recheck.md`.
- With no opening reference, print the basis with a note instead of a label: `ES-SPX Basis: +10.1 pts at 8:33 CT (no 8:30-8:34 CT reference)`.
- With no current basis, omit the line instead of printing a lagged one.
- **Failure.** Both reads sit in their own try inside `formatFuturesForClaude` (`futures-context.ts` ~L505), which is async and already makes its own reads. A rejected read logs at error, goes to Sentry and omits the basis line; the rest of the futures block prints. A test asserts all three.

Options: (A) the pick; (B) the same-minute basis with no label; (C) leave as is.

**Ships with the prompt edit.** The prompt (`analyze-prompts.ts` ~L799-802) reads the label against an absolute band: "Normal range: ±2 pts", and "beyond ±5 pts … reduce confidence by one tier". The basis is past 5 pts on 66 of 68 sessions, so today the block prints STRESS on nearly every analysis and the prompt cuts confidence a tier on it. Pick A changes what normal, wide and STRESS mean, so those prompt lines must change in the same commit as the label and describe the change from the 8:30-8:34 reference. Under option B the label goes, and so do those lines' band and confidence rule. Option C keeps today's confidence cut. The prompt is owner text, so the edit is yours to make or to allow (Open questions 2). Phase 2's files then include `analyze-prompts.ts`, which also gets the analyze-prompt-reviewer. Changing the stable system text costs one prompt-cache miss.

### Phase 3 — pre-market form preview

- `GET /api/pre-market` (owner-only, `guardOwnerEndpoint`) returns `{ data, esSpxBasisPrevClose }`. The new field is a top-level sibling of `data`, not inside it. `data` is `null` before the 8:30 auto-fill writes a row, which is exactly when the form is used, so the basis must not depend on a row. `PreMarketData`, the stored and POST shape, is unchanged.
- `esSpxBasisPrevClose` is computed at read time:
  - **The prior session** is the latest date before the requested date that has SPX `market_time = 'r'` rows. This covers weekends, holidays and half days.
  - **The value** is `readSessionBasis(sql, priorSession)`, a new reader in `es-spx-basis.ts` that Phase 4 reuses. It is the median same-minute basis (`esClose − spxClose`) over that session's paired RTH minutes.
  - It is null with fewer than 30 pairs; a half day has about 210. It is also null unless every paired ES bar carries the same non-null `contract`. ES bars before late July 2026 have none, and every session since 09-01 has exactly one.
  - **Why a median, not the last minute.** Measured against the next session's 8:30 open basis on 66 same-contract days:

    | Prior-session reading | Mean error | p90 | Max |
    |---|---|---|---|
    | Session median | 1.37 pts (bias −0.38) | 3.0 | 4.6 |
    | Final minute | 3.7 pts | — | 34.7 |

    Most of the median's residual is a day of carry decay plus the 8:30 reference's own noise.
- **Roll day.** The front month is chosen once per CME session at the 17:00 CT open. `futures_front_month` holds it per product and trade date, a trade date being the Chicago date of `ts + 7 h`. So the Globex session that ends at the requested date's 8:30 has `trade_date` = the requested date, and the form's Globex close comes from that contract.
  - If the prior session's contract differs from `futures_front_month` for product `ES` and that trade date, the prior basis belongs to the other contract, so the value is null.
  - It is also null when that row is missing.
- The preview shows the implied SPX gap, `(globexClose − esSpxBasisPrevClose) − (prevClose ?? spxPrice)`, labeled "implied SPX gap". The `?? spxPrice` fallback is today's (`PreMarketInput.tsx` ~L182). It is hidden when the basis is null or when both `prevClose` and `spxPrice` are absent. The component reads the GET body with a cast today (`json.data as PreMarketData`, ~L92); it takes `esSpxBasisPrevClose` only when it is a finite number, else null.
- Guests never call this endpoint (`PreMarketInput.tsx` ~L17-20), so as designed guests stop seeing the preview. Today they see the wrong ES-against-SPX figure. Whether to keep it for guests is an owner question.
- Tests:
  - **The endpoint:**
    - a value with `data: null`, and a value with a row;
    - the half-day and weekend prior sessions;
    - nulls for the roll day, the missing front-month row, a NULL or mixed contract, and fewer than 30 pairs;
    - a session whose final minute is 30 pts off its other minutes, which returns the median;
    - a rejected basis query: `data` is still returned, the basis is null, and the error is logged and captured.
  - **The component:** the implied gap, with `prevClose` and with only `spxPrice`; hidden on a null or non-numeric basis, when both closes are absent, and for guests.

### Phase 4 — volume profile in SPX terms

- `formatVolumeProfileForClaude` prints each level in both units, e.g. `POC: 6912.25 ES (≈ 6878.1 SPX)`. It converts with `readSessionBasis` (Phase 3) for the RTH session the profile covers. When that returns null, the SPX figures are omitted with a note.
- **The fetch.** `formatVolumeProfileForClaude` is a pure formatter, so `fetchVolumeProfileBlock` (`analyze-context-fetchers.ts` ~L991-1004) reads the basis and passes it in. The read sits in its own try. A rejected read logs at error, goes to Sentry, and the block prints the ES figures with the note. Today one try wraps the whole block, so without its own try a basis failure would drop the block.
- `computeVolumeProfile` selects bars by UTC calendar day (`volume-profile.ts` ~L125-137). That window spans the 17:00 CT session open, so on a roll day it can hold two contracts (a pre-existing defect). When the window holds more than one `contract`, or any NULL one, the SPX figures are omitted with a note, and the ES figures print as today. On a roll day the note names both contracts and says the levels are mostly the outgoing contract's: the UTC day ends at 18:00 CT in standard time (19:00 in daylight time), so only its last one or two hours, from the 17:00 CT open, are the new contract's.
- Tests: the conversion, the mixed-contract omission, the missing-basis omission, and a rejected basis read (ES figures still print, the error is logged and captured).

## Files

- Phase 1, three commits (as built, 2026-12-07). The planned readers commit grew to seven files, so it split in two:
  1. The 8:30 CT first-minute reader, which nothing calls yet: `api/_lib/es-spx-basis.ts` (adds `readFirstMinute`), `api/__tests__/es-spx-basis.test.ts` and `api/__tests__/es-spx-basis-pglite.test.ts` (the 8:30 bar lookups on real Postgres, to the millisecond, for EDT and EST opens).
  2. The prior-settlement reader, which nothing calls yet: `api/_lib/db-analyses.ts` (`getPriorSettlement`), `api/_lib/db.ts` (the module header names it), `api/__tests__/db-analyses.test.ts` and `api/__tests__/db-analyses-pglite.test.ts` (new: the prior trading day across a weekend and a holiday, and the DECIMAL read as a number).
  3. The block, as one atomic commit of six files: `api/_lib/overnight-gap.ts`, `api/__tests__/overnight-gap.test.ts`, `api/_lib/analyze-context-fetchers.ts`, `api/__tests__/analyze-context-fetchers.test.ts`, `api/_lib/analyze-context.ts` and `api/__tests__/analyze-context.test.ts`. Changing `formatOvernightForClaude`'s inputs and return type breaks both callers' type-check until they change with it, so the five-file rule gives way.
  - As built, the 8:30 read runs through `withDbRetry(…, 2, 10_000)` at its call site in `fetchPreMarketContext`, as the pre-market read beside it does: nothing else bounds a hung request there. `es-spx-basis.ts` stays retry-free.
  - The ES-terms header and the two labeled position lines (Phase 1 above) were added after the analyze-prompt review.
- Phase 2, three commits (as built, 2026-12-07):
  1. The readers, which nothing calls yet: `api/_lib/es-spx-basis.ts` (new, `readCurrentBasis`, `readOpeningBasis`), `api/__tests__/es-spx-basis.test.ts` (new) and `api/__tests__/es-spx-basis-pglite.test.ts` (new, the readers' SQL on real Postgres). Phase 2 ships before Phase 1, so it creates the module.
  2. The label, as one atomic commit: `api/_lib/futures-context.ts`, `api/_lib/analyze-prompts.ts` (~L799-802, allowed by the owner 2026-12-07) and their tests. The basis no longer reads the click-time SPX quote, so `formatFuturesForClaude` loses its `spxPrice` parameter (`tsconfig.api.json` has `noUnusedParameters`), and its caller `fetchFuturesContext` (`api/_lib/analyze-context-fetchers.ts` ~L634) and the two tests that assert its arguments (`analyze-context-fetchers.test.ts` ~L412, `analyze-context.test.ts` ~L801-819) change with it. That is up to seven files, so the five-file rule gives way. As built it is eight: dropping the quote left `fetchFuturesContext`'s `context` parameter unused, so it went too, with its one call site in `api/_lib/analyze-context.ts`. It also carries the conversion note (~L920) and a no-basis-line bullet, allowed by the owner 2026-12-07 ~17:56 CT (Open questions 4), and a downward-change bullet (a change below -3.5 carries no direction), allowed by the owner 2026-12-07 ~17:58 CT.
  3. The worked examples: `api/_lib/analyze-calibration.ts` and `api/__tests__/analyze-calibration.test.ts`. Four few-shot passages read the raw basis size as a signal ("+29.5 pts = STRESS (>5 pts)"), which the new rules forbid; they are cut, as the DX fragments were in 2026-09. Allowed by the owner 2026-12-07 ~17:56 CT.
- Phase 3, three commits. Each type-checks alone, because the new response field is additive and the component ignores it until commit 3:
  1. `api/_lib/es-spx-basis.ts` (adds `readSessionBasis`) and `api/__tests__/es-spx-basis.test.ts`.
  2. `api/pre-market.ts` and `api/__tests__/pre-market.test.ts`.
  3. `src/components/PreMarketInput.tsx` and `src/__tests__/components/PreMarketInput.test.tsx`. There is no shared response type: the component reads the body inline.
- Phase 4: `api/_lib/volume-profile.ts`, `api/_lib/analyze-context-fetchers.ts` (`fetchVolumeProfileBlock`), their tests, and the conversion note in `api/_lib/analyze-prompts.ts` (~L920), which Phase 2 already points at the printed basis; Phase 4 points it at the SPX figures instead.

Phases 1, 2 and 4 change files the analyze-prompt-reviewer covers (`analyze-context*.ts`, `analyze-prompts.ts`), so each gets that review as well as the code review.

## Data dependencies

None new: no table, migration, env var or outside API. Reads only `futures_bars`, `index_candles_1m`, `futures_front_month` and `outcomes`. Both endpoints involved are owner-only (analyze, `/api/pre-market`), so the UW-derived futures data stays behind owner auth.

**Interaction with the index-candles-schwab design.** That design changes the SPX candles every reader here uses, and its fix for `fetchSPXCandles`' previous close touches `spx-candles.ts`, which this spec leaves alone. Neither blocks the other:
- Phase 1 reads the 8:30 bars' closes and `outcomes`, which exist either way. It reads closes because the real bars' open is the index's partly stale first calculation (measured in Phase 1).
- Phases 2-4 read medians, which a single bad minute can't move.
- Phase 2's thresholds are re-measured on Schwab's real bars before it ships. Those bars exist from 2026-10-12 in `docs/tmp/spx-candle-repair/schwab-1m/`, and the switch would provide them going forward.

## Thresholds and constants

- **Phase 1 opening basis:** the 8:30 CT 1-min bar closes (ES front month, SPX `market_time = 'r'`). Error against the session median: mean 1.36 pts, max 5.36, bias +0.64. The bar opens measured 1.17 / 4.14 on today's candles, but on Schwab's real bars the SPX open is the index's partly stale first calculation (see Phase 1).
- **Phase 2 reference:** the median same-minute basis over the 8:30-8:34 paired minutes, needing at least 3 pairs. Error against the session median: mean 1.03 pts, max 4.29.
- **Phase 2 current basis:** the median over the paired closed bars of the 5 minutes ending at `asOf`, needing at least 3 pairs.
- **Phase 2 thresholds:** 3.5 / 6 pts on the printed change from the reference. On 68 sessions of today's candles, 2.4% / 0% of minutes; re-measured on 39 sessions of Schwab bars, 1.57% / 0% (kept 2026-12-07).
- **Session basis (Phases 3 and 4):** the median over the session's paired RTH minutes. It needs at least 30 pairs and one non-null contract. Error against the next session's 8:30 open basis: mean 1.37 pts, p90 3.0, max 4.6.
- No new env var or flag.

## Open questions

Owner:

1. **The live "Previous Close"** (outside this spec's phases). The SPX candles block's `Previous Close` and gap line, and the GEX Target chart's previous-close line, show the 03:00 CT premarket open (off by up to 211 pts; see Why). The index-candles-schwab design fixes that source once it is approved and built. Fix it now on its own, or leave it to that design? Pick: now, as a small separate change to `fetchSPXCandles` that reads the prior settlement. It is wrong on every analysis today, and that design's item then shrinks to a check.
   - **Decided 2026-12-07 ~21:36 CT: every previous close uses the stored settlement (`getPriorSettlement`), and falls back to the prior session's last regular SPX bar only on a day with no settlement stored.** The index-candles-schwab plan's Task 6, already in progress in another session, makes the change in `fetchSPXCandles`, so that one fix covers the candles block and the GEX Target chart. Its planned source, the last regular bar, sat 2 to 5 pts from the settlement on most of 25 sessions (11-02 to 12-07) and up to 25.31 pts (11-20), so the candles block and the overnight block would have disagreed. The decision went to that session the same evening.
2. **The futures basis label and its prompt lines** (Phase 2, live today). **Decided 2026-12-07 ~16:25 CT: A, with Claude changing only those prompt lines.** The futures block prints STRESS on nearly every analysis (the basis is past 5 pts on 66 of 68 sessions), and the prompt (~L799-802) tells Claude to "reduce confidence by one tier" on it. Options:
   - (A) the change-from-reference label, with those prompt lines changed in the same commit to describe it;
   - (B) the current basis with no label, with the band and confidence rule removed from those lines;
   - (C) leave as is, which keeps the confidence cut.

   You rework the prompt, so the prompt edit is yours to make or to allow. Pick: A, with me changing only those lines. Its thresholds are re-measured first on the saved Schwab bars (from 10-12, `docs/tmp/spx-candle-repair/schwab-1m/`) as well as today's candles, so they hold on both sides of the Schwab switch; that needs no wait for the switch. If you'd rather edit the prompt yourself, Phase 2 ships with your edit.
3. **Lessons 190 and 211:** retire, re-check against the converted block, or keep. Both rest on Globex-low opens and low fill scores from the unconverted block. Pick: retire both when Phase 1 ships.
4. **Phases 3 and 4:** go with the designs above? The prompt's conversion note (~L918-922, "Convert ES levels to SPX mentally … usually within 2-3 pts") is wrong at any time of the quarter; once Phase 4 prints SPX figures it should point at them instead. Edit that note yourself, or let me change only it in Phase 4? Pick: yes to both phases, and I change only that note. **Note decided 2026-12-07 ~17:56 CT ("Clean all"):** Phase 2 rewrites it now to subtract the printed basis, together with the worked-example cuts (Files, Phase 2 commit 3). Phases 3 and 4 still wait on the owner.
5. **Guests and the form preview** (Phase 3). As designed, guests lose it. Keeping it means serving the prior-session basis from a guest-readable endpoint; the licensing rule allows owner-or-guest, and `/api/futures/snapshot` already serves a basis to guests. A guest's preview is client-side math on the fields they type (`PreMarketInput.tsx` ~L17-20); they can't load or save. Pick: let guests lose it for now. Keeping it needs a new guest-readable field, which can be added later if guests use the form.

Builder calls (mine, change if wrong):

- **Phase 1 uses the 8:30 bar closes.** This changed after your approval, which was for the opens. On Schwab's real bars the SPX open is the index's partly stale first calculation, a mean 7.0 pts (max 33.6) from today's SPY-derived open, so the Schwab switch would put that print into the basis and the gap. The closes cost 0.19 pts of mean error on today's candles (1.36 against 1.17). The closes beat a median of the first five minutes because they are available at about 08:32 (the median needs about 08:35) and measure nearly as well. Cash Open therefore differs from the candles block's `Open:` by the first minute's move. The overnight header labels its figure "at the 8:30 CT bar close"; Phase 2's reference is labeled "8:30-8:34".
- **Every other basis reading is a median**, because today's SPX candles are wrong at the close bar.
- **Phase 2's readers count closed bars only**, as Phase 1's does, so a replay at a given `asOf` sees what a live run saw.
- **Phase 2's change is the difference of the two printed figures**, and either read failing omits the line rather than printing it unlabeled, because an unlabeled line means "no reference" to Claude.
- **The prompt's premium line reads direction only above +3.5 pts** (owner, 2026-12-07 ~16:55 CT, "change as needed" on a side agent's note). The old line, "Persistent premium (ES > SPX fair value) = institutional demand for upside exposure", would read any small rise as upside demand. On 39 sessions of Schwab bars, 7.95% of minutes changed by +1 to +3.5 pts, none by more than +3.5, and 40% by less than -1: the reference sits a little above the day's level. So the line now applies to a "wide" or "STRESS" rise only and tells Claude to read no direction from a "normal" change. In that sample SPX's next 30 minutes ran with the sign of the change (+2 to +3.5: mean +3.6 pts, up 69%, but 5 sessions only; per-session correlation 0.39 over 39). That is a lead for a proper study, not a rule.
- **A missing print drops only the lines that need it**, instead of dropping the block.
- **Phase 1's previous-close fallback is `outcomes.settlement`**, not the candles' premarket open.
- **The roll check reads `futures_front_month`** for the requested trade date.
- **The volume profile's mixed-contract window is handled by omission**, not by changing its window (changing the window changes the profile itself).
