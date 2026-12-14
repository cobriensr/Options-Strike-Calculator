# Index candles on Schwab's real bars

**Status:** approved by the owner 2026-12-07 ("yeah go ahead"). Written 2026-12-05.
- **As built / released:** Phases 1–4 and decisions 6 and 9 are live. Migration #216 and its backup were applied on 2026-12-07. The live switch and the nightly settle were pushed on 2026-12-08 at 15:07 CT (`f399e90f5..28899052f`), so the first switched session is 2026-12-09. The plan is `docs/superpowers/plans/2026-12-07-index-candles-schwab-live.md`. Phases 5–6 (closed bars, `docs/superpowers/plans/2026-12-08-index-candles-closed-bars.md`) were finished on 2026-12-10. Phases 7–8 (the history tool, `docs/superpowers/plans/2026-12-08-index-candles-history.md`) were pushed on 2026-12-11 and run on production on 2026-12-13, from H1 at 05:05 CT through the §8 rebuilds at 23:05 CT. H2 left SPX 06-25 and 06-26 and seven NDX days unfitted; classify marked those `etf_live`. The manifests and backups are in the main checkout's `docs/tmp/spx-candle-repair/history/`. Decision 10 (the prior-session fallback ratio) was built on `fix/index-candles-schwab` and, after the owner's read and yes on 2026-12-11 (08:04 CT), pushed to `main` as cherry-picks of those commits (`e0d354a29..fc3143cf4`, ~08:06 CT; live on Vercel at 08:28 CT). The fallback has not run in production yet: no Schwab outage since.
- The 12-07 probe passed. Its numbers replace the old **[probe]** marks; see "Probe" below.
- The first spec review ("revise") is settled in this doc. Its two owner findings became decisions 6 and 7.
- The second review (12-07, "revise") is settled in this doc. Its owner finding became decision 8.
**Follows:** `docs/superpowers/specs/2026-11-24-spx-candle-placeholder-repair.md` (Follow-ups 1 and 2).
**Recon:** main checkout `docs/tmp/spx-candle-repair/ratio-cleanup/recon-2026-12-05.md` (read-only, main at 1add9ff83).

## Goal

Make `index_candles_1m`'s regular-session SPX and NDX bars Schwab's own 1-minute index bars, live and stored, instead of SPY/QQQ bars times a ratio. Clean up the days Schwab can no longer serve. Make history price lookups read closed bars only.

## Why

- **Live bars are estimates.** `api/cron/fetch-spx-candles-1m.ts` multiplies each UW SPY/QQQ bar by one Schwab `/quotes` ratio per run (`validateRatio`, lines 262-281: `lastPrice` index ÷ `lastPrice` ETF, checked only for > 0). Measured 11-27 (`docs/tmp/spx-candle-repair/tuning/wick-and-ratio-2026-11-27.txt`):
  - the close bar is wrong every session, because the ratio is taken after 15:00 against ETF after-hours trading (e.g. NDX 11-20 −158 pt);
  - the open bar was wrong on stale index quotes (NDX 100–987 pt, 05-19 → 07-22);
  - on 11-02 the `$NDX` quote froze for 39 minutes (+84 to +120 pt);
  - ETF wicks run past the official daily range on most days (SPX 93 of 113 live days, NDX 90 of 98).
- **Older live bars are partials.** Before 10-26 the live crons froze the still-forming bar (`DO NOTHING` plus a high-water mark), in both `index_candles_1m` and `etf_candles_1m`.
- **Schwab has the real bars.** `/pricehistory` serves 1-minute `$SPX`/`$NDX` bars for about 48 days. They match the official daily high and low. On 12-04 the SPX 14:59 bar closed at the official close (7297.07); NDX's was 0.54 pt off it (the Nasdaq closing cross lands after 15:00). Re-fetched weeks later, they are identical (390 of 390 bars on 10-20 and 11-25).
- **History lookups peek ahead.** Bars are stamped by their start. `timestamp <= t` picks the bar that is still forming at `t`, whose close comes up to 59 s later.

## Owner decisions

1. **11-27, history approach B:** re-map the live days that predate Schwab's window at one fitted ratio per day.
2. **11-27/28, keep live-decided records:** lottery fires and their spots, gamma fires, analyses and grades stay as they are. Rebuild only summaries and ranges.
3. **11-28, closed bars:** history price lookups read closed bars only. Then re-run the lottery-spot correction ("lets make a note of that or make sure that is what happens").
4. **12-05, approach 1:** Schwab's real bars are the record wherever they exist.
5. **12-05, live switch:** the live cron rolls over to Schwab's bars (option 3), subject to the 12-07 probe. No pre- or post-market index bars: "I don't really care about after hours bars so we can just roll over to whatever schwab makes available".
6. **12-05, revision log:** `index_candles_1m` keeps a log of every value a bar ever had, following the 11-07 rule for overwritten series ("Yes, keep a log").
7. **12-05, closed bars live too:** the closed-bar rule also applies to the live Periscope lottery finder ("Apply it live too"). This has no effect while the finder is paused on GEXBot data.
8. **12-07, the opening print:** for a time inside the session's first minute, the price is the first regular bar's open ("Opening print"). It came from the second review's finding 3 (§6).
9. **12-07, bars seconds after the close:** the live cron waits for the next minute to start, then fetches, so each bar is stored a few seconds after its close instead of 49–57 s ("yeah lets do that"). Added after the second review (§2.0).
10. **12-10, prior-session fallback ratio:** when there is no reference and /quotes gives no ratio, the fallback uses the prior session's ratio (latest 30 Schwab minutes before today and from the last 14 days, at least 5). Known error: the ETF's ex-dividend day. It came from 12-09, when Schwab answered 403 to every call from 08:30:48 to 09:07:04 CT, /quotes included, and no SPX or NDX row was stored for 37 minutes (§3).

## Goals, non-goals, anti-goals

- **Goals**
  - Every regular-session minute from 10-12 on, and every future session, is Schwab's bar.
  - Live readers get each Schwab bar a few seconds after its close (decision 9), instead of today's 49–57 s (see Facts). An ETF fallback covers a missing bar.
  - Days before 10-12 are final ETF bars times one fitted ratio per day, with wicks clipped to the official range.
  - Every row says where it came from.
  - One closed-bar rule for price-at-time lookups.
  - Every changed day's derived summaries are rebuilt.
- **Non-goals**
  - Pre- and post-market index bars. The cron stops writing them; old rows stay.
  - Re-deciding any live-decided record (decision 2).
  - Research scripts' lookups.
  - Schwab's streaming API.
- **Anti-goals**
  - A live feed slower or flakier than today's.
  - A rewrite that changes a live-decided record, or changes a past label without saying so.
  - A wrong first-seen bar that sticks (today's `DO NOTHING`).

## Approaches

1. **Schwab's bars as the record, with a nightly replace.** Picked (decision 4).
2. **Mapped bars everywhere,** each day at one fitted ratio. Rejected: every day keeps a residual error while Schwab's exact bars go unused.
3. **The live cron on Schwab's bars.** Picked on top of 1 (decision 5), gated by the probe, which passed on 12-07. Had it failed, approach 1 would stand alone: the live path would keep ETF bars times a guarded ratio (the Probe section's fallback design, kept for the record).

## Facts this design rests on

- **The table** (migrations #52, #54, #112–#114, #123):
  - Columns: `symbol, date, timestamp, open, high, low, close, volume BIGINT NOT NULL, market_time ('pr','r','po'), spx_schwab_price, ndx_schwab_price, created_at`. The key is `UNIQUE (symbol, date, timestamp)`.
  - No column records where a row came from. Repair tooling tells rows apart by `created_at` cuts.
- **The live cron:**
  - Runs `* 13-21 * * 1-5` UTC with `withCronCheckin` and `cronGuard` (09:25 ET → close + 5 min).
  - Writes only closed bars, with `ON CONFLICT DO NOTHING` (lines 552-570).
  - **Stores each bar 49–57 s after its close.** `created_at − (timestamp + 1 min)` for SPX `r` rows, every session 11-16 → 12-07: minimum 48.6–48.7 s, median 52.5–53.3 s, p99 56.6–57.2 s. Vercel starts the job about 48 s into each minute (12-07 runtime logs, 20:40–20:50 UTC: every request ID's start time is 48.2–48.9 s into its minute), and `cronJitter` adds 0–8 s. The file's header says the jitter "fires 0–8 s past the minute"; that is wrong about the start, and Phase 3 corrects it.
  - Writes pr/r/po bars. Volume is the ETF's.
  - Anchors one row per run with the `/quotes` index price.
- **Schwab:**
  - A minute request ignores a short start/end window and returns the whole day.
  - Index quotes carry `tradeTime` only, no quote time.
  - The token lives in Redis; crons refresh it under `schwab:refresh_lock` (`api/_lib/schwab.ts:566-662`) and call through `schwabFetch` (`api/_lib/schwab-fetch.ts:188`).
- **Template:**
  - `api/_lib/market-internals-settle.ts` with `api/cron/fetch-market-internals.ts` (22:30 UTC) settles Schwab 1-minute bars for the last 5 sessions.
  - It requires `cashSessionMinutes` bars (`src/data/marketHours.ts:268`: 390, or 210 on a half day) and upserts with `DO UPDATE`.
  - Its helpers are typed to the internal symbols.
  - Its header records that Schwab's live `/pricehistory` was wrong for `$TICK`/`$TRIN` until settled.
  - **It changed on main after this worktree's base.** Since d365ef459 (12-07), `settleSessions` returns only sessions before the run's own ET date, and `splitPendingProblems` is gone. The reason: on 12-04 Schwab's same-day `$TRIN` came back complete (390 bars) but at the wrong scale (`docs/superpowers/specs/2026-12-06-market-internals-same-day-design.md`). §4 builds on that rule. The worktree's base (1add9ff83) predates it, and `spx-candles.ts` and `periscope-grader.ts` also moved on main, so the plan starts from current `origin/main` and takes line numbers from there.
- **Schwab's settled `$NDX` bars on 11-02 are normal through the 39-minute quote freeze:** 0 flat bars and no repeated bar all day.
- **After-close readers:**

  | Cron | Schedule (UTC) | Reads |
  |---|---|---|
  | `build-features` | 20:45 and 21:45 | Dark-pool levels: `i.close / e.close` (`build-features-phase2.ts:617,640`) |
  | `backfill-gamma-setup-outcomes` | 21:30 | `ret_*`, NULL rows only, last 2 sessions |
  | `capture-regime-0dte` | 21:30 | 30-minute bars (`regime-0dte-queries.ts:188`) and day OHLC |
  | `fetch-day-ohlc` | 23:00 | Day OHLC |
  | `embed-yesterday` | 07:00 next day | Day summary; must run before `fetch-day-ohlc` |

  Both day crons skip a day with fewer `r` bars than `cashSessionMinutes`.
- **Pre-market bars have these readers** (line numbers on main):
  - `fetchSPXCandles` (`api/_lib/spx-candles.ts:300-343`) reads `market_time IN ('r','pr')` and takes "previous close" from the first pre-market bar's open. That feeds the analyze context's "Previous Close | Gap" line (`:535`) and `api/gex-target-history.ts`. With no rows at all it falls back to UW SPY 5-minute bars times a ratio (`:360`).
  - `vix-divergence.ts:82` and `fetchSpxSpot` (`periscope-query.ts`) have no `market_time` filter, so before the open they read pre-market bars.
  - `get_spx_candles` with no from/to (`ORDER BY timestamp ASC LIMIT 200`) returns about 04:00–07:19 ET of pre-market rows today; after the switch it returns 09:30–12:49 ET.
- **Volume and anchor readers:**
  - The day summary sums `volume` (`postgres-day-summary.ts:95`).
  - The Claude tool `get_spx_candles` returns `volume` and `spx_schwab_price` (`db-claude-tools.ts:65-120`). Its description says OHLC are "approximations derived from SPY×ratio" (`claude-tools.ts:90`).

## Design

### 1. Where a row came from

The migration (the next free id, #216 today) adds `index_candles_1m.source TEXT NULL CHECK (source IN ('schwab','etf_live','etf_fit'))`.
- `schwab`: Schwab's own bar.
- `etf_live`: an ETF bar times the run's ratio. That is the live fallback, or a pre-switch live day kept as it was.
- `etf_fit`: a final ETF bar times a ratio fitted for the day (refit and re-mapped days).
- NULL: written before the column existed and not classified (mostly pr/po rows).

Every write from here on sets it. The history runbooks set it on every row they touch. A last runbook step classifies the remaining `r` rows from the repair manifests.

**The revision log (decision 6).**
- The same migration creates `index_candles_1m_revisions`, following the P0.8/P0.9 pattern (`live-data-integrity-2026-11-06.md:219, :251`). It holds every column of the rows written plus `writer TEXT` and `is_first BOOLEAN`, as `bulkUpsert`'s `revisionLog` option requires (`bulk-upsert.ts:72-83`). It is append-only and never pruned.
- The live cron (`writer = 'fetch-spx-candles-1m'`) and the settle (`'settle-index-candles'`) write through that option. A row is rewritten, and logged, only when a value differs.
- The fenced fallback insert and the demotion statement are logged too.
- The history runbooks keep their exact-window JSONL backups as their record and also write through the log.
- **Seeded in the migration,** as #206 seeded `flow_data_revisions`: every existing `r` row, `seen_at = created_at`, `writer = 'seed'`, `is_first = true`, guarded by `NOT EXISTS` so a re-run adds nothing. That is about 154,000 rows (12-07 count). It keeps, in the database, the value each pre-switch bar had before H1, H2 or H4 overwrites it. Pre- and post-market rows are not seeded, since nothing rewrites them. A seed row's `seen_at` is its row's first insert; the repair manifests name the rows a repair rewrote in place.
- **Backed up as the only copy:** `index_candles_1m_revisions` joins the revision logs at the front of `backup-tables`' list (`api/cron/backup-tables.ts:39-50`), pinned in its test.
- A replay of "what did a reader see at 10:05" takes, per minute, the latest revision stored at or before 10:05.
- **"Differs" means open, high, low or close.** A volume-only change is written and logged, but it is never counted as a revision and never alerts (volume moves from 0 to the real value when the ETF bar arrives late).

### 2. The live cron reads Schwab's bars

Same schedule, gate, job name and per-symbol isolation. Per run and symbol:

0. **Timing (decision 9).** Vercel starts the job about 48 s into a minute (Facts), when the minute's bar is still forming. So, after `cronGuard`, the run waits for the next minute to start:
   - If the next minute boundary is at most `BOUNDARY_WAIT_CAP` (20 s) away, the run sleeps until that boundary plus `BOUNDARY_MARGIN` (2 s) plus a random 0–3 s. With today's start, that is a sleep of about 14–17 s, and the bar that just closed is stored about 3–6 s after its close.
   - If the run starts less than 2 s into a minute, it sleeps until 2 s in, plus the same 0–3 s.
   - Otherwise it goes at once. If Vercel's start moves, the timing degrades to "as soon as the run starts", never to a missed bar.
   - This replaces `cronJitter` for this job. The 0–3 s keeps the spread it was there for, without pushing the fetch back by up to 8 s.
   - The probe supports a 2 s margin: every answer after a close already held that bar's final values, the earliest at 0.3 s, and the new minute's bar is in Schwab's answer from about 0.4 s, so the hold-back below almost never delays a bar.
   - The cost is about 14–17 s more of mostly idle function time per run, about 400 runs a session (09:25 ET to the close + 5 min). The job gets its own `functions` entry in `vercel.json` (`maxDuration` 120), so the wait never depends on a platform default. Each Schwab and UW call gets a deadline from a 30 s budget that starts after the wait (at most 10 s a call); a missed deadline counts as a failed call and goes to the fallback. Without it, one Schwab call (30 s timeout, up to 3 attempts) could outlast the function and lose both symbols' bars in the outage the fallback is for (raised from 60 s by the plan's review, 12-07).
   - The next run starts about 43–46 s after this one's sleep ends, so runs don't overlap.
   - The report carries `waitMs`, and `lagS` per symbol: seconds from the close of the newest bar this run stored into a minute that had no row, to its write (null when the run stored no new minute).
1. **Fetch.**
   - One `schwabFetch` of `/pricehistory` (minute, 1, `needExtendedHoursData=false`), which returns the whole day.
   - The UW ETF call, as today. It supplies volume and the fallback bar.
   - Today's stored `r` rows, read once.
2. **Closed bars only, for both sources.**
   - A Schwab bar counts if it starts at or after the session open, before the close, and before the minute the run started in.
   - Schwab does return the forming minute: on 12-07 all 780 bars first appeared while forming, in the first answer of their minute. So the newest returned bar is also held back until a later bar exists, which guards against a run clock that is ahead of Schwab's. Schwab's first answer of a minute already holds that minute's bar (SPX polled at :00: 193 of 195 timed minutes, answered 0.4 s in at the median), so at the run's fetch, 2–5 s into the minute, the hold-back almost never delays a bar. When it does, the next run stores that bar. The session's last minute is released once the clock is past the close, since no later bar will ever come.
   - A closed bar is final as soon as its minute ends. On 12-07 no bar changed in any answer that arrived after its close (0 of 780).
   - An ETF bar counts under today's rule (`fetch-spx-candles-1m.ts:45-55, 425-428`): it starts before both the run's minute and UW's newest bar.
3. **Trust.**
   - A run of 3 or more consecutive flat Schwab bars (open = high = low = close) at one price is untrusted when the ETF moved during it, meaning at least one of the matching closed ETF bars is not flat at one price. Every bar in the run counts, including any already stored. The check runs after the session filter, because a half day's post-close bars are flat (11-27: SPX 19, NDX 75).
   - A flat run whose matching ETF minutes are also flat or missing is trusted. That is a market-wide halt: SPY and QQQ stop too, so there is nothing better to store. A Schwab quote freeze, like `$NDX` on 11-02, leaves the ETF moving and is caught.
   - Trust is decided before anything else in the run, so the fallback reference (§3) never uses an untrusted minute.
4. **What gets written.** Every closed regular minute of the session so far is decided on every run, not just the newest one:
   - **Trusted Schwab bar.** Upsert it with `source='schwab'` (`DO UPDATE`) when the row is missing or `etf_live`, or when its open, high, low, close or volume differs from the stored bar within the last `REWRITE_MINUTES` (10). Only an open, high, low or close change counts as `revised` (§1). The probe saw no change after a close, so the window is a margin: it covers a few missed runs, and anything later raises the alert below.
   - **No trusted Schwab bar, row missing.** Write the closed ETF bar times the fallback ratio (§3) with `source='etf_live'`. The insert is fenced (`ON CONFLICT … DO UPDATE … WHERE index_candles_1m.source IS DISTINCT FROM 'schwab'`), so a slow or overlapping run never overwrites a Schwab row.
   - **Untrusted Schwab row already stored.** It is demoted: overwritten with the fallback bar and `source='etf_live'`, in its own unfenced statement keyed to those minutes. When no fallback bar can be made yet (no reference and no usable quote, as at the open), the row stays as it is and is reported as `untrustedKept`; a later run demotes it once a fallback exists, and the settle replaces it. The prior-session ratio (§3, decision 10) never demotes: with it as the run's ratio a stored untrusted row stays `untrustedKept` while the minutes with no stored row are filled, and a demotion alone never triggers its read.
   - **No trusted Schwab bar and no closed ETF bar.** The minute stays empty and is reported. A later run fills it.
   - **A row with `source` NULL** (written before the switch) is never rewritten, compared or alerted on by the live cron. Only the history runbooks touch those rows.
   - The fallback is for a failed Schwab call (2 of 4,445 probe requests) or a lapsed login, not for a slow bar: the bar is final from its close.
5. **Volume** is the closed ETF bar's volume for that minute, or 0 when there is none yet. At 2–5 s past the minute, UW may not have opened its next bucket, so the ETF bar that just closed can still be UW's newest and doesn't count yet. Then the Schwab row is stored with volume 0, and the next run writes the volume (a volume-only change, inside the window). The same delay holds back a fallback bar for that minute by one run. How often this happens is not known yet: today's ETF job also starts late (about 39 s into the minute), so stored rows can't show it. Phase 3 reports it as `etfNotClosed`. `etf_candles_1m` stores the first-seen closed bar from the same UW endpoint (`fetch-etf-candles-1m.ts:278-292`, `DO NOTHING`), so the two match; the settle's volume refresh (§4) matters only for rows written with 0.
6. **No pre- or post-market rows,** and no anchor columns (`spx_schwab_price`/`ndx_schwab_price` stay NULL on new rows). Old values stay.
7. **Status and alerts.**
   - **Status,** in this order:
     - `error` (500) on a Schwab lapse, with `reason: 'schwab_logged_out'`, even when fallback bars were written: the owner has to log in, and the red monitor is the signal (as today, `fetch-spx-candles-1m.ts:77-89`);
     - `error` (500) when the symbol stored nothing it could have. UW's still-forming bucket excuses a minute only while UW's newest bucket is within one minute of the run's minute; a staler UW answer excuses nothing, so a Schwab outage paired with a stale UW answer reads as a failure, not `partial` (as built, final fix wave C4);
     - `partial` (HTTP 200) when some closed minutes are empty, or the UW call failed (`uwFailed: true`; volume is then 0 and no fallback bar exists);
     - `success` otherwise.
   - **Reports,** per symbol: `schwabBars`, `written`, `replacedFallback`, `fallbackWritten`, `demoted`, `untrustedKept`, `revised` (a Schwab row whose open, high, low or close changed), `empty`, `uwFailed`, `etfNotClosed`, `waitMs` and `lagS`. Axiom gets these through `meta`, with no new top-level keys.
   - **Alerts reach the owner,** not just a Sentry warning (`fetch-market-internals.ts:30-33`: "a warning would email nobody"), through the must-reach tag rule. Two cases:
     - the last 5 stored minutes of a symbol are all `etf_live`, except during a Schwab lapse, which `api/_lib/schwab.ts` already reports once;
     - a stored Schwab bar is revised outside the rewrite window.
   - **Each alert fires once per symbol, kind and session.** Before sending, the run sets a Redis marker `index-candles:alert:{kind}:{symbol}:{date}` with `SET NX` and a 2-day expiry, and sends only when the set succeeds. A must-reach rule emails every event, so a Sentry fingerprint alone would not stop a per-minute email. If Redis fails, the run sends the alert anyway: a duplicate email is better than a missed one.
   - **The streak** is counted from stored rows, never module state (R1).
   - **Schwab lapse.** The run keeps writing fallback bars from §3's reference, which needs no Schwab call. At the open, with no reference yet, §3's `/quotes` ratio or, failing that, the prior session's ratio seeds the fallback (decision 10); with neither, nothing can be written until Schwab is back.

### 3. The fallback ratio

It is used only for an `etf_live` bar. The rule was set before the probe and doesn't depend on its result.
- **The reference** is the median of `stored close ÷ ETF close` over the session's last 30 stored minutes with `source='schwab'` that this run trusts (§2.3). That is Schwab's real index against the ETF, minute for minute. It needs at least 5 such minutes, and it is derived on every run: the index close from the stored rows, the ETF close from this run's UW answer, which holds the whole day.
- **With no reference yet** (the open), one `/quotes` call gives the ratio. It is used only if the index `tradeTime` is within 30 s of the run and the run is before the close. Otherwise the prior session's ratio applies (next bullet).
- **With neither** (Schwab down whole at the open, as on 12-09; decision 10), the ratio is the median of stored Schwab close ÷ ETF close over the latest 30 `source='schwab'` regular minutes before today and from the last 14 days (an older ratio is refused), at least 5, read from `index_candles_1m` joined to `etf_candles_1m`, one read per symbol, only on this path. With fewer than 5 pairs, or a failed read (a warning, never a failed run), the minute stays empty and is reported. Its known error is the ETF's ex-dividend day: the ETF opens lower by the dividend, so the ratio reads low by about one quarter's dividend yield (about 0.25% for SPY, 15–20 SPX points) until Schwab or `/quotes` is back. The nightly settle replaces those rows with Schwab's.
- No other ratio is used. The old per-run quote ratio is gone.

### 4. Nightly settle: `settle-index-candles`

- **Schedule:** a new cron at 21:10 UTC (15:10 CST / 16:10 CDT), ahead of `backfill-gamma-setup-outcomes` and `capture-regime-0dte` (both 21:30) and the second `build-features` (21:45). The probe confirms it: on 12-07 the full-day fetches at 15:01:30, 15:05, 15:10, 15:20 and 15:40 CT were identical, bar for bar, and matched the last live answer for every bar. The day is final by 15:01:30 CT.
- **Two passes per run, never before `SETTLE_FLOOR`.** The floor is the first session the switched live cron wrote, a constant set when Phase 3 ships, so the settle never rewrites a pre-switch day (those belong to the history runbooks and their backups).
  - **The fill pass, on the run's own session.** It writes Schwab's bar only into minutes that are missing or `etf_live`. It never rewrites a `schwab` row and needs no completeness: it applies the live cron's own closed-bar and trust rules, once more after the cron's last run at close + 5 min. A minute it can't fill stays as it is and is not an alert; the next evening's settle pass takes it. This heals the day's fallback minutes before the 21:30 and 21:45 readers and `fetch-day-ohlc` (23:00).
  - **The settle pass, on the 5 sessions before the run's ET date,** exactly main's `settleSessions` window (d365ef459). It replaces every regular minute with `source='schwab'` (`DO UPDATE`). Volume is the `etf_candles_1m` bar's volume for that minute when one exists, else the row's.
  - **Why the run's own day only gets filled:** main's 12-06 rule keeps a same-day Schwab series out of a full replace, after `$TRIN` came back complete at the wrong scale. The 12-07 probe found the same-day `$SPX`/`$NDX` series final and stable from 15:01:30 to 15:40 CT. It has not yet been compared with a later day's fetch; that check is a condition of Phase 3 (Phases). The fill pass writes only what the live cron would have written, so it adds no same-day risk the live switch doesn't already take.
- **The settle pass's rules:**
  - A session counts only when each of its `cashSessionMinutes` regular minutes has a bar or is a halt minute (below), with no all-zero bar and no untrusted flat run (§2.3's rule, against `etf_candles_1m`).
  - **Halt minutes:** a regular minute Schwab doesn't return, where `etf_candles_1m` has no bar for it either, counts as a halt minute. The session counts with them, and the report lists them. `fetch-day-ohlc` and `embed-yesterday` still skip a day with fewer than `cashSessionMinutes` bars; that is their existing rule, left as it is.
  - **An incomplete session** writes nothing. The internals template writes the valid part, so the shared helper takes a switch. An incomplete session raises an owner-reaching alert, once per session (§2.7's marker), and the next runs retry it while it is in the window.
  - **A revised Schwab bar:** a stored `schwab` minute whose open, high, low or close changes is counted (`revisedSchwab`) and alerts the owner once per session, because live readers saw the old bar. A volume-only change is silent.
- **A late-healed day** is one whose fallback minutes its own fill pass couldn't fill (Schwab down or logged out at 21:10 UTC), filled by the next evening's settle pass. It is accepted, not re-derived. The day's `build-features`, gamma `ret_*`, regime and embedding already ran on its live bars, which differ only on those minutes. The run names the day in its report and alerts the owner once, so a rebuild (§8's tools) can follow if the day matters.
- **Requests:** one `/pricehistory` request per symbol covers the run's own day and the 5 sessions before it (`fetchWindow`), so 2 a day.
- **Helpers:**
  - It generalizes `market-internals-settle.ts`'s helpers (`pricehistoryPath`, `planSymbol`, `fetchWindow`) to take index symbols, or shares them through a sibling module. No copied code. `settleSessions` is used as it is on main; the fill pass adds the run's own date itself.
  - It registers in `vercel.json` and `SCHEDULE_MAP`, with `withCronInstrumentation`.
  - It is `isTradingDayET`-gated at a fixed UTC time, so it joins `DST_ASYMMETRIC_CRONS` (`api/__tests__/cron-schedules.test.ts:275`).
  - One batched upsert per symbol and session (at most 390 rows).

### 5. History

| Bucket | Days | What happens | `source` |
|---|---|---|---|
| H1 Schwab days | 10-12 → the day before the switch | Regular minutes replaced by Schwab's bars: the saved files in the main checkout's `docs/tmp/spx-candle-repair/schwab-1m/` (10-12 → 12-04; drop the 15:00 extended bar in the older files), then a Schwab fetch for the days after 12-04 while they are inside the window | `schwab` |
| H2 Re-mapped days | Every day before 10-12 with any regular rows from the live cron: 04-10 → 10-09, minus the gap and summer refit days. Three days mix live and repaired rows (04-10 live from 13:11 ET; 07-22 live to 14:51Z; 09-21 live before 12:18 ET) and are refit whole. The plan lists the days by query (`created_at` cuts and the repair manifests). | Final UW ETF bars times one ratio fitted to the tape (SPX: SPXW `underlying_price`; NDX: NDXP parity), with the fit gates and level check of the 11-24 spec's decision 9. A day that fails the gate keeps its rows and is listed, as NDX 07-29 was. | `etf_fit` (kept rows `etf_live`) |
| H3 Refit days | Runbook A2's refit days that are not in H1 or H2 | Kept | `etf_fit` |
| H4 Clip | Every `etf_fit` day | Each regular minute: `high = min(high, day high)`, `low = max(low, day low)` against Schwab's daily bar, only when open and close are inside the range (0.01 pt tolerance). A body outside the range is not clipped; it is reported as a ratio fault. | unchanged |
| H5 ETF partials | Days whose `etf_candles_1m` rows are frozen partials (04-28 → 10-26 by the 11-27 measurement; the plan confirms by query) | UW's final bars written over them (`DO UPDATE`). The dark-pool levels use `index close ÷ ETF close` per minute, so a partial ETF bar skews them. The re-map fetches these bars anyway. Index rows on touched days take the final ETF volume. | n/a |

- **Every write follows the earlier runbooks:**
  - a dry run and an exact-window JSONL backup with a manifest and undo first;
  - a hand-check of 1–2 rows;
  - the owner's OK per step;
  - no production write from 08:15 to 15:30 CT.
- **Before the refit tool is reused,** do spec Follow-up 3: the `readSpots` guard, and splitting `scripts/_lib/index-candle-repair.mjs`.
- **H2 needs new tool work. Today's refit can't do it:**
  - The refit replaces only a manifest's `insertedIds` (11-24 spec, `:244`). H2 rows have no manifest, so it gets a mode that selects a day's regular rows by date and symbol, behind an exact-window backup.
  - Its `--check` (stored ÷ backed-up = fitted ÷ `priorRatio` within 1e-6, `:276`) can't pass on live rows written at a new ratio each run, so H2 is checked by the fit gates and the level check alone.
  - Tape price files exist only for the refit dates (`docs/tmp/spx-candle-repair/spots/`). About 4 months of H2 days need SPXW and NDXP exports from the Full Tape in R2 (05-04 → 07-21, 09-08 → 09-18, 10-01 → 10-07 and the rest of the list). The plan first confirms R2 holds each one. A day with no tape is listed and keeps its rows.

### 6. The closed-bar rule

**The price at time `t` is the close of the latest regular bar with `timestamp + interval '1 minute' <= t`.** It lives in one shared helper in `api/_lib` (a SQL fragment, plus its twin for `scripts/_lib`).

As built (2026-12-08): the SQL function `index_price_at(symbol, day, t)`, migration 218 (plan ruling in docs/superpowers/plans/2026-12-08-index-candles-closed-bars.md).

- A lookup made live at the moment mostly returns the same bar as today, because only closed bars are stored live.
- One exception is a live reader that looks up a past moment minutes later. The Periscope lottery finder does this. The rule applies to it too (decision 7), which changes which fires pass once the finder's pause lifts.
- **The other is the session's first minute.** For any `t` from 09:30:00 to 09:30:59 ET no regular bar has closed, so the rule finds no price. Periscope's first slot is captured at 09:30:10–09:30:11 ET (`periscope_snapshots`, 12-01 → 12-07), so its spot lookup (`fetchSpxSpot`, which also feeds `periscope-map.ts:355`, `gex-landscape.ts:438`, `periscope-strikes.ts:139` and `periscope-exposure.ts:119`) would answer `no_spot` for that slot: live for its first 10 minutes, and in history for good. Today those lookups get the 09:29 pre-market bar or the still-forming 09:30 bar. After the switch, with no pre-market rows, the live lookup has no bar at all until the 09:30 bar is stored at about 09:31:49 ET.
- **So inside the session's first minute, the price is the first regular bar's open** (decision 8). The open is the first print at 09:30:00, known by then, so it peeks at nothing. Live, it appears once that bar is stored, about 09:31:49 ET; until then the slot has no spot. In history the slot always has it. The shared helper carries this case, so every caller gets it.

- **Changed:**
  - `periscope-lottery-finder.ts:136` and `:519` (live and backfill spot);
  - `scripts/_lib/lottery-spot-repair.mjs:159`;
  - `periscope-query.ts:46` (`fetchSpxSpot`, through the four endpoints above);
  - `interval-ba-alerts.ts:225,253` and `interval-ba-feed.ts:300,356` (NULL spot fill);
  - `db-claude-tools.ts:67,91` (backtest `asOf`).
- **The close of a past day** is that day's last `r` bar (14:59 CT, or the half-day's last): `scripts/grade-periscope-day.mjs:160`, `periscope-grader.ts`'s `clampToEod` (`:80-81` on main, since 9295764e7), and the `db-pin-setup.ts:215` settle, which today can take the 15:00 post-market bar.
- **Not changed, on purpose:**
  - `postgres-day-summary.ts:97-103`. These are past-day summary prices; changing them would shift every embedding.
  - The dark-pool same-minute join. It is a ratio within the minute, not a price at a time.
  - `vix-divergence.ts`, `gamma-detector.ts`, gamma outcomes and research scripts.
- **After the helper ships and H1 is done,** re-run the lottery-spot correction (Runbook B's scope, with its undo and re-run). Live-decided spots stay (decision 2).

### 7. Small fixes found on the way

- **These two `spx-candles.ts` fixes ship in Phase 3, with or before the cron switch,** because the switch stops pre-market rows. Without them, from the switch on, `previousClose` is null all day (the analyze "Previous Close | Gap" line and GexTarget's previous close vanish), and the chart shows SPY×10 every morning until the first regular bar is stored.
- **`previousClose`** (analyze context, `gex-target-history`): the prior session's last regular SPX bar close. Today it is the first pre-market bar's open, which is not the previous close and disappears once pre-market rows stop.
- **`fetchSPXCandles`' UW fallback goes.** With no `r` or `pr` rows it fetches UW SPY 5-minute bars times a ratio (`spx-candles.ts:300-360`), and `gex-target-history.ts:210` passes the default 10. Once pre-market rows stop, that would fire every morning from 09:25 to 09:31 ET: SPY×10 is about 6,800 against SPX about 7,300 (`GexTarget/index.tsx:365`). Without it, the candles are empty until the first bar is stored, and `previousClose` still comes from the prior session.
- **Readers that lose their pre-open SPX side,** accepted: `vix-divergence.ts:82` (no `market_time` filter) has no SPX bars before 08:31 CT. The finder and interval-ba lookups have no spot before the open, when they have nothing to price. `grade-periscope-day.mjs`'s read from 07:00 CT starts at the open. Periscope's first slot is handled by decision 8 (§6).
- **`get_spx_candles`** returns `source`. Its description says which rows are Schwab's real bars and which are estimates.
- **The dropped `spx_candles_1m` view** is still queried by `ml/extract-iv-anomaly-leadership.py:76` and `ml/src/load_flow_alerts.py:156`. They move to `index_candles_1m` with `symbol = 'SPX'`.

### 8. Rebuilds, per changed day (decision 2)

| Output | Tool | Days |
|---|---|---|
| `training_features` `dp_*` | `build-features?date=` (old `repair-morning-features` plan files refuse after a candle change, by design) | H1, H2, H4, H5 days with dark-pool prints |
| `day_embeddings` summary, then OHLC | `embed-yesterday?date=`, then `fetch-day-ohlc?date=` | Changed days from 04-17 on (earlier rows came from the sidecar archive) |
| `flow_regime_0dte_daily` | `scripts/backfill-regime-0dte.ts --from --to --apply` | Changed days |
| `ws_gamma_setup_fires` `ret_*` and day context | NULL `ret_*`, then `--outcomes-only`; `--context-only` | Changed days with fires (scraper era, to 05-26) |
| `cone_breach_events` | `scripts/rebuild-cone-breaches.ts --date` | Changed days (the cone plan's Phase 3) |
| `vega_spike_events` forward returns | `enrich-vega-spike-returns` reads `etf_candles_1m` (`:158-167`); the plan finds or adds a per-date re-run | H5 days with vega spikes |
| Kept | — | Gamma fires, live lottery fires and spots, analyses, `periscope_grades`, `periscope_analyses.realized_*` (see Open questions) |

## Probe (12-07, read-only)

- **The probe:** `docs/tmp/spx-candle-repair/option3-probe/probe.mjs` in the main checkout. It was rewritten 12-05 after review finding 1, because 15 s sampling couldn't decide a 10 s criterion.
  - **Sampling,** from 08:29 to 15:02 CT:
    - On even minutes, each symbol every 2 s for the first 14 s (SPX on even seconds, NDX on odd), then both at :20 and :40.
    - On odd minutes, both at :05 and :35.
    - That averages about 12 requests a minute and gives about 195 timed minutes per symbol.
    - A 429 pauses it for 60 s. Two stop the dense polling for the day.
  - **Records:**
    - each bar's first sighting, with its time, flagged `forming` if seen before the bar closed;
    - every later change to any bar of the day, at any lag. Each answer is the whole day, compared with what was seen before.
  - **Snapshots:** the full day at 15:01:30, 15:05, 15:10, 15:20 and 15:40 CT.
  - **Token:** it never refreshes it. It reads the crons' token and skips a poll when the token is within a minute of expiry.
- **Pass criteria, set 12-05 before the data:**
  - in at least 99% of minutes, the closed bar appears within 10 s of its close;
  - no bar changes after it first appears, except inside a window the cron can rewrite;
  - no minute is missing.
- **It also sets:**
  - whether the newest returned bar can be the forming one;
  - `REWRITE_MINUTES`;
  - any in-minute wait;
  - the settle time.
- **It compares** each live `index_candles_1m` row of the day with Schwab's bar.
- **Results, 12-07: passed.** Data in the main checkout's `docs/tmp/spx-candle-repair/option3-probe/2026-12-07/`.
  - **Load:** 4,445 requests from 08:29 to 15:02 CT (about 11.4 a minute, on top of the app's own), 0 rate refusals, 2 failed requests (by the gaps in the record, the SPX polls at 12:31:05 and 12:33:05 CT). 32 polls were skipped by the probe's own token rule, while the shared token was within a minute of expiry.
  - **Answer time:** SPX median 0.34 s, p99 1.26 s, max 5.3 s; NDX median 0.32 s, p99 1.05 s, max 3.3 s.
  - **Criterion 1, the closed bar within 10 s:** met in every minute. Each bar is already in the answers while it forms, and the first answer after its close holds its final values (390 of 390 per symbol).
  - **Criterion 2, no change after first sight beyond a rewritable window:** met. Bars change only while forming. After its close, a bar changed at most once, in the first answer after the close, which took in the minute's last seconds. No later answer changed it (0 of 780 bars), at any lag up to 15:40 CT.
  - **Criterion 3, no missing minute:** met. 390 of 390 bars per symbol in the live answers and in all five snapshots, no flat bars, no gaps.
  - **Forming bar:** yes, returned (all 780 bars first seen while forming).
  - **Settle:** the five snapshots (15:01:30 → 15:40 CT) are identical.
  - **Today's live rows against Schwab's,** regular minutes:

    | | SPX | NDX |
    |---|---|---|
    | \|close diff\| median | 0.36 | 1.75 |
    | p90 | 0.99 | 4.76 |
    | p99 | 2.10 | 9.97 |
    | max | 3.13 (14:59, the close bar: 7225.70 vs 7222.57) | 21.92 (08:44) |

    The live cron also wrote 262 SPX and 326 NDX pre-market rows and 5 post-market rows each.
  - **One day of data.** The settle's `DO UPDATE` and the revision alert cover a behavior one session didn't show.
- **Had it failed,** §2 would have been dropped, and the live cron would have kept writing closed ETF bars times a quote ratio, with `source='etf_live'`, under these rules:
  - **The reference** is the median of `stored close ÷ ETF close` over the session's last 30 stored minutes. It is derived from stored rows on every run and needs 5.
  - **A quote ratio is accepted** only if:
    - the run is before the close;
    - the index `tradeTime` is within 30 s of the run;
    - once a reference exists, the ratio is within 12 bp of it.
  - **A rejected ratio** means the reference is used. With no reference yet (the open), the minute stays empty and is reported.
  - §4 still replaces the day with Schwab's bars each night.

## Phases (each ≤ 5 files)

0. **Probe results** written into this spec. No code. Done 12-07.
1. **Migration** for `source` and `index_candles_1m_revisions`, with the log's seed: `api/_lib/db-migrations.ts` and `api/__tests__/db.test.ts`. Plus the log at the front of `api/cron/backup-tables.ts` and `api/__tests__/backup-tables.test.ts`.
   - **Then apply it in production, before Phase 3 is pushed.** Nothing applies migrations on deploy (`api/journal/migrate.ts:27`, `init.ts:31`). Phase 3 live without the column would fail every INSERT, and no index bars would be stored all session.
   - Migrate applies every pending migration, so first check for other sessions' pending ones.
2. **The Schwab minute-bar helper,** generalized from `market-internals-settle.ts` with the incomplete-session switch, plus §2.3's trust rule and §4's halt minutes, which the live cron and the settle share, and their tests.
3. **The live cron switch,** in two commits pushed together, 3a first:
   - **Condition before it ships:** a fetch of 12-07 on a later day equals the probe's 15:40 CT snapshot, bar for bar (`option3-probe/analysis/recheck.mjs`). If it differs, the same-day bars aren't final and the design comes back to the owner.
   - 3a: `api/_lib/spx-candles.ts` and its test: `previousClose` from the prior session and no UW fallback (§7). Its readers must not depend on pre-market rows before the cron stops writing them.
   - 3b: `api/cron/fetch-spx-candles-1m.ts`, its test, a fallback-ratio module with its test, and the job's `vercel.json` `functions` entry (§2.0). The header's "0–8 s past the minute" is corrected to the measured start.
   - **Check after the first session:** `created_at − (timestamp + 1 min)` for the day's `r` rows is about 3–6 s (it was 49–57 s), and the reports' `etfNotClosed` count says how often volume waited a run.
4. **The settle cron:** `api/cron/settle-index-candles.ts`, its test, `vercel.json`, `api/_lib/cron-schedules.ts`, `api/__tests__/cron-schedules.test.ts` (the DST exemption).
5. **The closed-bar rule,** with each file's test. These phases run to about 6–8 files with tests; the 5-file rule bends here.
   - 5a: the helper, the finder and the spot repair;
   - 5b: `periscope-query` and the interval-ba pair;
   - 5c: `db-claude-tools`, the grader pair and the pin settle.
6. **§7's remaining small fixes:** `get_spx_candles` and the two `ml/` scripts.
7. **History tools,** each its own phase:
   - Follow-up 3 first;
   - the H1 Schwab replace (saved files plus fetch);
   - the H2 live-day refit mode and the tape exports (§5);
   - the H4 clip;
   - the H5 ETF refresh;
   - the `source` classification.
8. **Runbooks,** in this order. Each step takes a dry run, a backup, a hand-check and the owner's OK.
   1. H1. `SETTLE_FLOOR` keeps the settle off pre-switch days, so H1 can run after Phases 1–4 ship.
   2. H5.
   3. H2.
   4. H4.
   5. Classify `source`.
   6. Re-run the lottery spots.
   7. The rebuilds of §8.

Phases 1–4 ship first, so new sessions are clean while history is worked. Order: Phase 1, apply #216, Phases 2–4. Phase 3 is pushed after 15:06 CT (the cron's guard runs to the close + 5 min, `cron-helpers.ts:49-64`), so its first run is the next session's 09:25 ET. The plan starts from current `origin/main` (Facts, "Template").

## Thresholds and constants

| Name | Value | From |
|---|---|---|
| Fallback reference | median of the last 30 `schwab` minutes' index ÷ ETF close, at least 5 | this design |
| Fallback quote age | index `tradeTime` within 30 s of the run | this design |
| Flat-run distrust | 3 consecutive flat bars at one price, while the ETF moved | 11-02 check (0 flat bars in a real day; 0 on 12-07) |
| Alert repeat | once per symbol, kind and session (Redis `SET NX`, 2-day expiry) | this design |
| Phase 3 push | after 15:06 CT | the cron guard's close + 5 min |
| `REWRITE_MINUTES` | 10 | 12-07 probe: no change after a close; a margin for missed runs |
| `BOUNDARY_WAIT_CAP` | 20 s: wait for the next minute only when it is this close | decision 9; today's start is about 12 s before the minute |
| `BOUNDARY_MARGIN` | 2 s past the minute, plus a random 0–3 s | 12-07 probe: bars final at the close, the earliest post-close answer at 0.3 s |
| `maxDuration` | 120 s for `fetch-spx-candles-1m`; upstream calls end within 30 s of the wait, 10 s each at most | decision 9 and the plan review: a run lasts about 15–25 s normally, and the deadlines bound a stalled call |
| Settle schedule | 21:10 UTC | 12-07 probe: the day final by 15:01:30 CT |
| Settle lookback | 5 sessions | `market-internals-settle.ts` |
| Clip tolerance | 0.01 pt | 11-27 measurement |
| Refit gates | as the 11-24 spec's Thresholds | owner decisions 5–6 (11-26) |
| Probe-failure backstop | 12 bp vs the median of the last 30 accepted ratios | 11-27 measurement. Not built: it belongs only to the design the probe ruled out. The quote ratio at the open has no bp check. |

## Data dependencies

- **Migration #216** (or the next free id): one nullable column, the `index_candles_1m_revisions` table and its seed (about 154,000 rows; the table itself is 87 MB with about 299,000 rows, 12-07).
- **Redis:** the alert markers `index-candles:alert:{kind}:{symbol}:{date}`, 2-day expiry.
- **No new env vars.**
- **Schwab `/pricehistory`** at 2 more calls a minute in session, plus the settle's 2 calls a day.
- **The Schwab request budget,** counted 12-05:
  - the app makes about 24–30 requests a minute in session:
    - `fetch-strike-iv`'s 17 chains;
    - `fetch-spx-candles-1m`'s 1;
    - about 5–6 per open app tab (quotes, intraday, movers, chain, and the futures panel's VIX quotes every 30 s);
  - Schwab publishes no per-minute limit that could be found. 120 is the figure usually quoted.
  - This design adds 2 a minute. On 12-07 the probe added about 11.4 a minute on top of the app all session with no rate refusals.
  - The app's own 429 history couldn't be checked: the local Sentry token is upload-only, and Vercel logs go back only a day.

## Open questions

1. **`periscope_analyses.realized_*`.** These are after-the-fact scores of each read. Default: keep, read as "grades" under decision 2. Recomputing them would follow the new bars.
2. **Pre/post-market rows already stored.** Default: keep. Readers filter by `market_time`.
3. ~~The spot for Periscope's first slot.~~ Answered 12-07: decision 8, the opening print.

(The live finder and the revision log, review findings 3 and 4, became decisions 6 and 7.)

## Out of scope

- Research scripts' point-in-time lookups.
- Schwab's streaming API.
- Any other feed.
- **Reading `etf_candles_1m` instead of the live cron's own UW call.** It would save 2 UW calls a minute, but the live cron would then depend on another cron's timing for the newest closed ETF bar, which its fallback needs. The UW call stays.
- **Halt days in `fetch-day-ohlc` and `embed-yesterday`.** They skip a day with fewer than `cashSessionMinutes` bars; a halt day with missing minutes stays skipped there.

## Review history

- **12-05, first spec-reviewer pass: "revise"** (2 blockers, 12 should-fix, 5 minor). Settled in this doc:
  - the probe rewritten to 2 s sampling with first-seen and revision records (finding 1);
  - #216 applied before Phase 3 ships (2);
  - every closed minute decided on every run, with a fenced fallback and demotion of untrusted rows (5);
  - closed ETF bars only, and the settle always takes the final volume (6);
  - the last session minute released after the close (7);
  - `SETTLE_FLOOR`, and late-healed days accepted with an alert (8);
  - H2's tool work and the three mixed days (9);
  - the UW candle fallback removed (10);
  - status, owner-reaching alerts and a stored-row streak (11);
  - fallback bars during a Schwab lapse (12);
  - `capture-regime-0dte` and `vega_spike_events` added (13);
  - one reference rule whether or not the probe passes (14);
  - the minors (DST exemption, half-day flat bars, pre-open readers, the template switch, phase size).
- **Owner findings 3 and 4** were answered 12-05 and became decisions 7 and 6.
- **12-07, second spec-reviewer pass, after the owner's answers and the probe: "revise"** (2 blockers, 9 should-fix, minors). Settled in this doc:
  - the settle split into a fill pass on the run's own day and a full replace of the 5 sessions before it, following main's d365ef459 rule; the later-day re-fetch of 12-07 made a condition of Phase 3 (finding 1);
  - the `spx-candles.ts` fixes moved into Phase 3, before pre-market rows stop (2);
  - alerts once per symbol, kind and session, and no `etf_live` alert during a lapse (4);
  - Phase 3 pushed after 15:06 CT, and NULL-source rows never touched by the live cron (5);
  - "differs" means OHLC; volume changes are silent; the settle reports and alerts on revised Schwab bars (6);
  - the revision log seeded and backed up (7);
  - H1's timing clause dropped (8);
  - untrusted rows kept and reported when no fallback exists; the reference excludes them (9);
  - halt days: a flat run is trusted when the ETF is also flat or missing, and halt minutes count toward a complete session (10);
  - the reference's ETF close comes from the run's own UW answer (11);
  - the minors: the dead 12 bp row marked, one lapse status, the pre-market readers listed, main's line numbers, 2 settle requests a day, a UW failure reported as `partial`, and the duplicate UW poll kept on purpose.
  - Finding 3 (the spot at the open) went to the owner and became decision 8. The reviewer's capture time (09:30:48 ET) was corrected from `periscope_snapshots` to 09:30:10–09:30:11 ET.
- No third pass (the CLAUDE.md cap is two).
- **After the second pass,** the owner added decision 9 (store each bar seconds after its close, §2.0). The spec-reviewer has not read §2.0; the plan's own spec-reviewer pass covers it.
