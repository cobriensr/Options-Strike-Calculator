# Lottery streaming service (Plan B) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `lottery-stream/`, a Node service that follows `ws_option_trades` print by print, runs the streaming detector Plan A built, scores each fire with the cron's own pipeline and writes it to the target table, then deploy it on Railway in shadow.

**Architecture:** A day runner takes an Upstash lease, loads the session day's universe prints into per-chain typed arrays, then polls new rows every second. Each chain has a `streaming`-mode `createChainDetector`. A late print rebuilds the chain. Fires go through the Phase 1 pipeline functions, then a per-chain writer that enforces the cron's write rule in SQL. Deferred fills, the heartbeat, the Axiom minute event and the health route run beside it. esbuild bundles the service with its `api/_lib` and `src/` imports into one file for a repo-root Dockerfile.

**Tech Stack:** TypeScript (Node 24, ESM), `@neondatabase/serverless` HTTP driver through `getDb()`, `@upstash/redis`, `@sentry/node`, pino, `@axiomhq/js` through `reportCronRun`, esbuild, vitest + pglite, Railway, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-29-lottery-streaming-detector-design.md` (Phases 4 and 5; its 2027-01-01 corrections included). Plan A, which built spec Phases 1–3: `docs/superpowers/plans/2026-12-29-lottery-streaming-core.md`. Plan A's ledger, with the notes this plan carries: `docs/tmp/lottery-streaming-core/sdd-progress.md` (untracked).

**Reviews:** three adversarial reads (spec-reviewer, opus), all on 2027-01-01, each "revise" with no blocker at the end. Their findings are settled in the text and cited as "plan review 1, …", "plan review 2, …" and "plan review 3, …". Texts: `docs/tmp/lottery-stream/plan-review-1.md`, `plan-review-2.md` and `plan-review-3.md` (untracked). The owner asked for the third read. Its fixes changed the design: Task 4a is new, stage B now scores from a bundle loaded once a minute, a written entry is final, and a rebuild expires 1 ms before each print (findings 1, 2, 3 and 8). So whether a fourth read runs was the owner's call (CLAUDE.md, "At the limit, ask"). **Owner, 2027-01-01 ~17:00 CT (AskUserQuestion): no fourth read; go on to the build.** The new Task 4a got its own scoped read (spec-reviewer, opus, 2027-01-01; "revise", one should-fix and four minors, cited as "Task 4a review, finding …"). Its fixes: `PREFETCH_DEADLINE_MS` is exported and bounds every stage-A read, the co-fire read reaches Take-It as a promise, and a Step 0 drops `TakeitScoreResult`'s unused export.

## Global Constraints

- **The day and the reach.** The day is the ET date, midnight to midnight ET, as `_eastern_day_bounds_us` in `scripts/_cumvol_engine.py`. The reach runs from the cron's first scan end less 7 minutes to its last scan end (`cronScanEnds(date)` in `api/_lib/lottery-tick-scan.ts`). On a full day that is 08:18:16 → 15:05:16 CT.
- **Polling** starts at 08:10 CT (the cash open − 20 min). The fills and the sweep run to the reach end + 15 min (15:20:16 on a full day). No query runs outside that span, nor on a weekend or holiday (`isTradingDay`, `src/data/marketHours.ts`). Neon sleeps 18:00–05:00 CT.
- **Universe:** tickers in `LOTTERY_V3_TICKERS ∪ LOTTERY_EXTENDED_TICKERS` (`api/_lib/lottery-finder.ts`, 86 names), with the expiry between the day and the day + 3 calendar days (DTE is calendar days: `daysBetween` in `api/_lib/lottery-fire-pipeline.ts`).
- **The store keeps a chain** only if a mode can ever take it, `chainModePossible(ticker, dte)` (Task 1a): DTE 0 on a `LOTTERY_V3_TICKERS` name, or DTE 1–3 on a `LOTTERY_EXTENDED_TICKERS` name other than SPY and IWM, as `classifyMode` reads them. It also skips `SPOTLESS_ROOTS = ['SPXW', 'NDXP', 'RUTW']` (decision 10). Neither changes the fire set: every fire such a chain could give is `OUT_OF_UNIVERSE` or spotless, and a chain's cooldown is its own.
- **Kept prints:** `canceled = FALSE AND price > 0`, each id once, pushed in `(executed_at, id)` order, with `executed_at` truncated to the millisecond. Rows arrive in id order, which is not time order (decision 14).
- **Entry: the cron's cutoff** (owner question 3, decided 2027-01-01 ~02:10 CT, replacing the 60 s cap). A fire's cutoff is the first of `cronScanEnds(date)` at or after its trigger. Its entry is the next print if that executed at or before the cutoff, else the trigger print. `ENTRY_WAIT_MS = 10_000` stays; `ENTRY_REPLACE_CAP_MS` goes (Task 1a). At the cutoff on the wall clock, a held fire's entry is final.
- **The write rule:** a trigger at t is written only when the chain has no stored fire that day with `trigger_time_ct > t − 5 min`. It is enforced by `INSERT … SELECT … WHERE NOT EXISTS (…) ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING`. A chain has at most one INSERT in flight.
- **Late fires:** a fire is written only within `INSERT_MARGIN_MIN = 15` minutes of its trigger (`api/_lib/wave2-rule.ts`; owner question 7). A failed INSERT is retried each minute until then.
- **Poller:** full rows every 1 s for `id > high_water`, plus an id-only re-read above the high-water mark of `SHORT_OVERLAP_MS` ago, so a row of a lower-id batch that commits after a higher one is seen within a second (plan review 2, finding 1). Every 10 s, an id-only re-read above the high-water mark of L ago. `L = max(60 s, longest uw-stream write transaction + 11 s, longest flow-row lag behind its ts + 10 s)`, set in Task 0 as `OVERLAP_MS`. Task 12's flow re-read uses the same L.
- **Deferred fills:** anchors at trigger + 30 s + L, `cluster_bonus` at trigger + 6 min, `range_pos` in `live` only. The INSERT writes each of them NULL and lists them in `fills_pending`. A fill still failing at trigger + 15 min is removed from the list and counted.
- **Target:** `LOTTERY_STREAM_TARGET` is `shadow` (→ `lottery_finder_fires_shadow`) or `live` (→ `lottery_finder_fires`). Same-day cross-fire reads go to the target table. Reads of earlier sessions (win rates, `lottery_ticker_stats`, outcomes) and the co-fire read (`silent_boom_alerts`) stay on their live tables.
- **Take-It inputs:** the 7-minute `trigger_vol_to_oi_cum` (owner question 2) and the cron's first-of-run sequence values (owner question 6), as the stepper already computes them. Lookbacks count back from each fire's trigger.
- **Memory and load budget:** at most 2 GB resident on the largest measured day, 10-27's 6,159,127 universe prints at DTE 0–3 (before the store's filter, which drops about half); a cold load of a full day in at most 3 minutes. No Friday is measured yet: Task 22's first-week check reads the first Friday's peak.
- **One writer:** an Upstash lease is taken before any read or write. Writes stop before the lease can expire. A lost lease means exit, and Railway restarts the service.
- **Heartbeat:** a Sentry cron monitor `lottery-stream` on `* 13-21 * * 1-5` (UTC). It checks in once every minute of that schedule, never per poll; an idle minute sends `ok` with no database call. Every check-in carries the cron's own monitor config, `SCHEDULE_MAP['detect-lottery-fires']` (`api/_lib/cron-schedules.ts`, a module with no imports), so the first check-in creates the monitor and one failed minute doesn't page (`failureIssueThreshold` is `HIGH_FREQ_FAILURE_THRESHOLD`).
- **Axiom:** one `reportCronRun('lottery-stream', …)` event a minute. Nothing is added to `AXIOM_TOP_LEVEL_KEYS`.
- **Tests** never touch a real database, store or host: pglite through `neonOverPglite` (`api/__tests__/pglite-migrations.ts`) or `vi.mock`. Test data is made up. Every service test file starts with `// @vitest-environment node`.
- **Imports:** relative imports carry `.js` extensions, as in `api/`.
- **New env vars** (R7): `LOTTERY_STREAM_TARGET`, `RAILWAY_ENVIRONMENT` and `PORT` (Railway sets it; the health server listens on it). Each is read in `api/_lib/env.ts` and listed in `docs/ENVIRONMENT.md` and `.env.example`, in the same commit.

## Decisions this plan makes (for the reviewer and the owner)

1. **Held fires and `canFire`.** Each chain keeps a held set: its stored fires plus every fire the service emitted and hasn't yet stored (waiting to be written, in the retry queue, or dropped as too old, out of universe or failed). `canFire(t)` is false when the held set has a trigger later than t − 5 min, other than one exactly at t. That keeps the spec's "every emitted fire holds the cooldown, whatever happens to it next" across a rebuild, which starts a fresh stepper.
   - A cost the spec's rule accepts (plan review 2, M-g): a held fire that was never stored (out of universe, or dropped) also blocks an earlier trigger that a late print creates. Case: a Mode B fire at T is out of universe; a late print makes T′ < T trigger while in play; T′ is never written. The cron holds no such fire across runs. It is rare, and the Phase 6 comparison counts it among the fires the service lacks.
2. **How a rebuild finishes a provisional entry.** The spec's corrections say a held fire is blocked in its own rebuild and then finished "from the chain's prints". This plan does it another way. The exception in decision 1 lets the rebuild's stepper fire again at exactly a held trigger. That re-derived fire isn't run or written again; it is matched to the held fire by chain and trigger ms, and there is at most one fire per chain in 5 minutes. The stepper finds the entry itself: the rebuild calls `expire(print time − 1 ms)` before each push, so the cutoff rule holds in trade time, and a print at exactly the cutoff counts as it does live (Task 10). If the held fire's stored entry is provisional, its cutoff hasn't passed on the wall clock, and the re-derived fire gets a real entry (a non-provisional `'fire'`, or a later `'entry'`), that becomes the held fire's replacement. Once the cutoff has passed, the held entry is final: a re-derived entry that differs is counted as `entryLate`, not written. The cooldown comes out the same as blocking, since the re-derived fire starts its cooldown at the same trigger.
   - Why not the spec's wording: a stored fire doesn't record its trigger print. The nearest stand-in ("the last print at the trigger ms with the entry price") picks the wrong print on about a fifth of fires ("Data rules, run 2027-01-01" below).
   - If the new data no longer fires exactly at the held trigger, the held fire keeps its provisional entry. That is the cron's rule: a fire written on incomplete data stays.
3. **`entry_provisional` stays `true`** when the cutoff passes with no usable next print. The column means "written before its entry was known, and never replaced", which Phase 6 counts. It doesn't mean "the entry is the trigger print": a fire whose cutoff came before its 10 s wait, or whose next print came after the cutoff, is written with the trigger print and `false` (plan review 2, M-a). Only a replacement sets a `true` row `false`. Whether an entry is final is not stored: it is final once the wall clock passes its cutoff, which any instance can compute from the trigger.
   - A rebuild's re-derived fire is passed on as a replacement only when its entry (time or price) differs from the held fire's stored one; an equal entry sends nothing and leaves the flag. So a rebuilt detector that settles at the cutoff with the trigger print sends no same-price "replacement". A next print at the trigger ms with the trigger's price can't be told from the trigger print, and the stored entry is the same value either way.
   - `engine.expire` runs the detectors first, then marks fires final (Task 10).
4. **Reading past the reach.** The service reads prints until the reach end + `OVERLAP_MS`, so the reach's last prints still count if they commit late. Every fire's cutoff is at or before the reach end, so no entry waits on a later print. Outside the reach the stepper's gate counts 0, so no new fire can start (final review, recommendation 4).
5. **Scoring in two stages.** Stage A runs in parallel, at most 4 fires at once. It covers the record, the flow extension, Pass 1, macro, GexBot and the co-fire read. Stage B then runs one fire at a time, in the order stage A finishes. It covers Take-It and the queueing of the INSERT. So each fire's burst-storm list holds every fire queued before it (spec Phase 1, `addStoredFire`).
6. **The burst-storm list lives in memory.** It is loaded from the target table at start. `addStoredFire` appends a fire once its INSERT is queued, and the fire is removed again if the INSERT is dropped, or blocked by a stored fire at another trigger (decision 12). Take-It reads it through `buildTakeitDetectContext`'s `fetchRecentSameType` dependency (Task 4a), so no Take-It type changes.
7. **One queue for fills.** Every 10 s the service reads the target table's fires that have a fill due, and that read is also the crash sweep. It is a superset of the spec's "minute sweep".
8. **A rebuild runs at most once per chain per poll.** All of a poll's rows are applied to the store first. Then each chain that got a late row is rebuilt once.
9. **A `--dry-run --date <d>` flag** loads and re-derives a day with no lease and no writes, and prints counts, the load time and memory. Task 17's measurements use it. It is a CLI flag, not an env var (R7).
10. **SPXW and NDXP stay silent** until the index spec's `fillIndexSpots` exists. It isn't in the code yet (recon 2027-01-01). Their prints have no `underlying_price`: 0 of 10-27's 1,636,319 SPXW prints has one, and RUTW is the same (plan review 1). So the stepper never starts on them. They are 27% of the day's prints, so the store skips `SPOTLESS_ROOTS = ['SPXW', 'NDXP', 'RUTW']` (Task 6's `config.ts`) rather than hold them. Wiring the index spot in is a later task, once that module ships, and it removes the skip.
11. **The image's ignore file.** `lottery-stream/Dockerfile.dockerignore` replaces the root one for this build (BuildKit reads `<Dockerfile>.dockerignore`). Whether Railway honors it is unverified. If Railway's first build doesn't find `api/` or `src/`, Task 22 falls back to re-admitting them in the root `.dockerignore`, which is a nightly watch path and follows nightly's push window.
12. **A blocked INSERT reads the chain's stored fires** (plan review 1, B1). On `blocked`, the writer reads the chain's stored fires for the day: id, `trigger_time_ct`, `entry_time_ct`, `entry_price`, `entry_provisional` and `takeit_features`.
    - A stored row at the fire's own trigger is this fire. An earlier attempt committed and its response was lost: `withDbRetry` retries a "timeout" or a reset, and its per-attempt race abandons a request without cancelling it (`DB_RETRYABLE_RX` and `withDbRetry`, `api/_lib/db.ts`). The writer marks the fire stored with that id, keeps it in the burst-storm list and doesn't rebuild.
    - Any other stored row joins the held set. The fire is released, and the chain is rebuilt once, as the spec says ("re-derived from its stored fires").
13. **The store keeps only chains that can fire** (Global Constraints). On 10-27, 22.9% of universe prints are on chains no mode can take, and 27.4% are on spotless roots (plan review 1). That roughly halves the store.
14. **Rows come in id order, not time order, and ids don't commit in order.** uw-stream inserts each batch in `ws_trade_id` order (UUID order, `_flush` in `uw-stream/src/handlers/option_trades.py`), two batches at a time (`flush_concurrency = 2`), and the SPY, QQQ and SPXW shards have their own handlers. So a batch that took lower ids can commit after one with higher ids, and a poll reading `id > high_water` has already moved past it (plan review 2, finding 1).
    - Each 1 s poll also re-reads ids above the high-water mark of `SHORT_OVERLAP_MS` ago (default 5,000; Task 0 step 7 sets it), so such a row is seen within about a second of its commit. The 10 s re-read over `OVERLAP_MS` is the backstop, and reconciliation (Task 9) counts anything both miss.
    - The minute report counts the rows first seen by each re-read (`seenByShortOverlap`, `seenByOverlap`), so the live rate is visible from the first session.
    - The service sorts each poll's rows by `(executed_at, id)` within a chain before it appends them. The load appends its pages as they come and sorts each chain once when it ends.
    - A row is late only if it executed before the chain's newest print from an earlier poll. A late row rebuilds the chain (decision 8), at about 0.39 µs a print (plan review 1: 2.5 M pushes in 967 ms).
    - Task 0 step 5 measures how often that happens. If the rebuilds would take more than 200 ms of an average second at the measured rate, a checkpointed rebuild becomes its own task before Task 10.

## Data rules, run 2027-01-01

On `docs/tmp/lottery-tapes/tape-2026-10-26.jsonl.gz`, which was cut from `ws_option_trades`, using the scratch script `docs/tmp/lottery-stream/data-rules.mjs`:

- **The universe and DTE filter** (Task 9). The first run read the ticker lists with their comments in, and an apostrophe in one comment dropped GME and TLT (plan review 1, S1). Re-run with comments stripped, the script reads all 86 names:
  - It took 5,594,812 of 8,506,104 prints, with no zero prices and none off the universe. The tape holds the whole universe; 22 tickers had prints at DTE 0–3 that Monday.
  - It dropped 2,911,292 prints outside DTE 0–3.
  - 10-27 and 10-28 keep 6,159,127 and 5,726,411. All three are above the spec's "5.1 million, the study's largest day", so the budget is set on 10-27 (Global Constraints).
  - It can't miss canceled rows here, because the tape already excludes them. The SQL filter is pinned by Task 9's pglite test. The websocket sends no `canceled` field, so the filter removes nothing from rows it wrote; it can remove rows reloaded from the Full Tape (checked by a verifier, 2027-01-01, against the earlier rulings in `docs/superpowers/specs/uw-api-ws-alignment-2026-10-23.md`).
- **Task 0 step 1, run 2027-01-01** (`docs/tmp/lottery-stream/tape-measure.mjs`, same fix):

  | Day   | Kept      | Chains | Largest 5-min window, one chain | Chain-days whose OI changes | 10 × f64 columns |
  | ----- | --------- | ------ | ------------------------------- | --------------------------- | ---------------- |
  | 10-26 | 5,594,812 | 7,721  | 6,864                           | 0                           | 427 MiB          |
  | 10-27 | 6,159,127 | 15,720 | 11,640                          | 0                           | 470 MiB          |
  | 10-28 | 5,726,411 | 14,330 | 7,000                           | 0                           | 437 MiB          |

  The tapes were pulled `ORDER BY executed_at`, so they can't show rows out of time order; how often that happens live is Task 0 step 5's and step 7's to measure (plan review 2, M-i). The largest window is under 20,000, so no head-index task. OI is constant within a chain-day on the tapes.

- **Entry rules against the cron** (owner question 3; `docs/tmp/lottery-stream/entry-gaps-exact.ts`, on the streaming fires of the three tapes). Fires whose entry changes after they are shown: 60 s cap 21–27%, 30 s cap 14–18%, the cutoff 12–15%. Fires whose entry differs from the cron's: 11–14%, 8–10% and none, the last by construction, since that script models the cron as the cutoff. The owner chose the cutoff.
- **Task 17 step 2's comparison, run early** (`docs/tmp/lottery-stream/cron-replay.ts`, output in `cron-replay-2027-01-01.txt`). It replays the cron's own functions at each scan end (`detectChainFires` and `enrichFires` on `[E − 7 min, E)`, the 12-minute seed, the write rule, the first row per chain and trigger), and compares the result with Plan A's stepper plus the cutoff rule, standing in for `ChainEngine` (on a tape with no late rows the engine adds nothing to the stepper). Its cron counts, 3,676, 4,998 and 6,263, are within 1.5% of the study's port-parity counts for the 7-minute version (3,722, 5,026 and 6,334).

  | Day   | Cron  | Stepper | Both (chain + trigger ms) | `trigger_vol_to_oi_cum` differs | Entry differs | `alert_seq > 1` in both |
  | ----- | ----- | ------- | ------------------------- | ------------------------------- | ------------- | ----------------------- |
  | 10-26 | 3,676 | 4,039   | 2,551                     | 38                              | 13            | 18                      |
  | 10-27 | 4,998 | 5,983   | 3,403                     | 60                              | 15            | 16                      |
  | 10-28 | 6,263 | 7,367   | 4,177                     | 100                             | 24            | 20                      |
  - Every `trigger_vol_to_oi_cum` and entry difference is a fire the two trigger on different prints of the same millisecond. The stepper's day count passes 0.10 on an earlier print than the cron's 7-minute count, so the stepper's next print sits at the trigger ms, and the cron's value is the higher one (198 of 198). It missed none of these: each difference fell in that class.
  - `spot_at_first` and OI are equal on every fire both make, and `minutes_since_prev_fire` on every such fire with `alert_seq` 1, the only ones the script compares it on (plan review 3, finding 9; Task 17 step 2 compares it on all). No fire the cron stores only on a later run (395–697 a day) is among them, so the later-run entry exception never shows there.
  - The fire sets overlap by a Jaccard of 0.44–0.49 at the fire key. That is the gate change the owner chose ("go with streaming"; the study measured it by contract-day), not a fault; the shadow bar compares against the study's streaming fires (spec Phase 6).

- **A rejected rule: finding a stored fire's trigger print by price.** 1,201,558 of the kept prints (21.5%; `rerun-2027-01-01.txt`) are followed, on the same chain, by a print at the same millisecond and the same price. A rule of "the last print at the trigger ms with the entry price" would pick the wrong print about that often. Decision 2 replaces it, and needs no print matching.
- **Not on disk:**
  - the start-id margin (Task 9; Task 0's step 2 measures it on prod);
  - the overlap L (Task 0, step 3);
  - how late flow rows land behind their `ts`, which Task 12's re-read bound rests on (Task 0, step 5; the tapes hold option prints only);
  - how often a row commits after a row with a higher id, and how late, which `SHORT_OVERLAP_MS` and the post-load re-read rest on (Task 0, step 7: a live probe on the first session day; `received_at` can't show it, since a batch's rows all carry their transaction's start).

**Owner decision, 2027-01-01 (the Railway token):** the 15:30 CT redeploy (Task 20) needs a Railway token. Railway has no token scoped to one service. A project token covers one environment of the whole project, so it could also deploy uw-stream, sidecar and nightly. The owner chose a project token for `production`, held only in a GitHub Actions secret, in a workflow that runs only on `schedule` and `workflow_dispatch` from `main`. Rejected: no scheduled redeploy.

## Owner stops and push windows

- **Owner read 1:** Tasks 1, 1a, 2–4 and 4a. They change the live cron, the streaming stepper's entry rule (the owner's cutoff decision), the pipeline, the flow module, `takeit-fill-shap` and `takeit-detect`. They are held on the branch until the owner's yes, then pushed after the close. Astra reads the diff after the Strict review.
- **Owner read 2:** Tasks 7–16 (the service; "it computes and writes the scores"), after Task 17's checks. Nothing deploys until Task 22.
- **Not owner reads:** Tasks 0, 5, 6 and 17–22. Task 5 changes `api/_lib/sentry.ts` and the check-in used by every cron, so it is pushed after the close. Tasks 6 and 18–21 change global files and need a full gate before the push.
- **Push windows:**
  - Tasks 1–5: after the close, as for lottery `api/_lib` and cron code.
  - Task 6: after the close. Its `vercel.json` and `package.json` changes redeploy Vercel, and it touches no nightly watch path.
  - From Task 19 on: anything under `lottery-stream/` follows the new 08:00–15:25 CT guard.

## Review Focus

1. **A Neon blip mid-session.** A minute of failed polls must resume from the high-water mark with no gap. The minute's heartbeat is `error`, and late rows are re-derived. Test: Task 9, `resumes from the high-water mark after failed polls`.
2. **A backlog burst after a uw-stream outage.** Thousands of rows arrive with old `executed_at`. Each chain is rebuilt once per poll, not once per row. Test: Task 10, `a poll with 1,000 late rows on one chain rebuilds it once`.
3. **A replacement while the INSERT is still queued, or still in stage A.** The UPDATE must follow the INSERT, and it is dropped if the INSERT is dropped or blocked by another fire. A fire still in stage A takes the new entry into its INSERT. Tests: Task 11, `a replacement waits behind its queued INSERT and is dropped with it`; Task 12, `an entry that arrives during stage A goes into the INSERT`.
4. **Day rollover.** After a session ends, the store, held sets, flow series and burst-storm list are cleared, and the next day starts from a fresh load. Test: Task 16, `the next session starts empty`.
5. **DST and half days.** The reach in UTC moves on the Monday after a clock change, and ends early on a half day. Test: Task 7, `sessionPlan on 2027-03-15, 2027-11-08 and 2027-11-26`.

---

## File Structure

```text
lottery-stream/
  tsconfig.json               type-check config (Task 6)
  build.mjs                   esbuild bundle (Task 18)
  Dockerfile                  repo-root context build (Task 18)
  Dockerfile.dockerignore     this build's ignore file (Task 18)
  README.md                   service doc (Task 21)
  src/
    config.ts                 env → config, constants (Task 6)
    session.ts                session clock (Task 7)
    chain-store.ts            per-chain typed column arrays (Task 8)
    prints-source.ts          day load, poll, overlap re-read, reconciliation (Task 9)
    held-fires.ts             held set and canFire (Task 10)
    chain-engine.ts           detectors, rebuilds, expire, provisional finisher (Task 10)
    fire-writer.ts            per-chain FIFO writer, retry queue, replacement (Task 11)
    flow-series.ts            day-long flow series with overlap re-read (Task 12)
    same-type-fires.ts        the burst-storm list and addStoredFire (Task 12)
    fire-runner.ts            stage A / stage B scoring (Task 12)
    deferred-fills.ts         anchors, cluster_bonus, range_pos, sweep (Task 13)
    lease.ts                  Upstash writer lease (Task 14)
    health.ts                 /healthz (Task 15)
    heartbeat.ts              check-in schedule and status rule (Task 15)
    minute-report.ts          the minute log line, Axiom event, no-trades warning (Task 15)
    day-runner.ts             a session: restart order, loop, reconciliation (Task 16)
    main.ts                   entry: idle loop, signals, --dry-run (Task 16)
  __tests__/                  one test file per module, plus image-layout.test.ts (Task 18)
api/_lib/sentry-check-in.ts   the direct check-in, out of cron-instrumentation (Task 5)
scripts/_lib/lottery-stream-push-window.mjs   push guard (Task 19)
.github/workflows/lottery-stream-redeploy.yml  15:30 CT redeploy (Task 20)
scripts/_lib/newest-green-main.mjs   newest green main and the redeploy window (Task 20)
```

---

### Task 0: Measurements the plan's constants wait on

Read-only. No code is committed. The results go in this plan's ledger and in the "As measured" line each later task reads. Prod SQL runs only 05:00–18:00 CT (Neon sleeps outside it). Dec 31's prints stay in `ws_option_trades` until about 23:05 CT on 2027-01-02 (`cleanup-ws-option-trades`, retention 2 days), so steps 2 and 5 run by 18:00 CT on 2027-01-02. They can go from 05:00 CT on 2027-01-01.

- [x] **Step 1: Tapes (offline).** Done 2027-01-01; results in "Data rules, run 2027-01-01". On `docs/tmp/lottery-tapes/tape-2026-10-2{6,7,8}.jsonl.gz` (line format `[ticker, chain, type, strike, expiry, execMs, price, size, und, side, iv, delta, gamma, oi]`), restricted to the universe, report for each day:
  - universe prints;
  - chains;
  - the largest print count in any 5-minute and any 7-minute window of one chain;
  - the count of chain-days whose `oi` changes during the day;
  - the bytes a store of 10 float64 columns would take.

  Use a scratch script under `docs/tmp/lottery-stream/`.

- [x] **Step 2: Cold-load probe (prod, read-only, 05:00–18:00 CT, by 2027-01-02 18:00 CT).** A scratch script reads `DATABASE_URL` from `.env.local` without printing it. It runs Task 9's load query for 2026-12-31, paging by id with 20,000 rows a page, and reports:
  - pages and rows;
  - the largest page's bytes;
  - wall time serially, and with 4 pages at once over split id ranges;
  - the start-id query's time.

  It gives up after 10 minutes.

- [x] **Step 3: The longest uw-stream write.** Read `flush_max_s` in uw-stream's `uw-stream pipeline minute` log lines (`uw-stream/src/pipeline_stats.py`) over the last sessions Railway's log history keeps. Use read-only `railway logs` on the uw-stream service; `railway run` is never used. Report the maximum and the p99.
- [x] **Step 4: Live `alert_seq` (prod, read-only).** Over the last 20 sessions of `lottery_finder_fires`, count fires by `alert_seq`. If more than 1% have `alert_seq > 1`, stop: owner question 6's premise that live fires are first of their run doesn't hold, and the owner hears it before Task 12.
- [x] **Step 5: Late rows (prod, read-only, by 2027-01-02 18:00 CT).** On 2026-12-31's `ws_option_trades`, over the store's chains (Global Constraints):
  - Count, for each minute, the rows that executed before their chain's newest print received at least 1 s earlier. Use `received_at` as the stand-in for when a poll sees a row, and say so in the ledger.
  - For each such row, add the chain's print count so far. The minute's rebuild time is that sum × 0.39 µs.
  - Report the count and the rebuild time for the median minute, the largest minute, and the 09:30–09:35 ET minutes.
  - On 2026-12-31's `ws_net_flow_per_ticker`, report the maximum and the p99.9 of `received_at − ts` over the session: how long after its tick time a flow row becomes readable, with `received_at` again the stand-in. Task 12's flow re-read reaches back `OVERLAP_MS` from the last read's start, so step 6 sizes `OVERLAP_MS` to cover it.
- [x] **Step 6: Record.** Done 2027-01-01 (ledger; "As measured" under Task 6). In the ledger, record:
  - `OVERLAP_MS = max(60_000, ceil(max flush_max_s) * 1000 + 11_000, <step 5's flow maximum in ms> + 10_000)` rounded up to 5 s. If step 3 found no logs, use 90,000 for its term and say so.
  - `PAGE_ROWS` and `LOAD_CONCURRENCY`: the largest page under 16 MiB, and the concurrency that brings step 2 under 3 minutes once its time is scaled linearly from 12-31's row count to 6,159,127 kept prints, the budget day (plan review 2, M-h).
  - Step 1's largest 5-minute window was 11,640, under 20,000, so no head-index task.
  - Step 5's rebuild time. If an average second in any minute needs more than 200 ms of rebuilds, a checkpointed rebuild becomes its own task before Task 10 (decision 14), and the plan is re-reviewed with it.
- [ ] **Step 7: Live commit-order probe (prod, read-only, the first session day: Monday 2027-01-04, 08:30–09:00 CT).** The blocker is the calendar: 01-01 is a holiday and there is no session before Monday, and only a live poll sees commit order (decision 14). A scratch script reads `DATABASE_URL` from `.env.local` without printing it and polls `ws_option_trades` as the service would: each second, the ids above its high-water mark, plus the ids above the high-water marks of 1, 2, 5, 10, 30 and 60 s ago, and every 10 s those of `OVERLAP_MS` and `OVERLAP_MS` + 30 s ago (step 6's value). It records each row first seen by a re-read rather than the forward read, and how long after the high-water mark passed its id. It reads ids and `executed_at` only, and stops polling at 09:00 CT. At 09:05 CT it reads every id between the probe's first and last high-water marks once more and counts the ones no read saw. Report:
  - such rows per minute, and the share of the minute's rows;
  - the maximum and the p99.9 of the delay;
  - the count of ids no read saw, which the re-reads' reach can't show (plan review 3, finding 6). A non-zero count goes to the owner before Task 10, with the ids' delays as the 09:05 read finds them;
  - for each such row, its chain's print count so far, so its rebuild cost joins step 5's.

  Record `SHORT_OVERLAP_MS` as the p99.9 delay + 1 s, rounded up to 1 s, with a floor of 5,000. If the maximum delay is over `OVERLAP_MS − 10 s`, raise `OVERLAP_MS` to cover it. Add the late rows to step 5's rebuild budget. Task 10 doesn't start until this step is recorded, because the checkpointed-rebuild decision rests on it.

### Task 1: Cron follow-ups from Plan A (owner read 1)

**Files:**

- Modify: `api/_lib/lottery-fire-pipeline.ts`, `api/cron/detect-lottery-fires.ts`, `api/_lib/ticker-flow-snapshot.ts`
- Test: `api/__tests__/lottery-fire-pipeline.test.ts`, `api/__tests__/detect-lottery-fires.test.ts`

**Interfaces:**

- Produces:
  - `export function isEligibleChain(group: ChainGroup): boolean`, which is `group.ticks.length >= PER_CHAIN_MIN_PRINTS && group.oi > 0`. It is the one rule the cron's seed filter and `prepareFires` both call (final review, minor 3).
  - `export interface ChainMeta { ticker: string; optionChain: string; optionType: 'C' | 'P'; strike: number; expiry: string }`. A `ChainGroup` fits it, and so does the service's `ChainDay.meta` (Task 8).
  - `export function toFireRecord(fire: LotteryFire, chain: ChainMeta, date: string): LotteryFireRecord | null`. It holds `prepareFires`' per-record step: `enrichFires` on the one fire, the `OUT_OF_UNIVERSE` drop (→ `null`) and the date/DTE re-stamp (minor 5). `prepareFires` calls it with the group. `daysBetween` stays private.
  - `DbClient` becomes `ReturnType<typeof getDb>` in both files that declare or use it (minor 4).
  - `export function chainDte(date: string, expiry: string): number`. It is `daysBetween`, exported under this name, and both `toFireRecord` and the service's chain engine call it.

- [ ] **Step 1: Write the failing tests.**
  - `toFireRecord on a single fire gives null ratios and no RE-LOAD tag`: one fire in, `burstRatioVsPrev` and `entryDropPctVsPrev` null, `reloadTagged` false.
  - `toFireRecord returns null for an OUT_OF_UNIVERSE chain`.
  - `toFireRecord re-stamps dte from date and expiry`: date `2027-01-04`, expiry `2027-01-06` → `dte === 2`.
  - `isEligibleChain needs 5 prints and open interest`: 4 prints → false; 5 prints with OI 0 → false; 5 prints with OI 1 → true.
- [ ] **Step 2: Run them and see them fail.** Run `npx vitest run api/__tests__/lottery-fire-pipeline.test.ts`. Expected: FAIL, `toFireRecord` is not exported.
- [ ] **Step 3: Implement.** Move the code; don't rewrite it. The cron's existing tests must pass unedited, apart from import paths.
- [ ] **Step 4: Run the tests and `npm run review`.** Expected: PASS, and `detect-lottery-fires.test.ts` passes with its call counts unchanged.
- [ ] **Step 5: Commit** `refactor(lottery): Share the chain rule and the per-fire record step`.

### Task 1a: The cron's cutoff for a streaming entry, and which chains can fire (owner read 1)

The owner's decision of 2027-01-01 (spec question 3 and "Entry" in Phase 1). `slice` mode, and so the cron, doesn't change.

**Files:**

- Modify: `api/_lib/lottery-finder.ts`; the parity tools `scripts/gen_streaming_parity_fixture.py`, `scripts/streaming_parity_check.py` and `scripts/_lib/streaming-parity-tape.ts`; the fixture `api/__tests__/fixtures/lottery-streaming-parity.json`, regenerated
- Test: `api/__tests__/lottery-chain-detector-streaming.test.ts`, `api/__tests__/lottery-finder.test.ts`, `api/__tests__/lottery-streaming-parity.test.ts`, `scripts/_lib/streaming-parity-tape.test.ts`, `scripts/test_streaming_parity_check.py`

**Interfaces:**

- Produces:
  - `export function entryCutoffMs(scanEndsMs: readonly number[], triggerMs: number): number`: the first scan end at or after the trigger. `asStreamingFire` already finds it this way, and the service calls it for the wall-clock rule (Task 10).
  - `export function chainModePossible(ticker: string, dte: number): boolean`: whether `classifyMode` could ever give this ticker and DTE a mode. True for DTE 0 on a `LOTTERY_V3_TICKERS` name, and for DTE 1–3 on a `LOTTERY_EXTENDED_TICKERS` name other than SPY and IWM, upper-cased as `classifyMode` does.
  - `ENTRY_REPLACE_CAP_MS` is removed. Search `api/`, `scripts/`, `lottery-stream/` and `docs/superpowers/` for its other uses.
- The `streaming` rules. T is the trigger and C its cutoff:
  - The next print p pushed while the fire waits settles it as final: with p if p executed at or before C, else with the trigger print.
  - `expire(now)` with `now >= C` settles a waiting fire as final with the trigger print. With `now < C` and `now − T >= ENTRY_WAIT_MS`, it emits the fire as provisional.
  - With the fire provisional, the next print p gives an `'entry'` event if p executed at or before C, and nothing otherwise. Either way the fire stops waiting for an entry.
  - `expire(now)` with `now >= C` ends a provisional fire's wait, with no event.
  - `finish()` settles a waiting fire with the trigger print, as today.

- [ ] **Step 1: Write the failing tests.** The scan ends are at :16 past each minute.
  - `a next print by the cutoff is the entry`: T 10:00:05, p 10:00:09 → `'fire'` with entry 10:00:09, `entryProvisional` false.
  - `a next print after the cutoff leaves the trigger price`: T 10:00:05, p 10:00:20 pushed with no `expire` before it → `'fire'` with the trigger print, `entryProvisional` false.
  - `the cutoff before the 10 s wait settles the fire final`: T 10:00:10, `expire(10:00:16)` → `'fire'` with the trigger print, `entryProvisional` false.
  - `provisional at 10 s, replaced by a print before the cutoff`: T 10:00:20, `expire(10:00:30)` → provisional; p 10:00:55 → `'entry'` at 10:00:55.
  - `no replacement after the cutoff`: the same T, p 10:01:20 → no event.
  - `entryCutoffMs takes a trigger exactly at a scan end`: T 10:00:16.000 → 10:00:16.000.
  - `chainModePossible`: a V3 name at DTE 0 → true; SPY at DTE 1 → false; an extended name other than SPY and IWM at DTE 2 → true; any name at DTE 4 → false; a name only in `LOTTERY_V3_TICKERS` at DTE 1 → false.
  - Parity: the fixture gains each fire's `triggerPrice`. `lottery-streaming-parity.test.ts` and `streaming_parity_check.py` expect the cutoff rule's entry: the fixture's next print if it executed at or before the fire's cutoff, else the trigger time and price. Fires are keyed as today.
- [ ] **Step 2: Run them and see them fail.** Run `npx vitest run api/__tests__/lottery-chain-detector-streaming.test.ts`. Expected: FAIL, `entryCutoffMs` is not exported.
- [ ] **Step 3: Implement.** Regenerate the fixture with `scripts/gen_streaming_parity_fixture.py`. `detectChainFires`' tests pass unedited.
- [ ] **Step 4: Run the tests, `npm run test:scripts` and `npm run review`.**
- [ ] **Step 5: Commit** `feat(lottery): Give a streaming fire the cron's entry cutoff`.

### Task 2: The fire row, the INSERT and the feed-tier count move out of the cron (owner read 1)

**Files:**

- Modify: `api/_lib/lottery-fire-pipeline.ts`, `api/cron/detect-lottery-fires.ts`
- Test: `api/__tests__/lottery-fire-pipeline.test.ts`, a new `api/__tests__/lottery-fire-insert-pglite.test.ts`

**Interfaces:**

- Consumes: `LotteryFiresTable` (pipeline module).
- Produces:
  - `export interface FireRow` holds one value for each column of the cron's INSERT, in its order, plus `trigger_vol_to_oi_day`, `entry_provisional` and `fills_pending`. Keys are column names.
  - `export function buildFireRow(input: { prepared: PreparedFire; macro: MacroSnapshot; takeit: FireTakeitResult; gex: FireTimeGexbotSnapshot | null; anchors: AnchorLegs | null; clusterBonus: number | null; rangePos: number | null; scoreVersion: string; entryProvisional: boolean; fillsPending: readonly FillName[] | null }): FireRow`. `scoreVersion` is the `active` weights' version, which the cron writes today (plan review 2, M-d). The cron passes its values, `entryProvisional: false` and `fillsPending: null`. The service passes NULL for the deferred columns and names them in `fillsPending`.
  - `export function fireRecordFromRow(row: StoredFireRow): LotteryFireRecord`, with `StoredFireRow` the stored columns `buildFireRow` writes from the record (`rec.*` in the cron's INSERT, plus `trigger_vol_to_oi_day`), as the Neon driver returns them (NUMERIC as text, timestamps as `Date`). The service rebuilds a held fire's record with it after a restart (Task 12; plan review 2, finding 4).
  - `export function scorePreparedFire(ctx: LotteryScoringContext, rec: LotteryFireRecord, cumNcpAtFire: number | null, cumNppAtFire: number | null): PreparedFire`: Pass 1 once the flow values are known (alignment, the `active` score and the `takeit` score). `scoreFireRecord` becomes its flow lookup followed by this call, with no change to what it returns. A replacement re-scores with it from the stored flow values, so it reads no flow series.
  - `export async function countCooldownRepeats(db: DbClient, table: LotteryFiresTable, date: string): Promise<{ optionChainId: string; repeats: number }[]>`: the cron's "Repeat guard" query, moved as is apart from the table, with its `withDbRetry(…, 2, 10_000)`. The service's minute report calls it on its target table (Task 15; plan review 2, M-b).
  - `export type FillName = 'anchors' | 'cluster' | 'range_pos'`.
  - `export type InsertOutcome = { kind: 'stored'; id: number } | { kind: 'blocked' }`.
  - `export async function insertFire(db: DbClient, table: LotteryFiresTable, row: FireRow, rule: 'cron' | 'write-rule'): Promise<InsertOutcome>`.
    - `'cron'` is today's statement: `ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING RETURNING id`. It gives `blocked` when no row comes back.
    - `'write-rule'` adds `WHERE NOT EXISTS (SELECT 1 FROM <table> s WHERE s.option_chain_id = <chain> AND s.date = <date> AND s.trigger_time_ct > <trigger> - interval '5 minutes')`. It is written as `INSERT … SELECT …`.
    - The table name is interpolated only from the closed `LotteryFiresTable` union.
  - `export async function countFeedTiers(db: DbClient, table: LotteryFiresTable, date: string, cutoffs: FeedCutoffs): Promise<{ tier1: number; tier2: number; tier3: number }>`. It is the cron's feed-tier monitor query and its `tierFromQas` loop, moved as is.
  - `export function loadLotteryPriorWinRates(db: DbClient, beforeDate: string): Promise<PriorWinRateRow[]>`. It is the cron handler's `loadPriorWinRates` closure, moved as is: it reads the live `lottery_finder_fires` in both the cron and the service (plan review 1, S7). The cron passes `(d) => loadLotteryPriorWinRates(db, d)` to `priorSessionWinRatesForDay`.

- [ ] **Step 1: Write the failing tests.**
  - pglite, against migrations through 220:
    - `write-rule blocks a trigger inside a stored fire's cooldown`: stored at 10:00:05.000 → 10:00:04.200 blocked, 10:05:04.500 blocked, 10:05:05.000 stored. This is the spec's example.
    - `write-rule blocks a trigger earlier than a stored fire on the chain`.
    - `the cron rule stores a second fire 3 minutes later`: today's behavior, the seed being the cron's guard.
    - `both rules write to the shadow table when asked`.
  - Unit: `buildFireRow writes NULL in every deferred column the service names`, with `cluster_bonus` NULL, not 0.
  - pglite: `fireRecordFromRow reads back the record buildFireRow wrote`: insert a made-up fire, select its row, and compare the record field by field, `triggerVolToOiDay` and `cheapCallPmTagged` included.
  - Unit: `scoreFireRecord equals its flow lookup plus scorePreparedFire`: the same record and flow series give the same `PreparedFire` both ways.
  - pglite: `countCooldownRepeats counts a fire under the cooldown after the chain's previous one`, on each table.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** The cron calls `buildFireRow`, `insertFire(…, 'cron')`, `countFeedTiers`, `countCooldownRepeats` and `loadLotteryPriorWinRates`. Its INSERT gains the three migration-220 columns at their defaults: `trigger_vol_to_oi_day` (null for a slice fire), `entry_provisional = false` and `fills_pending = NULL`. Those are the values the cron's rows get today by default, so its stored values, its other SQL and its call counts stay the same (plan review 2, M-d).
- [ ] **Step 4: Run `npm run review`.** Expected: PASS, with `detect-lottery-fires.test.ts`'s mock sequence unchanged.
- [ ] **Step 5: Commit** `refactor(lottery): Move the fire row, INSERT and tier count into the pipeline`.

### Task 3: Flow rows for a series that extends (owner read 1)

**Files:**

- Modify: `api/_lib/ticker-flow-snapshot.ts`
- Test: `api/__tests__/ticker-flow-snapshot.test.ts`, a new `api/__tests__/ticker-flow-rows-pglite.test.ts`

**Interfaces:**

- Produces:
  - `export interface FlowRow { id: number; tsText: string; tsMs: number; netCallPrem: number; netPutPrem: number }`. `tsText` is `to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`, so two ticks 1 µs apart stay two rows (the net-flow same-ms spec, `2026-12-30-net-flow-same-ms-ticks-design.md`).
  - `export async function fetchTickerFlowRows(db: DbClient, ticker: string, date: string, sinceTsText: string | null): Promise<FlowRow[]>`. It reads `ws_net_flow_per_ticker` over the same session window as `fetchTickerFlowSeries`, with `ts >= sinceTsText` when given, ordered by `ts, id`.
  - `export function seriesFromFlowRows(rows: readonly FlowRow[]): TickerFlowSeries`. It gives running sums in `(tsText, id)` order.

- [ ] **Step 1: Write the failing tests.** All on pglite:
  - `seriesFromFlowRows(all rows) equals fetchTickerFlowSeries on the same table`: a made-up day of 200 ticks, with two ticks 1 µs apart.
  - `fetchTickerFlowRows keeps two ticks one microsecond apart`.
  - `a since read returns the overlap rows again`: the caller merges them by id.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** `fetchTickerFlowSeries` and its history-table fallback are unchanged.
- [ ] **Step 4: Run `npm run review`.**
- [ ] **Step 5: Commit** `feat(flow): Read per-ticker flow rows for an extending series`.

### Task 4: `takeit-fill-shap` writes flags only for the vector it explained (owner read 1)

**Files:**

- Modify: `api/cron/takeit-fill-shap.ts`
- Test: `api/__tests__/takeit-fill-shap.test.ts`

**Interfaces:**

- `writeTopFeatures` takes the `takeit_features` text it explained, for each id. Its UPDATE adds `AND t.takeit_features = u.explained::jsonb`, with a third `unnest` array. This holds for both alert types.

- [ ] **Step 1: Write the failing test.** `a vector replaced between the select and the update gets no flags`: the select returns vector A, the row then holds B, and the UPDATE writes 0 rows. Assert the statement carries the explained array.
- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm run review`.**
- [ ] **Step 5: Commit** `fix(takeit): Write SHAP flags only for the features they explain`.

### Task 4a: Load the Take-It bundle apart from each fire's context (owner read 1)

**Why** (plan review 3, findings 1 and 7). The service scores one fire at a time in stage B. `loadTakeitDetectContext` calls `getBundle` first. After a transient Blob failure with a bundle cached, `refreshBundle`'s `giveUp` returns the cached bundle without moving `fetchedAt`, and a bad manifest entry served by the last good model does the same (`api/_lib/takeit-bundle-loader.ts`, read 2027-01-01). So every later call asks Blob again, for up to `BUNDLE_LOAD_DEADLINE_MS` (10 s) each. The stepper made 56 fires at 08:40 CT on 10-27, so a Blob stall then would hold stage B for minutes. A cron calls it once a run and isn't hurt. This task splits the load so the service can fetch the bundle once a minute, off stage B (Task 12). The crons' path doesn't change; the loader isn't touched.

**Files:**

- Modify: `api/_lib/takeit-detect.ts`
- Test: `api/__tests__/takeit-detect.test.ts`

**Interfaces:**

- `export const COFIRE_LOOKBACK_MIN = 10`, today module-private. Task 12's co-fire read passes it.
- `export const PREFETCH_DEADLINE_MS = 5_000`, today module-private. Task 12 bounds stage A's reads with it (Task 4a review, finding 1).
- `export type TakeitBundleLoad = { bundle: TakeitBundle; unavailable: BundleUnavailable | null } | { bundle: null; failure: TakeitPrefetchFailure | null }`.
- `export async function loadTakeitBundle(alertType: AlertType): Promise<TakeitBundleLoad>`: the part of `loadTakeitDetectContext` before the prefetch. It calls `getBundle` with its report held, as today. A throw is sent to Sentry as today, with `where: 'loadTakeitDetectContext'` kept, and returned as a `failure` of kind `'error'`. The field stays because two existing tests assert it (`takeit-detect.test.ts`, "returns null, captures once…", and `takeit-detect-malformed-bundle.test.ts`). It does not keep the Sentry issue's group, which comes from the stack and message, not `extra`: the new `loadTakeitBundle` frame may open a new issue on the first such error. The service's events carry the same `where`, and Task 5's `source` tag tells them apart. A null bundle returns the held report as its `failure`.
- `export async function buildTakeitDetectContext(loaded: TakeitBundleLoad, alertType: AlertType, deps: TakeitContextDeps, onPrefetchFailure?: (f: TakeitPrefetchFailure) => void): Promise<TakeitDetectContext | null>`: the rest, with today's rules. A null bundle reports its `failure` and returns null. A last good model returns null to a caller with no callback. The prefetch runs under `PREFETCH_DEADLINE_MS`, with today's Sentry events and reports.
- `loadTakeitDetectContext(alertType, deps, onPrefetchFailure)` becomes `buildTakeitDetectContext(await loadTakeitBundle(alertType), alertType, deps, onPrefetchFailure)`. Its signature and behavior stay as they are.

- [ ] **Step 0: Remove the file's one unused export, in its own commit** (the Step 0 rule: `takeit-detect.ts` is 539 lines). `TakeitScoreResult` is exported but used only inside the file: a search of `api`, `src`, `scripts`, `lottery-stream` and `ml` for each export's name found no other use of it (2027-01-01). Drop its `export`, run `npm run review`, and commit `refactor(takeit): Drop an unused export`. It is part of owner read 1.
- [ ] **Step 1: Write the failing tests.**
  - `one bundle load serves many contexts`: one `loadTakeitBundle`, then three `buildTakeitDetectContext` calls → `getBundle` called once, three contexts.
  - `a last good model is reported on every context built from it`: a load with `unavailable` of kind `'error'` and a `servedVersion` → each build with a callback reports it once and returns a context; a build with no callback returns null.
  - `a failed load is reported on every build and prefetches nothing`: `{ bundle: null, failure }` → each build reports `failure`, and no dependency is called.
  - `a thrown load is captured once`: `getBundle` throws an `Error`, as the existing "returns null, captures once…" test does → `loadTakeitBundle` returns a `failure` of kind `'error'` after one `captureException`; three builds make three reports and no further capture.
  - Every existing test in `takeit-detect.test.ts` and `takeit-detect-malformed-bundle.test.ts` passes unchanged: that is the crons' path.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm run review`.**
- [ ] **Step 5: Commit** `refactor(takeit): Load the bundle apart from each fire's context`.

Then comes owner read 1: a Strict review of Tasks 1–4a, Astra `diff`, and the owner's yes before the push.

### Task 5: Shared modules outside Vercel (spec Phase 5a)

**Files:**

- Create: `api/_lib/sentry-check-in.ts`
- Modify: `api/_lib/cron-instrumentation.ts`, `api/_lib/sentry.ts`, `api/_lib/env.ts`, `docs/ENVIRONMENT.md`, `.env.example`
- Test: `api/__tests__/sentry-check-in.test.ts`, `api/__tests__/sentry.test.ts` (or the existing Sentry init test)

**Interfaces:**

- Produces:
  - `export async function sendCheckIn(input: SentryCheckInInput): Promise<string>`. It is `sentryCheckInDirect`'s body, moved. It sends when `VERCEL_ENV === 'production'` or `RAILWAY_ENVIRONMENT === 'production'`.
  - `SentryCheckInInput`, `toMonitorConfigPayload` and `SentryMonitorConfigPayload` move with it, so a check-in can still carry `monitorConfig: CronMonitorConfig` (`api/_lib/cron-schedules.ts`).
  - The module imports neither `@vercel/functions` nor `./api-helpers.js`.
- `sentry.ts` is enabled on either production variable. With `RAILWAY_ENVIRONMENT` set, it uses `environment = RAILWAY_ENVIRONMENT`, the production trace rate (0.25), `serverName = 'lottery-stream'` and the tag `source: 'lottery-stream'` on every event (Task 22 checks for it). Only this service loads `api/_lib/sentry.ts` on Railway; the other Railway services are Python.
- `RAILWAY_ENVIRONMENT`: `z.string().min(1).optional()`.

- [ ] **Step 1: Write the failing tests.**
  - `sendCheckIn sends on RAILWAY_ENVIRONMENT=production`.
  - `sendCheckIn returns early with neither variable`.
  - `sendCheckIn sends the monitor config it is given`.
  - `sentry init is enabled on Railway with serverName lottery-stream and the source tag`.
  - `sentry-check-in.ts imports nothing Vercel-only`: read the file's imports.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** `cron-instrumentation.ts` imports `sendCheckIn`, and no cron's behavior changes.
- [ ] **Step 4: Run `npm run review`.**
- [ ] **Step 5: Commit** `feat(sentry): Send check-ins and errors from Railway's production`. Push after the close.

### Task 6: Service config and wiring

It touches about 15 files, over the five-file guide. It stays one task, because `npm run review` can't plan a file in a folder `gate-plan.mjs` doesn't know, and `tsc` fails on a config with no inputs (plan review 1, M5).

**Files:**

- Create: `lottery-stream/tsconfig.json`, `lottery-stream/src/config.ts`, `lottery-stream/__tests__/config.test.ts`
- Modify:
  - `api/_lib/env.ts` (`LOTTERY_STREAM_TARGET: z.enum(['shadow', 'live']).optional()`, and `PORT: z.coerce.number().int().positive().optional()`, which the health server reads, default 8080; plan review 2, M-j), `docs/ENVIRONMENT.md` and `.env.example`, in this commit (R7);
  - `package.json`: add `tsc --noEmit -p lottery-stream/tsconfig.json` to `type-check` but not to `build`;
  - `vite.config.ts`: add `lottery-stream/**/*.test.ts` to `TEST_INCLUDE`, and `lottery-stream/src/**/*.ts` to `coverage.include`, with no new glob key (`coverage-thresholds.test.mjs` counts them);
  - `eslint.config.ts`: add `lottery-stream/**/*.ts` to the `.js`-extension block, the no-scripts-imports block and the api `no-restricted-syntax` block. Its tests get the test relaxations.
  - `scripts/_lib/gate-plan.mjs`: add `lottery-stream/**` to `AREA_PATTERNS.app`; update `vitestStageOf` and `RULES`. Also update its test.
  - `scripts/_lib/import-cycles.test.mjs` and `eslint-api-src-scope.test.mjs`: walk `lottery-stream/src` too.
  - `.github/workflows/ci.yml`: add the folder to the `app` path filter.
  - `vercel.json` `ignoreCommand`: add `':!lottery-stream'`. Also update `api/__tests__/vercel-ignore-command.test.ts`, and add `/lottery-stream/` to `.vercelignore`.
  - The esbuild devDependency waits for Task 18, which first uses it.

**Interfaces:**

- Produces:
  - `export interface StreamConfig { target: 'shadow' | 'live'; table: LotteryFiresTable; dryRun: boolean; dryRunDate: string | null }`.
  - `export function loadConfig(env: NodeJS.ProcessEnv, argv: readonly string[]): StreamConfig`. A missing `LOTTERY_STREAM_TARGET` is `shadow`, and a bad value throws at boot.
  - The constants every later task imports are exported from `config.ts`:
    - `POLL_INTERVAL_MS = 1_000`, `OVERLAP_INTERVAL_MS = 10_000`, and `OVERLAP_MS`, `SHORT_OVERLAP_MS` (5,000 until Task 0 step 7 sets it), `PAGE_ROWS`, `LOAD_CONCURRENCY` from Task 0;
      - **As measured (Task 0 step 6, 2027-01-01):** `OVERLAP_MS = 60_000`, `PAGE_ROWS = 20_000`, `LOAD_CONCURRENCY = 4`, `SHORT_OVERLAP_MS = 5_000`. Step 7's values go in with Task 10 (ledger).
    - `FIRE_CONCURRENCY = 4`, `RETRY_INTERVAL_MS = 60_000`, `FILLS_INTERVAL_MS = 10_000`;
    - `ANCHOR_FILL_DELAY_MS = 30_000 + OVERLAP_MS`, `CLUSTER_FILL_DELAY_MS = 360_000`, `FILL_LIMIT_MS = 900_000`;
    - `NO_PRINTS_WARN_MS = 120_000`, `READ_PAST_REACH_MS = OVERLAP_MS` (decision 4), `POLL_START_BEFORE_OPEN_MS = 1_200_000`, `FILLS_AFTER_REACH_MS = 900_000`;
    - `DB_ATTEMPT_TIMEOUT_MS = 8_000`: the per-attempt timeout every service write passes to `withDbRetry`, which has no default (Task 14);
    - `SPOTLESS_ROOTS = ['SPXW', 'NDXP', 'RUTW'] as const` (decision 10);
    - `MONITOR_SLUG = 'lottery-stream'`.

- [ ] **Step 1: Write the failing tests.**
  - `config defaults to shadow`.
  - `config rejects a bad target`.
  - `live maps to lottery_finder_fires and shadow to lottery_finder_fires_shadow`.
  - `--dry-run needs --date`.
  - The gate-plan test: `lottery-stream files plan as app`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and `npm run review`.** It changes global files, so the branch's last commit before the push runs `npm run review -- --full`.
- [ ] **Step 5: Commit** `feat(lottery-stream): Add the service config and the folder to the checks`.

### Task 7: Session clock

**Files:**

- Create: `lottery-stream/src/session.ts`, `lottery-stream/__tests__/session.test.ts`

**Interfaces:**

- Consumes: `cronScanEnds(date)`, `isTradingDay`, `getMarketCloseHourET` (`src/data/marketHours.ts`).
- Produces:
  - `export interface SessionPlan { date: string; pollStartMs: number; reachStartMs: number; reachEndMs: number; readEndMs: number; fillsEndMs: number; scanEndsMs: readonly number[] }`.
    - `reachStartMs = scanEndsMs[0] − 7 min` and `reachEndMs = scanEndsMs.at(-1)`;
    - `pollStartMs` is the cash open − 20 min;
    - `readEndMs = reachEndMs + READ_PAST_REACH_MS`;
    - `fillsEndMs = reachEndMs + FILLS_AFTER_REACH_MS`.
  - `export function sessionPlan(date: string): SessionPlan | null`, which is null on a non-trading day.
  - `export function etDateOf(ms: number): string`.
  - `export function nextSessionPlan(nowMs: number): SessionPlan`: the first plan with `fillsEndMs > nowMs`.

- [ ] **Step 1: Write the failing tests.**
  - `a full day: 2027-01-04`: poll 08:10:00, reach 08:18:16 → 15:05:16, read end = reach end + `OVERLAP_MS`, fills end 15:20:16 CT.
  - `a holiday and a weekend give null`: 2027-01-01, 2027-01-02.
  - `sessionPlan on 2027-03-15, 2027-11-08 and 2027-11-26`: the UTC reach moves an hour across each clock change; 2027-11-26 is a half day, so the reach ends at 12:05:16 CT.
  - `nextSessionPlan after the fills end is the next trading day`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Add the session clock`.

### Task 8: Chain store

**Files:**

- Create: `lottery-stream/src/chain-store.ts`, `lottery-stream/__tests__/chain-store.test.ts`

**Interfaces:**

- Produces:
  - `export interface PrintRow { id: number; ticker: string; optionChain: string; optionType: 'C' | 'P'; strike: number; expiry: string; executedAtMs: number; price: number; size: number; underlyingPrice: number | null; side: 'ask' | 'bid' | 'mid' | 'no_side'; iv: number | null; delta: number | null; gamma: number | null; openInterest: number | null }`.
  - `export type AppendOrder = 'in-order' | 'late' | 'duplicate'`.
  - `export class ChainDay`:
    - `readonly meta: ChainMeta` (Task 1);
    - `get length(): number`;
    - `append(row: PrintRow): AppendOrder`, for the poll. A late row is placed in its `(executedAtMs, id)` position; a duplicate id changes nothing. The caller sorts a poll's rows for the chain by `(executedAtMs, id)` first (decision 14), so only a row older than an earlier poll's is late;
    - `load(row: PrintRow): void`, for the day load: appends with no order check. `seal(): void` then sorts the chain by `(executedAtMs, id)` once and drops repeated ids. `append` throws on a chain that was loaded and not sealed;
    - `tickAt(i: number): OptionTradeTick`, `idAt(i: number): number`, `timeAt(i: number): number`;
    - `indexOfId(id: number): number`;
    - `get lastId(): number`;
    - `get bytes(): number`.
  - `export class ChainStore`:
    - `add(row: PrintRow): { chain: ChainDay; order: AppendOrder }`, and `loadRow(row: PrintRow): void` with `sealAll(): Promise<void>` for the day load. `sealAll` yields with `setImmediate` after every 500 chains, so `/healthz` and the lease renew keep running while it sorts (plan review 2, M-k);
    - `get(optionChain: string): ChainDay | undefined`;
    - `chains(): IterableIterator<ChainDay>`;
    - `clear(): void`;
    - `get prints(): number`, `get bytes(): number`.
- Columns are growable typed arrays: `Float64Array` for the time, price, size, spot, IV, delta, gamma, OI and id columns (NaN for null), and `Uint8Array` for the side. `tickAt` builds the `OptionTradeTick` the stepper takes, with `executedAt` as a `Date` and NaN back to null.

- [ ] **Step 1: Write the failing tests.**
  - `appends in order and reads ticks back`.
  - `a late row lands in time order and reports late`.
  - `same ms, lower id is late`.
  - `a repeated id is a duplicate and changes nothing`.
  - `null columns round-trip as null`.
  - `bytes grows with capacity, not per row`.
  - `a load in id order, not time order, seals into time order`: rows with ids 1, 2, 3 at 10:00:02, 10:00:01, 10:00:03 → ticks in time order 2, 1, 3, with a repeated id 2 dropped.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Keep each chain's prints in typed columns`.

### Task 9: Prints source: the day load, the poll, the overlap re-read and reconciliation

**Files:**

- Create: `lottery-stream/src/prints-source.ts`, `lottery-stream/__tests__/prints-source-pglite.test.ts`

**Interfaces:**

- Consumes: `PrintRow`; `OVERLAP_MS`, `SHORT_OVERLAP_MS`, `PAGE_ROWS`, `LOAD_CONCURRENCY` and `SPOTLESS_ROOTS` from `config.ts`; `chainModePossible` (Task 1a) and `chainDte` (Task 1).
- Produces:
  - `export function keepRow(row: PrintRow, date: string): boolean`: the store's filter, `chainModePossible(row.ticker, chainDte(date, row.expiry))`. The SQL's `$universe` already leaves out `SPOTLESS_ROOTS`.
  - `export interface PrintsSource`:
    - `loadDay(onRows: (rows: PrintRow[]) => void): Promise<{ rows: number; highWater: number; ms: number }>`. It passes `onRows` only the rows `keepRow` accepts (plan review 2, M-k), and `rows` counts those. The caller puts them in the store with `loadRow` and awaits `sealAll` when it resolves;
    - `poll(nowMs: number): Promise<PrintRow[]>`: the forward read and the short re-read;
    - `overlap(nowMs: number): Promise<PrintRow[]>`: the 10 s re-read, and once, the post-load re-read;
    - `reconcile(): Promise<{ read: number; inTable: number }>`;
    - `takeCounts(): { seenByShortOverlap: number; seenByOverlap: number; seenAfterLoad: number }`: rows first seen by each re-read since the last call, then zeroed. The minute report calls it (decision 14);
    - `get highWater(): number`.
  - `export function createPrintsSource(db: DbClient, date: string, universe: readonly string[]): PrintsSource`.
- Every read selects the same columns, with the same filter (the row → `PrintRow` mapping is one function):

  ```sql
  SELECT id, ticker, option_chain, option_type, strike, expiry::text AS expiry,
         floor(extract(epoch FROM executed_at) * 1000)::float8 AS executed_ms,
         price, size, underlying_price, side, implied_volatility, delta,
         NULLIF(raw_payload->>'gamma', '')::numeric AS gamma, open_interest
    FROM ws_option_trades
   WHERE <id condition>
     AND canceled = FALSE AND price > 0
     AND ticker = ANY($universe::text[])
     AND expiry BETWEEN $date::date AND $date::date + 3
     AND executed_at >= <ET midnight of date> AND executed_at < <next ET midnight>
  ```

- **The day load.**
  - The start id is the smallest id among `executed_at >= ET midnight`, read `ORDER BY executed_at LIMIT 1`, less 50,000. That covers rows the same batch numbered out of time order: a batch is at most 5,000 rows.
    - With no row since ET midnight (a start before the first index print), the start id is the table's `max(id)` less the same 50,000, or 0 on an empty table (plan review 2, M-e).
    - Accepted risk (plan review 1, M7): if that earliest row was itself inserted late, say a batch held through an outage, rows inserted before it can fall below the start id, and `reconcile` counts only above it. Before the open only index prints exist, and the store skips their roots.
  - The load reads `max(id)` at its start t0, as M, then pages `id > $cursor ORDER BY id LIMIT PAGE_ROWS` over `LOAD_CONCURRENCY` id ranges split from the start id to M. The high-water mark after the load is M, so the poll takes every id above it.
  - **The post-load re-read** (plan review 2, finding 2, replacing review 1's S12 fix, which could never re-read an id at or below M). A row that took an id at or below M and commits after its page was read was in a transaction open at t0, so it commits by t0 + the longest write, and it executed shortly before t0. So the first `overlap` call at or after t0 + `OVERLAP_MS` also reads `SELECT id … WHERE id > <start id> AND id <= M AND executed_at >= <t0 − OVERLAP_MS − 60 s>` (same filter), and fetches the full rows of ids the load didn't read. The load keeps the ids of the rows it read at or after that `executed_at` bound for this one read, then drops them.
    - A row committed after the re-read, or a backlog row with an older `executed_at`, still slips through; `reconcile` counts it (M7's accepted risk).
  - Each page goes through `withDbRetry`, and a 507 "response too large" halves the page.
- **The poll** reads `id > highWater ORDER BY id LIMIT PAGE_ROWS`, looping while a page is full. Then the short re-read: `SELECT id … WHERE id > <high-water of SHORT_OVERLAP_MS ago> AND id <= highWater` (same filter), and the full rows for ids not seen (decision 14).
  - Every read goes through `withDbRetry`. A poll fails only when a read still throws after its retries, so a blip a retry absorbs doesn't count (plan review 3, finding 5).
  - A poll completes only when both reads succeed. Until then it changes nothing: the high-water mark, the ring and the seen-id set move only on completion, so a failed poll's rows come back in the next one. The loop passes only a completed poll's start to `expire` (Task 16).
- **A failed load.** A page that still throws after `withDbRetry` rejects `loadDay` (finding 9). Task 16 clears the store, sends the error to Sentry once, makes the minute `error`, and starts the load again after `RETRY_INTERVAL_MS`, until `readEndMs`.
- **The overlap** reads `SELECT id … WHERE id > <high-water of OVERLAP_MS ago>` (same filter), then fetches full rows with `id = ANY($missing)` for ids not seen.
  - The seen-id set holds only ids above the high-water of `OVERLAP_MS + 2 × OVERLAP_INTERVAL_MS` ago.
  - The high-water history is a ring of one entry per poll, pruned to the same age. Before it holds an entry that old, the re-reads use its oldest entry, M.
- **Reconciliation** counts the table's rows between the day's first and last id read, under the same filter, against the count of ids read.

- [ ] **Step 1: Write the failing tests** on pglite with a made-up `ws_option_trades`. The clock is injected.
  - `the load pages by id and stops at the current max`.
  - `the load keeps a row numbered below the earliest-executed row`.
  - `the poll returns only rows above the high-water mark`.
  - `a row that commits late below the high-water mark is caught by the overlap`: the spec's example, ids 100 and 101.
  - `the overlap doesn't return a row twice`.
  - `a row of a lower-id batch that commits after a higher one is caught by the next poll's short re-read`, and `takeCounts().seenByShortOverlap` is 1.
  - `a row that commits during the load below a page already read is caught by the post-load re-read`: the load reads the page holding ids 1–10 before id 5 commits; id 5 executed at t0 − 2 s; no `overlap` call before t0 + `OVERLAP_MS` returns it, and the first one after does, with `seenAfterLoad` 1.
  - `the post-load re-read runs once and leaves a backlog row to reconcile`: a row at or below M with `executed_at` before the bound is not read, and `reconcile` counts it.
  - `with no row since ET midnight, the load starts from the table's max id less 50,000`.
  - `the load passes on only the rows keepRow accepts`.
  - `the seen-id set and the ring stay bounded over 10,000 polls`.
  - `resumes from the high-water mark after failed polls`: three polls reject, then the fourth returns every row since.
  - `a poll whose short re-read fails changes nothing`: the forward read succeeds, the short re-read throws after its retries; the poll rejects, `highWater` is unchanged, and the next poll returns the forward rows.
  - `a read that succeeds on a retry doesn't fail the poll`: the first attempt throws a timeout, the second succeeds → the poll completes.
  - `filters canceled, zero-price, off-universe, DTE 4 and other-day rows`.
  - `keepRow drops a chain no mode can take`: SPY at DTE 1, and a name only in `LOTTERY_V3_TICKERS` at DTE 2.
  - `reconcile reports the rows read against the table`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Load, poll and re-read ws_option_trades`.

### Task 10: Held fires and the chain engine

**Files:**

- Create: `lottery-stream/src/held-fires.ts`, `lottery-stream/src/chain-engine.ts`, `lottery-stream/__tests__/held-fires.test.ts`, `lottery-stream/__tests__/chain-engine.test.ts`

**Interfaces:**

- Consumes: `createChainDetector` (streaming mode: `{ mode: 'streaming'; dte; scanEndsMs; canFire }`), `ChainDetectorEvent`, `entryCutoffMs` (Task 1a); `ChainStore`, `PrintRow`, `keepRow` (Task 9).
- Produces:
  - `export interface HeldFire { optionChain: string; triggerMs: number; entryTimeMs: number; entryPrice: number; entry: 'provisional' | 'final'; state: 'pending' | 'stored' | 'dropped'; storedId: number | null; storedFeaturesJson: string | null }`. `entryTimeMs` and `entryPrice` are the entry last emitted or stored for the fire; a passed-on `'entry'` updates them (plan review 2, M-a).
  - `export class HeldFires`:
    - `hold(f: HeldFire): void`;
    - `markStored(chain: string, triggerMs: number, id: number): void`;
    - `markEntryFinal(chain: string, triggerMs: number): void`;
    - `drop(chain: string, triggerMs: number): void`, which keeps the fire held as `dropped`;
    - `release(chain: string, triggerMs: number): void`, which removes a fire the database blocked with a stored fire at another trigger, before the rebuild (decision 12);
    - `canFire(chain: string, triggerMs: number): boolean`;
    - `get(chain: string, triggerMs: number): HeldFire | undefined`;
    - `loadStored(rows: readonly { optionChain: string; triggerMs: number; id: number; entryTimeMs: number; entryPrice: number; entryProvisional: boolean; takeitFeaturesJson: string | null }[], nowMs: number): void`, at a restart and after a blocked INSERT (decision 12). A row with `entryProvisional` false is held as `final`, and so is a provisional row whose cutoff is at or before `nowMs`;
    - `clear(): void`.
  - `export type EngineEvent = { kind: 'fire'; chain: ChainDay; fire: LotteryFire; entryProvisional: boolean } | { kind: 'entry'; chain: ChainDay; held: HeldFire; fire: LotteryFire }`. An `'entry'` event's `fire` is the fire with its new entry.
  - `export interface ChainEngine`:
    - `ingest(rows: readonly PrintRow[]): EngineEvent[]`;
    - `expire(nowMs: number): EngineEvent[]`;
    - `rebuild(optionChain: string): EngineEvent[]`;
    - `rebuildAll(): Promise<EngineEvent[]>`, which yields with `setImmediate` after every 500 chains (plan review 2, M-k);
    - `finish(): EngineEvent[]`, for the dry run;
    - `get counts(): { lateRows: number; rebuilds: number; entryLate: number }`, running totals that Task 15's minute report reads.
  - `export function createChainEngine(store: ChainStore, held: HeldFires, plan: SessionPlan): ChainEngine`.
- **Rules:**
  - `canFire(t)` is false when the chain holds a fire with `triggerMs > t − 5 min` and `triggerMs !== t` (decision 1).
  - `ingest` drops the rows `keepRow` refuses, sorts the rest by `(executedAtMs, id)` (decision 14), and adds them to the store. Then it rebuilds each chain that got a `late` row, once. It pushes each `in-order` row of the other chains to their detector. It doesn't call `expire`; the caller calls `expire(now)` after every ingest (Plan A note: push every print read before `expire`).
  - `expire(nowMs)` takes the start time of the last completed poll. It first calls each waiting detector's `expire(nowMs)`, and then marks `final` every held `provisional` fire whose cutoff, `entryCutoffMs(plan.scanEndsMs, triggerMs)`, is at or before `nowMs`. That is `markEntryFinal`'s caller (plan review 1, S5).
  - A new `'fire'` event (no held fire at its chain and trigger) is held at once as `pending`, and passed on. It is held `final` when its `entryProvisional` is false (a real next print, or the cutoff came first), else `provisional`.
  - A detector `'entry'` event for a held `provisional` fire is passed on as `'entry'` with that held fire, and the held fire is then marked `final`. An `'entry'` for a fire whose entry is already final is dropped and counted as `entryLate`.
    - So once a real next print is written, an earlier print that commits later doesn't move it, though the cutoff hasn't passed (plan review 3, finding 8). A second replacement couldn't land anyway: the UPDATE matches only a row still `entry_provisional` (Task 11), and the held fire would drift from the row. The cron would take the earlier print if it had committed by its scan; Phase 6 counts these through `entryLate`.
  - `rebuild` makes a fresh detector and calls `expire(timeAt(i) − 1)` before each `push(tickAt(i))`, so the cutoff rule holds in trade time (decision 2). The 1 ms keeps live's order, where a poll pushes every print it read before `expire` runs: a print stamped exactly at the cutoff is the entry both live and rebuilt (Task 1a's "at or before C"; plan review 3, finding 8). The cron reads it too when it has committed, since its last slice has no upper bound (`scanLotteryTicks`, `api/_lib/lottery-tick-scan.ts`).
    - A re-derived `'fire'` at a held fire's exact trigger is not passed on as a fire.
    - If that held fire is `provisional`, the re-derived fire is not, and its entry time or price differs from the held fire's `entryTimeMs` / `entryPrice`, it is passed on as an `'entry'` for the held fire. An equal entry sends nothing (decision 3). A later detector `'entry'` for it is passed on the same way. If the held fire is `final`, a differing entry is counted as `entryLate` and sends nothing.
  - The DTE for a chain is `chainDte(date, expiry)` (Task 1).

- [ ] **Step 1: Write the failing tests.**
  - `the spec's example`: F1 stored at 10:00:05.000; a late print at 10:00:04.200 rebuilds the chain; its trigger is blocked and starts no cooldown; a passing tick at 10:05:04.500 doesn't fire; the first passing tick at or after 10:05:05.000 fires.
  - `a rebuild keeps the cutoff`: trigger 10:00:05 (cutoff 10:00:16), next print 10:00:40 committed late, rebuilt at 10:10 → the fire keeps the trigger print and no `'entry'` is emitted.
  - `a rebuild finishes a stored provisional fire before its cutoff`: trigger 10:00:20 (cutoff 10:01:16), held provisional; a print at 10:00:50 committed late; rebuilt with the wall clock at 10:00:59 → one `'entry'` for the held fire, and no new `'fire'`.
  - `after the cutoff on the wall clock, a re-derived entry is counted, not passed on`: the same case, rebuilt at 10:01:30 → no `'entry'`, and `entryLate` is 1.
  - `expire marks a provisional fire final at its cutoff`: `expire(10:01:16)` → the held fire is `final`.
  - `a rebuild that settles a provisional fire on its own entry sends no 'entry'`: held provisional with the trigger print; a late print after the cutoff rebuilds the chain; the re-derived fire is final with the same entry → no event, and the flag stays.
  - `a rebuild that re-derives a held fire doesn't run it again`.
  - `a rebuild whose data no longer fires at a held trigger keeps the held fire's cooldown`.
  - `same-ms, same-price prints don't confuse the finisher`: three prints at the trigger ms at the trigger price, one committing late.
  - `a dropped fire still holds the cooldown after a rebuild`.
  - `a poll with 1,000 late rows on one chain rebuilds it once`: count detector creations.
  - `prints pushed past the reach resolve a waiting fire but start none`.
  - `a duplicate row changes nothing`.
  - `a print exactly at the cutoff is the entry, live and rebuilt alike`: T 10:00:05, p at 10:00:16.000 (its cutoff). Live, p is ingested and then `expire(10:00:16.000)` runs → entry p; a rebuild of the same prints → entry p.
  - `an earlier print committed after a replacement is counted, not sent`: T 10:00:20 held provisional; p at 10:00:55 → `'entry'`, and the held fire is `final`; p′ at 10:00:40 commits late, rebuilt at 10:01:00 → no `'entry'`, and `entryLate` is 1.
  - `a fire emitted with a real entry is held final`: T 10:00:05, p at 10:00:09 → held `final`; a late p′ at 10:00:07, rebuilt at 10:00:12 → no `'entry'`, and `entryLate` is 1.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests, with mutants on `canFire`, the rebuild's `expire(timeAt(i) − 1)` call and its `− 1` killed by a test.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Run each chain's detector, with rebuilds on late prints`.

### Task 11: Fire writer

**Files:**

- Create: `lottery-stream/src/fire-writer.ts`, `lottery-stream/__tests__/fire-writer-pglite.test.ts`

**Interfaces:**

- Consumes: `insertFire(…, 'write-rule')`, `FireRow`, `HeldFires` (with `loadStored`), `DB_ATTEMPT_TIMEOUT_MS`, `Lease.assertWritable()` (Task 14 defines it; this task takes a `{ assertWritable(): void }` argument).
- Produces:
  - `export interface EntryReplacement { entryPrice: number; entryTimeCt: string; cheapCallPmTagged: boolean; takeitFeaturesJson: string | null; takeitProb: number | null; takeitModelVersion: string | null; expectedFeaturesJson: string | null }`.
  - `export interface FireWriter`:
    - `insert(key: FireKey, row: FireRow): void`;
    - `replace(key: FireKey, r: EntryReplacement): void`;
    - `retryDue(nowMs: number): Promise<void>`;
    - `idle(): Promise<void>`;
    - `get counts(): { stored; storedOnRetry; blocked; writeFailures; droppedTooOld; replaced; replaceSkipped; replaceRetried; replaceDropped }`. `writeFailures` counts every insert or replace call that threw after its retries; `replaceDropped` counts replacements given up at trigger + 15 min. Task 15's status rule reads both, with `droppedTooOld` (plan review 2, finding 6).
  - `export function createFireWriter(deps: { db: DbClient; table: LotteryFiresTable; lease: { assertWritable(): void }; held: HeldFires; onBlocked(optionChain: string): void; onStored(key: FireKey, id: number): void; onDropped(key: FireKey): void }): FireWriter`. It reads the clock with `Date.now()`, and its tests use `vi.useFakeTimers` (R3; plan review 1, M1).
  - `type FireKey = { optionChain: string; triggerMs: number }`.
- **Rules:**
  - Each chain is a FIFO, with one operation in flight. An INSERT waiting in the retry queue still holds its chain's FIFO: nothing behind it on that chain runs until it is stored, blocked or dropped. Otherwise a later fire stored first would block the earlier one under the write rule, and the earlier fire would be released and lost (plan review 2, M-f).
  - A call that throws a non-retryable error (`!isRetryableDbError(err)`, `api/_lib/db.ts`), such as a bad bind or a constraint, goes to Sentry with the tags `source: 'lottery-stream'` and `stage: 'insert' | 'replace'`, once per distinct message per minute (a set of messages cleared when the wall-clock minute changes). Retryable errors are only counted.
  - Every write runs `withDbRetry(() => { lease.assertWritable(); return … }, DB_RETRY_ATTEMPTS, DB_ATTEMPT_TIMEOUT_MS)`, with the timeout given explicitly: `withDbRetry` has none by default (plan review 1, S6).
  - An insert runs `insertFire(…, 'write-rule')`:
    - `stored` → `held.markStored` and `onStored`;
    - `blocked` → read the chain's stored fires for the day (`SELECT id, trigger_time_ct, entry_time_ct, entry_price, entry_provisional, takeit_features FROM <table> WHERE option_chain_id = $1 AND date = $2`) and `held.loadStored(rows, Date.now())` (decision 12):
      - a row at the fire's own trigger: `held.markStored` with its id, `onStored`, and the `storedOnRetry` count. No rebuild;
      - otherwise: `held.release`, `onBlocked` (the caller rebuilds the chain) and the `blocked` count;
      - that SELECT throwing after its retries: the fire goes to the retry queue as a thrown INSERT does, and counts in `writeFailures`. Its next attempt runs the INSERT again, which is blocked again and reads again (plan review 3, finding 9);
    - a thrown error → the retry queue, retried every `RETRY_INTERVAL_MS`. Past trigger + 15 min it is dropped: `held.drop`, `onDropped` and a count.
  - A replace waits behind its fire's insert. It runs `UPDATE <table> SET entry_price, entry_time_ct, cheap_call_pm_tagged, takeit_features, takeit_prob, takeit_model_version, entry_provisional = false, takeit_top_features = NULL WHERE id = $id AND entry_provisional AND takeit_features IS NOT DISTINCT FROM $expected::jsonb`.
    - A replace for a dropped fire, or one blocked by another fire, is skipped and counted.
    - A replace for a key the writer has neither queued nor stored uses `held.get(key.optionChain, key.triggerMs)?.storedId`. With none, it is skipped and counted.
    - A replace that throws is retried every `RETRY_INTERVAL_MS` until trigger + 15 min, then given up and counted as `replaceDropped`. The cutoff decides whether a replacement is made, not when it lands (plan review 1, S5).

- [ ] **Step 1: Write the failing tests** on pglite.
  - `one INSERT in flight per chain`.
  - `an INSERT whose response is lost is not run again`: the first attempt commits and then throws a timeout; the retry is blocked by its own row, the writer marks the fire stored with that row's id, and no rebuild is asked for.
  - `a block by another fire's row loads it, releases the fire and asks for a rebuild`.
  - `a failed read after a block retries the INSERT`: the follow-up SELECT throws; the fire is still held, `writeFailures` is 1, and the next `retryDue` runs the INSERT and the read again.
  - `every write passes DB_ATTEMPT_TIMEOUT_MS`: `vi.mock` of `withDbRetry` in `api/_lib/db.js`, checking its third argument.
  - `a failed replacement is retried until trigger + 15 min`.
  - `a failed INSERT is retried each minute and dropped at 15 minutes, still held`.
  - `a retrying INSERT holds its chain's FIFO`: fire A's INSERT fails and waits; fire B on the same chain, 6 minutes later, is not written until A is stored.
  - `a non-retryable error goes to Sentry once a minute`: the same constraint error on three INSERTs in one minute gives one `captureException` and `writeFailures` 3; a timeout gives none.
  - `a replacement resets the SHAP flags and clears entry_provisional`.
  - `a replacement is skipped when the features changed`.
  - `a replacement waits behind its queued INSERT and is dropped with it`.
  - `no write once the lease is lost`: `assertWritable` throws, and nothing is written.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Write fires under the cron's write rule`.

### Task 12: Flow series, the burst-storm list and the fire runner

**Files:**

- Create: `lottery-stream/src/flow-series.ts`, `lottery-stream/src/same-type-fires.ts`, `lottery-stream/src/fire-runner.ts`, and a test for each
- Modify: none outside the service

**Interfaces:**

- Consumes:
  - from the pipeline: `toFireRecord`, `scoreFireRecord`, `scorePreparedFire`, `fireRecordFromRow`, `fetchFireMacro`, `fetchFireGexbot`, `scoreFireTakeit`, `lotteryTakeitLookbacks`, `buildFireRow`, `LotteryScoringContext`, `createLotteryRunCounters`;
  - `isCheapCallPm(optionType, entryPrice, tod)` (`api/_lib/lottery-finder.ts`), with the record's own `tod`;
  - `FLOW_SERIES_MIN_DEADLINE_MS` (`api/_lib/ticker-flow-snapshot.ts`);
  - `loadTakeitBundle`, `buildTakeitDetectContext`, `TakeitBundleLoad`, `TakeitPrefetchFailure`, `COFIRE_LOOKBACK_MIN` and `PREFETCH_DEADLINE_MS` (Task 4a, `api/_lib/takeit-detect.ts`);
  - `withDeadline` and `DeadlineError` (`api/_lib/deadline.ts`), and `EMPTY_MACRO` (`api/_lib/lottery-macro-snapshot.ts`);
  - `fetchTickerFlowRows`, `seriesFromFlowRows`, `fetchTickerFlowSeries`;
  - `loadLotteryWeights`, and `loadLotteryPriorWinRates(db, beforeDate)` (Task 2) passed to `priorSessionWinRatesForDay('lottery', date, …)`;
  - `FireWriter`, `EngineEvent`, `HeldFires`, `OVERLAP_MS`, `entryCutoffMs`.
- Produces:
  - `export class FlowSeriesStore`:
    - `ensureThrough(ticker: string, triggerMs: number, nowMs: number): Promise<boolean>`. If the last read started before `triggerMs`, it re-reads rows with `ts >= <the last read's start> − OVERLAP_MS`, merges them by id and recomputes the series. The bound is the read's wall-clock start, not the last tick's `ts`, so a row that commits up to `OVERLAP_MS` after an earlier read is still caught (plan review 1, M4). A ticker with no `ws_net_flow_per_ticker` rows today uses `fetchTickerFlowSeries`, which has the history-table fallback. It returns false on a failed read and leaves the store's entry as it was;
    - `warm(tickers: readonly string[]): Promise<void>`;
    - `get cache(): Map<string, TickerFlowSeries>`, the map passed as `tickerFlowCache`;
    - `clear(): void`.
  - `export class SameTypeFires`:
    - `load(rows): void`;
    - `addStoredFire(f: { fire_time: Date; underlying_symbol: string; option_type: 'C' | 'P' }): void`;
    - `remove(fireTime: Date, underlyingSymbol: string): void`;
    - `recent(beforeMs: number, lookbackMin: number): RecentFireRow[]`;
    - `clear(): void`.
  - `export interface FireRunner`:
    - `onEvents(events: readonly EngineEvent[], nowMs: number): void`;
    - `idle(): Promise<void>`;
    - `get counts(): { fires; provisional; outOfUniverse; tooOld; stageAFailures; takeitWarmupSkips; takeitFailures: { timeout; transient; error }; replaceNoTakeit }`. `takeitFailures` counts each `onPrefetchFailure` report by kind; a fire scored with the last good model counts under `error`, as the cron's run status does (`detect-lottery-fires.ts`);
    - `warmWinRates(): void`, which starts the day's win-rate load if none is in flight or settled (Task 16 calls it at restart step 1 and each minute);
    - `refreshBundle(): void`, which starts `loadTakeitBundle('lottery')` unless one is in flight, and holds its result once it settles (Task 16 calls it at restart step 1 and at each minute's start). `getBundle` answers from its cache inside its 15-minute TTL, so most calls cost nothing.
  - `export function createFireRunner(deps: { db; config: StreamConfig; plan: SessionPlan; writer: FireWriter; flow: FlowSeriesStore; sameType: SameTypeFires; held: HeldFires; minuteContext(): LotteryScoringContext }): FireRunner`. It reads the clock with `Date.now()` (M1).
- **Rules:**
  - A `'fire'` event whose trigger is older than 15 min is not run; it is dropped but stays held.
  - `toFireRecord` → null: the fire stays held and is counted out of universe.
  - **Stage A**, at most `FIRE_CONCURRENCY` at once: `flow.ensureThrough`, `scoreFireRecord`, `fetchFireMacro(ctx, rec)`, `fetchFireGexbot(ctx, rec)`, and the co-fire read from `lotteryTakeitLookbacks(db, date, triggerIso, table).fetchRecentOtherTypeByChain(COFIRE_LOOKBACK_MIN)`.
    - When `ensureThrough` returns false, `scoreFireRecord` gets a context whose `tickerFlowCache` is a fresh one-fire map, so its own fetch, or the empty series it caches on failure, never enters the store (`scoreFireRecord` caches what it got with `tickerFlowCache.set`; plan review 1, M4).
    - **Every stage-A read has a time limit** (Task 4a review, finding 1). In the cron the co-fire read is bounded only by the 5 s prefetch deadline (`lotteryTakeitLookbacks` says so: "No per-attempt cap"), and `withDbRetry` with no per-attempt timeout just awaits the query (`api/_lib/db.ts`). Macro and GexBot have no deadline, and the cron gets away with it because Vercel's 60 s `maxDuration` kills the run. Here nothing would, so a Neon that accepts requests and never answers would hold every stage-A slot until fetch gives up, and the fires behind them would pass trigger + 15 min and be dropped. So:
      - `ensureThrough` runs its read under `withDeadline(…, FLOW_SERIES_MIN_DEADLINE_MS, 'flow series')`; a `DeadlineError` returns false like any failed read;
      - after `scoreFireRecord`, the macro, GexBot and co-fire reads start together;
      - `fetchFireMacro` runs under `withDeadline(…, PREFETCH_DEADLINE_MS, 'macro snapshot')`. On a `DeadlineError` the fire uses `EMPTY_MACRO`, adds 1 to `macroSnapshotFailures` and sends a Sentry warning tagged `stage: 'macro_snapshot'`, as `fetchFireMacro`'s own catch does for a reject;
      - `fetchFireGexbot` runs under `withDeadline(…, PREFETCH_DEADLINE_MS, 'gexbot snapshot')`. On a `DeadlineError` the GexBot columns are null, and `gexLookupFailures` and `gexMisses` each go up by 1, as its own catch does;
      - the co-fire read is held as a promise bounded by `withDeadline(…, PREFETCH_DEADLINE_MS, 'Take-It prefetch')`. It is never awaited in stage A; stage B hands it to Take-It (below).
      - So a fire holds a slot for at most about 15 s (flow 5, Pass 1's own flow fetch 5, the three reads together 5). In a full stall the 4 slots pass about 16 fires a minute, and the busiest minute seen (56 fires) clears in under 4 minutes, well inside trigger + 15 min. A read that passes its deadline isn't cancelled: its late result is ignored, and its own catch may still report it.
  - **Stage B**, one at a time, in the order stage A finishes:
    - build the Take-It context with `buildTakeitDetectContext(<the held bundle load>, 'lottery', { fetchRecentSameType: (lb) => sameType.recent(triggerMs, lb), fetchRecentOtherTypeByChain: () => <stage A's co-fire promise>, fetchPriorSessionWinRateByTicker: () => Promise.resolve(<the settled win rates>) }, onPrefetchFailure)`. Stage B never waits on a bundle load: it uses the last one `refreshBundle` settled, so a stalled Blob costs it nothing (plan review 3, finding 1). `onPrefetchFailure` counts each report by kind, and passing it is what lets a last good model score, as in the cron;
    - the co-fire dependency returns stage A's promise itself, not its rows, so a co-fire read that timed out or was rejected reaches `buildTakeitDetectContext`'s catch and is reported as `timeout`, `transient` or `error`, exactly as in the cron, and the fire is written with `takeit_prob` null (Task 4a review, finding 1). That catch sends one Sentry event per fire, under the cron's fingerprint (`takeit-detect`, `lottery`, `prefetch-timeout` or `prefetch-error`), so a stall makes one issue but up to one event per fire, 56 in the busiest minute, where the cron sends one a run. That is accepted: it happens only while Neon stalls, and Task 22 step 4 reads the service's Sentry counts;
    - **Until the day's win-rate load has settled with a value, and the first bundle load has settled, stage B builds no context and scores with `takeitCtx: null` at once**, counted as `takeitWarmupSkips`, and calls `warmWinRates()`. `buildTakeitDetectContext` waits up to `PREFETCH_DEADLINE_MS = 5_000` for each dependency (`api/_lib/takeit-detect.ts`), so a pending 44–60 s load would cost 5 s per fire, one fire at a time (plan review 2, finding 5). The fire is written with `takeit_prob` null, as a cron fire past its deadline is. The load goes through `priorSessionWinRatesForDay('lottery', date, (d) => loadLotteryPriorWinRates(db, d))`, which shares one in-flight load and drops a failed one, so the next `warmWinRates()` starts it again. A first bundle load that settles with no bundle ends the skip too: from then on each fire reports the load's `failure` and is written unscored;
    - `scoreFireTakeit({ ...ctx, takeitCtx }, prepared, macro)`;
    - after the awaits, read the fire's entry from its record again. If an `'entry'` event changed it meanwhile, apply it to `prepared` and run `scoreFireTakeit` again with the same `takeitCtx`, and write `entry_provisional = false` (plan review 3, finding 3);
    - `buildFireRow` with `entryProvisional`, `fillsPending = ['anchors', 'cluster']` plus `'range_pos'` in `live`, and the deferred columns null;
    - `writer.insert`, then `sameType.addStoredFire`. The stage-result map keeps the fire's `takeitCtx`, null included (finding 4).
    - On `onDropped`, or on `onBlocked` for a block by another fire, `sameType.remove`. A fire the writer found stored on retry (decision 12) stays in the list.
  - **An `'entry'` event** changes only the entry. The runner takes `entryPrice` and `entryTimeCt` from the event's fire, applies them to the fire's original record, and recomputes `cheapCallPmTagged = isCheapCallPm(rec.optionType, entryPrice, rec.tod)`. Every other field stays the original record's, because a rebuild's re-derived fire can differ in its window and trigger fields (say 9 window prints and 0.135 where the stored row has 8 and 0.12), and the row keeps those columns (plan review 2, finding 4). Where the fire is decides what happens (plan review 1, S4):
    - **Before `writer.insert` is called for it** (in stage A, waiting for stage B, or inside stage B's awaits): the entry goes into the fire's record in its slot, and stage B picks it up after its awaits and inserts with `entry_provisional = false`. No replace is sent. A fire counts as in stage A until that call, so no entry falls between "in stage B" and "queued in the writer" (plan review 3, finding 3);
    - **After `writer.insert`:** it keeps the fire's first Pass 1 result (with the entry applied to its record), macro and GexBot snapshot (final review, recommendation 3), then reruns `scoreFireTakeit` with the `takeitCtx` stage B used, from the stage-result map. Rebuilding it now would let fires with earlier triggers that were queued after this one into its burst-storm list, so Take-It would move for reasons other than the entry (plan review 3, finding 4). A null `takeitCtx` stays null. It sends `writer.replace` with `expectedFeaturesJson` set to the vector stage B built. A fire still queued in the writer gets the replace behind its insert (Task 11).
    - The runner keeps each fire's stage results in a map until its cutoff (`entryCutoffMs`) + 60 s, then evicts them (a bounded map). After the cutoff the engine sends no `'entry'` event for the fire (Task 10).
    - **Not in the map**, such as a fire stored before a restart whose cutoff hasn't passed: it reads the stored row by `held.get(key.optionChain, key.triggerMs)?.storedId`. It rebuilds the record with `fireRecordFromRow` and applies the entry to it as above, and builds the `MacroSnapshot` from the row's own macro columns, NUMERIC coerced and null kept as null. It reruns Pass 1 with `scorePreparedFire(ctx, rec, row.cum_ncp_at_fire, row.cum_npp_at_fire)`, so no flow series is read, then stage B as of the trigger. The queue order before the restart is gone, so its burst-storm list is the stored fires before its trigger; Phase 6 counts where that differs.
      - **Such a replacement never uses the warm-up skip** (plan review 3, finding 2). After a restart the rebuild's `'entry'` events come before the win-rate load settles (Task 16), and a skip would overwrite a stored score with NULL. It waits, off stage B, until the win-rate load has settled with a value and the first bundle load has settled, then joins stage B's queue. If that hasn't happened by trigger + 15 min, the writer's own limit (Task 11), it is not sent and is counted as `replaceNoTakeit`: the row keeps its provisional entry and its stored score.
      - It never calls `fetchFireMacro` or `fetchFireGexbot`, so the vector matches the row's stored macro values (plan review 1, M8). `expectedFeaturesJson` is the held fire's `storedFeaturesJson`, which `loadStored` took from the row's `takeit_features`. GexBot isn't in the Take-It row, and the UPDATE leaves its columns alone. `takeit-backfill-mapper.ts` is no help here: it throws on a missing macro field.
  - **The minute context** is built each minute: `source: 'lottery-stream'`; `deadlines.flowSeriesMs = () => FLOW_SERIES_MIN_DEADLINE_MS`, a duration of 5,000 ms, which `scoreFireRecord` passes to `withDeadline(work, ms)` (plan review 2, finding 3); `deadlines.candlesAllowed = () => true`; weights from `loadLotteryWeights`; `takeitCtx: null`, set per fire; `tickerFlowCache = flow.cache`; a fresh `candleCache` and counters.

- [ ] **Step 1: Write the failing tests.** Modules are mocked at their boundary (R3): `vi.mock` of the pipeline module for the runner, and pglite for the flow store.
  - `a fire is served from a flow series extended past its trigger`: a tick 2 s after the series' last read, before the trigger, is in the series Pass 1 reads.
  - `the overlap re-read merges by id`, including two ticks 1 µs apart.
  - `a flow row that commits 50 s after its ts is caught by the next read`.
  - `a failed flow read leaves the store's series as it was`: `ensureThrough` rejects, `scoreFireRecord`'s own fetch fails, and the store holds no empty series afterwards.
  - `a later fire's burst-storm list holds a fire queued before it`.
  - `a fire blocked by another fire leaves the burst-storm list`, and `a fire found stored on retry stays in it`.
  - `an entry that arrives during stage A goes into the INSERT`: no replace is sent, and the row has the new entry with `entry_provisional = false`.
  - `an entry for a fire queued in the writer is replaced behind its INSERT`.
  - `a replacement keeps the first macro and resets the vector`.
  - `a replacement changes only the entry fields of the stored record`: the re-derived fire has 9 window prints and `triggerVolToOiWindow` 0.135, the stored record 8 and 0.12; the replacement's Take-It row carries 8 and 0.12, the new entry price, and `cheapCallPmTagged` recomputed from it.
  - `a replacement after a restart rebuilds the record from the row and reads no flow`: `fetchTickerFlowRows` and `fetchTickerFlowSeries` are not called, and Pass 1 gets the row's `cum_ncp_at_fire` and `cum_npp_at_fire`.
  - `scoreFireRecord's own flow fetch gets a 5,000 ms deadline`: `withDeadline` receives 5,000.
  - `while the win-rate load is pending, stage B scores at once with no Take-It context`: `buildTakeitDetectContext` is not called, `takeitWarmupSkips` is 1, and the row's `takeit_prob` is null; after the load resolves, the next fire gets a Take-It score.
  - `a failed win-rate load is started again by the next warmWinRates()`.
  - `a stalled bundle load costs stage B nothing` (plan review 3, finding 1): after one settled load, the next `loadTakeitBundle` never settles; 56 fires in one minute are all scored with the held bundle, and `loadTakeitBundle` is called once however many `refreshBundle()` calls come while it is in flight.
  - `a last good model scores and counts as an error`: the held load carries `unavailable` of kind `'error'` with a `servedVersion` → each fire gets a Take-It score, and `takeitFailures.error` rises by one per fire.
  - `an entry that arrives while stage B awaits goes into the INSERT` (finding 3): the `'entry'` event lands while `scoreFireTakeit` is pending; no replace is sent, the row has the new entry with `entry_provisional = false`, and `scoreFireTakeit` ran a second time with the same context.
  - `a replacement reuses the stage-B context` (finding 4): a fire with an earlier trigger, queued after F, is not in F's replacement's burst-storm list, and `buildTakeitDetectContext` is not called for the replacement.
  - `a replacement after a restart waits for the win-rate load` (finding 2): the stored row has `takeit_prob` 0.42 and the load is pending; a late entry sends no replace until the load settles, then the replace carries a Take-It score. With the load still pending at trigger + 15 min, no UPDATE is sent and `replaceNoTakeit` is 1.
  - `a replacement after a restart uses the row's stored macro`: `fetchFireMacro` and `fetchFireGexbot` are not called, and the Take-It row's macro fields equal the stored columns, nulls included.
  - `the stage-result map is evicted at the cutoff + 60 s`.
  - `the score is unchanged by a replacement`: `scoreLotteryV2`'s input has no entry price.
  - R4:
    - `a flow fetch error scores with null flow and counts it`;
    - `a Take-It prefetch failure inserts without a Take-It score and counts it by kind`;
    - `a hung co-fire read is a Take-It timeout` (Task 4a review, finding 1): the co-fire read never settles → after `PREFETCH_DEADLINE_MS` the fire is inserted with `takeit_prob` null and `takeitFailures.timeout` is 1;
    - `a hung macro or GexBot read frees its stage-A slot`: `fetchFireMacro` and `fetchFireGexbot` never settle for 4 fires → each is inserted with `EMPTY_MACRO` values and null GexBot columns after `PREFETCH_DEADLINE_MS`, `macroSnapshotFailures` and `gexLookupFailures` are 4, and a fifth fire starts stage A;
    - `a hung flow read returns false`: `ensureThrough`'s read never settles → it returns false after `FLOW_SERIES_MIN_DEADLINE_MS` and the store's series is as it was;
    - `a GexBot lookup reject inserts with null GexBot columns`;
    - `an INSERT reject goes to the retry queue`.
  - `a fire older than 15 minutes is held but not run`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Score each fire with the cron's pipeline`.

### Task 13: Deferred fills and the sweep

**Files:**

- Create: `lottery-stream/src/deferred-fills.ts`, `lottery-stream/__tests__/deferred-fills-pglite.test.ts`

**Interfaces:**

- Consumes: `lookupAnchorLegs` and `anchorKey` (through the same request `lookupFireAnchors` builds: read it and build the request from the stored row's columns), `computeClusterSize`, `applyClusterBonus`, `fetchFireRangePos`, `FillName`.
- Produces: `export function createDeferredFills(deps: { db; table; target: 'shadow' | 'live'; lease; minuteContext(): LotteryScoringContext }): { runDue(nowMs: number): Promise<{ anchors: number; cluster: number; rangePos: number; expired: number; failures: number }> }`. No clock in the deps: `runDue` takes the time, and the tests use `vi.useFakeTimers` where they need more (M1).
- **Rules:**
  - Every `FILLS_INTERVAL_MS`, it selects the day's rows with a non-empty `fills_pending`, up to 500 rows a run, oldest first.
  - A fill is due at its delay after the trigger: anchors at `ANCHOR_FILL_DELAY_MS`, the cluster at `CLUSTER_FILL_DELAY_MS`, `range_pos` at once.
  - The values are computed per row, then written in one UPDATE per fill name for the run: `UPDATE <table> t SET <columns> = v.<columns>, fills_pending = array_remove(t.fills_pending, '<name>') FROM unnest($ids::bigint[], $col1::numeric[], …) AS v(id, …) WHERE t.id = v.id` (R5; plan review 1, M2). That is at most three UPDATEs a run, plus one for the expired fills.
  - A batch UPDATE that throws leaves all its fills pending for the next run and counts one failure per row.
  - The cluster bonus reads the target table's fires today within ±5 min of the trigger: ticker, trigger and score, with the cutoff the cron passes.
  - A fill that throws stays pending. Past `FILL_LIMIT_MS` it is removed and counted as expired.
  - Writes run as in Task 11: `withDbRetry(() => { lease.assertWritable(); return … }, DB_RETRY_ATTEMPTS, DB_ATTEMPT_TIMEOUT_MS)`. A non-retryable error goes to Sentry as in Task 11, with `stage: 'fill'`.
  - Each `runDue` run scores with `minuteContext()` and a fresh `candleCache` of its own. A cached candle series covers only fires triggered before its lookup (`fetchFireRangePos`' comment), and every fire in one run triggered before that run began, while a minute's later run can hold a fire triggered after an earlier run's lookup (plan review 2, M-k).
  - In `shadow`, `range_pos` is never listed, so it never runs.

- [ ] **Step 1: Write the failing tests.**
  - `anchors fill at trigger + 30 s + L and leave the list`.
  - `a fire with no anchor print is done with NULL`.
  - `cluster_bonus fills at 6 minutes from stored fires ±5 min`.
  - `a crash leaves fills pending that the next run completes`.
  - `a fill failing at 15 minutes is removed and counted`.
  - `range_pos runs only in live`.
  - `a run writes each fill name in one UPDATE`: 40 rows due for anchors and the cluster give two UPDATE statements (a spy on the pglite client's `query`).
  - `a rejected batch leaves every row in it pending`.
  - `each run gets a fresh candle cache`: two runs in one minute make two candle lookups for one ticker.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Fill anchors, cluster and range_pos after the insert`.

### Task 14: Writer lease

**Files:**

- Create: `lottery-stream/src/lease.ts`, `lottery-stream/__tests__/lease.test.ts`

**Interfaces:**

- Consumes: `createRedis` (`api/_lib/redis.ts`).
- Produces:
  - `export const LEASE_KEY = 'lottery-stream:writer-lease'`, `LEASE_TTL_MS = 30_000`, `LEASE_RENEW_MS = 5_000`, `LEASE_HTTP_TIMEOUT_MS = 3_000`, `LEASE_WRITE_MARGIN_MS = 10_000`.
  - `export interface Lease`:
    - `acquire(signal: AbortSignal): Promise<void>`;
    - `startRenewing(onLost: () => void): void`;
    - `assertWritable(): void`;
    - `release(): Promise<void>`;
    - `get held(): boolean`.
  - `export function createLease(redis: Redis): Lease`. It reads the clock with `Date.now()`, and its tests use `vi.useFakeTimers` (M1).
- **The R6 arithmetic, which the module header states:**
  - Acquire is `SET key id NX PX 30000`, retried every 2 s until it succeeds.
  - Renew runs every 5 s: an `EVAL` that runs `PEXPIRE` only when `GET key == id`.
  - `lastRenewOkAt` is the time the successful renew (or acquire) was **sent**, taken before the request, so a slow reply (up to `LEASE_HTTP_TIMEOUT_MS`) can't stretch the window: the lease runs 30 s from the send at the latest (plan review 1, S6).
  - `assertWritable()` throws unless `now < lastRenewOkAt + TTL − WRITE_MARGIN` (20 s). It runs at the start of every database attempt.
  - Every write attempt has an explicit timeout, `DB_ATTEMPT_TIMEOUT_MS` = 8 s, passed to `withDbRetry` (Tasks 11 and 13; `withDbRetry` has no default). An attempt started before 20 s is given up by 28 s, inside the 30 s.
  - **The window that remains:** `withDbRetry`'s timeout abandons a request and doesn't cancel it (its comment in `api/_lib/db.ts`). An attempt abandoned at 28 s can still commit after 30 s, when a second instance may hold the lease. The write rule is the backstop. The same fire from both instances hits `ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING`. Two different triggers on one chain within 5 minutes can both pass `WHERE NOT EXISTS` at READ COMMITTED; that needs a handover during an 8 s write and a second instance that derives a different trigger from the same prints. It is accepted. Both INSERTs succeed, so `blocked` can't show it; the minute report's `cooldownRepeatsToday` from `countCooldownRepeats` does, as the cron's repeat guard does, and so does the shadow comparison (plan review 2, M-b).
  - A renew that returns 0, or that fails until the margin passes, calls `onLost` at once.
  - Release is an `EVAL` that deletes only when `GET key == id`, and it runs on SIGTERM.
  - The id is `randomUUID()` from `node:crypto`.

- [ ] **Step 1: Write the failing tests** against a mocked `api/_lib/redis.js` with an in-memory store.
  - `a second instance waits until the first releases`.
  - `a second instance writes nothing while the first holds the lease`.
  - `a renew returning 0 calls onLost`.
  - `failed renews stop writes 10 s before the lease can expire`.
  - `a slow renew reply does not extend the window`: the renew is sent at t, its reply lands at t + 2.9 s, and `assertWritable` throws from t + 20 s.
  - `release deletes only its own lease`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Take one writer lease in Upstash`.

### Task 15: Health, heartbeat and the minute report

**Files:**

- Create: `lottery-stream/src/health.ts`, `lottery-stream/src/heartbeat.ts`, `lottery-stream/src/minute-report.ts`, and a test for each

**Interfaces:**

- Consumes: `sendCheckIn` (Task 5), `reportCronRun`, `countFeedTiers`, `countCooldownRepeats` (Task 2), `Sentry`, `logger`, `MONITOR_SLUG` (Task 6's `config.ts`), `SCHEDULE_MAP` (`api/_lib/cron-schedules.ts`).
- Produces:
  - `export function startHealthServer(port: number, state: () => { phase: string; leaseHeld: boolean }): Server`. `GET /healthz` returns 200 with that state and makes no database call; anything else is 404.
  - `export const MONITOR_CONFIG = SCHEDULE_MAP['detect-lottery-fires']`. Every check-in sends `monitorConfig: MONITOR_CONFIG` (Global Constraints, Heartbeat).
  - `export function inMonitorSchedule(nowMs: number): boolean` (UTC), read from `MONITOR_CONFIG.schedule`.
  - `export function minuteStatus(m: MinuteOutcome): 'ok' | 'error'`, where `MinuteOutcome = { idle: boolean; pollFailures: number; pipelineThrows: number; writeFailures: number; drops: number; takeitErrors: number }`. An idle minute is always `ok`. A minute in session is `error` when any poll failed, any pipeline threw, any write failed, anything was dropped (plan review 2, finding 6), or Take-It reported an `'error'`: the minute's increase in the runner's `takeitFailures.error`, a bad bundle or a last good model in its place, which turns the cron's run red too (plan review 3, finding 1).
    - A poll fails only when it throws after `withDbRetry`'s retries (Task 9), so a blip that a retry absorbs leaves the minute `ok` (finding 5). `writeFailures` is the minute's increase in the writer's `writeFailures` plus the fills' `failures`; `drops` is its increase in `droppedTooOld` and `replaceDropped` plus the fills' `expired`. So a write error on every INSERT gives `error` heartbeats from its first minute, not a day of `ok` while fires age out.
  - `export function createMinuteReport(deps): { record(event): void; flush(nowMs: number): Promise<void> }`. Once a minute in session it:
    - logs `lottery-stream minute` with prints read, late prints, rebuilds, the rows first seen by each re-read (`takeCounts()`, Task 9), fires, provisional entries, replacements, blocked, write failures, drops, `takeitWarmupSkips`, `takeitFailures` by kind, `replaceNoTakeit`, the engine's `entryLate`, the trigger-to-insert lag p10/p50/p90, `feedTier1..3` from `countFeedTiers` and `cooldownRepeatsToday` from `countCooldownRepeats`, both on the target table, and the pipeline's degraded counters (the cron's log field names);
    - sends a Sentry warning when `cooldownRepeatsToday` rises, with the first five chains, as the cron does;
    - sends the same payload through `reportCronRun('lottery-stream', …)`;
    - sends the check-in.
    - An idle minute sends only the `ok` check-in, with no database call.
    - When no prints have been read for `NO_PRINTS_WARN_MS` inside the reach, it sends one Sentry warning per gap.
- **The feed-tier alert's path (spec Phase 4; plan review 1, S8).** The spec has the plan read the zero-tier-1 alert's query and source, then send the service's line the same way. There is no such alert. Checked 2027-01-01 with Sentry's alert list: 20 issue alerts and 1 metric monitor, and none queries `feedTier1`. The cron's comment beside its log line says the alert "MUST be (re)configured in the Sentry UI", and it never was. On Railway, pino's stdout reaches neither Sentry Logs nor Axiom. So the service's `feedTier1..3` counts reach Axiom through `reportCronRun` (in `meta`), and the pino line is for Railway's log view. Whether to create the alert, and on which source, is an owner question for Plan C's cutover (Phase 7).

- [ ] **Step 1: Write the failing tests.**
  - `healthz makes no database call`: the db module is mocked to throw.
  - `idle minutes check in ok with no database call`.
  - `a DB reject in a poll makes the minute error`.
  - `a pipeline throw makes the minute error`.
  - `a write failure or a drop makes the minute error`: the writer's `writeFailures` rises by 1 → `error`; a fill expires → `error`; a minute with neither → `ok`.
  - `a Take-It error makes the minute error`: `takeitFailures.error` rises by 1 → `error`; a rise in `timeout` or `transient` alone → `ok`.
  - `a rise in cooldown repeats sends one warning`.
  - `inMonitorSchedule covers 13:00–21:59 UTC on weekdays only`.
  - `every check-in carries the cron's monitor config`: idle, `ok` and `error` check-ins all send `SCHEDULE_MAP['detect-lottery-fires']`.
  - `the Axiom event carries feedTier1..3 in meta`.
  - `one no-trades warning per gap`.
  - `the Axiom payload adds no top-level key`: compare against `AXIOM_TOP_LEVEL_KEYS`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Add health, heartbeat and the minute report`.

### Task 16: Day runner, restart and the entry point

**Files:**

- Create: `lottery-stream/src/day-runner.ts`, `lottery-stream/src/main.ts`, `lottery-stream/__tests__/day-runner.test.ts`, `lottery-stream/__tests__/main.test.ts`, `lottery-stream/__tests__/import-walk.test.ts`
- Modify: `scripts/_lib/value-imports.mjs` (`valueImports`; M-c)

**Interfaces:**

- Consumes: every module above.
- Produces:
  - `export async function runSession(plan: SessionPlan, deps: SessionDeps, signal: AbortSignal): Promise<SessionReport>`;
  - `export async function main(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<void>`.
- **The restart order** (spec Phase 4), which every start follows, even at 08:10:
  1. Take the lease, then start the prior-session win-rate load with `runner.warmWinRates()` and the bundle load with `runner.refreshBundle()`, neither awaited, so both run while the steps below do (plan review 1, S7; plan review 3, finding 2). Then read the day's stored fires from the target table: `id`, `option_chain_id`, `trigger_time_ct`, `entry_time_ct`, `entry_price`, `underlying_symbol`, `option_type`, `entry_provisional`, and `takeit_features` only where `entry_provisional` (the only rows a replacement needs it for). It reads in pages of 500 by id (R5; plan review 2, M-k).
  2. Load them into `HeldFires` (`loadStored(rows, Date.now())`, which holds a row as final when its entry isn't provisional or its cutoff has passed) and `SameTypeFires`.
  3. `loadDay` into the store, then `await store.sealAll()` and `await engine.rebuildAll()`, both of which yield every 500 chains. If `loadDay` rejects, the store is cleared, the error goes to Sentry once, the minute is `error`, and the load starts again after `RETRY_INTERVAL_MS`, until `readEndMs` (Task 9).
  4. Send the rebuild's `'fire'` events to the runner, which skips those past 15 minutes.
  5. Send its `'entry'` events. They finish the provisional entries whose cutoff the wall clock hasn't passed; for the rest the engine counts `entryLate` and sends nothing (decision 2; Task 10). These replacements wait for the Take-It loads of step 1 before they are scored (Task 12).
  6. Run `deferredFills.runDue` once. Then warm the flow series of the universe tickers: not awaited, at most `FIRE_CONCURRENCY` tickers at once, so the loop starts at once (plan review 3, finding 9). The first win-rate load of an ET day is a 44–60 s Neon scan, which the cron today warms in its pre-open runs; it lands in Upstash for the day (`takeit-winrate-cache.ts`), so a later restart reads it back quickly. At 08:10 the warm-up has 20 minutes before the open. Inside a session the loop starts without waiting for it: until the load settles, stage B scores each fire at once with no Take-It context and counts it (Task 12; plan review 2, finding 5), so those fires are written with `takeit_prob` null.
  7. Start the loop.
- **The loop**, each second until `readEndMs`: `poll`, `engine.ingest`, `engine.expire(<the last completed poll's start>)` and `runner.onEvents`. Every 10 s it also runs `overlap`, with the same steps. It does `writer.retryDue` and `deferredFills.runDue` on their intervals, and at each minute's start `runner.refreshBundle()`, `runner.warmWinRates()` (nothing once the load has settled) and the minute report.
- **After `readEndMs`:** the fills and retries run until `fillsEndMs`. Then reconciliation (logged and sent in the minute report), the lease release, and the day's state cleared.
- **`main`:**
  - It starts the health server on `PORT` and the heartbeat ticker.
  - It loops `nextSessionPlan(now)`: it sleeps with no connection until `pollStartMs` (or runs at once inside a session), then `runSession`.
  - On SIGTERM it aborts the session, waits for the writer to go idle (at most 10 s) and releases the lease.
  - A lost lease exits with code 1.
  - `--dry-run --date <d>` runs steps 1 and 3 with no lease and no writes, then prints rows, chains, fires, load ms, rebuild ms and `process.memoryUsage().rss`.

- [ ] **Step 1: Write the failing tests.** All modules are mocked at their boundaries.
  - `the restart order`: record the calls; `warmWinRates` and `refreshBundle` come right after the lease, before the stored fires are read.
  - `the loop doesn't wait for the flow warm-up`: the warm-up's reads never settle, and the first poll still runs within a second.
  - `a failed day load is tried again`: `loadDay` rejects once → the minute is `error`, one Sentry event, and the second load after `RETRY_INTERVAL_MS` starts the loop.
  - `a restart leaves a provisional fire past its cutoff as stored`: no replace is sent, and `entryLate` counts it.
  - `expire gets the last completed poll's start`, not the wall clock.
  - `a restart writes only allowed, unstored fires within 15 minutes`.
  - `a too-old allowed fire holds the cooldown`: the next fire lands where live's would.
  - `no query outside the session`: fake timers from 18:00 to 08:09 CT make no db call.
  - `the shadow target writes only the shadow table`.
  - `the next session starts empty`.
  - `SIGTERM releases the lease`.
  - `--dry-run writes nothing and takes no lease`.
  - `import-walk`: the runtime import closure of `lottery-stream/src/main.ts` reaches no `@vercel/functions`, `botid`, `api-helpers` or Schwab module (final review, recommendation 8). Walk it with `relativeValueImports` and `resolveRelative` from `scripts/_lib/value-imports.mjs`. Those return only specifiers starting with `.`, so the bare packages need a reader too (plan review 2, M-c): add `export function valueImports(file)` to `value-imports.mjs`, returning every value specifier, and make `relativeValueImports` its filter on `.`, so both tests that use it keep their behavior. Files that import the banned packages today include `api/_lib/cron-helpers.ts`, `request-scope.ts` and `live-read-cache.ts`. A second test, `valueImports reads bare specifiers`, runs it on a made-up fixture file that imports `@vercel/functions` by value and `botid` by `import type`, and expects only the first.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm run review`.**
- [ ] **Step 5: Commit** `feat(lottery-stream): Run a session from restart to reconciliation`.

### Task 17: By-hand checks before Phase 5, then owner read 2

No new code apart from scratch scripts under `docs/tmp/lottery-stream/`. The results go in the ledger.

- [ ] **Step 1: The dry run on the latest session day** (prod, read-only, 05:00–18:00 CT): `npx tsx lottery-stream/src/main.ts --dry-run --date <latest session>`. Pass: load ≤ 3 min, and RSS ≤ 2 GB once scaled linearly to 6,159,127 kept prints, the largest measured day (10-27, Data rules; plan review 1, S2). If either fails, stop and bring the numbers to the owner.
- [ ] **Step 2: Virtual-slice inputs on the three tapes** (final review, recommendation 6). The replays on disk can't serve: `replay-2026-10-2{6,7,8}.json` hold only run counts and a sample of missing fires, with no per-fire fields, and `replay-day.ts` models an older cron (scan end + 17 s, a 10-minute seed; plan review 1, S11). So:
  - `docs/tmp/lottery-stream/cron-replay.ts` already replays the cron at each scan end (Data rules, "Task 17 step 2's comparison, run early"). Swap its stepper side for the tape fed through `ChainStore` and `ChainEngine` offline (the poll path, in pages of `PAGE_ROWS`). The tape has no id column, so each print gets a synthetic id in file order (plan review 2, M-i); the tape is in time order, so the store's sort has nothing to do here, and Tasks 8 and 10 test it, with `expire` called at each print's time, and run it on the three tapes.
  - Expected: the early run's table, count for count. Every `trigger_vol_to_oi_cum` and entry difference is a fire triggered on different prints of the same millisecond (the service's next print at the trigger ms, the cron's 7-minute value higher). `alert_seq` and `minutes_since_prev_fire` differ only on cron fires with `alert_seq > 1`: the service writes the first-of-run values (spec, "What the stepper computes, per fire, against a virtual 7-minute slice"; owner question 6). Task 0 step 4 measured the live share. `spot_at_first` and OI are equal; OI could differ only where a chain-day's OI changes (running max against the slice maximum), and none does on the tapes.
  - Any count that differs from the early run, or any difference outside those classes: stop and bring ten examples to the owner.
- [ ] **Step 3: Owner read 2.** Run a Strict review of Tasks 7–16, then Astra `diff`, then one owner message. It gives what the service does, one example fire from trigger to insert, what goes wrong if it's mistaken, and the diff. Hold the branch until the owner says yes.

### Task 18: Bundle and image (spec Phase 5b)

**Files:**

- Create: `lottery-stream/build.mjs`, `lottery-stream/Dockerfile`, `lottery-stream/Dockerfile.dockerignore`, `lottery-stream/__tests__/image-layout.test.ts`
- Modify: `.github/workflows/ci.yml`: a `lottery-stream` job behind the `changes` filter that runs `docker build -f lottery-stream/Dockerfile .`

**Interfaces:**

- `build.mjs` runs `esbuild.build({ entryPoints: ['lottery-stream/src/main.ts'], bundle: true, platform: 'node', target: 'node24', format: 'esm', outfile: 'lottery-stream/dist/main.mjs', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }, sourcemap: 'linked' })`.
- The Dockerfile has two stages on `node:24-slim`:
  - **build:** copy `package.json`, `package-lock.json`, `api/`, `src/` and `lottery-stream/`; run `npm ci --ignore-scripts` and `node lottery-stream/build.mjs`;
  - **runtime:** copy only `lottery-stream/dist/`, as a non-root user, with `CMD ["node", "--enable-source-maps", "lottery-stream/dist/main.mjs"]`.
- `Dockerfile.dockerignore` ignores everything (`*`), then re-admits those five paths and drops their tests and docs.

- [ ] **Step 1: Write the failing test.** `image-layout`: every file in the runtime import closure of `main.ts` (as in Task 16's walk) is admitted by `Dockerfile.dockerignore` and copied by the build stage.
- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement.** Check the bundle by hand once: `node lottery-stream/build.mjs`, then `node lottery-stream/dist/main.mjs --dry-run --date 2027-01-04` against a missing `DATABASE_URL`. It should fail at boot with the env error, not on an import.
- [ ] **Step 4: Run `npm run review -- --full`** (global files).
- [ ] **Step 5: Commit** `build(lottery-stream): Bundle the service into a repo-root image`.

### Task 19: Push guard (spec Phase 5b)

**Files:**

- Create: `scripts/_lib/lottery-stream-push-window.mjs`, `scripts/_lib/lottery-stream-push-window.test.mjs`
- Modify: `scripts/_lib/pre-push.mjs` (`PUSH_GUARDS`), `.claude/hooks/no-verify-guard.sh` (it prompts before the new override, as for the other two)
- Test: `.claude/hooks/tests/no-verify-guard.test.mjs`, with a case for `LOTTERY_STREAM_PUSH_WINDOW_OK` beside the other two overrides (plan review 2, M-j)

**Interfaces:**

- It holds a push to `main` that touches `lottery-stream/` from 08:00 to 15:25 CT on a trading day (`isTradingDay`). The override is `LOTTERY_STREAM_PUSH_WINDOW_OK=1`, for a broken live service. It follows `uw-stream-push-window.mjs`'s shape.
- The owner chose (2027-01-01) not to add `LOTTERY_STREAM_PUSH_WINDOW_OK` to their auto-mode blocked list (plan review 1, M10). So `no-verify-guard.sh`'s prompt is the only check before a session sets it, and the `implementer` and `code-reviewer` briefs never set it.

- [ ] **Step 1: Write the failing tests.**
  - `blocks 08:00–15:25 CT on a trading day`.
  - `passes at 15:26 and on a holiday`.
  - `passes a push that doesn't touch the folder`.
  - `the override passes and says so`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm run review`.**
- [ ] **Step 5: Commit** `feat(hooks): Hold lottery-stream pushes during the session`.

### Task 20: Redeploy after the close (spec Phase 5b)

**Files:**

- Create: `.github/workflows/lottery-stream-redeploy.yml`, `scripts/_lib/newest-green-main.mjs`, `scripts/_lib/newest-green-main.test.mjs`

**Interfaces:**

- **The workflow:**
  - It runs on `schedule: '30 20 * * 1-5'` and `'30 21 * * 1-5'`, plus `workflow_dispatch`, on `main` only.
  - It exits when the Chicago time is from 07:55 to 15:25 on a weekday. The service is idle from the fills' end (15:20:16 on a full day) to the next poll start (08:10), so a schedule GitHub delays by hours still deploys (plan review 1, M6). In daylight time both schedules land in the idle span, and the second redeploys the same commit: one restart of an idle service. In standard time the first lands at 14:30 CT and exits. `isInRedeployWindow(nowMs): boolean` in `newest-green-main.mjs` holds the rule, so it is tested.
  - It has `permissions: contents: read, actions: read` and pinned action SHAs.
  - It reads the newest `main` commit whose `ci.yml` run concluded `success` (`newestGreenMain(runs)`, pure).
  - It calls Railway's GraphQL `serviceInstanceDeployV2(serviceId, environmentId, commitSha)` with `Project-Access-Token: ${{ secrets.RAILWAY_TOKEN }}`, with the service and environment ids from secrets.
  - It fails loudly on a non-200 response or GraphQL errors.
- `export function newestGreenMain(runs: readonly { headSha: string; conclusion: string | null; createdAt: string }[]): string | null`.

- [ ] **Step 1: Write the failing tests.**
  - `picks the newest success`.
  - `skips failed and running runs`.
  - `null when none passed`.
  - `the redeploy window`: 15:26 and 07:54 CT deploy, 07:55 and 15:25 CT exit, and a Saturday deploys, in both standard and daylight time.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** Then run the `gha-security-review` skill on the workflow and fix what it finds.
- [ ] **Step 4: Run `npm run review`.**
- [ ] **Step 5: Commit** `ci(lottery-stream): Redeploy the newest green main after the close`. It waits on the owner question about the token before the secret is created.

### Task 21: Repo integration (spec Phase 5c)

**Files:**

- Create: `lottery-stream/README.md`: what the service does, the day, the restart order, the env, the push window, the redeploy, and the rollback.
- Modify:
  - `CLAUDE.md`: one line in Architecture, and one in Deployment with the push window.
  - `docs/DEPLOYMENT.md`.
  - `.github/dependabot.yml`: no new ecosystem, since the service has no `package.json` of its own. Say so in the README.

- [ ] **Step 1: Write the docs.** Check the CLAUDE.md lines with the `agents-md` skill.
- [ ] **Step 2: Run `npm run review`.**
- [ ] **Step 3: Commit** `docs(lottery-stream): Document the service`.

### Task 22: By hand: the Railway service, the monitor and the shadow deploy (spec Phase 5d)

These are owner-visible infrastructure steps, done after the close once Tasks 18–21 are on `main`.

- [ ] **Step 1: Create the service.**
  - Root directory `/`, Dockerfile `/lottery-stream/Dockerfile`, watch paths `/lottery-stream/**`.
  - Restart on failure with 100 retries, and draining of 15 s.
  - Healthcheck path `/healthz`, so a new deployment replaces the old one only once it answers. The two overlap until then, and the lease keeps the new one from writing until the old one releases it on SIGTERM.
  - "Wait for CI" on, so a push to `lottery-stream/` deploys only after its `ci.yml` run passes. Railway's GitHub auto-deploy doesn't wait unless this is set (plan review 1, M6). Check in the service's settings that the option is there for this repo; if it isn't, say so in the ledger and tell the owner.
  - Variables: `DATABASE_URL`, `UW_API_KEY`, `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `BLOB_READ_WRITE_TOKEN`, `SENTRY_DSN`, `AXIOM_API_KEY`, `AXIOM_DATASET`, `LOG_LEVEL`, `LOTTERY_STREAM_TARGET=shadow`. Secrets go in through the Railway CLI's `--stdin` and are never printed.
  - Config as code isn't offered to new services (recon 2027-01-01), so these settings are set in the dashboard or with the Railway MCP's `update-service`.
- [ ] **Step 2: The first build.** If it fails on a missing `api/` or `src/` path, Railway didn't honor `Dockerfile.dockerignore` (decision 11). Re-admit the five paths in the root `.dockerignore`, in nightly's push window, and check `nightly/tests/test_image_layout.py`.
- [ ] **Step 3: Check it, idle.** First confirm that the service's `RAILWAY_ENVIRONMENT` is `production`: Railway is expected to set it, unverified, and the check-ins and `sentry.ts` turn on only on that value (Task 5; plan review 3). If it is unset or differs, stop and tell the owner rather than set it by hand. Then: `/healthz` answers; the lease is taken; idle check-ins create the `lottery-stream` monitor; and rule 6262822 (cron monitors: missed, failed or timed-out) covers it. Check that rule's filters, and that the service's Sentry events carry `source: lottery-stream` (final review, recommendation 7).
- [ ] **Step 4: The first session.** Shadow rows appear with their `fills_pending` draining, and the minute events reach Axiom. After its first hour, read the service's transaction count in Sentry: it polls every second at the production trace rate (0.25), which the reviewer left unchecked. If it is more than the Vercel crons send in the same hour, tell the owner before the second session.
- [ ] **Step 5: Take `lottery_finder_fires_shadow` off `SKIPPED`** in `nightly/src/stored_values_tables.py`. This is a guarded file, so it needs a seal, and it follows nightly's window.
- [ ] **Step 6: The first Friday's memory.** No Friday is measured yet (Global Constraints, Memory). On the first Friday session after the deploy, read the service's peak memory in Railway's metrics. Pass: at most 2 GB. Above it, tell the owner with the day's kept-print count. The check falls on a later day, so when the deploy lands, write it to the follow-up list (`.claude/README.md`, "Follow-up list") rather than leaving it in an open session.
- [ ] **Step 7: Record** the deploy, the first session's counts and the lag in the ledger. Then hand over to Plan C (spec Phases 6–8).
