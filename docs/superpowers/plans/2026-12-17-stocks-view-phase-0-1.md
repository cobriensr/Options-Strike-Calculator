# Stocks View, Phases 0 and 1: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run Phase 0's probes, then ship Phase 1. Phase 1 is an owner-only `#stocks` view. The owner types a ticker and gets the universe verdict and the core numbers, each with its state, formula, inputs and percentiles. The core numbers are the building blocks B1–B18, the valuation multiples, quality and profitability, growth and the basics of financial strength.

**Architecture:**

- The engine lives in `src/utils/stocks/`. It is pure, and the browser and the server share it.
- The I/O lives in `api/_lib/stocks/`. It covers FMP, EDGAR, FRED and Schwab, plus an R2 raw cache and Redis.
- Two owner-only GET endpoints, the lookup and the quote, return inputs only, a third returns the Recent list and removes an entry from it, and a fourth reads and saves the settings. The browser runs `computeAll`, and runs it again when the quote ticks or a setting changes.

**Tech Stack:** TypeScript, React 19, Vite, Tailwind 4, Vercel Functions on Node 24, Zod v4, `@upstash/redis`, `@aws-sdk/client-s3` (for R2), vitest and Playwright.

**Spec:** `docs/superpowers/specs/2026-12-16-stocks-view-design.md` (the design) and `docs/superpowers/specs/2026-12-16-stocks-view-metrics.md` (the catalog). Executors read both. Where they disagree, the design spec wins.

**Scope.** This plan covers Phases 0 and 1 only. Phases 2 to 9 each get their own plan once the phase before has written its "As found" results to the design spec. The probes settle the field names, signs, endpoint paths and symbol forms those phases build on, so a plan written now would guess at them.

## Global Constraints

Every task's requirements include these.

**Auth and endpoints**

- Every stocks endpoint is owner-only. Each GET-only one uses `withDbReader('/api/stocks/<name>', 'stocks_<name>', 'owner', handler, { rateLimit: 0 })`, and the handler calls `rejectIfRateLimited` itself:
  - The limits are `'stocks-lookup', 10`, `'stocks-quote', 30`, `'stocks-recent', 30` (GET), `'stocks-recent-remove', 120` (DELETE, so clearing many entries fast doesn't stall) and `'stocks-settings', 30`.
  - On a reject the handler calls `done({ status: 429 })` and returns.
  - Why `rateLimit: 0`: the wrapper never limits the owner (spec Constraints, "Rate limits for the owner").
  - The exceptions are `/api/stocks/settings`, which also takes PUT, and `/api/stocks/recent`, which also takes DELETE (decision 28). `withDbReader` serves GET only, so both follow `api/panel-prefs.ts`'s shape with `guardOwnerEndpoint` (Tasks 24c and 24b).
- Each endpoint path goes into the `protect` array in `src/main.tsx` as `{ path: '/api/stocks/<name>', method: 'GET' }`: single quotes, `path` before `method`. `api/__tests__/botid-protect-sync.test.ts` fails otherwise. The settings endpoint adds a second entry with `method: 'PUT'`, and the Recent endpoint one with `method: 'DELETE'`.
- Every response sets `Cache-Control: no-store`. The handler calls `done({ status })` before it writes the JSON.

**Data sources and the lookup path**

- No Neon in the lookup path. Lookups read and write only Redis, R2 and the outside APIs.
- No analyst data. Two rules:
  - `fmp-client.ts` refuses the catalog's banned endpoints: `/analyst-estimates`, price targets, `/grades*`, `/ratings-*`, the DCF endpoints, `/esg-ratings`, TipRanks, `/market-risk-premium` and their bulk files.
  - It deletes `epsEstimated`, `revenueEstimated`, `forwardPriceToEarningsGrowthRatio` and `priceToFairValue` from every record before returning it.
- **Total debt is B4 everywhere** (owner decision, 2026-12-18; spec As found, Phase 0). FMP's `capitalLeaseObligations` (the total; WMT FY2026 22,333M = 2,487 + 19,846), `capitalLeaseObligationsCurrent`, `capitalLeaseObligationsNonCurrent`, `totalDebt` and `netDebt` (`totalDebt` − cash in all 70 probed records) hold operating leases as well as finance leases, so no code reads them.
  - B4 is built from the company's own EDGAR debt and lease tags, in a fixed order (spec decision 55, owner, 2026-12-31). FMP's `shortTermDebt` and `longTermDebt` are not read for it: Task 6b's free-key run found they hold some companies' finance leases, and DAL's in some quarters only, and leave AMZN's current debt out (spec As found, Phase 1a: FMP). A period whose tags don't add up is `missing`, with the reason. The tag order is set from the results of Tasks 6c and 6d, and the tasks marked "Decision 55" (4b, 7, 12, 13b, 13e, 14, 15, 18, 19, 23, 24, 30 and 33) are amended to it before Task 7, after the owner's decisions at Task 6c Step 5 (B4 feeds the valuation). Until then their B4 text below is the superseded rule (FMP's two lines plus EDGAR's finance-lease liability), kept only for the parts that don't change: the lease tags, the carry and the `missing` reasons.
  - A catalog row whose source names FMP `totalDebt` reads B4 instead.
  - A catalog row whose Inputs name FMP `shortTermDebt` or `longTermDebt` on their own reads B4's current and non-current parts (the spec's open question 16, default pick, decided with the tag order).
- US-dollar reporters only until Phase 9. The universe rule refuses the rest, as symbols and as peers.
- All UW and Schwab traffic goes through `uwFetch` and `schwabFetch`. Phase 1's product code makes no UW calls at all.

**Metric values and states**

- A blank input is never 0. Every metric returns a `MetricState`: `'ok' | 'na' | 'stale' | 'missing' | 'disputed' | 'unavailable' | 'not_built'`.
  - `unavailable` means the source failed. Its `reason` names the source.
  - `not_built` names the phase, as in "arrives in P3".
- A value undefined by the arithmetic gets state `na` with the condition as its reason. Examples: a P/E on negative earnings, or ROIC on negative capital ("n/a, negative capital"). The page never shows `Infinity` or `NaN`. Plan call: the spec's states have no separate "undefined". One exception, for Phase 2 to build: a dividend payout on a loss is "not covered (loss)" (catalog group 7, "Payouts on a loss"), which its grades read as above 100%. Phase 2 extends `MetricFigure` and `MetricResult` (Task 7) to carry it, since a `null` value would read as a pass; no Phase 1 row produces it.

**Code rules**

- Relative imports in `api/` and in `src/utils/**` carry `.js` extensions. Every JSON import in code that `api/` compiles carries `with { type: 'json' }`.
- New env vars go into four places in the same commit as the code that reads them: the code, `api/_lib/env.ts` (a new `stocksSchema` merged into `envSchema`), the table in `docs/ENVIRONMENT.md` and `.env.example`.
  - Claude may edit `.env.example`, because the env guard lets it through.
  - Claude never edits `.env`, `.env.local` or any other `.env*` file.
- R1: module state in `api/` is bounded. The only module-level state these modules add is the EDGAR limiter's single `{ second, count }` pair (as built: `{ bucket, count }`, see Task 3).
- R4: every fetch path has tests for an upstream error, a malformed payload and a store failure, and each test asserts how the failure surfaces.

**Tests and fixtures**

- Tests never open a network connection: `src/__tests__/net-guard.ts` blocks every non-loopback socket. They also never touch Redis, R2 or Blob for real.
  - Mock `fetch` with `vi.stubGlobal('fetch', …)`.
  - Mock `../_lib/redis.js` and `../_lib/r2.js` with `vi.mock`.
  - Mock `@aws-sdk/client-s3` only in `r2.test.ts`.
- Fixtures are synthetic: hand-made numbers shaped like FMP's records. No recorded FMP payload is ever committed, because of FMP's personal licence.
  - The universe `cases.json` holds classification flags only (`isEtf`, `exchange`, `sicCode`, forms and dates), never a financial figure.
  - Probe output goes to the gitignored `docs/tmp/stocks-research/probe-out/`.

**Constants (spec "Settings and constants")**

| Constant                        | Value                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| EDGAR rate                      | 8 requests a second across all instances; 4 per instance if Redis is down                                                                                                                                                                                                                                                                                                                                                      |
| FMP concurrency                 | 10 per lookup                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Raw cache freshness             | 12 h                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Refetch while FMP lags a filing | at most once every 5 min                                                                                                                                                                                                                                                                                                                                                                                                       |
| Newer-filing match              | `reportDate` more than 7 days after FMP's newest `date`                                                                                                                                                                                                                                                                                                                                                                        |
| Split-jump match                | within 20% of the factor                                                                                                                                                                                                                                                                                                                                                                                                       |
| Split test                      | only for factors ≥ 1.5 (or ≤ 1/1.5)                                                                                                                                                                                                                                                                                                                                                                                            |
| Recent-switcher window          | 5 years                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Price refresh                   | 60 s while `marketOpen`                                                                                                                                                                                                                                                                                                                                                                                                        |
| Lookup-path timeouts            | FMP 10 s per call, one retry after 500 ms on a 429, a 5xx or a network error (none after a timeout); EDGAR 10 s per request; R2 get 5 s                                                                                                                                                                                                                                                                                        |
| `today`                         | The New York calendar date (America/New_York) when the request arrives                                                                                                                                                                                                                                                                                                                                                         |
| Settings defaults               | hurdle 10%, margin of safety none (the entry takes catalog 2.23's tier; owner, 2026-12-22); bounds 1–30% and, for a margin set as an override, 0–75%; kept in Redis `prefs:stocks:v1` (Task 24c)                                                                                                                                                                                                                               |
| Lookup body target              | under 2 MB uncompressed, which a Task 24 test checks on a full-size synthetic response; past 3 MB the long price history moves to its own request                                                                                                                                                                                                                                                                              |
| Statements in the response      | all 30 fiscal years and the latest 48 quarters (12 years). The raw cache keeps 120 quarters                                                                                                                                                                                                                                                                                                                                    |
| Peers in the response           | each peer's `PEER_FIGURES` values, computed on the server with the same engine; never a peer's statements                                                                                                                                                                                                                                                                                                                      |
| Peer fetch cap                  | at most 28 companies' FMP data per lookup (the 20 nearest plus 8 replacements), about 274 FMP calls in the worst case                                                                                                                                                                                                                                                                                                          |
| EDGAR finance-lease facts       | Redis, fresh for 24 h (sooner after a new filing), kept 7 days (a stale copy serves when a refetch fails); 9 `companyconcept` requests for the subject (the combined debt-and-lease line and `AssetsCurrent` included, Task 13b), 5 for a peer (`AssetsCurrent` included); one more (`dei` cover shares) only after a recent split                                                                                             |
| Lease period match              | the EDGAR `end` nearest FMP's period `date`, within 7 days                                                                                                                                                                                                                                                                                                                                                                     |
| Lease carry-forward             | any period carries the newest earlier EDGAR lease fact, at most 380 days older (annual-only taggers such as AAPL); a 0 needs no lease fact within 380 days either side; a gap longer than the carry shows `missing`, never an older figure (owner, 2026-12-21)                                                                                                                                                                 |
| EDGAR lag                       | the newest period of a set may run at most 200 days ahead of EDGAR's newest balance sheet, once Task 13e has read the filings SEC files under another filer; a filing its check refuses gets no lag rule: its lease figure and a REIT's trailing FFO read `missing`, labeled (spec open question 15; the lease figure by the owner after the second review)                                                                                                                                                                                                                                                                                                                                      |
| EDGAR point-in-time shares      | Redis `stocks:edgar:shares:v2:{cik}` (Task 13b) and `stocks:edgar:cover:v1:{cik}`, fresh for 24 h (sooner after a new filing), kept 7 days; 2 `companyconcept` requests, subject only (the cover count reads the lease facts' balance-sheet filings, amended 2026-12-27); the balance-sheet count first, else the cover-page count of the filing that first reported the balance sheet, dated at most 100 days after it (owner, 2026-12-21); a count is used only within 0.75–1.33× of its period's diluted weighted average |
| EDGAR REIT gains and impairments | Redis `stocks:edgar:reit:v1:{cik}:{scope}`, the lease facts' freshness and stale-copy rules; 10 `companyconcept` requests for a REIT subject (8 gain tags, 2 impairment tags) and 7 for each kept peer of a REIT subject (5 gain tags, 2 impairment tags), none for any other type: about 150 for a REIT with 20 peers, about 19 s at 8 a second on a cold lookup. Each period's own filing comes from the lease facts' `Assets` (Task 13b), at no extra request (spec decision 42; Task 13d) |
| EDGAR filings under another filer | Redis `stocks:edgar:cofiled:v1:{cik}`, the lease facts' freshness and stale-copy rules; the subject and each kept peer with a CIK in FMP's Real Estate or Utilities sector (spec decision 43, open question 14 as narrowed after the second review; Tasks 13e and 23): one `Assets` request when nothing is filed elsewhere (a checked peer adds its `submissions` request, cached 1 h: about 60 for 20 REIT peers), about 3 more for a company whose newest filings sit under its partnership (the index headers, its `Assets`, its `companyfacts` up to 16 MB), up to about 9 more for a filing with 8 filers |

**Coverage floors** (`vite.config.ts`, do not lower): `api/_lib/**` 95/98, endpoints 96/96, `src/utils/**` 96/98, `src/hooks/**` 94/97, `src/components/**` 87/94.

**No owner reads in scope.** This plan creates no file under `valuation/`, `options/` or `forecast/`, and touches no auth or migration code. Phase 1's rows are plain ratios (spec Constraints: "Plain ratios (P/E, margins) are not trade math"). B4's tag order (Task 6c Step 5) is not an owner read of code either: the owner decides the order and its rules on the amended docs before Task 7, as with the stop rule's other decisions, and the code built to them ships without a hold.

**Workflow**

- Phase 0 works in the main checkout (`F:\dev\strike-calculator`). Its probes are standalone scripts, and only the main checkout has `.env.local`; Claude may not create one in a worktree.
- From Task 1 on, work in the worktree `.worktrees/stocks-p1` on the branch `stocks-p1`. A script that needs `.env.local` (Tasks 6, 25 and 33) is written in the worktree, landed on `main` with the part it needs, and run from the main checkout.
- Commit per task. At the end of each part (0, 1a … 1f), once the review passes, land the work on `main` and push.
  - Phase 1 touches no Railway path, so push timing doesn't matter.
  - Pushing deploys Vercel. Every endpoint is owner-only, and the tab appears only after 1e.
- One implementer at a time.

## Owner gates

- **G0, before Task 0.1.** The owner adds two lines to `.env.local`:
  - `SEC_USER_AGENT`, a name and a contact email.
  - `FMP_API_KEY`, FMP's free Basic key.
- **G1a, before Task 6a Step 3 (the Vercel check).** The owner sets `SEC_USER_AGENT` on Vercel for Production and Preview. No purchase is needed.
- **G1, before Task 6b (the FMP 1a probes).** The owner:
  - buys FMP Ultimate, month to month;
  - replaces `FMP_API_KEY` in `.env.local` with the Ultimate key;
  - sets `FMP_API_KEY` on Vercel for Production and Preview.
- **G2, Task 25.** Two writes to the shared R2 bucket, and one to production Redis, wait for the owner's yes, because the `r2-storage` skill says to ask before deleting or overwriting anything in the bucket, and `gexbot-eod/` objects can't be fetched again:
  - **The lifecycle rule.** The script's dry run prints the bucket's whole lifecycle configuration before and after the merge. The owner reads it, and only then does the script run with `--apply`. If the token can't write lifecycle rules, the owner adds the `stocks/raw/` 2-day rule in the Cloudflare dashboard instead.
  - **One `--apply` run of the purge,** with a seeded test object and Redis key, so its delete path has run once before it's needed. The run deletes everything the purge selects, not only the seeded keys: every `stocks/raw/` object and `stocks:*` cache key, and the lookup history's names, so each entry looked up so far reads with its ticker until it is looked up again (decision 29). Any later `--apply` does the same.
  - **One run of the Recent self-test** (Task 25 Step 8), which writes two throwaway keys, `stocks:selftest:recent` and `stocks:selftest:names`, to production Redis and deletes them.
  - Task 25 doesn't pass until the rule is in place and `--check` passes.
- **Stop rule.** Stop and ask the owner before going on if any of these happens:
  - A Phase 0 or 1a probe contradicts something the spec relies on. Examples: FMP's cash-flow signs are mixed within a field; FMP's `capitalLeaseObligations*` include operating leases (Task 0.5); forced `tool_choice` doesn't return 400; EDGAR blocks Vercel's IPs.
    - Phase 0 fired three: leases (the owner chose EDGAR's finance leases, 2026-12-18), two cash-flow fields that change sign (the owner kept the fixed multipliers and added the Q4 rule, 2026-12-19), and `enterprise-values` `numberOfShares` being the basic weighted average, not a count at period end (the owner chose EDGAR's `CommonStockSharesOutstanding` for past periods, 2026-12-19: Task 13c).
    - Task 6a adds one: Task 13c's premise fails, a single-class filer with most quarters lacking an EDGAR share count (Task 6a Step 4). EDGAR refusing Vercel's IPs is checked there too.
    - Task 6b adds five: FMP refuses `BRK-B`; FMP's `shortTermDebt` or `longTermDebt` already holds any surveyed filer's finance leases (the plan is then amended before Task 13b, Task 6b Step 3); KO's first full calendar year of payments is after 1975, so no 50-year streak can show; KO's or PG's `/splits` stops short of a split the payment record shows (a fall the size of a split ratio with no split listed); or FMP's `dividend` is split-adjusted for some splits and not others (by `adjDividend ÷ dividend`). For the last three, the owner decides whether streaks need another source or read "at least N years", and Task 13's pass-through rule is amended to match.
    - Task 6b's free-key run (2026-12-30) fired the lease stop: FMP's debt lines hold the finance leases of T and FDX, and DAL's in some quarters and not others, and at T's 2026-03-31 they count its current debt twice. The owner chose the filings' own debt tags for B4 (spec decision 55, 2026-12-31), so Task 6c probes them before Task 7.
    - Task 6c adds one: a surveyed filer with most of its last 16 balance sheets unbuilt (Task 6c Step 3 defines the 16 and "built"; "most" as Task 6a's share-count stop counts it), which would leave B4 `missing` too often to use. The owner then decides between a fallback to FMP's lines, labeled, and `missing`. It fired (25 of the 67 filers); on 2026-12-31 the owner chose to measure wider routes first (Task 6d), so that choice comes at Task 6c Step 5, for the ends Task 6d still leaves unbuilt, with Task 6d's holdout of fresh filers as the estimate.
  - The R2 lifecycle can't be set.
  - The measured lookup exceeds 3 MB.

## Review Focus

The inputs most likely to bite the owner. Each item names the task whose tests own it:

1. **A ticker typed in another form** (`brk.b`, `BRK/B`, `ko`): it becomes `BRK-B` and `KO` and looks up normally. A ticker that fails the pattern gets a plain message, not a fetch. Task 1 and Task 32.
2. **A symbol FMP doesn't know**, where `/profile` returns `[]`: refused with "XYZ wasn't found at FMP.", not a 500. Task 11.
3. **A young company with 2 years of history.** Every 3-, 5- and 10-year row shows `missing` with the reason "needs N years; has 2", N being that row's window. No row computes on a short window, and none shows NaN. Tasks 19 and 20.
4. **Zero or negative denominators** (negative equity, negative EBIT, zero revenue): state `na` with the condition, never `Infinity`. Tasks 16, 17 and 18.
5. **A lookup while the long price history is unavailable.** The own-history rows (1.16, 15.3's percentiles) show `unavailable` naming FMP. Today's multiples still compute from the quote. Task 15 and Task 23.

## File map

| File                                                                                                                                    | Responsibility                                                                                                              | Task            |
| --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `scripts/_probe-stocks-*.ts`                                                                                                            | Phase 0 and 1a probes (one-off, untested, like the repo's other `_probe-*` scripts)                                         | 0.1–0.4, 6a–6d  |
| `src/utils/stocks/symbols.ts`                                                                                                           | Canonical symbol and per-vendor forms (browser and server)                                                                  | 1               |
| `api/_lib/stocks/fmp-client.ts`, `fmp-schemas.ts`                                                                                       | FMP stable API session, analyst strip, concurrency 10; per-endpoint record schemas                                          | 2               |
| `api/_lib/stocks/edgar-rate.ts`                                                                                                         | Shared 8/s EDGAR limiter                                                                                                    | 3               |
| `api/_lib/stocks/edgar-client.ts`                                                                                                       | `submissions` projection, Redis 1 h; finance-lease facts, point-in-time share counts and the cover count (`companyconcept`) | 4, 4b           |
| `api/_lib/stocks/edgar-cofiled.ts` | A filing whose data SEC files under another filer: that filer's facts for it (spec decision 43) | 13e |
| `src/utils/stocks/types.ts`, `result.ts`                                                                                                | Shared types and state constructors                                                                                         | 7               |
| `scripts/_lib/json-import-attributes.mjs`                                                                                               | JSON-import scope check                                                                                                     | 7               |
| `src/utils/stocks/company-type.ts`, `company-types.json`, `applicability.ts`                                                            | 10.0 and the §18 matrix                                                                                                     | 8               |
| `src/utils/stocks/universe/{rule,cases}.json`, `evaluate.ts`                                                                            | The universe rule, pure                                                                                                     | 9               |
| `api/_lib/r2.ts` (+`r2GetObject`), `api/_lib/stocks/raw-cache.ts`                                                                       | R2 raw cache                                                                                                                | 10              |
| `api/_lib/stocks/security.ts`                                                                                                           | Gathers the rule's facts and applies it                                                                                     | 11              |
| `api/_lib/stocks/statements.ts`, `statement-fields.ts`, `splits.ts`, `src/utils/stocks/share-classes.json`                              | Normalization                                                                                                               | 12, 13          |
| `api/_lib/stocks/finance-leases.ts`                                                                                                     | EDGAR's finance-lease liability for each statement period                                                                   | 13b             |
| `api/_lib/stocks/reit-ffo.ts` | A REIT's property-sale gains and real-estate impairments for each statement period (spec decision 42) | 13d |
| `api/_lib/stocks/point-in-time-shares.ts`                                                                                               | EDGAR's share count at each statement period's end                                                                          | 13c             |
| `src/utils/stocks/catalog.json`, `catalog.ts`, `compute.ts`, `metrics/index.ts`, `metrics/row-def.ts`                                   | Row registry, the computer registry and `computeAll`                                                                        | 15              |
| `src/utils/stocks/metrics/*.ts`                                                                                                         | Building blocks and the Phase 1 rows                                                                                        | 14, 16–20       |
| `src/utils/stocks/peer-figures.ts`                                                                                                      | A peer's ranked figures through `computeAll` (server side)                                                                  | 19              |
| `api/_lib/stocks/rates.ts`, `market.ts`, `peers.ts`, `lookup.ts`                                                                        | I/O and orchestration                                                                                                       | 21–24           |
| `api/stocks/lookup.ts`, `api/stocks/quote.ts`                                                                                           | Endpoints                                                                                                                   | 24              |
| `api/_lib/stocks/recent.ts`, `api/stocks/recent.ts`, `scripts/stocks-recent-selftest.ts`                                                | The Recent list's store and endpoint                                                                                        | 24b             |
| `src/utils/stocks/settings.ts`, `api/_lib/validation/stocks-settings.ts`, `api/_lib/stocks/settings-store.ts`, `api/stocks/settings.ts` | The settings' bounds, request schema, store and endpoint                                                                    | 24c             |
| `api/_lib/stocks/r2-maintenance.ts`, `scripts/stocks-purge-fmp.ts`, `scripts/stocks-r2-lifecycle.ts`                                    | Licence purge, lifecycle rule; the tested merge and key selection                                                           | 25              |
| `src/hooks/useViewMode.ts`, `ViewToggle.tsx`, `App.tsx`, `AppHeader/index.tsx`                                                          | Third view                                                                                                                  | 26              |
| `src/hooks/useStocksRoute.ts`, `useStockLookup.ts`, `useStockQuote.ts`, `useStockMetrics.ts`, `stock-lookup-schema.ts`                  | Fetching and route state                                                                                                    | 27              |
| `src/hooks/useStockSettings.ts`                                                                                                         | The settings hook                                                                                                           | 27b             |
| `src/hooks/useRecentLookups.ts`, `src/utils/stocks/recent-history.ts`                                                                   | The lookup history's hook and helpers                                                                                       | 28b             |
| `src/components/Stocks/RecentList.tsx`, `src/components/Stocks/HistoryPanel.tsx`, `src/hooks/useFocusTrap.ts`                           | The Recent row, the History panel and the focus trap's container case                                                       | 28c             |
| `src/components/Stocks/*`                                                                                                               | The view                                                                                                                    | 28–31           |
| `e2e/stocks.spec.ts`                                                                                                                    | Owner-path E2E                                                                                                              | 32              |

---

## Phase 0: probes (no product code)

**Done 2026-12-18** (pushed 0b47990b4..64d476c27). The results are in the design spec's `## As found`, and this plan was amended from them on 2026-12-19: Tasks 1, 4, 4b (new), 6, 7, 11, 12, 13b (new), 13c (new: the owner chose EDGAR's point-in-time share counts), 14, 16, 18, 19, 21, 22, 23, 24, 25, 29 and 33. On 2026-12-20 Task 6 was split at the owner's request: 6a (SEC only, before G1) and 6b (FMP, after G1). On 2026-12-25 it was amended for the spec's decision 41 (catalog B18, a figure the filings disagree on): Tasks 7, 12, 13b, 13c, 14, 15, 19, 23, 24, 27, 29, 30 and 33 and the Phase 1c intro's `RowDef` (each row of Tasks 16 to 20 declares its `span`), then revised the same day after its three spec reviews, with the owner's answers that the recheck runs one filing at a time and covers one-period rows only. The same pass moved Task 15's expected row count from 469 to 471, for 2.29 and 2.30 (added 2026-12-24). On 2026-12-31 it was amended for the spec's decision 55 (total debt from the filings' own tags, after Task 6b's free-key run fired the lease stop): the Global Constraints' B4 lines, the stop rule, a new Task 6c (the SEC debt probe, before G1), and a pointer at the top of Tasks 4b, 7, 12, 13b, 13e, 14, 15, 18, 19, 23, 24, 30 and 33 and in the Plan calls, which Task 6c's own amendment rewrites. The same day its spec review reshaped Task 6c (tag routes that pair freely, total-only routes for the types with no current split, both tolerances, mixed filings, zero against missing, per-lookup cost) and moved the gate before Task 7; its second review added the tag-diverse and random samples, the coverage gap, the lag question and the stop's definition of a built balance sheet. When Task 6c's stop fired (2026-12-31), the owner chose to measure wider routes first, and Task 6d (the wider debt routes, before G1) was added after Task 6c. Its section had six spec reviews, its rules were re-run on the 69 filings after every change (the owner rules of 2027-01-01 in CLAUDE.md, Plan First), and on 2027-01-01 the owner added a holdout of fresh filers in the product's universe, run once after the code review.

Each probe:

- loads `.env.local` with `import { config } from 'dotenv'; config({ path: '.env.local' })`;
- runs from the repo root with `npx tsx scripts/<name>.ts`;
- prints counts and shapes and never prints a key (redact `apikey=` in every logged URL);
- writes raw output to `docs/tmp/stocks-research/probe-out/<probe>/`, which is gitignored.

Commit only the script.

### Task 0.1: FMP probe on the Basic key

**Files:** Create `scripts/_probe-stocks-fmp.ts`

- [ ] **Step 1: Write the probe.** Base `https://financialmodelingprep.com/stable/`. Pick the symbols from what the Basic key covers: AAPL, MSFT, JPM, KO, NVDA and WMT, plus an ADR if Basic covers one. For each, call these endpoints: `profile`, `sec-profile`, `income-statement`, `balance-sheet-statement` and `cash-flow-statement` (each with `period=annual` and `period=quarter`), `splits`, `dividends`, `quote`, `historical-price-eod/full`, `earnings`, `company-screener`, `stock-peers`, `financial-statement-symbol-list`, `treasury-rates`, `historical-employee-count` (for 3.27), `enterprise-values` (annual and quarter, for its per-period `numberOfShares`) and `shares-float` (for today's `outstandingShares`). The catalog's B2 names these two as FMP's point-in-time share counts; `/profile` carries none. For each endpoint print:
  - the HTTP status;
  - the top-level type and the record count;
  - the first record's keys;
  - every field that is `0`, and every field that is `null`;
  - for the cash-flow statement, the sign (`+`, `-`, `0` or `null`) of each field in the catalog's B11 sign list across every record. The list is `capitalExpenditure`, `investmentsInPropertyPlantAndEquipment`, `commonDividendsPaid`, `preferredDividendsPaid`, `netDividendsPaid`, `commonStockRepurchased`, `acquisitionsNet`, `incomeTaxesPaid`, `interestPaid`, `netStockIssuance`, `netDebtIssuance`, `shortTermNetDebtIssuance`, `longTermNetDebtIssuance`, `changeInWorkingCapital` and the three section totals.

  Also print:
  - whether `/profile` carries `cik`, and the `/quote` field names (the spec's quote shows the day's change);
  - the `period` labels in each quarterly statement set, and whether it has a `Q4` row dated at the fiscal-year end (Task 24's refetch rule depends on it);
  - for AAPL and WMT, the latest annual `capitalLeaseObligationsCurrent` and `capitalLeaseObligationsNonCurrent`, for Task 0.5 to compare with EDGAR's lease tags;
  - for `shortTermInvestments`, `longTermInvestments`, `acquisitionsNet` and `stockBasedCompensation`, each record where the field is 0, with `cashAndShortTermInvestments` and `cashAndCashEquivalents` beside the first;
  - for JPM, the latest annual and quarterly `revenue`, `costOfRevenue`, `grossProfit`, `operatingIncome`, `totalCurrentAssets` and `totalCurrentLiabilities`: what FMP fills in for a bank, which Task 12 marks `na` whatever it is;
  - for NVDA, `shares-float`'s date field, to see how current FMP keeps the count (Task 13 uses it only when it is dated after a split);
  - in the statement records, every value field that is `null` in any record, so Task 2's schemas take null where FMP sends it.

- [ ] **Step 2: Run it.** `npx tsx scripts/_probe-stocks-fmp.ts`. Expected: one block per symbol and endpoint. A 402 or 403 means the Basic key doesn't cover that endpoint; record which ones.
- [ ] **Step 3: Commit.** `git add -- scripts/_probe-stocks-fmp.ts && git commit -m "chore(stocks): Add the Phase 0 FMP probe"`, with the Co-Authored-By line.

### Task 0.2: UW and Schwab probe

**Files:** Create `scripts/_probe-stocks-uw-schwab.ts`

- [ ] **Step 1: Write the probe.** Load the `unusual-whales-api` skill first. Call through `uwFetch` and `schwabFetch` so the shared caps apply, one call each.
  - **UW.** Call each of the catalog's 13 "UW calls per lookup" paths for AAPL: `/shorts/{t}/interest-float/v2`, `/shorts/{t}/data`, `/etfs/{t}/exposure`, `/shorts/{t}/volume-and-ratio`, `/stock/{t}/options-volume`, `/option-trades/flow-alerts?ticker_symbol=`, `/congress/recent-trades?ticker=`, `/stock/{t}/interpolated-iv`, `/stock/{t}/volatility/term-structure`, `/stock/{t}/volatility/context`, `/stock/{t}/option-contracts`, `/seasonality/{t}/monthly` and `/seasonality/{t}/year-month`.
    - For each, print the status, the field names and the `x-uw-*` usage headers.
    - Find the endpoint that lists optionable underlyings, using UW's `llms.txt` docs index, and print its shape.
  - **Schwab.**
    - Call `/quotes?symbols=BRK/B,BRK.B,BRK-B,BF/B,BF.B,BF-B&fields=quote` and print which forms come back and which land under `errors`.
    - Call `/chains?symbol=AAPL&contractType=ALL&fromDate=<+7d>&toDate=<+120d>&strikeCount=20` once and print the response size and its top-level keys (this is for Phase 4).
  - **UW symbol forms.** Call UW with BRK-B in each form and print which one works.
- [ ] **Step 2: Run it.** `npx tsx scripts/_probe-stocks-uw-schwab.ts`. Expected: one block per call. UW REST is safe from the dev box; the one-machine rule covers only the websocket.
- [ ] **Step 3: Commit,** as in 0.1: `chore(stocks): Add the Phase 0 UW and Schwab probe`.

### Task 0.3: EDGAR probe

**Files:** Create `scripts/_probe-stocks-edgar.ts`

- [ ] **Step 1: Write the probe.**
  - **Request rules.** Send `User-Agent: process.env.SEC_USER_AGENT` and `Accept-Encoding: gzip`, with 125 ms between requests (8 a second).
  - **Filers.** AAPL (CIK 320193), JPM (19617), PGR (80661), O (726728), DUK, XOM, CRM, WMT, TD, and one company with an S-1 in the last 12 months. Name the IPO in the output.
  - **For each filer:**
    - the `submissions` JSON size, the oldest `recent` date, the `filings.files` count with each file's `filingFrom` and `filingTo`, `stateOfIncorporation` and `sic`;
    - the latest 10-K's `FilingSummary.xml` R-file list;
    - whether a heading regex can extract Items 1, 1A, 3, 7, 7A, 8 and 9A from its primary document. Print the length found per item, and save each section to `probe-out/edgar/{cik}/{accession}/{item}.txt` for Task 0.4;
    - from `companyfacts`, whether each parity tag in the spec's table exists for the latest period.
  - **The readers' other inputs,** for AAPL, JPM and O only, saved beside the sections for Task 0.4:
    - the prior year's 10-K Item 1A (the risk-factor reader compares the two years);
    - the EX-99.1 exhibit of the latest 4 8-Ks carrying Item 2.02 (the earnings releases the MD&A reader reads);
    - the latest DEF 14A's "Compensation Discussion and Analysis" section;
    - from `submissions`, the 24-month list of 8-K items, `S-3`, `S-3ASR` and `424B5` filings, and `UPLOAD` and `CORRESP` letters (the governance reader's lists).
  - **Leases.** For AAPL and WMT, the latest period's `FinanceLeaseLiability`, `FinanceLeaseLiabilityCurrent`, `FinanceLeaseLiabilityNoncurrent`, `OperatingLeaseLiability`, `OperatingLeaseLiabilityCurrent` and `OperatingLeaseLiabilityNoncurrent` from `companyfacts`. The catalog's B4 asks Phase 0 to settle what FMP's lease fields hold.
  - **Time zone.** For AAPL, set `acceptanceDateTime` beside the "Accepted" time on its filing index page.
  - **Ticker form.** From `https://www.sec.gov/files/company_tickers.json`, print the entries for BRK-B and BF-B. Task 1's `toEdgarTicker` uses EDGAR's form, and Task 11 looks CIKs up in this file.
  - **First filing.** For JPM and FERG, the oldest `filingFrom` among `filings.files` (else the oldest `recent` row). Task 4 reads a young CIK's pages in full.
  - **Paging.** For JPM, page `filings.files` back 24 months and print how many pages that took.
- [ ] **Step 2: Run it.** `npx tsx scripts/_probe-stocks-edgar.ts`. Expected: one block per filer, and no 403. A 403 means `SEC_USER_AGENT` is missing or malformed.
- [ ] **Step 3: Commit:** `chore(stocks): Add the Phase 0 EDGAR probe`.

### Task 0.4: Claude, Ken French and FRED probes

**Files:** Create `scripts/_probe-stocks-claude.ts` and `scripts/_probe-stocks-fred.ts`

- [ ] **Step 1: Write the Claude probe.** Load the `claude-api` skill first.
  - **Readers.** On the AAPL, JPM and O inputs saved by 0.3, run five of the spec's six readers ("Claude pipeline"), with draft prompts. Each reader is `claude-opus-5-5` with `output_config: { effort: 'medium', format: <JSON schema> }`, adaptive thinking and streaming. Each reads:
    - **Risk factors:** this year's and last year's Item 1A, with a code-made paragraph diff.
    - **MD&A:** Item 7 and the 4 earnings-release exhibits.
    - **Notes:** Item 8's notes and Item 3.
    - **Governance and events:** the 8-K item list, Item 9A, the proxy's compensation section, the shelf list and the comment-letter list.
    - **Business and moat:** Item 1.
    - **Earnings call** needs an FMP transcript, which the Basic key doesn't cover. Its cost is estimated from the MD&A reader's cost per input token at a 20,000-token transcript, recorded as an estimate, and measured in Phase 5.
  - **Synthesis.** Run one call on `claude-fable-5-2` with `effort: 'high'`, the same `format`, and the beta client with `betas: ['server-side-fallback-2026-07-01']` and `fallbacks: 'default'`. This confirms that `format` and `fallbacks` work in one request.
  - **The 400 check.** Make one call with `tool_choice: { type: 'any' }` and expect a 400.
  - **Output.** For each call, print `usage`, latency and dollars (Opus 5.5 at $4/$20 per million tokens in and out; Fable 5.2 at $8/$40).
  - **Budget.** About $6–12 in all (three runs at the spec's $2–4 each).
- [ ] **Step 2: Write the FRED probe.**
  - **With the key.** Fetch `DGS10` through `https://api.stlouisfed.org/fred/series/observations` with `FRED_API_KEY`.
  - **Without the key.** Fetch `https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10`, and confirm which parameter sets the start date (try `cosd`).
  - **Print** each one's first and last rows, and how a holiday "." looks.
- [ ] **Step 3: Read Ken French's data library.** Read the page (WebFetch on `https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/data_library.html`) and record the breakpoint file layout and the terms of use. No script.
- [ ] **Step 4: Run both scripts.** `npx tsx scripts/_probe-stocks-claude.ts` and `npx tsx scripts/_probe-stocks-fred.ts`.
- [ ] **Step 5: Commit:** `chore(stocks): Add the Phase 0 Claude and FRED probes`.

### Task 0.5: Record "As found" (Phase 0)

**Files:** Modify `docs/superpowers/specs/2026-12-16-stocks-view-design.md`, adding a new `## As found` section at the end with the subsection `### Phase 0 (date)`.

- [ ] **Step 1: Write the findings with Edit, not Write,** so the spec gate treats the change as a status edit. Record:
  - **FMP:** each endpoint path that worked, with its fields. The cash-flow sign table (field, then FMP's sign); a field whose sign varies between records is a stop. Zero and null behaviour. Whether `/profile` carries `cik`. The `/quote` fields, including the day's change. Whether `/treasury-rates` works on Basic. Also:
    - **Zeros.** The fields that hold real zeros, each checked against a total where one exists. These join `OFTEN_ZERO_FIELDS` (Task 12).
    - **Q4 rows.** Whether the quarterly sets carry a `Q4` row dated at the fiscal-year end.
    - **Leases.** Whether FMP's `capitalLeaseObligations*` match EDGAR's finance-lease tags or include the operating-lease ones. Including operating leases is a stop: B4 and B6 assume finance leases only.
    - **Shares.** The `enterprise-values` `numberOfShares` and `shares-float` `outstandingShares` fields, and how far back the per-period counts go.
  - **UW:** each of the 13 paths (works, its fields, or 404), the optionable-list endpoint, the `x-uw-*` headers, and the UW form of BRK-B.
  - **Schwab:** its symbol form, and the chain's size at 20 strikes.
  - **EDGAR:** what was found, including the `acceptanceDateTime` time zone and JPM's page count.
  - **Claude:** usage, cost and latency for each reader and the synthesis, with the earnings-call reader marked as an estimate; whether the 400 was confirmed; whether `format` and `fallbacks` worked together.
  - **FRED:** the keyless parameter for the start date.
  - **Ken French:** the file layout and terms.
- [ ] **Step 2: Check each finding against the spec,** using the Stop rule in "Owner gates". Bring any contradiction to the owner before Phase 1.
- [ ] **Step 3: Commit:** `docs(spec): Record the stocks Phase 0 probe results`.

---

## Phase 1a: clients and the 1a probes

### Task 1: `symbols.ts`

**Files:**

- Create `src/utils/stocks/symbols.ts`. The browser's lookup box and the server both use it, and ESLint forbids `src/` from importing `api/`.
- Test: `src/__tests__/stocks/symbols.test.ts`

**Interfaces:**

- **Consumes:** As found, Phase 0, for each vendor's symbol form: EDGAR `BRK-B` (`company_tickers.json` has 524 hyphenated tickers and none with `.` or `/`), UW `BRK.B` (`BRK-B` and `BRK%2FB` return 422), Schwab `BRK/B` (`BRK.B` and `BRK-B` land under `invalidSymbols`). FMP's form wasn't probed, because Basic doesn't cover BRK-B. The canonical form stays `BRK-B`, and Task 6b checks it at FMP.
- **Produces:**

```ts
export const SYMBOL_PATTERN = /^[A-Z][A-Z0-9.-]{0,9}$/; // spec, the lookup box
export function canonicalSymbol(input: string): string | null; // trims, uppercases, '.' or '/' class separators → '-'; null if it fails the pattern or ends in, or doubles, a separator (Task 1 review)
export function toSchwabSymbol(canonical: string): string;
export function toUwSymbol(canonical: string): string;
export function toEdgarTicker(canonical: string): string;
```

- [ ] **Step 1: Write the failing tests.**

```ts
it.each([
  ['ko', 'KO'],
  [' brk.b ', 'BRK-B'],
  ['BRK/B', 'BRK-B'],
  ['bf-b', 'BF-B'],
])('canonicalSymbol(%j) is %j', (input, out) =>
  expect(canonicalSymbol(input)).toBe(out),
);
it.each(['', '1ABC', 'TOOLONGSYMBOL1', 'KO$'])('rejects %j', (s) =>
  expect(canonicalSymbol(s)).toBeNull(),
);
it('converts BRK-B to each vendor form found in Phase 0', () => {
  expect(toSchwabSymbol('BRK-B')).toBe('BRK/B');
  expect(toUwSymbol('BRK-B')).toBe('BRK.B');
  expect(toEdgarTicker('BRK-B')).toBe('BRK-B');
});
it('leaves a one-class symbol alone in every form', () => {
  expect([toSchwabSymbol('KO'), toUwSymbol('KO'), toEdgarTicker('KO')]).toEqual(
    ['KO', 'KO', 'KO'],
  );
});
```

- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/symbols.test.ts`. Expected: FAIL, because the module doesn't exist yet.
- [ ] **Step 3: Implement** the four functions with the forms from As found.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit.** Run `npm run review`. Then `git add -- src/utils/stocks/symbols.ts src/__tests__/stocks/symbols.test.ts && git commit` with `feat(stocks): Add the canonical symbol and vendor forms`.

### Task 2: `fmp-client.ts` and `FMP_API_KEY`

**Files:**

- Create `api/_lib/stocks/fmp-client.ts` and `api/_lib/stocks/fmp-schemas.ts`
- Test: `api/__tests__/stocks-fmp-client.test.ts`
- Modify `api/_lib/env.ts`, `docs/ENVIRONMENT.md`, `.env.example`

**Interfaces:**

- **Consumes:** nothing from earlier tasks. It doesn't use `withRetry` (`api/_lib/uw-fetch.ts`), whose comment says interactive endpoints should not: its retries and backoff can hold one call for about a minute. The client retries once on its own, after 500 ms, on a 429, a 5xx or a network error. A timeout isn't retried, because it has already cost 10 s.
- **Produces:**

```ts
export const FMP_BASE = 'https://financialmodelingprep.com/stable/';
export const FMP_LOOKUP_CONCURRENCY = 10;
export const FMP_TIMEOUT_MS = 10_000;
export const FMP_ANALYST_FIELDS = [
  'epsEstimated',
  'revenueEstimated',
  'forwardPriceToEarningsGrowthRatio',
  'priceToFairValue',
] as const;
export type FmpEndpoint =
  | 'profile'
  | 'sec-profile'
  | 'income-statement'
  | 'balance-sheet-statement'
  | 'cash-flow-statement'
  | 'splits'
  | 'dividends'
  | 'quote'
  | 'historical-price-eod/full'
  | 'earnings'
  | 'company-screener'
  | 'stock-peers'
  | 'financial-statement-symbol-list'
  | 'treasury-rates'
  | 'historical-employee-count'
  | 'shares-float'; // no 'enterprise-values': its numberOfShares is the basic weighted average (As found, Phase 0), and its EV holds operating leases
export class FmpError extends Error {
  readonly endpoint: FmpEndpoint;
} // every FMP failure; callers catch this one class
export class FmpHttpError extends FmpError {
  readonly status: number;
} // message: `FMP ${status} ${endpoint}`
export class FmpPayloadError extends FmpError {
  readonly issues: string[];
}
export class FmpUnreachableError extends FmpError {
  readonly reason: 'timeout' | 'network';
} // message: `FMP ${reason} ${endpoint}`
export interface FmpSession {
  get(
    endpoint: FmpEndpoint,
    params: Record<string, string | number | boolean>,
  ): Promise<unknown[]>;
}
export function createFmpSession(): FmpSession; // one per lookup; holds its own limiter of FMP_LOOKUP_CONCURRENCY

// fmp-schemas.ts
export const FMP_RECORD_SCHEMAS: Record<FmpEndpoint, z.ZodType>; // z.looseObject per endpoint
export function parseRecords<T>(endpoint: FmpEndpoint, records: unknown[]): T[]; // any bad record → FmpPayloadError naming the endpoint and the field
export function partitionRecords<T>(
  endpoint: FmpEndpoint,
  records: unknown[],
): { valid: T[]; invalid: { raw: unknown; issues: string[] }[] };
```

**Notes:**

- **Who checks a record.** The client checks only that the body is an array of objects, and strips `FMP_ANALYST_FIELDS` from each object. It doesn't check records against their schemas, because what to do with a bad record differs by caller:
  - The statements (Task 12) and the screener (Task 23) call `partitionRecords`, keep the good records, and decide about the bad ones themselves.
  - Every other caller calls `parseRecords`, which throws on any bad record, except dividends (Task 24): the record is read back to its start, and one malformed old payment would blank the whole block, current yield included.
- Each endpoint's schema in `FMP_RECORD_SCHEMAS` is a Zod `z.looseObject` holding the fields the catalog reads, as Phase 0 found them.
  - **Required fields are only the ones a record means nothing without.** For a statement: `date`, `period`, `acceptedDate`, `filingDate` and `reportedCurrency`. Every value field is `z.number().nullable().optional()`. A null or absent value is not a malformed record: Task 12 turns it into `missing` ("FMP sent no value"). Otherwise one null R&D figure in a recent quarter would fail every lookup of that company with a 502.
  - A value of the wrong type, such as a string where a number belongs, is still malformed.
- **Errors.** Every failure is an `FmpError`: an HTTP status, a malformed body, a timeout or a network error. A caller that catches `FmpError` can't miss one, so none escapes as a bare 500.
- The paths come from As found. A path outside `FmpEndpoint` can't be typed. A runtime guard also checks the URL against the banned list and throws before fetching.
- The env var: add `FMP_API_KEY: z.string().min(1).optional()` to a new `stocksSchema`, merged into `envSchema`. Read it with `requireEnv('FMP_API_KEY')`.
  - `docs/ENVIRONMENT.md` row: ``| `FMP_API_KEY` | Stocks view (Vercel; Railway `nightly` from Phase 2) |``.
  - `.env.example`: a "Stocks view" banner and `FMP_API_KEY=`.

- [ ] **Step 1: Write the failing tests.** Stub `fetch` with `vi.stubGlobal`. Use fake timers for the retry backoff.

```ts
it('strips analyst fields at the boundary', async () => {
  fetchReturns([{ symbol: 'KO', date: '2026-10-21', epsEstimated: 0.7, revenueEstimated: 1e10 }]);
  const [row] = (await createFmpSession().get('earnings', { symbol: 'KO' })) as Record<string, unknown>[];
  expect(row).not.toHaveProperty('epsEstimated');
  expect(row).not.toHaveProperty('revenueEstimated');
  expect(row.date).toBe('2026-10-21');
});
it('refuses a banned endpoint before fetching', async () => {
  await expect(createFmpSession().get('analyst-estimates' as never, {})).rejects.toThrow(/banned/);
  expect(fetch).not.toHaveBeenCalled();
});
it('retries a 429 once, then throws FmpHttpError 429', ...);  // two 429s → status 429, two fetches
it('throws FmpHttpError on a 500 after one retry', ...);
it('a network error retries once, then throws FmpUnreachableError network', ...); // fetch rejects TypeError twice
it('a timeout throws FmpUnreachableError timeout after 10 s, with no retry', ...);  // fake timers; one fetch
it('every failure is an FmpError', ...);                       // the four kinds above
it('throws FmpPayloadError when profile is not an array', ...); // body {}
it('passes a record with a bad field through; parseRecords then throws naming the field', ...);
it('partitionRecords keeps the good records and lists the bad ones with their issues', ...);
it('a statement record with a null or absent value field is valid; a string in a value field is not', ...);
it('a statement record without acceptedDate is invalid', ...);
it('never puts the key in an error or a log line', ...);        // FMP_API_KEY='SECRETKEY' appears in no message or logger call
it('runs at most 10 requests at once per session', ...);         // 25 gets with held promises, peak in-flight 10
it('throws a named error when FMP_API_KEY is unset', ...);
```

- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-fmp-client.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the client, the record schemas, the env schema group, the doc row and the `.env.example` lines.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit.** `npm run review`, then commit the six files with `feat(stocks): Add the FMP client with the analyst-field strip`.

### Task 3: `edgar-rate.ts`

**Files:**

- Create `api/_lib/stocks/edgar-rate.ts`
- Test: `api/__tests__/stocks-edgar-rate.test.ts`

**Interfaces:**

- **Consumes:** `limiterRedis` and `isRedisConfigured`.
- **Produces:**

```ts
export const EDGAR_RATE_PER_SECOND = 8;
export const EDGAR_FALLBACK_PER_INSTANCE = 4;
export async function acquireEdgarSlot(): Promise<void>; // resolves when a request may go
```

**Behaviour:**

- `limiterRedis.pipeline().incr(k).expire(k, 2).exec()` with `k = stocks:edgar:rate:{epochSecond}`.
- At a count of 8 or less, the call returns. Above 8, it waits until the next second and tries again.
- When Redis throws, or isn't configured, it falls back to one module-level `{ second, count }` pair with a limit of 4 a second.

**As built (2026-12-20, controller ruling R17).** A counter per second lets 8 through at the end of one second and 8 more at the start of the next: 16 inside a sliding second, against SEC's 10. So the limiter cuts time into buckets of `1000 / EDGAR_RATE_PER_SECOND` = 125 ms, one slot each: key `stocks:edgar:rate:{floor(epochMs / 125)}`, same `incr` + `expire 2` pipeline. A reply of `n > 1` is the caller's place in the queue: it waits until the start of bucket `bucket + (n - 1)` and asks again, about 2 Redis commands a request in a burst. The fallback uses 250 ms buckets of one slot in one `{ bucket, count }` pair, read from a fresh clock after the Redis failure. Any one-second window then holds at most 9 claims through Redis, 5 per instance in the fallback. The bound counts claims: a slow Redis reply can bunch passes. A Redis failure logs a `warn`, counts `stocks.edgar_rate.redis_error` and sends a Sentry warning (fingerprint `edgar-limiter-redis-unavailable`). The test `keeps one second of state` became one bucket of state.

- [ ] **Step 1: Write the failing tests** with fake timers:
  - `allows 8 in one second, then waits for the next`: the 9th call resolves only after the clock crosses the second.
  - `falls back to 4 a second when Redis throws`.
  - `falls back when Redis is not configured`.
  - `keeps one second of state` (R1): after two seconds, the module holds a single pair.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-edgar-rate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the shared EDGAR rate limiter`.

### Task 4: `edgar-client.ts` (the `submissions` projection) and `SEC_USER_AGENT`

**Files:**

- Create `api/_lib/stocks/edgar-client.ts`
- Test: `api/__tests__/stocks-edgar-client.test.ts`
- Modify `api/_lib/env.ts`, `docs/ENVIRONMENT.md`, `.env.example`

**Interfaces:**

- **Consumes:** `acquireEdgarSlot` (Task 3) and `limiterRedis`.
- **Produces:**

```ts
export class EdgarNotConfiguredError extends Error {}
export class EdgarHttpError extends Error {
  readonly status: number;
} // message `EDGAR ${status} ${path}`
export interface FilingRow {
  form: string;
  filingDate: string;
  reportDate: string | null;
  accession: string;
  items: string[];
  primaryDocument: string;
  acceptanceDateTime: string;
}
export type WatchedForm = '10-K' | '10-Q' | 'DEF 14A' | '20-F' | '40-F';
export interface SubmissionsProjection {
  cik: string;
  name: string;
  sic: string | null;
  sicDescription: string | null;
  stateOfIncorporation: string | null;
  exchanges: string[];
  tickers: string[];
  windowMonths: 24 | 60;
  filings: FilingRow[];
  firstFilingDate: string | null; // the CIK's first filing: the oldest filingFrom in filings.files, else the oldest recent row
  latestByForm: Partial<Record<WatchedForm, FilingRow>>;
  fetchedAt: string;
}
export function isUsIncorporation(code: string | null): boolean; // the 50 states, DC, PR and US territories; blank → false
export async function getSubmissionsProjection(
  cik: string,
): Promise<SubmissionsProjection>;
```

**Behaviour:**

- **Fetching.** Fetch `https://data.sec.gov/submissions/CIK{10-digit}.json`.
  - The window is 24 months. It is 60 months when `isUsIncorporation` is false; a blank code reads 60 too. Plan call: a blank state is treated as foreign, the safe side.
  - Page through each `filings.files` entry whose `filingTo` is on or after the window's start, newest first. Every request goes through `acquireEdgarSlot`.
  - **A young CIK is read in full.** When `firstFilingDate` is within the last 5 years, every `filings.files` page is read, whatever the window. A redomiciled company's successor files its 8-K12B under its new CIK, at the start of that CIK's history. So reading a young CIK in full finds the 8-K12B at any age up to 5 years, and a CIK older than 5 years can't hold a successor's 8-K12B from the last 5. A young CIK has few pages. Plan call: a successor that reuses an existing registrant's CIK, which is rare, is missed outside the window.
- **The rows read** are all of `recent`, plus the pages read. `recent` can reach further back than the window, and the universe rule needs those older rows: an 8-K12B up to 5 years old, or a 20-F or 40-F.
- **The rows kept.** `filings` keeps every 8-K row read (Phase 5's governance reader reads their items), and the newest row of each other form. Every check the rule makes is "a form filed within N years", which the newest row answers. This keeps the cached value small: JPMorgan's `recent` block alone is 4.65 MB, mostly 424B2 and FWP rows.
  - `latestByForm` comes from every row read, so `recent` older than the window still counts.
  - Amendments (`/A`) don't count for 10-K or 10-Q.
  - **A `10-KT` counts as a 10-K** in `latestByForm['10-K']`: it is the annual report for a transition period. FERG's newest annual report is a 10-KT for the five months to 2025-12-31, newer than its last 10-K (As found, Phase 0). The row keeps `form: '10-KT'`, and `filings` keeps the newest 10-K and the newest 10-KT as separate rows (one per form), so Task 24 can fall back to the plain 10-K.
  - An 8-K's `items` is split on `,`.
- **A CIK can change.** EDGAR's `company_tickers.json` maps XOM to CIK 2115436, a holding company whose filings start in mid-2026; XOM's 10-K history sits under CIK 34088, which the file no longer lists (As found, Phase 0). The projection reads only the CIK it is given. Task 13b's rule keeps the missing history visible rather than reading it as zero.
- **As built (2026-12-20, controller rulings R12a and R18).** `isUsIncorporation` holds the 58 codes on SEC's EDGAR State and Country Codes page (checked 2026-12-20): the 50 states, `DC`, `X1` (United States), and the territories `GU`, `PR`, `VI`, `B5` (American Samoa), `1V` (Northern Mariana Islands) and `2J` (US Minor Outlying Islands). `AS` and `MP` are not EDGAR codes. The `cik` argument takes 1–10 digits with or without leading zeros and is padded to 10 for the URL, the cache key and the projection; anything else throws a plain Error before any fetch.
- **Caching.** Cache in Redis under `stocks:edgar:sub:v1:{cik}` for 3,600 s.
  - The cached value is validated with Zod on read.
  - A read error, or an invalid cached value, fetches fresh.
  - A write error is logged at `warn` and dropped.
- **The env var.** Add `SEC_USER_AGENT` to `stocksSchema`, with its doc row and `.env.example` line. When it is unset, the client throws `EdgarNotConfiguredError` before fetching.
- **Timeout.** 10 s per request.

- [ ] **Step 1: Write the failing tests:**
  - `pages filings.files for a filer whose 24 months span recent and a page`. The fixture is JPM-shaped, with `recent` back to 2025-12-16 on a "today" of 2026-12-17. The test asserts:
    - the page with `filingTo` 2025-12-15 is fetched;
    - a page ending 2024-01-01 is not;
    - rows from both appear.
  - `reads 60 months for a company incorporated outside the US`, with `stateOfIncorporation: 'L2'`.
  - `keeps the latest 10-K, 10-Q, DEF 14A, 20-F and 40-F from every row read, ignoring /A`.
  - `a 10-KT newer than the last 10-K is latestByForm['10-K'], with form '10-KT', and filings still holds the newest plain 10-K`.
  - `splits 8-K items`, so `'2.02,9.01'` becomes `['2.02', '9.01']`.
  - `throws EdgarNotConfiguredError when SEC_USER_AGENT is unset, before fetching`.
  - `throws EdgarHttpError on 403 and on 503`.
  - `throws on a malformed payload`.
  - `serves the Redis copy, and falls through to a fetch on a Redis read error`.
  - `fetches fresh when the cached value fails its schema`.
  - `keeps recent's rows older than the window`.
  - `sets firstFilingDate from the oldest filingFrom`.
  - `a CIK first filing 3 years ago has every page read, and an 8-K12B 30 months old is kept`.
  - `a JPM-shaped CIK reads only its 24-month window`.
  - `keeps one row per form apart from 8-Ks`: 3,000 424B2 and FWP rows become one of each, and 40 8-K rows stay 40.
  - `a 404 throws EdgarHttpError with status 404`.
  - `logs and continues when the Redis write fails`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-edgar-client.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the EDGAR submissions projection`.

### Task 4b: EDGAR finance-lease facts (`companyconcept`)

> **Decision 55 (2026-12-31).** Built 2026-12-20 for the lease tags. B4 now reads the filing's debt tags as well. Since this task has landed, the amended Task 13b adds the debt-tag fetch to this task's `edgar-client.ts` in its own commit (Task 6c's amendment, Global Constraints).

**Why.** The owner's lease decision (spec As found, Phase 0): B4's finance leases come from the SEC filings, never from FMP. This task fetches them; Task 13b fits them to FMP's periods.

**Files:**

- Modify `api/_lib/stocks/edgar-client.ts`
- Test: `api/__tests__/stocks-edgar-leases.test.ts`

**Interfaces:**

- **Consumes:** `acquireEdgarSlot` (Task 3); `limiterRedis`; Task 4's `SEC_USER_AGENT` handling, `EdgarNotConfiguredError` and `EdgarHttpError`.
- **Produces:**

```ts
export const LEASE_TAGS_ASC842 = [
  'FinanceLeaseLiability',
  'FinanceLeaseLiabilityCurrent',
  'FinanceLeaseLiabilityNoncurrent',
] as const;
export const LEASE_TAGS_PRE842 = [
  'CapitalLeaseObligations',
  'CapitalLeaseObligationsCurrent',
  'CapitalLeaseObligationsNoncurrent',
] as const; // the tags before ASC 842 (2019); Task 6a confirms the names on WMT
export const BALANCE_SHEET_TAG = 'Assets'; // marks which period ends EDGAR has a balance sheet for
export interface ConceptFact {
  end: string;
  value: number;
  form: string;
  filed: string;
}
export interface FinanceLeaseFacts {
  cik: string;
  scope: 'full' | 'recent';
  byTag: Record<string, ConceptFact[]>; // one fact per end, ascending; a tag the CIK never reported is []
  balanceSheetEnds: string[]; // the end dates of the CIK's Assets facts, ascending
  fetchedAt: string;
}
export async function getFinanceLeaseFacts(
  cik: string,
  scope: 'full' | 'recent',
  newestFilingDate?: string, // the projection's newest 10-Q, 10-K or 10-KT filingDate (Task 24); a cached copy fetched before it is refetched
): Promise<FinanceLeaseFacts>;
export async function getCoverShares(
  cik: string,
  accession: string,
): Promise<{ count: number; end: string } | null>; // Task 24's split check: the dei cover count of one filing
export const SHARES_TAG = 'CommonStockSharesOutstanding';
export interface SharesOutstandingFacts {
  cik: string;
  facts: ConceptFact[]; // one per end, ascending; [] when the CIK has no all-class fact
  fetchedAt: string;
}
export async function getSharesOutstandingFacts(
  cik: string,
  newestFilingDate?: string, // as getFinanceLeaseFacts
): Promise<SharesOutstandingFacts>; // B2's point-in-time counts (the owner's decision, 2026-12-19), for the subject only; Task 13c fits them
```

**Behaviour:**

- **Requests.** One `https://data.sec.gov/api/xbrl/companyconcept/CIK{10-digit}/us-gaap/{tag}.json` per tag, each through `acquireEdgarSlot`, with the `SEC_USER_AGENT` header and a 10 s timeout.
  - `full`, for the subject: the six lease tags and `Assets`, 7 requests. The subject's 10-year own history reaches back before ASC 842.
  - `recent`, for a peer: the three ASC 842 tags and `Assets`, 4 requests. A peer is ranked on its latest quarter only.
  - A 404 means the CIK never reported that tag. Its list is `[]`; it is not an error.
- **The projection.** From `units.USD` only, keep facts whose `form` is `10-K`, `10-KT`, `10-Q` or one of their `/A` amendments. One fact per `end`: the one filed last wins, so a restated comparative replaces the first-filed value. Facts with a `start` (a duration) are dropped; these tags are balances.
- **Caching.** Redis `stocks:edgar:lease:v1:{cik}:{scope}` (`lease:v2` from Task 13b, which adds the combined line, 2026-12-21), kept 7 days. A copy fetched under 24 h ago is served as it is, unless `newestFilingDate` is after its `fetchedAt`: a filing that landed since then is refetched for, so its quarter doesn't read as "as of {older end}".
  - **As built (2026-12-20, controller ruling R19).** "After" is read as `newestFilingDate >=` the New York calendar date of `fetchedAt`, because a filing date is a day and `fetchedAt` an instant: a copy fetched on the morning of a filing day is refetched that afternoon. The cost: every call refetches while the newest filing is dated today, and since EDGAR dates a filing accepted after 17:30 ET to the next business day, that window can run from acceptance to the end of the next business day (about 3.5 days over a weekend). It also covers the XBRL API's lag after acceptance.
  - An older copy is refetched. If the refetch throws, the older copy is served, with its own `fetchedAt`, so Task 13b's labels show its date.
  - The cached value is checked with Zod on read; an invalid one fetches fresh. A read error fetches; a write error logs at `warn` and is dropped.
- **Errors.** Any failure other than a 404 (an `EdgarHttpError`, a timeout, a network error or a malformed body), with no older copy to serve, throws. The caller decides what it costs: Task 24 for the subject, Task 23 for a peer. `EdgarNotConfiguredError` is thrown before any request.
- **`getCoverShares`.** One request for `companyconcept/CIK{10-digit}/dei/EntityCommonStockSharesOutstanding.json`, through `acquireEdgarSlot` like the others, and not cached: it runs only after a recent split (Task 24). It returns the `units.shares` fact whose `accn` equals `accession`, as `{ count: val, end }`. A 404, or no fact with that accession (multi-class filers tag the cover count per class), returns null. Other failures throw as above.
  - As built (2026-12-20, controller ruling R21, final review): `edgar-client.ts` also exports `normalizeAccession(accession): string | null`, which gives the dashed form (`0000320193-26-000026`) for a dashed or 18-digit undashed accession and null for anything else. `getCoverShares` normalizes both its argument and each fact's `accn` before comparing, and throws a plain `Error` before any request when the argument doesn't normalize. EDGAR's `accn` is always dashed; FMP's `shares-float` `source` path carries the undashed form. It also exports `normalizeCik(cik): string | null` (the 10-digit CIK, or null), which `padCik` uses.
- **`getSharesOutstandingFacts`.** One request for `us-gaap/CommonStockSharesOutstanding`, from `units.shares`, with the lease tags' form filter and one-fact-per-end rule: the fact filed last wins, and keeps its `filed` date, which Task 13c's split rule reads. Redis `stocks:edgar:shares:v1:{cik}`, with the lease facts' freshness, refetch-after-a-new-filing, stale-copy and error rules. A 404 gives `facts: []`: multi-class filers often tag shares only per class, which `companyconcept` drops. Peers don't call it; they are ranked on today only.
- **Why not `companyfacts`.** It is 3.9–8.2 MB per filer (As found, Phase 0) and would cost that for every peer. Phase 2's parity check brings it for the subject.

- [ ] **Step 1: Write the failing tests:**
  - `full fetches the six lease tags and Assets; recent fetches the three ASC 842 tags and Assets`.
  - `a 404 tag is an empty list, and the other tags still return`.
  - `keeps USD facts from 10-K, 10-KT, 10-Q and their amendments; drops an 8-K fact, an S-1 fact and a non-USD unit`.
  - `two facts for one end keep the one filed later`.
  - `serves a Redis copy under 24 h old without fetching`.
  - `a 2-hour-old copy is refetched when newestFilingDate is after its fetchedAt`.
  - `getCoverShares returns the fact with the matching accn; a 404 or no match → null; a 503 throws`.
  - `getSharesOutstandingFacts reads units.shares, keeps the fact filed last for each end with its filed date, and caches under stocks:edgar:shares:v1:{cik}`.
  - `getSharesOutstandingFacts on a 404 → facts [], not an error; on a 503 with a cached copy → that copy`.
  - `refetches a 30-hour-old copy, and serves that copy when the refetch gets a 503`.
  - `a 503 with no cached copy throws EdgarHttpError 503`.
  - `a malformed body throws`.
  - `an invalid cached value fetches fresh; a Redis read error fetches; a write error logs and continues`.
  - `throws EdgarNotConfiguredError when SEC_USER_AGENT is unset, before fetching`.
  - `every request goes through acquireEdgarSlot`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-edgar-leases.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Fetch EDGAR's finance-lease facts`.

### Task 5: Land 1a's code

- [ ] **Step 1:** Land Tasks 1–4b on `main` and push. `npm run review` must have passed on the worktree head.

### Task 6a: The SEC-only 1a probes (before G1)

**Why split.** These checks touch only the SEC, so they run as soon as Task 5 lands, before FMP Ultimate is bought (the owner, 2026-12-20: "yes, start Tasks 1–5 and split Task 6"). Two of the plan's stops are among them: EDGAR refusing Vercel's IPs, and Task 13c's premise. Task 6b holds everything that needs FMP.

**Files:**

- Create `scripts/_probe-stocks-sec-1a.ts`
- Create a temporary `api/stocks/edgar-probe.ts`, on the branch `probe/stocks-edgar` only. It is never merged.
- Modify the design spec's As found section.

- [ ] **Step 1: Write the SEC probe.** It calls Task 4's and Task 4b's client, plus raw `companyconcept` and `frames` requests for the extra tags, each through `acquireEdgarSlot`. It makes no FMP call.
  - **Lease survey, the SEC half.** The filers: WMT, AAPL, AMZN, COST, KR, TGT, HD, FDX, UPS, DAL, UAL, CVS, KO, DUK, XOM on both CIKs, and two or three filers the probe finds with a combined debt-and-finance-lease line (a `LongTermDebtAndCapitalLeaseObligations` fact in their latest 10-K). For each, at the latest fiscal year, the latest quarter and the last fiscal year before 2019, print:
    - Task 4b's six lease tags and `Assets`;
    - EDGAR's `LongTermDebtCurrent`, `LongTermDebtNoncurrent`, `LongTermDebt`, `DebtCurrent`, `ShortTermBorrowings`, `CommercialPaper`, `LongTermDebtAndCapitalLeaseObligations` and `LongTermDebtAndCapitalLeaseObligationsCurrent`;
    - `FinanceLeaseLiabilityCurrentStatementOfFinancialPositionExtensibleList` and its `Noncurrent` pair, if `companyconcept` serves them (they name the balance-sheet line that holds the leases);
    - the newest `Assets` end against the latest 10-Q `reportDate` (EDGAR's lag), and each request's time and size;
    - which forms carry the lease facts over the last three fiscal years: every 10-Q and 10-K (WMT), or 10-Ks only (AAPL), and the longest gap in days between two lease facts (Task 13b's `LEASE_FACT_CARRY_DAYS` must cover it).
    - A WMT 404 on every pre-842 tag means the tag names are wrong, and Task 4b's list is fixed before Task 13b.
    - The output is saved as JSON too, so Task 6b sets FMP's figures against it without asking EDGAR again.
  - **Point-in-time share counts, coverage** (Task 4b's `getSharesOutstandingFacts`). For the lease-survey filers plus GOOGL, META and BRK-B:
    - which of the last 12 quarter ends have a `CommonStockSharesOutstanding` fact within 7 days of the end;
    - each one's ratio to EDGAR's own `WeightedAverageNumberOfDilutedSharesOutstanding` for that quarter: the three-month fact, or for a fourth quarter, which has none, the fiscal year's figure, marked so. Task 6b repeats the ratio against FMP's `weightedAverageShsOutDil`, which is what Task 13c's 0.75–1.33 band reads;
    - NVDA's facts around its 2024-06-10 split, with their `filed` dates, to check Task 13c's "split after filed" rule on real data.
  - **XOM, the SEC half.** `getSubmissionsProjection` on 2115436 and on 34088, and whether 2115436 carries an 8-K12B, which would draw Task 9's redomicile label.
- [ ] **Step 2: Commit it, land it on `main`, then run it from the main checkout.** `npx tsx scripts/_probe-stocks-sec-1a.ts`. Save the output to `probe-out/sec-1a/`.
- [ ] **Step 3: Check EDGAR from a Vercel preview** (after G1a).
  - On the branch `probe/stocks-edgar`, add `api/stocks/edgar-probe.ts`. It is `withDbReader(…, 'public', …)` with no parameters and calls `getSubmissionsProjection('0000320193')`. It returns `{ ok, status, ms, rows }` and no other data.
  - It ships with `api/__tests__/stocks-edgar-probe.test.ts` (projection mocked: a success gives `ok: true` and the row count, and an `EdgarHttpError` 403 gives `ok: false, status: 403`), so the commit passes the gate and the per-file coverage floor on its own branch like any endpoint. Both files are deleted with the branch.
  - Push the branch. Read the preview URL with `get_access_to_vercel_url` or the owner's browser.
  - Record the result, then delete the branch, both locally and on the remote.
  - A 403 or a timeout is a stop.
- [ ] **Step 4: Record "As found, Phase 1a: SEC"** in the design spec with Edit:
  - each surveyed filer's lease tags, and the balance-sheet line the extensible list names;
  - EDGAR's lag and the lease requests' times;
  - which filers tag finance leases at year-end only, and the longest gap between two lease facts. A gap over 380 days changes `LEASE_FACT_CARRY_DAYS` before Task 13b;
  - the pre-842 tag names on WMT;
  - the share-count coverage: per filer, how many of 12 quarters have an EDGAR count, and how many of those fall inside 0.75–1.33× EDGAR's diluted average; NVDA's split check. A single-class filer with most quarters missing or outside the band is a stop: Task 13c's premise fails;
  - XOM's two CIKs and the 8-K12B;
  - the preview's EDGAR result.
- [ ] **Step 5: Commit:** `docs(spec): Record the stocks Phase 1a SEC probe results`.

### Task 6b: The FMP 1a probes (after G1)

> **Decision 55 (2026-12-31).** The lease verdict below has fired (Basic run, 2026-12-30) and the owner has decided: B4 no longer reads FMP's debt lines. On the Ultimate run the lease section runs as evidence only: its "with any, stop" no longer stops, and KO's and CMCSA's check is recorded in the As found, not acted on.

**Files:**

- Create `scripts/_probe-stocks-universe.ts`
- Modify the design spec's As found section.

- [ ] **Step 1: Write the universe probe.** It runs on the Ultimate key.
  - **For each symbol in the 1a test set:** SPY, one ETN, one baby bond, ARCC, one closed-end fund, one SPAC, one royalty trust, one MLP, one preferred, one warrant, TD, ENB, SHOP, MDT, TSM, FERG, one recent IPO, and one recent spin-off. The probe picks the unnamed ones and names them in its output. It prints:
    - the profile and sec-profile flags: `isEtf`, `isFund`, `isAdr`, `isActivelyTrading`, `exchange`, `country`, `sicCode`, `cik` and `companyName`;
    - the latest quarterly income statement's `reportedCurrency`;
    - the symbol's row in `/financial-statement-symbol-list`;
    - from `getSubmissionsProjection`: `sic`, `stateOfIncorporation`, `exchanges`, and the forms with dates over 5 years.
  - **Splits.**
    - For NVDA (10-for-1, 2024-06-10), AAPL (4-for-1, 2020-08-31) and WMT (3-for-1, 2024-02-26): print the quarterly `weightedAverageShsOutDil` with each record's `acceptedDate`, around the split.
    - Print NVDA's `/dividends` `dividend` before the split.
    - For TR and CBSH: print `/splits` with `splitType`, and diluted shares around each stock dividend.
  - **The dividend record** (catalog 7.29 to 7.32). Call `/dividends` and `/splits` with `limit: 1000`. For KO, O, COST and F, print:
    - the number of records and whether it reached the limit, and the oldest `date`;
    - every distinct `frequency` value, and how many records have an empty `declarationDate` or `recordDate`;
    - how many records fail Task 2's `dividends` schema, and their dates;
    - COST's December 2023 special, which should show as `Special`;
    - F's 2023 and 2024 records, when it paid supplemental dividends with its regular ones: one record per payment, or one for both;
    - duplicate ex-dates, and records whose `dividend` is zero or less;
    - for KO and PG, the split depth: the oldest `/splits` date against the oldest `/dividends` date, each payment's `adjDividend ÷ dividend` against code's cumulative split factor, and every fall from one payment to the next within 2% of a split ratio on a date with no listed split.
  - **Share basis.** For BRK-B and GOOGL: print `weightedAverageShsOutDil`, `shares-float` `outstandingShares` and profile `marketCap` against price × shares.
  - **FMP's symbol form.** `profile` and `quote` for `BRK-B` and `BF-B`. A refusal is a stop: the canonical form (Task 1) assumes FMP takes the hyphen. Also Schwab's quote for `BRK/B` sent URL-encoded (`BRK%2FB`), as Task 22 sends it: Phase 0 sent it raw.
  - **Lease survey, the FMP half.** For Task 6a's filers and periods, read from `probe-out/sec-1a/`, print:
    - FMP's `shortTermDebt` and `longTermDebt`;
    - the verdict: whether FMP's `shortTermDebt` or `longTermDebt` already holds the finance leases, with the arithmetic that shows it against Task 6a's EDGAR figures;
    - FMP's period `date` against EDGAR's `end` (AAPL and COST keep 52- and 53-week years).
  - **Point-in-time share counts, the band.** Each of Task 6a's EDGAR counts against FMP's `weightedAverageShsOutDil` for the same quarter (Task 13c's band is 0.75–1.33).
  - **FERG's transition period.** FMP's annual and quarterly records around 2025-12-31: whether FMP posts a record for the five-month period of the 10-KT.
  - **XOM, the FMP half.** FMP profile's `cik`, against Task 6a's two CIKs.
  - **Long history.** Whether `historical-price-eod/full` still stops at 5,000 rows on the Ultimate key (Basic did: AAPL from 2000-01-01 came back from 2007-02-05). And whether it honours `to`: AAPL with `from` 1996-01-01 and `to` 2010-12-31 must end on or before 2010-12-31 (Phase 0 only tried `from`).
  - **Price basis.** NVDA's `historical-price-eod/full` close for the week around 2024-06-10, to confirm FMP's close is split-adjusted (`DailyClose.close`, Task 7).
  - **Company screener.** Find the path and filters that select by industry, a market-cap range and the exchanges. Print a row's fields.
  - **Transcripts and 13F.** The endpoint paths and their fields, recorded for Phases 2 and 5.
  - **Benchmarks.** The dividend-adjusted close field (for Phase 2's benchmarks).
  - **Industry names.** FMP's industry names for one REIT and one asset manager.
  - **Old records.** For KO, JPM and WMT, in records dated before 2001: count the null or missing `acceptedDate`, `filingDate` and `reportedCurrency` values, and the records `partitionRecords` puts in `invalid` (Task 2's statement schemas).
  - **Duplicates.** Any two records in one statement set with the same `date` and `period`, and their `acceptedDate`s.
  - **Employees.** `historical-employee-count` for KO: its fields and its oldest year.
- [ ] **Step 2: Commit it, land it on `main`, then run it from the main checkout.** `npx tsx scripts/_probe-stocks-universe.ts`. Save the output to `probe-out/universe/`.
- [ ] **Step 3: Record "As found, Phase 1a: FMP"** in the design spec with Edit:
  - each test-set symbol's flags, and which field catches it;
  - the split and dividend findings, including whether FMP's `dividend` is already split-adjusted, and the stock-dividend rule;
  - the dividend record's depth, its `frequency` values, its empty dates, its schema failures, its duplicates, how F's paired payments are stored, and whether `/splits` and `adjDividend` reach as far back as the payments;
  - the share basis;
  - the screener path and fields;
  - the industry names;
  - the MLP signal, or "none found", which puts the label fallback in force;
  - the ETN, baby-bond, preferred and warrant signals;
  - the FERG 8-K12B check;
  - the old-record counts, and the employee-count fields;
  - FMP's form for BRK-B and BF-B;
  - the lease verdict: for each filer, whether FMP's debt lines already hold its finance leases. With none, Task 13b always adds EDGAR's figure. With any, stop (Owner gates): record the field that would tell those filers apart, if one exists, and the plan is amended before Task 13b (Task 4b's tags and request counts, a `lease:v2` key, Task 13b's table);
  - the date matches;
  - the share-count band against FMP's diluted average. A single-class filer with most quarters outside the band is a stop, as in Task 6a;
  - whether FMP posts a record for FERG's transition period (Task 24's 10-KT rule reads it);
  - XOM's FMP `cik`;
  - the long history's row cap on Ultimate (Task 22).
- [ ] **Step 4: Commit:** `docs(spec): Record the stocks Phase 1a FMP probe results`.

### Task 6c: The SEC debt probe (before G1; spec decision 55)

**Why.** Decision 55 (owner, 2026-12-31) builds total debt (B4) from the company's own EDGAR debt and lease tags, because Task 6b's free-key run found FMP's `shortTermDebt` and `longTermDebt` hold the finance leases in some quarters only, run over the filed current debt for VZ and DAL, and leave AMZN's current debt out (spec As found, Phase 1a: FMP). Companies tag debt differently: one current line or several (current maturities, commercial paper, short-term borrowings), a non-current line or a total, the finance leases inside a combined line or apart. Some tags hold others (`DebtCurrent` can already hold `CommercialPaper`), so summing the wrong pair counts a line twice, the fault Task 6b found in FMP. This probe lists what each surveyed company files and how the tags nest, so that the tag order is set from data. It touches only the SEC, so it runs before G1. It doesn't wait for Task 6b to land: it reads only Task 6b's saved free-key bodies.

**Files:**

- Create `scripts/_probe-stocks-sec-debt.ts`
- Modify `tsconfig.scripts.json` (the probe imports `api/`, so `scripts/_lib/unchecked-writers.test.mjs` needs it listed, as `_probe-stocks-sec-1a.ts` is)
- Modify the design spec's As found section.

- [ ] **Step 1: Write the probe.** Task 6a's rules hold: Task 4's and Task 4b's client where it has a function, raw `companyfacts` and `companyconcept` GETs through `acquireEdgarSlot` otherwise, `SEC_USER_AGENT` only in the request header, the Redis variables and `SENTRY_DSN` deleted before any `api/` import (ruling R9), and every printed line and saved file redacted. It makes no FMP call: the FMP side comes from Task 6b's saved bodies in `probe-out/universe-basic/fmp/`.
  - **The filers.** Task 6a's lease-survey filers (WMT, AAPL, AMZN, COST, KR, TGT, HD, FDX, UPS, DAL, UAL, CVS, KO, DUK, XOM on both CIKs, VZ, T and CMCSA), plus NVDA, GOOGL, META and BRK-B, and one or two each of the types catalog §18 treats apart: banks (JPM), insurers (TRV, PGR), a REIT (O), a broker (SCHW), an asset manager (BLK) and a second utility (SO). Whether B4 applies to a type stays as §18 says; the probe only reports what the tags give. These are all large companies, so two more samples come from SEC's `frames` API (one request a tag, the newest quarter's instant frame), each filer then read like the rest:
    - **Tag-diverse:** 3 filers each from the frames of `ConvertibleNotesPayable`, `LongTermNotesPayable`, `SeniorNotes`, `NotesPayableCurrent`, `LinesOfCreditCurrent` and `OtherLongTermDebtNoncurrent`, picked by a fixed rule (every nth filer by CIK, printed);
    - **Random:** 20 filers from the `Assets` frame, by a fixed seed (printed), skipping funds and filers with no 10-K or 10-Q.
  - **The inventory.** One `companyfacts` request per CIK. From its `us-gaap` facts, every tag whose name matches a fixed pattern (`Debt`, `Borrowing`, `CommercialPaper`, `NotesPayable`, `LoansPayable`, `LineOfCredit`, `FederalHomeLoanBank`, `SecuredDebt`, `UnsecuredDebt`, `LeaseObligation`, `LeaseLiabilit`, `SeniorNotes`, `ConvertibleNotes`, `Debentures`; the pattern is printed in the output, and a tag outside it that a filer's balance sheet plainly carries is a finding for Step 3).
    - Each tag's value at each of the last 48 quarter-end balance sheets (the 48 quarters the response carries after Task 24's trim) and every fiscal year-end EDGAR has, projected as Task 4b projects the lease tags (USD, the periodic forms, one fact per end), with the accession, form and filed date of each value.
    - For each tag: how many of those ends it has, the forms that carry it, its first and last end, and the ends it is missing between them (gaps, since a tag can stop and come back). Every end where the set of debt tags filed changes from the end before is printed as a switch (KO's move to the combined line in 2023–24, XOM's `LongTermDebtNoncurrent` stopping in 2017).
    - **Coverage gap.** Per filer and end, every non-zero fact in the pattern that no route below reads (convertible notes, notes payable, lines of credit, other long-term debt and the like), with its value. `companyfacts` holds no company extension tags, so a debt line tagged under one is out of sight: the As found says so, and the FMP comparison below is where it would show, as routes falling short of FMP.
    - **Mixed filings.** Task 4b's projection takes the last-filed fact of each tag on its own, so one end's tags can come from different filings: FDX's combined line at 2026-05-31 comes from the 10-Q filed 2026-10-28 and its other tags from the 10-K filed 2026-07-20, which reads 21,229 against the 25,714 the 10-K's own tags give. At each end the probe also reads every tag from the period's own filing (the 10-K or 10-Q whose report date is that end), prints both readings, and flags each end whose last-filed reading mixes accessions or differs from the own-filing reading.
  - **The nesting.** At each end, whether each of these holds, differs (and by how much), or can't be checked (a tag is missing). Each is judged at two tolerances, within 1M and within `FILING_TOLERANCE` (Task 13b: a difference is more than 1% and more than $1M), and both results print, since AAPL's and XOM's sums are off by 25 and 3:
    - `LongTermDebt` = `LongTermDebtCurrent` + `LongTermDebtNoncurrent`;
    - `DebtCurrent` against `LongTermDebtCurrent` + `ShortTermBorrowings` + `CommercialPaper`, and which subset of the three it matches;
    - `ShortTermBorrowings` against `CommercialPaper`, since one may hold the other (CVS at 2025-09-30 tags 1,247 for both; FDX 745 and 750);
    - `DebtCurrent` and `LongTermDebtCurrent`, each against `LongTermDebtAndCapitalLeaseObligationsCurrent` with and without `ShortTermBorrowings` and `CommercialPaper` (T's `DebtCurrent` 9,011 is its combined current line; VZ's `DebtCurrent` and `LongTermDebtCurrent`, both 18,618 at 2025-12-31, are its combined current line 18,177 plus its `ShortTermBorrowings` 441);
    - `LongTermDebtAndCapitalLeaseObligations` = `LongTermDebtNoncurrent` + `FinanceLeaseLiabilityNoncurrent`, and `LongTermDebtAndCapitalLeaseObligationsCurrent` = `LongTermDebtCurrent` + `FinanceLeaseLiabilityCurrent`;
    - `LongTermDebtNoncurrent` against `LongTermDebtAndCapitalLeaseObligations` on its own (DUK's 80,108 is its combined line, with the 521 finance lease inside);
    - `LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities`, `DebtAndCapitalLeaseObligations` and `DebtLongtermAndShorttermCombinedAmount` against the sums of their parts.
    - A relation that can be checked only at fiscal year-ends (one of its tags is in 10-Ks alone) prints beside each quarter after it, up to the next year-end, marked "year-end relation", since those quarters can't be checked themselves.
  - **The routes.** The probe decides nothing. It builds total debt at each end by every route below and prints each result with the tags it used and their accessions, or "can't build" and the reason. Every end where two routes that build disagree prints too, since that is where a tag doesn't hold what its name says.
    - **Current routes:** (c1) `LongTermDebtAndCapitalLeaseObligationsCurrent`; (c2) `DebtCurrent`; (c3) `LongTermDebtCurrent` + `FinanceLeaseLiabilityCurrent`. Each adds `ShortTermBorrowings` and `CommercialPaper` where tagged, unless that end's nesting check (or a year-end relation, marked) shows the one inside the line used. Where no check can run, they are added and the end is marked "unchecked": AAPL tags neither `DebtCurrent` nor the combined current line, and its `CommercialPaper` 7,979 at 2025-09-27 sits beside its `LongTermDebtCurrent` 12,350 (FMP's `shortTermDebt` is the 20,329 sum).
    - **Non-current routes:** (n1) `LongTermDebtAndCapitalLeaseObligations`; (n2) `LongTermDebtNoncurrent` + `FinanceLeaseLiabilityNoncurrent`; (n3) `LongTermDebt` − `LongTermDebtCurrent` + `FinanceLeaseLiabilityNoncurrent`.
    - **Every pairing** of a current route with a non-current route is a route of its own (nine), so a filer that tags `DebtCurrent` beside the combined non-current line (T, both XOM CIKs, UPS, CMCSA) builds by c2 + n1. A route's finance-lease addends are Task 13b's lease figure, which falls back to the pre-2019 `CapitalLeaseObligations*` tags (WMT at 2018-01-31 has only `CapitalLeaseObligationsCurrent` 667 and `…Noncurrent` 6,780). A route skips a lease addend where that end's nesting check shows the lease is already inside the line it uses (DUK's `LongTermDebtNoncurrent`), and takes the lease total once where the current and non-current parts aren't tagged.
    - **Total-only routes**, for every filer, and the only routes for a type in `NO_CLASSIFIED_BALANCE_SHEET` (bank, insurer, lender or broker, REIT; Task 12), whose balance sheets don't split current from non-current: (t1) `DebtAndCapitalLeaseObligations`; (t2) `LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities` (JPM's); (t3) `DebtLongtermAndShorttermCombinedAmount` (PGR's), plus the finance leases, since t1 and t2 already hold them and t3 doesn't; (t4) `LongTermDebt` plus the finance leases; (t5) for a REIT, the tagged ones of `NotesPayable`, `SecuredDebt`, `UnsecuredDebt`, `LineOfCredit`, `LoansPayable` and `CommercialPaper` (O files `NotesPayable`, `SecuredDebt` and `CommercialPaper`), each checked against the others for nesting. Each adds `ShortTermBorrowings` and `CommercialPaper` where tagged and not inside it (JPM's t2 plus its `ShortTermBorrowings`). For these types the probe reports totals only: no row reads their current part (catalog §18; a REIT's 4.8 takes 4.11's next-twelve-months principal instead, decision 49).
    - **Missing addends.** A route's addend that is missing at an end prints two ways: read as 0, and as "can't build". Finance-lease addends take Task 13b's carry first (the newest earlier fact within 380 days). A `ShortTermBorrowings` or `CommercialPaper` tag filed at fiscal year-ends only is flagged at the quarters after it, with how often it is non-zero at year-ends, for Step 5.
  - **Zero against missing.** A debt fact here is a tag some route reads, with a non-zero value; an operating-lease tag, a debt-securities asset or a tagged 0 (T's and CVS's `CommercialPaper`) is not one. At each end where every route reads 0 or can't build: whether the filer has a debt fact within 380 days either side, whether the period has a balance sheet (`Assets`), and interest expense over the period, both as FMP's `interestExpense` (what Task 14's "no debt" reads; from Task 6b's saved income statements where it saved one) and as EDGAR's current interest tags (`InterestExpenseNonoperating`, `InterestExpenseOperating`, `InterestExpenseDebt`, `InterestExpense`: catalog Appendix A's interest-expense row, since `InterestExpense` stops in 2023–24 for AAPL, JPM and O). Step 5's default reads the lease rule's way: B4 is "no debt" only with the period's balance sheet, no debt fact within 380 days either side and interest expense 0 or missing, and `missing` otherwise.
  - **Against FMP.** For the five quarters Task 6b saved per filer, each route's total and its current part against FMP's `shortTermDebt` + `longTermDebt`, at both tolerances, so the As found can say where they part (T, DAL, FDX, VZ and AMZN at least).
  - **VZ's and DAL's current debt.** `OperatingLeaseLiabilityCurrent` at 2026-06-30 and 2026-09-30, to see whether it is FMP's excess (VZ 4,772 and 4,835, DAL 912).
  - **History.** For each route, the oldest end it builds, and the ends it can't build among the 48 quarter-ends and the fiscal year-ends, so the As found can say how far back B4 reaches for the 30 annual periods the response carries, and where a tag switch breaks a route.
  - **The lag.** Per filer, the days from FMP's newest period (Task 6b's saved bodies) to EDGAR's newest balance sheet with debt tags, and how much the debt moved over the quarters before (XOM's `DebtCurrent` went 14,531, 10,139, 4,523 over 2026's first three quarters; AMZN's `LongTermDebtNoncurrent` 65,648, 119,074, 173,125), for Step 5's lag question.
  - **XOM.** Which CIK carries the debt tags for which periods, so the amendment can say which CIK B4's facts are read under for which periods (FMP's profile gives the new CIK; the older history is under the old one).
  - **Request cost.** For one lookup with the subject and 28 peers (Task 23's figure): the `companyconcept` request count and its time at the EDGAR rate (8 a second) for the union of tags an order would fetch (its fallbacks and the tags its nesting checks read, not only the route it ends on), and the same for one `companyfacts` request per company, with the decoded bytes and time of the subject's and two peers' bodies measured. For scale: a peer's 5 tags today take 140 requests for 28 peers, about 17.5 s (Task 23); 15 to 20 tags a peer would take 420 to 560, about 53 to 70 s.
- [ ] **Step 2: Run it before it lands** (ruling R23), from the main checkout, pointing at the worktree's script: `npx tsx .worktrees/<worktree>/scripts/_probe-stocks-sec-debt.ts`. Save the output to `probe-out/sec-debt/`.
- [ ] **Step 3: Record "As found, Phase 1a: SEC debt"** in the design spec with Edit:
  - per filer, the debt tags it files, how many ends each covers and on which forms, its tag switches, and the nesting results at both tolerances, year-end relations marked;
  - each route's coverage of the last 16 quarters, the 48 quarters and the fiscal year-ends, and every end where routes that build disagree, with the amounts;
  - the ends whose tags come from different filings, and how the two readings differ;
  - the ends where every route reads 0 or can't build, with their balance-sheet and interest-expense facts;
  - the FMP comparison, and how much of VZ's and DAL's excess their operating leases explain;
  - the request cost of each route, per lookup;
  - XOM's CIKs;
  - the stop (Owner gates): a filer with most of its last 16 balance sheets left unbuilt. The 16 are the filer's newest 16 quarter-end balance sheets in EDGAR (`Assets` ends; both CIKs for XOM). An end counts as built when at least one route its type may use builds it with every addend present (the lease carry allowed, nothing read as 0). Ends where routes that build differ by more than `FILING_TOLERANCE` are counted beside it (UAL at 2025-12-31: n1 20,562 against n2's 17,548, since its combined line holds other financing), for Step 5 to settle which route the order trusts.
- [ ] **Step 4: Commit** the probe (`feat(stocks): Add the Phase 1a SEC debt probe`) and the As found (`docs(spec): Record the stocks Phase 1a SEC debt probe results`), then land both on `main`.
- [ ] **Step 5: The amendment.** From the As found, the controller writes the route order for each company type and amends the tasks the Decision 55 notes name (4b, 7, 12, 13b, 13e, 14, 15, 18, 19, 23, 24, 30 and 33: the requests, the cache key's version, `RefiledField` and `values`, the `missing` reasons, and tests whose figures come from the As found), the design spec's places that name the old rule (decision 55 lists them), the catalog's B4 row and the rows that read the debt lines on their own. It gets a spec review (`spec-reviewer`, opus). Then the owner decides, one question each, before Task 7 starts (Task 7's `RefiledField` and `values` name only the finance-lease figure), because the order sets B4, which feeds the debt ratios, net debt, enterprise value and the DCF:
  - the route order, with its arithmetic and one example per shape;
  - whether a `ShortTermBorrowings` or `CommercialPaper` line filed at year-ends only carries into the quarters after it, as a lease fact does, or leaves them `missing`;
  - zero against missing (the default above);
  - the request cost, against today's 9 requests for the subject and 5 a peer (Global Constraints), when the order adds tags;
  - the lag: whether the newest period's debt may come from an EDGAR balance sheet up to 200 days older, as Task 13b's lag row allows the lease figure, or reads `missing`, labeled (default: `missing`, labeled, since the whole debt figure would be old, not one lease line);
  - how B18 (design spec decision 41) compares the debt tags across filings, where an end's tags come from different filings;
  - open question 16 (the rows that read FMP's two lines on their own).

### Task 6d: The wider debt routes (before G1; owner, 2026-12-31)

**Why.** Task 6c's stop fired: 25 of its 67 filers leave most of their newest 16 balance sheets unbuilt (BRK-B; 12 of the 18 tag-diverse; 12 of the 20 random). The owner chose to measure wider routes before choosing between FMP's lines, labeled, and `missing` ("Measure wider first", 2026-12-31). Sorted in this order, each end into the first kind that fits, the 333 unbuilt newest-16 ends are:

1. 193 with a non-zero debt line no route reads (convertible notes, notes and loans payable, senior notes, lines of credit, other long-term debt);
2. 37 with one line of a pairing and no other debt line the pattern sees;
3. 51 that Task 6c Step 5's default reads as "no debt" (74 ends in all read "no debt", and the 23 in kind 1 are false zeros: SN-CIK1494877 at 2025-12-31 carries `SeniorNotes` 16,194 with `Assets` 49,410; of the 51, BRK-B's 3, 2023-03-31 to 2023-09-30, are likely false zeros too: it files maturity schedules at the year-ends either side);
4. 52 that can't build either way (13 of them BRK-B's: `unverified` whether its debt sits in its own extension tags or in dimensional us-gaap facts, neither of which a route reads).

These counts are from Task 6c's 20:06 CT run of 2026-12-31, before its fix rounds 4 and 5; Step 3 recounts them. Task 6c's pattern also misses plain debt tags (`LinesOfCreditCurrent`, the tag the LOCC filers were sampled by, and six more; Task 6c's As found records them), so some ends in kinds 2 to 4 carry one. This probe measures how many of those ends the wider tags build, and which ends stay unclear. Like Task 6c it touches only the SEC data, here only Task 6c's cached `companyfacts` bodies, which hold every us-gaap tag with its label and description.

**Files:**

- Modify `scripts/_probe-stocks-sec-debt.ts` (the same probe; the new tier prints in its own sections and files).
- Modify the design spec's As found: a new subsection "Phase 1a: SEC debt, wider routes" after Task 6c's.
- Modify this plan: Task 6c Step 5 reads both As found subsections, with the holdout's figures as the estimate, and its question list gains question 8 (Step 5 below).

**The sample.** The 69 entries Task 6c ran. The probe pins the 38 sample picks (the tag-diverse and random draws of Task 6c's runs, from frame CY2026Q3I) in a constant, as the landed `summary.json`'s `tagDiverse` and `random` record them (CIK, name, SIC, assets, end, label), writes them there unchanged, and doesn't draw again: from 2027-02-14 UTC a newer frame would settle and change the draw, and the before-and-after counts wouldn't compare. It reads every body from the disk cache, stops with an error naming any body that is missing, and sends no request (it prints the count, 0). Only Step 4's holdout run sends any.

**Listed.** An entry is listed where the `exchanges` of its submissions projection (`SubmissionsProjection.exchanges`, from the client's `getSubmissionsProjection`, which the probe already calls; not the cached file, which a body with a redacted value never reaches) holds `Nasdaq` or a name starting `NYSE` (owner, 2027-01-01: the product looks up listed companies only). It is **in the universe** where it is listed and also passes the spec's other universe checks that submissions answer (owner, 2027-01-01, after review 6): its SIC isn't 6722, 6726, 6770 (blank checks) or 6792, and its filings hold no N-2, N-2/A, N-2ASR, N-CSR, N-CSRS, N-PORT or N-54A (funds and BDCs). Two listed entries are outside it: R-BID (Tribeca Strategic Acquisition Corp., SIC 6770) and R-CGBD (Carlyle Secured Lending, a BDC with N-2 filings). All 69 entries' submissions are on disk. A continuation page (`…-submissions-NNN.json`, JPM's 11 among them) has no `exchanges` and is never read as a filer. The names on disk are `NYSE`, `Nasdaq` and `OTC` only, so how `submissions` spells NYSE American is unchecked; the probe prints every exchange name it meets, with its count.

**Loading.** Task 6c's fact reader keeps only the tags `DEBT_PATTERN` matches, plus `Assets` and `AssetsCurrent`, and no labels. This task also loads, into a map of its own, from the same bodies: every tag in the table below, the evidence tags, `LiabilitiesCurrent`, `LiabilitiesNoncurrent` and `Liabilities`, each tag's label, and, per filing and end, the reporting unit (Step 1, "Equal"), which it computes from every USD instant fact in the body, whatever the tag (R-FBLG 2022-12-31: 1,000 from all its instant figures, where the loaded debt tags alone give 100,000, at which `ConvertibleNotesPayable` 5.6M would equal `…Current` 5.451M). What Task 6c reads stays as it is: its readings, `patternTags` and `gaps` don't take the wide tags (Step 3 checks its output is unchanged).

- [ ] **Step 1: The wide tags.** A fixed table. Each family is a total (T) with its current (C) and non-current (N) parts; a tag alone in its row, and each tag in the last two rows, is its own family.

  | Family | T | C | N |
  | --- | --- | --- | --- |
  | Lines of credit | `LineOfCredit` | `LinesOfCreditCurrent` | `LongTermLineOfCredit` |
  | Notes payable | `NotesPayable`, or the older `LongTermDebtComponentsNotesPayable` (same description) | `NotesPayableCurrent` | `LongTermNotesPayable` |
  | Other notes | `OtherNotesPayable` | `OtherNotesPayableCurrent` | `OtherLongTermNotesPayable` |
  | Related-party notes | `NotesPayableRelatedPartiesCurrentAndNoncurrent` | `NotesPayableRelatedPartiesClassifiedCurrent` | `NotesPayableRelatedPartiesNoncurrent` |
  | Notes to banks | `NotesPayableToBank` | | `NotesPayableToBankNoncurrent` |
  | Convertible debt | `ConvertibleDebt` | `ConvertibleDebtCurrent` | `ConvertibleDebtNoncurrent` |
  | Convertible notes | `ConvertibleNotesPayable` | `ConvertibleNotesPayableCurrent` | `ConvertibleLongTermNotesPayable` |
  | Senior notes | `SeniorNotes` | `SeniorNotesCurrent` | `SeniorLongTermNotes` |
  | Secured debt | `SecuredDebt` | `SecuredDebtCurrent` | `SecuredLongTermDebt` |
  | Unsecured debt | `UnsecuredDebt` | | `UnsecuredLongTermDebt` |
  | Other long-term debt | `OtherLongTermDebt` | `OtherLongTermDebtCurrent` | `OtherLongTermDebtNoncurrent` |
  | Loans payable | `LoansPayable` | `LoansPayableCurrent` | `LongTermLoansPayable` |
  | Loans from banks | `LoansPayableToBank` | `LoansPayableToBankCurrent` | |
  | Notes and loans | `NotesAndLoansPayable` | `NotesAndLoansPayableCurrent` | `LongTermNotesAndLoans` |
  | Subordinated debt | `SubordinatedDebt` | `SubordinatedDebtCurrent` | |
  | Junior subordinated debentures | `JuniorSubordinatedDebentureOwedToUnconsolidatedSubsidiaryTrust` | `JuniorSubordinatedDebentureOwedToUnconsolidatedSubsidiaryTrustCurrent` | |
  | Pollution-control bonds | `LongtermPollutionControlBondCurrentAndNoncurrent` | `LongtermPollutionControlBondCurrent` | |
  | Construction loans | | `LongTermConstructionLoanCurrent` | `ConstructionLoanNoncurrent` |
  | Long-term commercial paper | `LongtermCommercialPaperCurrentAndNoncurrent` | | `CommercialPaperNoncurrent` |
  | Federal Home Loan Bank advances | `AdvancesFromFederalHomeLoanBanks` | `FederalHomeLoanBankAdvancesShortTerm` | `FederalHomeLoanBankAdvancesLongTerm` |
  | Short-term, one side | | `OtherShortTermBorrowings`, `ShortTermBankLoansAndNotesPayable`, `ShortTermNonBankLoansAndNotesPayable`, `BankLoans`, `ConstructionLoan`, `BridgeLoan`, `SecuredDemandNotes` | `RelatedPartyDebtNoncurrent` |
  | Totals alone | `OtherLoansPayable`, `JuniorSubordinatedNotes`, `MediumTermNotes`, `NonRecourseDebt`, `OtherBorrowings`, `SecuredDebtOther`, `SpecialAssessmentBond`, `TerminationLoans` | | |

  - Left out, as not a balance of the filer's own debt: `ShorttermDebtAverageOutstandingAmount` (an average), `LoansInsurancePolicy`, `MortgageLoansOnRealEstate`, `MortgageLoansOnRealEstateCommercialAndConsumerNet` and `PrincipalAmountOutstandingOfLoansHeldInPortfolio` (assets), and `LineOfCreditFacilityAmountOutstanding` (WMT tags the facility's size there, and it sits at no newest-16 end).
  - **Evidence tags**, printed beside an end and never added:
    - `DebtInstrumentCarryingAmount` ("Long-term Debt, Gross") and `DebtInstrumentPrincipalOutstanding`, each read at the end or the nearest earlier end within 380 days, never a later one (META 2024-06-30 would otherwise show the 29,000 of a bond issued after it).
    - The long-term-debt maturity schedule: one schedule, from one 10-K (`10-K`, `10-K/A`, `10-KT`, `10-KT/A`; the latest one for that end), at the nearest end at or before this one, within 380 days, where a 10-K tags any of the two sets. The fiscal set is `LongTermDebtMaturitiesRepaymentsOfPrincipalInNextTwelveMonths`, `…InYearTwo` to `…InYearFive` and `…AfterYearFive`; the rolling set is `…InNextRollingTwelveMonths` (or `…InNextTwelveMonths` where that is absent), `…InRollingYearTwo` to `…InRollingYearFive` and `…InRollingAfterYearFive`. The set with more tags there is read (fiscal on a tie) and printed with its set and its end. A whole set (all six tagged) prints its sum. A partial set prints each year it covers with its figure and no sum, since the missing years often hold most of the debt (TRV's 10-Ks give years one to five, 325M against about 8,000M of debt; BRK-B 2022-12-31: years two to five only, 6,256, 7,041, 4,952 and 4,556). Only a whole set's sum is compared with a figure anywhere in this task. 10-Q schedules aren't read: they tag `…RemainderOfFiscalYear` beside `…InNextTwelveMonths` and leave years out (R-ACCH 2026-06-30 tags years three and four only), and two of LOCC-ARTW's tag `…InNextTwelveMonths` beside `…InNextRollingTwelveMonths`. Other tags `MATURITY_NAME` matches are left out: they include maturities of debt securities the filer holds and lease payment schedules.
  - **The selection check.** The probe re-runs the selection over the bodies and prints every tag it takes that the table, the left-out list and the evidence tags don't hold, as a finding for Step 3; none is read. The selection: a USD instant tag whose label, without a "(Deprecated …)" suffix, matches `/\b(debt|borrowings?|notes?|loans?|line of credit|lines of credit|commercial paper|debentures?|bonds?)\b|federal home loan bank/i`, and whose name matches none of Task 6c's `MATURITY_NAME`, `DETAIL_NAME` and `NOT_A_BALANCE`, nor `/Receivable|HeldFor|HeldTo|Investment|Securit|FairValue|^DebtInstrument|Interest|Lease|Weighted|Percentage|Rate|Covenant|Guarantee|Repurchase|Proceeds|Repayment|Payments|Increase|Decrease|Gain|Loss|Expense|Cost|Fee/`. A route tag is left out of the selection, except one that Task 6c reads only in t5 (the REIT route) or only in a check: those are in the table.
  - **Equal.** Two figures at an end are equal when they differ by at most 3 times the reporting unit: the largest power of ten, at most 1,000,000, that divides every non-zero USD instant figure the figure's filing gives for that end, whatever the tag (duration figures don't count). Where the two figures come from different filings, the larger of the two units applies (LTNP-IDAI 2024-12-31: `LoansPayableCurrent` from one filing, `ShortTermBorrowings` from a later one). This is the only comparison that decides a figure in this task. (It replaces Task 6c's `FILING_TOLERANCE` here: 1% of a $40B line would swallow any tag under $400M.) A filing that gives some figure to the dollar (R-ADC's real-estate schedule; O 2022-12-31) has a unit of 1 or 10, and the test there is that strict: it can miss an equality the debt tags' own rounding would show, never make one by chance. Accepted as worded.
  - **A family at an end.** A figure of 0 counts as untagged: a part of 0, a T of 0 beside a non-zero part, and a T of 0 alone (CNP-TOMZ 2022-12-31: `ConvertibleNotesPayable` 0 and `…Current` 0 are no line, as LOCC-FLUX 2023-09-30's `LinesOfCreditCurrent` 0 is). "At least" below means larger or equal (the equal test).
    - T equal to its only non-zero part (the other part untagged or 0), where the end's other side holds a reading (a route piece or another family's part): read as that part, on its side (NPC-OMC 2026-03-31: `NotesPayable` 9,977.5M equals `LongTermNotesPayable`, `NotesPayableCurrent` is 0, so the family is the non-current part, and the end builds with `ShortTermBorrowings` 67.4M on the current side). Where the other side holds nothing, T is read as its total, as the next line says, so the family alone builds (SN-SM 2026-09-30: `SeniorNotes` 6,614 = `SeniorLongTermNotes` 6,614, with nothing on the current side, builds at the family's total, not "one side").
    - T at least C + N otherwise (or T alone): read as its total; where it is larger than its tagged parts, print "total above its parts".
    - T below a tagged part: read as its parts, each on its side, printed "total below its parts" (LOCC-FLUX 2025-03-31: `LineOfCredit` 1,000,000 beside `LinesOfCreditCurrent` 11,004,000 reads the part; the end is still unclear, 11,004,000 to 12,004,000, because `SubordinatedDebtCurrent` 1,000,000 sits beside it).
    - T at least each part but below C + N: the family is unclear, a range from T to C + N, printed "total not its parts" (NPC-TMGI 2025-02-28, 2025-05-31 and 2025-08-31 tag T = C = N, which reading the parts would count twice).
  - **The same debt twice.** A wide family's reading equal to a Task 6c route piece, or to another family's reading, is the same debt: the earlier one is kept (route pieces first, then table order), printed "equal: X kept, Y left out". A family's own C and N are never the same debt as each other.
  - **Identities, printed only.** At each end the probe prints every identity of the form X = Y + Z or X = Y + Z + W among its figures, at the equal test (KO 2024-12-31: `NotesAndLoansPayable` 1,499 = `CommercialPaper` 1,139 + `OtherShortTermBorrowings` 360). None changes a figure or carries to another end.
  - **Task 6c's checks at the equal test.** Across the 69 entries, every Task 6c check that holds at `FILING_TOLERANCE` but not at the equal test prints by filer and end. Nothing in Task 6c changes; the count is for Step 5, where a production order that reuses those checks would inherit the $1M floor.
- [ ] **Step 2: The wide route (w), printed beside Task 6c's routes.** It builds only at an end where no Task 6c route builds. Lease parts are read as Task 6c reads them, with its per-side rule for a combined line.
  - **A side, for a classified type.** The current side's route pieces are Task 6c's: its main line where one is tagged (the first of `LongTermDebtAndCapitalLeaseObligationsCurrent`, `DebtCurrent`, then `LongTermDebtCurrent` with the current lease part), and `ShortTermBorrowings` and `CommercialPaper` as Task 6c adds them (its rule for CP inside STB included). With no main line, `ShortTermBorrowings` and `CommercialPaper` alone are the current side's route pieces, read by the same rule (19 newest-16 ends on the 69; at the 15 unbuilt ones, LTNP-IDAI 3 and NPC-OMC 12). The non-current side's route piece is the first of `LongTermDebtAndCapitalLeaseObligations`, then `LongTermDebtNoncurrent` with the non-current lease part, then `LongTermDebt` − `LongTermDebtCurrent` with it. After "the same debt twice", a side reads as one of:
    - **route:** route pieces and no other family part on that side; it reads as Task 6c reads those pieces (where Task 6c can't read them, such as a missing lease part, the end stays as Task 6c prints it);
    - **one family:** no route piece and one family part; it reads as that part (with the side's lease part);
    - **unclear:** route pieces with a family part beside them, or two or more family parts; it reads as a range from the largest reading to their sum, and doesn't build;
    - **empty:** nothing on that side.

    A family side's lease part is the one Task 6c's `leaseAddend` gives that side. Where Task 6c's lease figure is `missing`, the end stays as Task 6c prints it. Where only the lease total is tagged, it is added once, to the end, and only the end's bound tests it; if a route piece on the other side already holds part of it, the part is unknown and the end stays as Task 6c prints it.
  - **The bounds.** The current side's bound is `LiabilitiesCurrent`; the non-current side's is `LiabilitiesNoncurrent`, else `Liabilities` − `LiabilitiesCurrent`; the end's is `Liabilities`, else `LiabilitiesCurrent` + `LiabilitiesNoncurrent`. Each applies where the end tags what it needs, and none where it tags nothing. A reading is above its bound where it exceeds it and the two aren't equal (the equal test). A family read as "total not its parts" sits on neither side: only the end's bound tests it, by its T.
  - **The end**, in this order, the first that fits:
    0. **Above its liabilities:** a side's reading (for an unclear side, the largest), or the end's figure (for an unclear end, the bottom of its range), above its bound; not built, with the reading and the bound printed. The filer's own balance sheet can't hold it (R-FBLG 2025-12-31: `ConvertibleNotesPayableCurrent` 11.6M against `LiabilitiesCurrent` 1.759M and `Liabilities` 3.463M in the same 10-K; CNP-TOMZ 2023-12-31: `ConvertibleNotesPayableCurrent` 2.6M, read as the part because its total 2.298M sits below it, with its lease part 0.758M a side of 3.358M, against `LiabilitiesCurrent` 2.058M; NPC-TMGI 2024-05-31: `LongTermNotesPayable` on the non-current side, where `Liabilities` = `LiabilitiesCurrent` = 6.030701M).
    1. **Unclear:** a side unclear, a family read as its total beside any other reading on either side, or a family read as "total not its parts", alone or not (NPC-TMGI 2025-02-28, 2025-05-31 and 2025-08-31); not built, with the range from the largest reading to the sum (SN-CIK1494877 2025-12-31: `SeniorNotes` 16,194 beside `LineOfCredit` 899.09, `SecuredDebt` 869.07 and `UnsecuredDebt` 439.54, all read at their totals, is unclear, 16,194 to 18,402).
    2. **Built:** both sides route or one family, or one family read as its total and nothing else (plus the lease parts), with a non-zero figure. The evidence tags print beside it, printed only.
    3. **Lapsed:** an empty side one of whose tags was tagged non-zero at an earlier end within 380 days, with no end since then, this one included, tagging that tag 0. A tag tagged non-zero at this end never lapses it. The ends here are the ends Task 6c's `routes.json` lists for the filer (its balance-sheet ends); a date where only a note is tagged doesn't count (R-FBLG's 10-K tags `ConvertibleNotesPayableCurrent` 3.4M at 2025-11-30 beside an interest expense and nothing else). Later ends are never read. A side's tags are its route pieces' tags (`LongTermDebtAndCapitalLeaseObligationsCurrent`, `DebtCurrent`, `LongTermDebtCurrent`, `ShortTermBorrowings` and `CommercialPaper` on the current side; `LongTermDebtAndCapitalLeaseObligations` and `LongTermDebtNoncurrent` on the non-current side, not the total `LongTermDebt`), its family parts, and every family's T that the earlier end read as its total (not one the family rule read as its parts there), which counts on both sides unless a part of the same family is read at this end (LOCC-FLUX 2022-12-31 reads `LinesOfCreditCurrent`, so its `LineOfCredit` 3.5M of 2022-03-31 doesn't lapse it). A reading the earlier end found above its liabilities doesn't count either (R-FBLG's `ConvertibleNotesPayableCurrent` 11.6M of 2025-12-31), nor one it left out as the same debt as another (R-CDZI's `OtherLoansPayable` 0.051M of 2025-12-31, equal to its 10-K's `LongTermDebtAndCapitalLeaseObligationsCurrent` there). Not built; every lapsing tag prints with its figure and its end (R-CDZI 2026-09-30: `LongTermDebtCurrent` 0 alone, after `LongTermDebtNoncurrent` 86.978M at 2026-06-30 and `LongTermDebtAndCapitalLeaseObligations` 72.705M at 2025-12-31).
    4. **One side:** one side route or one family with a non-zero figure, and the other empty and not lapsed. The empty side reads as its lease part alone where Task 6c has one (filed or carried), else 0, and the end is marked "one side" and counted apart. This is the owner's "a missing line read as 0 where a company tags only one": META 2025-03-31 builds 29,538 (`LongTermDebtNoncurrent` and its lease part, plus the carried current lease part 76). Each one-side end prints the evidence tags beside it (META 2026-03-31: 59,932 against `DebtInstrumentCarryingAmount` 59,000 at 2025-12-31 and that 10-K's fiscal schedule, 59,000; R-KRT 2025-06-30: `LongTermDebtCurrent` 1.206M against `DebtInstrumentCarryingAmount` 48.015M at the same end, still one side, counted apart).
    5. **No debt line:** no non-zero figure on either side, and neither side lapsed; not built, with the evidence tags printed (R-YOU's 16 ends; CNP-TOMZ 2022-12-31).
  - **A type with total routes only** (`NO_CLASSIFIED_BALANCE_SHEET`: bank, insurer, lender or broker, REIT). An end with a Task 6c total line tagged (t1 to t4) that still doesn't build stays as Task 6c prints it. A REIT's t5 builds wherever one of its six tags (`NotesPayable`, `SecuredDebt`, `UnsecuredDebt`, `LineOfCredit`, `LoansPayable`, `CommercialPaper`) is tagged, so at a REIT end (w) reads none of them is, and a REIT is read like the others. (w) reads the end's families after "the same debt twice", `ShortTermBorrowings` and `CommercialPaper` each counting as a family of its own. There are no sides and no "one side"; of the bounds only the end's applies. The end, in this order, the first that fits:
    0. **Above its liabilities:** the end's figure, or the bottom of an unclear range, above the end's bound.
    1. **Unclear:** two or more families with a non-zero reading, or a family read as "total not its parts", with the range from the largest to their sum (for that family, T to C + N).
    2. **Lapsed:** a tag an earlier end read (a t1 to t4 line, `ShortTermBorrowings`, `CommercialPaper` or a family) is missing at this end, by the rules verdict 3 gives a side's tags: an earlier balance-sheet end within 380 days, no end since tagging it 0, a family's T only where read as its total there and no part of that family read here, and not a reading found above its liabilities or left out as the same debt. So a quarter that tags `ShortTermBorrowings` alone, after a 10-K that tagged `LongTermDebt`, doesn't build on `ShortTermBorrowings`. Every lapsing tag prints.
    3. **Built:** one family with a non-zero reading, at its total or the sum of its parts.
    4. **No debt line:** none.
  - **Beside the built routes.** At each end a Task 6c route builds, every wide family reading not equal to a route piece or addend prints with its value and one of two verdicts: "possibly inside" where it is no larger than the route's figure on its side less that side's lease parts (both sides for a family read as a total; beside a total route, t1 to t5, the route's total less its lease parts), else "larger than the route's side". The end's `LiabilitiesCurrent` and `Liabilities` print beside it where tagged. No route total changes here; Task 6c Step 5 decides whether any such line joins the order.
  - Not in this task: a route missing only a finance-lease part stays "can't build" (COST's four 2023–24 quarters stay `missing`, owner 2026-12-21; FDX 2026-09-30 stays as Task 6c prints it).
- [ ] **Step 3: Run and record** (from the main checkout off the disk cache, ruling R23). Before the first run, copy all five of Task 6c's landed outputs in the probe's `OUT_DIR` (`routes.json`, `summary.json`, `run.log`, `inventory.json`, `requests.json`) to a `6c-landed/` folder beside them: the probe writes to the same folder and overwrites them. The "before" columns read the copies.
  - **Task 6c unchanged.** (w) and the rest of this task write their own files (`wide.json`, `wide-summary.json`) and their own `run.log` sections; `routes.json` and `summary.json` keep Task 6c's shape. At the end of every full run on the 69 (not a `--holdout` or `--only` run, which have no copies to compare) the probe compares its `routes.json` and `summary.json` with the copies, apart from `generatedAt`, and exits with an error naming the first difference: this task changes nothing Task 6c reads or prints, and the "before" columns rest on that.
  - **Task 6c's four kinds of Why**, from the copies' `routes.json`, at each end the copies' `summary.json` `stop` lists as unbuilt (matched to the filer's entries' ends within 20 days, as Task 6c's stop table matches them), the first that fits: (1) `gaps` holds a "possible debt line"; (2) a route with `strict` null has a non-zero `lenient` (one line of a pairing, the other read as 0); (3) the end's `zeroAgainstMissing` record in the copies' `summary.json` reads "no debt" by Task 6c Step 5's default: `assets` tagged, `nearestDebtFact` none within 380 days either side, and EDGAR interest 0 or missing (FMP's isn't saved); (4) the rest (can't build either way). (Not `noDebt` or a `lenient` of 0: `noDebt` is true at every unbuilt end, and no route at the 333 STOP ends has a `lenient` of 0.)

  The As found subsection gives, for all 69 entries and for those in the universe and the rest apart, and by Task 6c's groups (the survey filers, the tag-diverse draw, the random draw):
  - the stop table again, with (w)'s built ends counted as built and its "one side" ends apart; and per STOP filer, its unbuilt newest-16 ends before, in the four kinds of Why, and after, by (w)'s verdict (above its liabilities, unclear, lapsed, no debt line, stays as Task 6c; one side apart), with a table of the before kinds against the after verdicts;
  - per family and tag, how often it builds an end no Task 6c route builds; the "total below its parts" and "total not its parts" ends; the selection check's extra tags, each with its non-zero figures at the newest-16 ends and each such end's verdict, those ends counted apart;
  - every unclear end with its range and, where the range's top is above a bound, the bound; every end above its liabilities with its reading and bound; and every lapsed end with its tags, figures and ends and, printed only, whether each tag is tagged again at a later one of those ends (a later end never changes a verdict), by filer;
  - the Task 6c built ends whose route reads a side or a total above its bound, printed only (nothing in Task 6c changes);
  - every end where (w) builds beside a Task 6c read-as-0 total or FMP's sum (Task 6b's saved quarters), with the amounts;
  - the "beside the built routes" list by filer and verdict, and the identities;
  - the Task 6c checks that hold at `FILING_TOLERANCE` but not at the equal test, by filer;
  - at each end still unbuilt, above its liabilities, unclear, lapsed, one side or read as "no debt", the evidence no route reads beside the default's verdict: the wide tags and the evidence tags. Whether that evidence changes the default is the owner's call at Task 6c Step 5 (question 3);
  - the request cost of the wide and evidence tags per lookup under `companyconcept` (each tag one request) and `companyfacts` (no change).
- [ ] **Step 4: The holdout** (owner, 2027-01-01). Every rule from this task's third review on was fixed against one of the 69 filings, so their counts flatter the rules; the holdout is a fresh sample no rule here was shaped on. Its code (the draw, the universe test, its folder) is written with Steps 1 to 3 and is in the same code review; the run comes after that review passes.
  - **The draw**, from the CY2026Q3I frames in the raw cache, read straight from their files (`api_xbrl_frames_us-gaap_<tag>_USD_CY2026Q3I.json.gz`), not through `newestFrame`, which sends a request for CY2026Q4I and from 2027-02-14 UTC would draw from it; a missing file stops the run with an error naming it. It skips the 69 entries' CIKs and, by Task 6c's skip rules, a fund and a filer with no 10-K or 10-Q in its submissions:
    - random: 40 filers in the universe (above) from the `Assets` frame (5,436 filers on disk), shuffled by mulberry32(20_270_101) as Task 6c's draw is, walked in order, at most 160 tried; a candidate outside the universe is skipped, with its reason printed (owner, 2027-01-01). Of the 85 submissions bodies on disk (the other 15 files are continuation pages), 70 are listed, 9 OTC only and 6 with no exchange, and Task 6c's random draw took 13 of 20 in the universe (15 listed);
    - tag-diverse: 3 filers from each of Task 6c's six tag frames (55 to 363 filers each on disk), at positions ⌊n/2⌋, n + ⌊n/2⌋ and 2n + ⌊n/2⌋ with n = ⌊count / 3⌋ (the midpoints between Task 6c's positions 0, n and 2n), a taken or skipped one stepping to the next CIK; in the universe or not, as Task 6c drew, each marked.
    - Labels are Task 6c's with `H-` in front. The draw is the same on every run while the frames stay on disk.
  - **Requests.** One submissions projection per candidate (its body, plus any continuation page inside the projection's window) and one `companyfacts` request per pick, through the probe's cache; the count and every exchange name met print.
  - **The run.** `--holdout` runs Task 6c's routes and (w), unchanged, on the holdout, and writes every file the probe writes (`routes.json`, `summary.json`, `run.log`, `inventory.json`, `requests.json`, `wide.json`, `wide-summary.json`) to its own folder, `probe-out/sec-debt-holdout/`; only the raw cache is shared. The As found prints, beside the 69's figures and with the random and tag-diverse draws apart (the tag-diverse draw's filers in the universe apart again): the stop table, with (w) counted as built and its one-side ends apart; (w)'s verdict table; per STOP filer, its ends by the four kinds of Why (from the holdout's own `routes.json`) and by (w)'s verdict; the selection check's extra tags, with their ends and verdicts, counted apart (a tag the table doesn't hold is the plainest sign of a rule fitted to the 69); the beside list's "larger" entries; and the above-its-liabilities, lapsed and unclear lists.
  - **Run once.** A run stopped by a 403, a 429 or a timeout runs again from the cache with the code and rules unchanged, and is the same run. A code bug the output shows (the probe doesn't do what this section says) is fixed and the same draw runs again; the As found names the bug. A rule change is a new draw.
  - **Nothing changes after it.** No rule in this task changes after the holdout run. What it shows goes to Task 6c Step 5 as findings, and Step 5 reads the holdout's figures as the estimate for filers no rule has seen, the 69's as the tuned sample. A rule changed because of the holdout would need a new holdout for an honest count: seed 20_270_102, this holdout's CIKs skipped too.
- [ ] **Step 5: Commit and land** as Task 6c did: the probe commit (the holdout's code included) after the code review, the holdout run, then the As found commit; plain `npm run review`. The As found commit also edits Task 6c Step 5 in this plan: it reads both As found subsections, with the holdout's figures as the estimate, and its question list gains question 8: for the ends still unbuilt or unclear, FMP's lines, labeled, or `missing`.

**Measured before review** (2027-01-01, 18:27 CT: a read-only simulation of this section's rules over the 69 bodies, every rule in one run on this text, fresh after the last change to any rule; Task 6c's lease and paper handling copied from its `routes.json`, so the verdicts are firm and amounts with a lease part approximate; Step 3 recounts all of it. The holdout, Step 4, isn't measured here: its filings aren't fetched, and none of its first 160 random candidates or 18 tag-diverse midpoints has its submissions on disk, so every holdout body is a request. The frames it draws from are on disk: `Assets` 5,436 filers, the six tag frames 55 to 363 each. Among the first 160 random candidates, by name, 10 are "Acquisition" shells, 3 funds and 4 BDCs, which the universe test skips.)

- **Selection.** 75 tags taken, with `Fee` excluded; none outside the table, the left-out list and the evidence tags; no table tag missed. So no end carries an extra tag.
- **Families.** 865 readings at the newest-16 ends, 340 at the total and 525 as parts. T equals its only non-zero part at 37 ends (31 unbuilt): it reads as the part at 15, where the other side holds another family's part (NPC-TMGI 8) or a route piece (7), and as its total at 22 (SN-SM 12, NPC-PLNH 7, CNP-TOMZ 3). Notes: 14 "total below its parts" and 3 "total not its parts" (NPC-TMGI), all at unbuilt ends; 4 "total above its parts", 2 of them at unbuilt ends. `NotesPayable` sits beside a part at 134 ends and equals C + N at 85 of the 125 where it isn't 0; `AdvancesFromFederalHomeLoanBanks` once (JPM 2010-12-31: 25,234 against 25,250, "total not its parts"); `LongTermDebtComponentsNotesPayable` never.
- **Equal.** 81 of 908 readings equal a route piece or another reading (`ShortTermBorrowings` and `CommercialPaper` count as readings at total-only ends). The chance rate, by scaling each figure 0.5–0.9× or 1.1–2.0×, is 0.02% for equality and 0.68% for the printed identities (583 of the form X = Y + Z, 58 of X = Y + Z + W). The all-instants unit differs from the loaded tags' at 21 filing-ends and changes one equal verdict (R-FBLG 2022-12-31), no end's verdict; 11 filing-ends (O, CNP-BNKK, R-ADC, R-XFOR) get a unit of 1 or 10 from a figure given to the dollar, and no verdict there differs under the debt tags' own unit. 309 Task 6c checks hold at `FILING_TOLERANCE` but not at the equal test, 89 of them in the newest 16.
- **Listed and in the universe.** 59 of the 69 entries are listed and 57 in the universe (R-BID and R-CGBD are listed but outside it); 20 of the 25 STOP filers are in the universe (not SN-CIK1494877, NPC-TMGI, R-CIK1684682, R-BID, R-SATT). Reading the continuation pages changes no one.
- **(w) at the 366 unbuilt newest-16 ends:**

  | Group | Above its liabilities | Built | One side | Unclear | Lapsed | No debt line | Stays as Task 6c |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | All 69 entries | 16 | 57 | 65 | 114 | 23 | 83 | 8 |
  | The 25 STOP filers | 16 | 50 | 58 | 110 | 17 | 82 | 0 |
  | In the universe | 3 | 49 | 61 | 96 | 16 | 68 | 5 |
  | Outside it | 13 | 8 | 4 | 18 | 7 | 15 | 3 |

  STOP filers that still stop:

  | Group | "One side" counted as built | Counted apart |
  | --- | --- | --- |
  | All | 15 | 20 |
  | In the universe | 10 | 15 |
  | Outside it | 5 | 5 |
  | Survey | 1 | 1 |
  | Tag-diverse (in the universe) | 5 (3) | 8 (6) |
  | Random (in the universe) | 9 (6) | 11 (8) |

  Unclear ranges, top over bottom: 36 up to 1.05×, 34 up to 1.25×, 35 up to 2×, 9 over 2×; 6 tops are above `Liabilities` (R-FBLG 3, R-ONDS 3).
- **Against v4.4,** three ends move, the ones the rule for a total equal to its only part was written for: CNP-TOMZ 2024-12-31 (unclear to built, 2.49) and NPC-OMC 2026-03-31 and 2026-06-30 (unclear to built, 10,149.4 and 10,106.5, each with a carried finance-lease total of 104.5M added once). No lapse is added or lost.
- **The four kinds of Why** (Step 3's definitions, on Task 6c's landed output): the 333 STOP ends are 193 / 37 / 51 / 52, as the 20:06 run gave; all 366 unbuilt ends, 204 / 57 / 51 / 54. At the STOP ends, kind 1 goes to 16 above its liabilities, 109 unclear, 48 built, 19 one side and 1 lapsed; kind 2 mostly to one side (28 of 37); kind 3 all to no debt line; kind 4 to 31 no debt line, 11 one side, 10 lapsed.
- **Bounds.** `LiabilitiesNoncurrent` is tagged at 188 newest-16 ends (63 unbuilt) and equals `Liabilities` − `LiabilitiesCurrent` wherever all three are tagged; `LiabilitiesCurrent` + `LiabilitiesNoncurrent` gives the end's bound at 89 ends where `Liabilities` isn't tagged (TGT 16, DAL 16, UAL 9, VZ 16, LTNP-SUNE 16, SN-SM 16). A bound applies at 364 of the 366 ends. Above its liabilities: NPC-TMGI 13 (a non-current note where `Liabilities` = `LiabilitiesCurrent`; outside the universe), R-FBLG 2, CNP-TOMZ 1. Three Task 6c-built ends have a side above its bound: R-AOXY 2026-06-30 (its 10-K tags non-current debt as `LongTermDebtCurrent`: 127,029 = `Liabilities` − `LiabilitiesCurrent`), and LOCC-ARTW 2025-02-28 and 2025-05-31 (by the lease part alone).
- **Total-only types.** One end changes: CNP-BNKK 2024-09-30, once built on 0.048M, lapses on `ConvertibleDebtCurrent` 1.570M of 2024-06-30 (tagged again at 2024-12-31; `LiabilitiesCurrent` fell 1.544M that quarter, so it may have been repaid). BRK-B stays "no debt line" at all 16 ends: it tags no route or table tag there. No REIT end is unbuilt (O and R-ADC: all 32 built by t5).
- **Lapsed.** 23 ends at 9 filers. At 8 a lapsing tag is tagged again later; at 13 none is (R-UNCY 4, R-KRT 4, R-CIK1684682 4, OLTDN-VRDN 1), which may mean repaid; 2 are at the filer's newest end. Tags left out as the same debt (R-CDZI, LTNP-IDAI, LTNP-RLGT) lapse nothing. Whether a lapse reads as 0 is for Task 6c Step 5.
- **One side.** 65 ends; 14 carry evidence, 5 of them more than 1.5 times the figure (R-KRT 4, LTNP-RLGT 1) and 2 under two-thirds of it (R-NDLS, against a `DebtInstrumentCarryingAmount` up to 371 days old).
- **Schedules.** 593 of the 1,034 newest-16 ends print one, 360 whole and 233 partial. Every BRK-B end prints years two to five (22,457M to 24,083M). Partial sets fall under half the debt at 90 ends (TRV 0.03×), which is why they print no sum. No body carries a `10-KT` or `10-KT/A` fact.
- **Beside the built routes.** 282 entries: 227 "possibly inside" and 55 "larger than the route's side". Among the 55 is debt a built Task 6c route leaves out: SCHW's FHLB advances beside t2 (7 ends), R-ADC's `SeniorNotes` beside t5 (16), LOCC-ARTW's `LinesOfCreditCurrent` (16), SN-SWKS's `SeniorNotes` (4), LTNP-RLGT's `SecuredDebt` (4), R-ONDS (4). These go to Task 6c Step 5 (question 1).
- **Left as worded.** A total above its parts may be a face amount: R-FBLG 2022-12-31 builds `ConvertibleNotesPayable` 5.6M where the carrying `…Current` is 5.451M. An end is unclear beside a separate route piece even when its range is under 1% wide (NPC-OMC 2025-06-30, 2025-09-30 and 2026-09-30). A family read alone at its total builds before the lapse test (verdict 2 comes before 3): CNP-TOMZ 2025-09-30 builds 3.442 while its current route line (0.129M at 2024-12-31, 0.144M at 2025-12-31) is absent there, so about 0.13M may be left out. A built figure can be mostly lease: NPC-PLNH 2024-03-31 to 2024-09-30 build 28.128 to 37.575, 27.24M of it lease, against a whole 10-K schedule of 0.884 at 2023-12-31; the evidence printed beside each built end (verdict 2) shows it.

Out of scope: BRK-B's own filing (its XBRL instance, for the extension or dimensional facts); FMP for the samples (none saved; Task 6b's Ultimate run comes after G1).

## Phase 1b: the universe rule and normalization

### Task 7: Types, state constructors and the JSON-import scope check

> **Decision 55 (2026-12-31).** `RefiledField` and `StatementPeriod`'s `values` and `sources` below name only EDGAR's finance-lease figure. B4 now reads the filing's debt tags as well, so Task 6c's amendment widens them before this task starts (Global Constraints).

**Files:**

- Create `src/utils/stocks/types.ts` and `src/utils/stocks/result.ts`
- Modify `api/_lib/stocks/edgar-client.ts` (import `WatchedForm` from `types.ts`)
- Test: `src/__tests__/stocks/result.test.ts`
- Create `scripts/_lib/json-import-attributes.mjs` and its test `scripts/_lib/json-import-attributes.test.mjs`

**Interfaces (produced, used by every later task):**

```ts
// types.ts
export type MetricState =
  'ok' | 'na' | 'stale' | 'missing' | 'disputed' | 'unavailable' | 'not_built';
export type Phase =
  | 'P1'
  | 'P2'
  | 'P3'
  | 'P4'
  | 'P5'
  | 'P6'
  | 'P7'
  | 'P8'
  | 'P9'
  | 'Later'
  | 'deferred'
  | 'paper'; // waits until its source is checked (see the Phase 1c intro)
export type Unit =
  | 'x'
  | 'pct'
  | 'usd'
  | 'usd_per_share'
  | 'days'
  | 'months'
  | 'years'
  | 'count'
  | 'ratio';
export interface MetricInput {
  label: string;
  value: number | string | null;
  source: string;
  asOf: string | null;
}
export interface MetricFigure {
  key: string;
  label: string;
  value: number | null;
  unit: Unit;
  state: MetricState;
  reason?: string;
}
export interface MetricResult {
  id: string;
  value: number | null;
  unit: Unit;
  state: MetricState;
  reason?: string;
  text?: string; // categorical rows (10.0): the value in words
  label?: string; // a basis note MetricRow shows beside the value: "on history" (1.4); for a REIT, B8's "gains not
  //   removed: …" on B8, 1.8, 1.11 and 4.10 (spec decision 45)
  inputs: MetricInput[];
  formulaId: string;
  figures?: MetricFigure[]; // rows that show several figures (3.1 with/without goodwill, 1.6 P/B and P/TBV, a REIT's 1.8
  //   and 4.10 on plain EBITDA: spec decision 45): value = the headline
  ranks?: Record<FigureKey, FigureRank>; // only on the rank rows: 1.16 (own history), 1.17, 1.20, 3.14 and 3.26 (peers); Task 19
  evidence?: string;
  guardHeld?: boolean; // set only by a row with a "shown only when" guard (7.27 in P2): whether the guard held (Task 15's recheck)
  refiled?: RefiledAnswer[]; // B18: this row's answer on another filing's values, one entry per rerun that changed it (Task 15)
}
// B18 (spec decision 41): figures the filings disagree on. Set by Tasks 13b and 13c, read by Tasks 14, 15, 29 and 30.
export interface FilingRef {
  accn: string; // the accession number, dashed
  form: string;
  filed: string;
}
export interface FiledValue extends FilingRef {
  value: number; // as the filing gives it in ConceptFact.versions (Task 13b); in a RefiledFigure, a share count is after
  //   B2's split rule by this value's own filed date (Task 13c)
}
export type RefiledField = 'financeLeaseLiability' | 'sharesOutstandingPit' | 'propertySaleGains' | 'realEstateImpairments'; // P1's EDGAR figures (the last two a REIT's, Task 13d); P2 widens it to the Appendix A lines
export interface RefiledFigure {
  key: string; // one fact: '{tag}:{end}', e.g. 'FinanceLeaseLiabilityNoncurrent:2025-09-27'; a flow adds its start, '{tag}:{start}:{end}' (a REIT's gains and impairments from P1, Task 13d; the rest from P2)
  label: string; // "finance-lease liability, non-current, at 2025-09-27", for the row and the Data tab
  picked: FiledValue; // the fact the statements read
  others: FiledValue[]; // one per filing whose value differs from picked by the parity tolerance, oldest filed first
}
export interface RefiledSubstitute {
  field: RefiledField;
  set: 'annual' | 'quarterly';
  date: string; // the StatementPeriod's date
  value: NormValue; // the period's figure with every fact this filing gives another value at that value, the rest as picked.
  //   Tasks 13b and 13c always give { kind: 'value' }; a REIT's gain (Task 13d) can be { kind: 'missing' } with a
  //   "disputed: …" reason on that filing's values, so Task 15's rerun puts the substitute into values[field] as it is
  source: string; // the period's sources entry for it, naming the filing
  keys: string[]; // the RefiledFigure keys whose other value this substitute carries (Task 24 trims by them)
}
export interface RefiledFiling {
  filing: FilingRef;
  keys: string[]; // the RefiledFigure keys this filing gives another value
  substitutes: RefiledSubstitute[]; // one per period whose figure changes: a fact read by a fiscal year and its Q4, or
  //   carried to later quarters, has one per period
}
export interface RefiledSet {
  figures: RefiledFigure[];
  filings: RefiledFiling[]; // one per filing, oldest filed first; Task 15 reruns them one filing at a time (owner, 2026-12-25)
  notChecked: string[]; // "{part}: {reason}" for each P1 part not compared, e.g. "share counts: EDGAR's count mixes share classes"
}
export type RefiledAnswer =
  | {
      kind: 'changed'; // the row's answer moved on those filings' values (Task 15)
      filings: FilingRef[];
      figures: string[]; // the labels of the marked figures they give another value
      moved: string[]; // answerChanges' list (Task 15)
      result: MetricResult; // the row on those filings' values, without its own refiled
    }
  | {
      kind: 'guard'; // the guard held on one side only: no fit is shown (Tasks 15 and 29)
      filings: FilingRef[];
      figures: string[];
      heldOn: 'picked' | 'other'; // where it held: the first run ('picked') or this rerun ('other')
    };
export type FigureKey = string; // a row id (that row's value) or '{rowId}:{figure key}' (one of its figures); Phase 1c intro
export interface OwnHistory {
  series: { date: string; value: number }[];
  label: string; // the series' basis: "on restated figures", plus for a REIT's 1.8 "on plain EBITDA (property-sale gains
  //   and impairments left in)": its series always reads ebitda.plain (Task 19; spec decision 45)
  pct5y: number | null; // 0–100, as PeerRank's percentile
  pct10y: number | null;
  min: number;
  median: number;
  max: number;
  z: number;
}
export interface PeerRank {
  percentile: number;
  median: number;
  n: number;
  label: string; // "vs N peers", plus the basis labels
  basisKey: FigureKey; // the key the subject and peers were ranked on: the rank's own key, 15.3's PEER_RANK_BASIS key,
  //   or a REIT's 1.8:plain and 4.10:plain (Task 19; spec decision 45). The drawer lists the peers' values for it
}
export interface FigureRank {
  own?: OwnHistory | null;
  peers?: PeerRank | null;
  reason?: string; // why a null rank is null, e.g. "unavailable: FRED DFII10 timed out"
}
export type Block<T> =
  | { status: 'ok'; data: T; source: string; asOf: string }
  | { status: 'unavailable'; source: string; reason: string };
export type NormValue =
  | { kind: 'value'; v: number }
  | { kind: 'missing'; reason: string }
  | { kind: 'na'; reason: string };
export interface StatementPeriod {
  date: string;
  period: 'FY' | 'Q1' | 'Q2' | 'Q3' | 'Q4';
  fiscalYear: number;
  acceptedDate: string;
  filingDate: string;
  reportedCurrency: string;
  values: Record<string, NormValue>; // FMP field names after normalization (Tasks 12–13); a CF name that IS or BS also uses gets a cf prefix (Task 12); plus financeLeaseLiability (Task 13b), sharesOutstandingPit (Task 13c) and, for a REIT, propertySaleGains and realEstateImpairments (Task 13d)
  sources?: Record<string, string>; // a field that doesn't come from FMP names its source, e.g. financeLeaseLiability → "EDGAR FinanceLeaseLiability, 2026-10-31"
}
export interface StockSettings {
  hurdleRate: number;
  marginOfSafety: number | null; // null: none set, so 2.15 takes 2.23's uncertainty tier (owner, 2026-12-22)
  dcfEdits: Record<string, unknown>;
}
export const DEFAULT_SETTINGS: StockSettings; // { hurdleRate: 0.10, marginOfSafety: null, dcfEdits: {} }
export interface Quote {
  symbol: string;
  price: number;
  change: number | null; // the day's change: Schwab netChange, FMP change
  time: string;
  source: 'schwab' | 'fmp';
}
export interface DailyClose {
  date: string;
  close: number; // FMP's split-adjusted close (As found 1a confirms); not dividend-adjusted
}
export interface DividendPayment {
  exDate: string;
  declarationDate: string | null; // FMP sends "" when unknown; null here
  recordDate: string | null;
  paymentDate: string | null;
  amount: number; // per share, on today's share basis (Task 13)
  frequency: string | null; // FMP's label as sent ("Quarterly", "Monthly", "Special", …); Phase 2's catalog 7.30 and 7.32 read it
}
export interface DividendRecord {
  payments: DividendPayment[]; // adjustDividendPayments' output (Task 13)
  leftOut: string[]; // ex-dates of records that failed FMP's schema, each over 24 months old (Task 24); Phase 2 reads each as paid, amount unknown
}
export interface SharesOutstanding {
  count: number; // class-converted (share-classes.json)
  asOf: string | null; // the source filing's filingDate (Task 24); null when it can't be matched. FMP's own date field is a daily refresh stamp
  source: string; // 'FMP shares-float', or for a peer 'FMP screener market cap ÷ price'
}
export interface PeerFigures {
  symbol: string;
  name: string;
  price: number;
  marketCap: number;
  values: Record<FigureKey, number | null>; // PEER_FIGURES → the figure when its row (or figure) is ok, else null
}
```

**Shared types.** The browser engine can't import from `api/`, so every type both sides read is declared in `types.ts`. That covers `CompanyType`, `CompanyTypeResult`, `RefusalCode`, `WatchedForm`, `SecurityRecord`, `NormalizedStatements`, `SplitEvent`, `PeerInputs`, `PeerFigures`, `PeerSet`, `FigureKey`, `OwnHistory`, `PeerRank`, `FigureRank`, `StockInputs`, `Curve`, `MacroHistory`, `DividendPayment`, `DividendRecord`, `DailyClose`, `SharesOutstanding`, `LookupResponse` and `LookupResult`.

- A later task that shows one of these in its Interfaces block imports it from `types.ts` and doesn't declare it again. The block's field list is the spec for its fields.
- `StockInputs` is exactly this. Every task uses these slot names:

```ts
export interface StockInputs {
  security: SecurityRecord;
  statements: NormalizedStatements;
  splits: SplitEvent[];
  sharesOutstanding: SharesOutstanding | { missing: string } | null; // null when shares-float fails: B2 falls back (Task 14). { missing } after a split Task 24 can't settle: B3 is missing, no fallback
  dividends: Block<DividendRecord>;
  priceHistory: Block<DailyClose[]>;
  peers: Block<PeerSet>;
  rates: Block<Curve>;
  macro: Block<MacroHistory>;
  employees: Block<{ date: string; count: number }[]>;
  nextEarningsDate: string | null;
}
```

- Task 4 declared `WatchedForm` in `edgar-client.ts` before `types.ts` existed. This task moves it, so modify `api/_lib/stocks/edgar-client.ts` to import it from `types.ts`.

```ts
// result.ts
export function ok(
  id: string,
  value: number,
  unit: Unit,
  inputs: MetricInput[],
  extra?: Partial<MetricResult>,
): MetricResult;
export function na(id: string, reason: string): MetricResult;
export function missing(
  id: string,
  reason: string,
  inputs?: MetricInput[],
): MetricResult; // a reason that starts "unavailable: " gives state 'unavailable': an input whose source failed (Task 13b's EDGAR leases) stays unavailable through every row it reaches; one that starts "disputed: " gives state 'disputed' (amended 2026-12-26: Task 13d's two gain tags of opposite sign)
export function unavailable(
  id: string,
  source: string,
  reason: string,
): MetricResult; // reason "unavailable: {source} {reason}"
export function notBuilt(id: string, phase: Phase): MetricResult;
// reason "arrives in {phase}" for P1–P9; 'Later' → "arrives in a later phase";
// 'deferred' → "deferred: kept for a later spec" (the catalog's meaning); 'paper' → "waits until its source is checked"
export function safeDivide(
  n: NormValue,
  d: NormValue,
  whenNonPositive: string,
): NormValue; // never Infinity/NaN
```

**The JSON check** (`json-import-attributes.mjs`):

```js
export function jsonImportsMissingAttribute(sourceText, fileName) // → string[] of offending specifiers
export function apiCompiledFiles(root)                            // api/**/*.ts (no tests) + every src file the api graph reaches,
                                                                  // via relativeValueImports/resolveRelative from scripts/_lib/value-imports.mjs
```

- [ ] **Step 1: Write the failing tests.**
  - `result.test.ts`:
    - each constructor sets its state;
    - `notBuilt('2.6', 'P3').reason === 'arrives in P3'`, and the `'Later'`, `'deferred'` and `'paper'` wordings;
    - `unavailable('7.1', 'FMP dividends', 'timed out').reason === 'unavailable: FMP dividends timed out'`;
    - `safeDivide` turns a zero denominator into `{ kind: 'na', reason }`, and a missing input into `missing`;
    - `missing('B4', 'unavailable: EDGAR finance leases EDGAR 503').state === 'unavailable'`, `missing('10.19', 'disputed: GainLossOnSaleOfProperties 973.5M vs GainLossOnDispositionOfAssets −1,109.7M').state === 'disputed'`, and any other reason gives `missing`.
  - `json-import-attributes.test.mjs` (in the `// @vitest-environment node` style of `eslint-api-src-scope.test.mjs`):
    - fixtures that flag `import a from './a.json'`, `export { default } from './a.json'` and `import('./a.json')`;
    - fixtures that pass `import a from './a.json' with { type: 'json' }` and `import type`;
    - a live check that `apiCompiledFiles(process.cwd())` has no offender;
    - a live check that the result doesn't include `src/components/FlowRegimeBadge/classify.ts`, which is browser-only and imports JSON without the attribute.
- [ ] **Step 2: Run them.** `npx vitest run src/__tests__/stocks/result.test.ts` and `npm run test:scripts -- scripts/_lib/json-import-attributes.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the engine types, state constructors and the JSON-import check`.

### Task 8: Company type (10.0) and the §18 applicability matrix

**Files:**

- Create `src/utils/stocks/company-types.json`, `src/utils/stocks/company-type.ts` and `src/utils/stocks/applicability.ts`
- Test: `src/__tests__/stocks/company-type.test.ts` and `src/__tests__/stocks/applicability.test.ts`

**Interfaces:**

```ts
export type CompanyType =
  | 'bank'
  | 'insurer'
  | 'lender_broker'
  | 'fee_financial'
  | 'reit'
  | 'utility'
  | 'general';
export interface CompanyTypeResult {
  type: CompanyType;
  label?: string;
} // label "from SIC; FMP's sector differs"
export function classifyCompany(i: {
  sic: string | null;
  fmpSector: string | null;
  fmpIndustry: string | null;
}): CompanyTypeResult;
export interface CompanyTraits {
  unprofitable: boolean;
  recentIpo: boolean;
  unclassifiedBalanceSheet: boolean; // Task 14's buildTraits sets it
}
export function notApplicableReason(
  rowId: string,
  type: CompanyType,
  traits: CompanyTraits,
): string | null;
export type RuledFigure =
  | 'gaapEarnings' // GAAP EPS and net income, and what's built on them
  | 'fcf' // FCF in any form
  | 'operatingIncome' // EBIT, NOPAT and operating income
  | 'currentAccounts'; // current assets and liabilities
export const RULED_OUT_FIGURES: Record<CompanyType, readonly RuledFigure[]>;
export const BLOCK_FIGURES: Readonly<Record<string, readonly RuledFigure[]>>;
export function blockFigures(
  id: string,
  type: CompanyType,
): readonly RuledFigure[]; // BLOCK_FIGURES[id], but [] for a REIT's B8 (EBITDAre, from net income up: catalog B8)
export function figureNotApplicable(
  figure: RuledFigure,
  type: CompanyType,
  traits: CompanyTraits,
): string | null;
```

**Data:**

- `company-types.json` is the catalog §18 code list, copied exactly:
  - bank: 6021, 6022, 6029, 6035, 6036, 6099;
  - insurer: 6311, 6321, 6331, 6351, 6361, 6399;
  - lender_broker: 6111, 6141, 6153, 6159, 6162, 6163, 6172, 6199, 6211, 6221;
  - fee_financial: 6200, 6282, 6411;
  - REIT: 6798;
  - utility: 4911, 4923, 4924, 4931, 4932, 4941.
- **REIT, the second route:** any SIC from 6500 to 6599 whose FMP industry contains `REIT`.
- **The 6211 exception:** a 6211 filer whose FMP industry is the asset-management name from As found 1a is `fee_financial`.
- Every other code, a blank one included, is `general`.

**The matrix:**

- `notApplicableReason` encodes §18's "Do not compute" column for each type, with ranges expanded (`1.8–1.12` covers 1.8, 1.9, 1.10, 1.11 and 1.12). A mention of part of a row (1.13's `EBIT ÷ EV`, and the rows in §18's "Parts of rows" note) isn't the row: the matrix leaves that row computed, and the row's own computer drops the part.
- **§19's extra rows.** §19 marks more rows `n/a` for banks and insurers than §18 lists, and the Safety tab and the Summary must agree. The matrix adds them:
  - bank: 1.24, 2.8, 2.20, 3.7, 4.9 to 4.11, 6.12, 6.13, and the Altman, Beneish, Sloan-accruals, G-score and Piotroski rows (by their catalog ids);
  - insurer: 1.24, 2.20 and 4.9 to 4.11, plus the bank's rows wherever §19's insurer cell reads "The same" (items 2 and 7: 2.8, 6.12 and 6.13);
  - lender_broker: the bank's list. §18 treats lenders and brokers "As banks", and §19 has no column for them, so they take the bank's. Plan call: GS, SCHW and AXP get P/E and P/TBV in Summary item 3, and no interest coverage, whose interest expense is an operating cost for a broker-dealer;
  - FCF per share in item 7 is a series of 5.1, not a row (`5.1:fcfPerShare`, Task 20), so Task 20 shows that figure `na` for banks, lenders and brokers, and insurers.
- It also covers the unprofitable and recent-IPO rows.
- The reason names the "Use instead" rows, e.g. `"n/a for banks: use P/TBV against ROTCE (10.9)"`.

**The figures a type can't supply** (catalog §18, "Rows that read what a type can't supply"; owner, 2026-12-22). Task 15's reads rule uses them to carry §18's reasons to every row that reads one:

- `RULED_OUT_FIGURES`: reit, all four; bank, insurer and lender_broker, `fcf`, `operatingIncome` and `currentAccounts`; fee_financial, utility and general, none.
- `figureNotApplicable` also rules out `currentAccounts` for a fee_financial whose `traits.unclassifiedBalanceSheet` is true.
- `BLOCK_FIGURES` names the building blocks built on them: B7, B8 and B10, `operatingIncome`; B11, `fcf`; B12, `fcf` and `operatingIncome` (its working-capital term is the cash-flow statement's change, not the current accounts); B13, `currentAccounts`.
- The reason reads "n/a for {type, plural}: reads {figure}", the figures worded "GAAP earnings", "FCF", "operating income (EBIT)" and "current assets and liabilities": "n/a for REITs: reads GAAP earnings".
- Every reason `notApplicableReason` and `figureNotApplicable` give starts "n/a for {subject}:", the subject being the type in the plural ("banks", "insurers", "lenders and brokers", "fee businesses", "REITs", "utilities") or the trait ("unprofitable companies", "recent IPOs"). Task 15's reads rule keeps a source reason's subject.

- [ ] **Step 1: Write the failing tests:**
  - `6022 → bank`.
  - `6311 → insurer`.
  - `6324 → general (health plans left off)`.
  - `4922 → general (pipelines left off)`.
  - `6798 → reit`.
  - `6512 with industry 'REIT - Retail' → reit`.
  - `6211 with the asset-management industry → fee_financial`, and `6211 otherwise → lender_broker`.
  - `blank SIC → general`.
  - `6022 with FMP sector 'Technology' → bank with label`.
  - Applicability:
    - bank: `1.8`, `4.13`, `3.16` and `4.10` give reasons, and `1.1` gives null;
    - §19's rows: a bank's `4.9`, `1.24` and `3.7` give reasons; an insurer's `4.9`, `1.24` and `3.7` give reasons (3.7 through §18, whose insurer row is "The same list" as banks), and its `1.1` gives null;
    - lender_broker matches bank on `1.8`, and on §19's `4.9` and `3.7`;
    - fee_financial: `3.16` gives a reason, and `1.8` gives null;
    - REIT: `1.1`, `1.7` and `1.9` give reasons;
    - utility: `1.7` gives a reason, and so do its `7.9` and `7.10`; a REIT's `7.9` and a bank's `7.10` give reasons;
    - an unprofitable general company: `1.1` and `1.4` give reasons, and its `7.1`, `7.8` and `7.29` give null (a loss-making payer keeps group 7; 7.8's own computer shows "not covered" on a loss).
    - parts of rows stay computed: a utility's `3.30`, an unprofitable general company's `1.34`, and a bank's `1.33` and `5.17` give null;
    - the value pass's whole rows: a REIT's `1.33`, `1.34`, `2.27`, `2.28` and `5.17` give reasons, and an unprofitable general company's `2.28` gives a reason.
  - Figures:
    - a REIT's `gaapEarnings`, `fcf`, `operatingIncome` and `currentAccounts` give reasons;
    - a bank's `gaapEarnings` gives null, and its `fcf` gives "n/a for banks: reads FCF";
    - a utility's four give null;
    - a fee_financial's `currentAccounts` gives a reason only with `unclassifiedBalanceSheet`;
    - `BLOCK_FIGURES.B11` is `['fcf']`, and `BLOCK_FIGURES.B12` is `['fcf', 'operatingIncome']`;
    - `blockFigures('B8', 'reit')` is `[]`, and `blockFigures('B8', 'general')` is `['operatingIncome']`.
    - every reason starts "n/a for {subject}:": a bank's `1.8` with "banks", an unprofitable company's `1.1` with "unprofitable companies".
- [ ] **Step 2: Run them.** `npx vitest run src/__tests__/stocks/company-type.test.ts src/__tests__/stocks/applicability.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement them,** importing the JSON `with { type: 'json' }`.
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add company types and the section 18 matrix`.

### Task 9: The universe rule, as data plus a pure evaluator

**Files:**

- Create `src/utils/stocks/universe/rule.json`, `src/utils/stocks/universe/cases.json` and `src/utils/stocks/universe/evaluate.ts`
- Test: `src/__tests__/stocks/universe-evaluate.test.ts`

**Interfaces:**

```ts
export interface UniverseFacts {
  symbol: string;
  fmp: {
    isEtf: boolean | null;
    isFund: boolean | null;
    isAdr: boolean | null;
    isActivelyTrading: boolean | null;
    exchange: string | null;
    country: string | null;
    sicCode: string | null;
    companyName: string | null;
  } | null; // null = FMP knows no such symbol
  reportedCurrency: string | null;
  currencySource: 'statement' | 'symbol-list' | null;
  edgar:
    | {
        status: 'ok';
        sic: string | null;
        stateOfIncorporation: string | null;
        exchanges: string[];
        filings: { form: string; filingDate: string }[];
        windowMonths: 24 | 60;
      }
    | { status: 'unconfigured' }
    | { status: 'unreachable' }
    | { status: 'no_filer' };
}
export type RefusalCode =
  | 'not_found'
  | 'etf'
  | 'fund'
  | 'not_active'
  | 'exchange'
  | 'cant_confirm'
  | 'sic'
  | 'currency'
  | 'adr'
  | 'etn_or_note'
  | 'preferred_warrant_right_unit'
  | 'foreign_filer'
  | 'recent_switcher'
  | 'otc'
  | 'mlp'
  | 'edgar_unconfigured'
  | 'edgar_unavailable'
  | 'no_sec_filer'
  | 'no_periodic_report';
export type UniverseVerdict =
  | { accepted: true; labels: string[]; banners: string[] }
  | { accepted: false; code: RefusalCode; message: string };
export function evaluateUniverse(
  facts: UniverseFacts,
  today: string,
): UniverseVerdict;
```

**`rule.json`** holds:

- `exchanges: ["NYSE","NASDAQ","AMEX"]`
- `excludedSic: ["6722","6726","6770","6792"]`
- `fundForms: ["N-2","N-2/A","N-2ASR","N-CSR","N-CSRS","N-PORT","N-54A"]`
- `foreignForms: ["20-F","40-F","6-K","F-1"]`
- `foreignAnnualForms: ["20-F","40-F"]`
- `ipoFormPrefixes: ["S-1","S-11","424B","10-12B","10-12G"]`
- `ipoWindowMonths: 12`
- `recentSwitcherYears: 5`
- `redomicileForm: "8-K12B"`
- `currency: "USD"`
- `namePatterns` (the ETN and baby-bond patterns, or As found's structured signal)
- `mlp`: As found's signal, or `{ "mode": "label" }`

**The message text.** Code substitutes the symbol, the currency, the form, the exchange and the window; `{symbol}` below marks the place. The first eight are copied exactly from the spec. The rest are plan calls, because the spec's catch-all ("{symbol} is a {kind}; this page covers stocks only.") reads wrong for them. For a foreign filer, for example, it would say the page never covers the company, though decision 13 brings foreign filers in Phase 9.

| Code                                                                | Message                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `etf`                                                               | `"{symbol} is an ETF; this page covers stocks only."`                                                                                                                                                                                                                                           |
| `cant_confirm`                                                      | `"Can't confirm {symbol} is a common stock: FMP gives no {field} for it."`                                                                                                                                                                                                                      |
| `currency`                                                          | `"{symbol} reports in {CUR}; foreign reporters come in a later phase."`                                                                                                                                                                                                                         |
| `adr`                                                               | `"ADRs come in a later phase."`                                                                                                                                                                                                                                                                 |
| `recent_switcher`                                                   | `"{symbol} filed foreign annual reports ({form}) until {year}; recent switchers come in a later phase."`                                                                                                                                                                                        |
| `edgar_unconfigured`                                                | `"EDGAR not configured"`                                                                                                                                                                                                                                                                        |
| `edgar_unavailable`                                                 | `"Can't confirm {symbol} files US reports while EDGAR is unavailable; try again later."`                                                                                                                                                                                                        |
| `not_found`                                                         | `"{symbol} wasn't found at FMP."`                                                                                                                                                                                                                                                               |
| `no_sec_filer`                                                      | `"Can't confirm {symbol} files with the SEC: EDGAR has no filer for it."`                                                                                                                                                                                                                       |
| `foreign_filer`                                                     | `"{symbol} files as a foreign issuer ({form}); foreign filers come in a later phase."` `{form}` is the newest foreign form found, so a 6-K-only or F-1-only filer reads right too                                                                                                               |
| `not_active`                                                        | `"{symbol} isn't actively trading."`                                                                                                                                                                                                                                                            |
| `exchange`                                                          | `"{symbol} trades on {exchange}; this page covers NYSE, NASDAQ and AMEX listings only."`                                                                                                                                                                                                        |
| `otc`                                                               | `"{symbol} trades over the counter; this page covers exchange-listed stocks only."`                                                                                                                                                                                                             |
| `no_periodic_report`                                                | `"{symbol} has filed no 10-K or 10-Q in the last {windowMonths} months."` A US filer with neither, no IPO form and no foreign form would otherwise be accepted with empty statements                                                                                                            |
| `fund`, `sic`, `etn_or_note`, `preferred_warrant_right_unit`, `mlp` | The spec's `"{symbol} is a {kind}; this page covers stocks only."`, where `{kind}` is "fund", "blank-check company" (SIC 6770), "royalty trust" (6792), "fund or trust" (6722, 6726), "exchange-traded note or bond", "preferred share, warrant, right or unit" or "master limited partnership" |

The labels and banners:

- banner: `"Universe check partial: EDGAR unavailable."`
- label: `"Recent IPO: no periodic report yet; most numbers unavailable"`
- label: `"redomiciled within 5 years; the predecessor's filings aren't checked"`
- The 8-K12B and foreign-form checks read every row in `facts.edgar.filings`, not only the window's rows. No label says how far back they reached: Task 4 reads a young CIK in full, and only a young CIK can hold a successor's 8-K12B. A "reaches back" label would have shown on every large bank, whose `recent` block covers about a year.

**`cases.json`** holds one case per 1a test-set symbol, using As found's facts (flags and forms only), plus these edges:

- a 40-F 4 years before `today` refuses;
- a 40-F 6 years before passes;
- a recent IPO with no statements and no symbol-list row is accepted with only the IPO label;
- EDGAR unconfigured;
- EDGAR unreachable with a US country, and with a non-US one;
- a blank SIC with N-2 forms (ARCC);
- FERG's 8-K12B gets the label;
- a US-incorporated filer whose 8-K12B is 28 months old, older than the 24-month window but still in `recent`, gets the label;
- a JPM-shaped filer (rows back 24 months, no 8-K12B) gets no redomicile label;
- EDGAR `no_filer` refuses with `no_sec_filer`;
- a US filer with no 10-K, 10-Q, IPO form or foreign form in its window refuses with `no_periodic_report`;
- a 20-F filer refuses with the `foreign_filer` wording, naming the later phase;
- a 6-K-only filer refuses with "files as a foreign issuer (6-K)".

Each case is `{ name, facts, today, expected }`.

- [ ] **Step 1: Write the failing tests.**

```ts
import cases from '../../utils/stocks/universe/cases.json' with { type: 'json' };
it.each(cases)('$name', ({ facts, today, expected }) => expect(evaluateUniverse(facts, today)).toEqual(expected));
it('refuses SPY with the spec wording', () =>
  expect(evaluateUniverse(spyFacts, '2026-12-17')).toEqual({ accepted: false, code: 'etf', message: 'SPY is an ETF; this page covers stocks only.' }));
it('holds SHOP as a recent switcher (40-F filed 2024-02-13)', () =>
  expect(evaluateUniverse(shopFacts, '2026-12-17')).toMatchObject({ accepted: false, code: 'recent_switcher',
    message: 'SHOP filed foreign annual reports (40-F) until 2024; recent switchers come in a later phase.' }));
it('accepts MDT, a long-time 10-K filer incorporated abroad', ...);
it('refuses TD for its currency before any EDGAR check', ...); // "TD reports in CAD; foreign reporters come in a later phase."
it('fails closed when exchange is null', ...);                   // code cant_confirm, message names "exchange"
```

- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/universe-evaluate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it,** in the spec's order: layer 1, then layer 2. The SIC exclusion runs on both FMP's and EDGAR's codes. A blank SIC passes.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the universe rule as data with its case table`.

### Task 10: `r2GetObject` and the raw cache

**Files:**

- Modify `api/_lib/r2.ts` and `api/__tests__/r2.test.ts`. Add `GetObjectCommand` to the `@aws-sdk/client-s3` mock.
- Create `api/_lib/stocks/raw-cache.ts`
- Test: `api/__tests__/stocks-raw-cache.test.ts`

**Interfaces:**

```ts
// r2.ts
export async function r2GetObject(
  key: string,
  opts?: { timeoutMs?: number },
): Promise<{ body: Uint8Array; metadata: Record<string, string> } | null>;
// null on NoSuchKey/404; other errors throw; timeoutMs aborts the send (default R2_TIMEOUT_MS, 120 s)
// raw-cache.ts
export const RAW_MAX_AGE_MS = 12 * 3600_000;
export const REFETCH_MIN_GAP_MS = 5 * 60_000;
export const RAW_GET_TIMEOUT_MS = 5_000;
export function rawKey(
  symbol: string,
  endpoint: string,
  period: 'annual' | 'quarter' | 'none',
  limit: number | null,
): string;
// stocks/raw/{symbol}/{endpoint}-{period}-{limit, or "all"}.json.gz
export interface RawEntry<T> {
  data: T;
  fetchedAt: number;
  refetchedAt: number | null;
}
export async function getRaw<T>(key: string): Promise<RawEntry<T> | null>; // miss, R2 error (logged warn) or bad gzip → null
export async function putRaw<T>(
  key: string,
  data: T,
  refetchedAt: number | null,
): Promise<void>; // errors logged warn, never thrown
```

**Storage.**

- Bodies are gzipped with `node:zlib` `gzipSync` and stored with `contentType: 'application/gzip'` and no `Content-Encoding`, so R2 returns the gzip bytes unchanged.
- **The limit is part of the key.** A peer's 8 quarters and a subject's 120 are different objects, so a peer fetch never stands in for a later lookup of that company.
- `getRaw` reads with `RAW_GET_TIMEOUT_MS`, so a stalled R2 read costs 5 s, not 120.
- The metadata keys are `fetched-at` and `refetched-at` in epoch ms. S3 lowercases metadata keys; these are the spec's `fetchedAt` and `refetchedAt`.
- The `_lists` key for `/financial-statement-symbol-list` is `stocks/raw/_lists/financial-statement-symbol-list.json.gz`, with a 24 h age. `getRaw` returns `fetchedAt`, and callers judge age themselves.

- [ ] **Step 1: Write the failing tests.**
  - In `r2.test.ts`:
    - `r2GetObject returns body and metadata`;
    - `returns null on NoSuchKey`;
    - `throws on other errors`;
    - `aborts after timeoutMs`.
  - In the raw-cache test:
    - `round-trips data with fetchedAt`;
    - `returns null when R2 get throws, and logs`;
    - `swallows and logs a put failure`;
    - `rawKey builds stocks/raw/KO/income-statement-quarter-120.json.gz, and a different key for limit 8`;
    - `returns null on bad gzip and on bad JSON, and logs`;
    - `gives up a stalled get after 5 s` (fake timers).
- [ ] **Step 2: Run them.** `npx vitest run api/__tests__/r2.test.ts api/__tests__/stocks-raw-cache.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement them.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add r2GetObject and the raw FMP cache`.

### Task 11: `security.ts`

**Files:**

- Create `api/_lib/stocks/security.ts`
- Test: `api/__tests__/stocks-security.test.ts`

**Interfaces:**

- **Consumes:** `FmpSession` (Task 2), `getSubmissionsProjection` and the EDGAR errors (Task 4), `evaluateUniverse` (Task 9), `classifyCompany` (Task 8) and `getRaw`/`putRaw` (Task 10).
- **Produces:**

```ts
export interface SecurityRecord {
  symbol: string;
  name: string;
  cik: string | null;
  exchange: string;
  sector: string | null;
  industry: string | null;
  country: string | null;
  companyType: CompanyTypeResult;
  labels: string[];
  banners: string[];
}
export type SecurityResult =
  | {
      kind: 'accepted';
      security: SecurityRecord;
      projection: SubmissionsProjection | null;
      reuse: {
        profile: unknown;
        secProfile: unknown;
        latestQuarterIncome: unknown | null;
      };
    }
  | { kind: 'refused'; code: RefusalCode; message: string };
export class SecurityInputsError extends Error {
  readonly source: string;
} // FMP failed: the lookup fails (spec "When a source fails")
export async function resolveSecurity(
  symbol: string,
  fmp: FmpSession,
  today: string,
): Promise<SecurityResult>;
export async function ciksForTickers(
  edgarTickers: readonly string[],
): Promise<Map<string, string | null>>; // one read of the R2 copy of company_tickers.json for the whole list; Task 23 calls it once for the peers
export async function cikForTicker(edgarTicker: string): Promise<string | null>; // ciksForTickers([edgarTicker]), for the subject
```

**Behaviour:**

- **Fetching.** `profile` comes first, because it carries the CIK. Then, in parallel: `sec-profile`, the quarterly `income-statement` with `limit: 1`, and the projection by CIK.
  - The CIK comes from the profile's `cik`: As found, Phase 0 confirms the field, a 10-digit zero-padded string. As built (2026-12-20): read it through Task 4b's `normalizeCik`, so a malformed value counts as blank. When it is blank, the CIK comes from `cikForTicker(toEdgarTicker(symbol))`, which reads EDGAR's `company_tickers.json`, cached in R2 for 24 h under `stocks/edgar/company-tickers.json.gz`.
  - With no CIK from either source, the fact is `edgar: { status: 'no_filer' }`. "No CIK" means the list was read and lacks the ticker (`null`), not that the list couldn't be read.
  - On an R2 miss, `ciksForTickers` fetches `https://www.sec.gov/files/company_tickers.json` through `acquireEdgarSlot`, with the `SEC_USER_AGENT` header and a 10 s timeout, and writes the R2 copy. Its failures throw Task 4's errors: `EdgarNotConfiguredError`, or `EdgarHttpError` and the like. `resolveSecurity` maps such a throw exactly as the projection's errors below, so EDGAR being down gives `unreachable` (a US company proceeds with the partial banner and `cik: null`), never `no_filer` and never a 500.
- **Currency fallback.** With no statement, `reportedCurrency` comes from the symbol-list row, through the raw cache at 24 h.
- **EDGAR's outcomes** map to the fact's status. Every error the projection can throw maps to one, so none escapes as a 500:
  - `EdgarNotConfiguredError` → `unconfigured`;
  - `EdgarHttpError` 404 → `no_filer`, since EDGAR has no such filer;
  - any other `EdgarHttpError`, a network error, a timeout or a malformed payload → `unreachable`.
  - A 403 and a malformed payload are also logged at `error`, because they mean the user agent was refused or EDGAR's format changed. The rest log at `warn`.
- **The company type.** `classifyCompany` takes EDGAR's `sic`, falling back to FMP `sec-profile`'s `sicCode`. With EDGAR down, a bank still classifies as a bank, so it never gets EV multiples or a current ratio.
- **FMP failures:** any `FmpError` (HTTP, payload, timeout or network) on any of the three FMP calls throws `SecurityInputsError`.

- [ ] **Step 1: Write the failing tests.** Mock `fmp`, the EDGAR client and the raw cache with `vi.mock`.
  - `FMP 429 on profile → SecurityInputsError naming FMP profile`.
  - `FMP malformed sec-profile → SecurityInputsError`.
  - `FMP timeout on profile → SecurityInputsError`.
  - `EDGAR 503 → JPM is still a bank, from FMP's sicCode`.
  - `empty profile → refused not_found "XYZ wasn't found at FMP."`.
  - `SEC_USER_AGENT unset → refused "EDGAR not configured"`.
  - `EDGAR 503, country US → accepted with the partial banner`.
  - `EDGAR 503, country CA → refused with the spec wording`.
  - `EDGAR 403 → unreachable and logged at error`.
  - `ECONNRESET → unreachable, with the partial banner for a US company`.
  - `malformed projection → unreachable, logged at error`.
  - `EDGAR 404 → refused no_sec_filer`.
  - `no CIK from profile or company_tickers → refused no_sec_filer`.
  - `blank profile cik, R2 copy expired, www.sec.gov 503 → unreachable, a US company accepted with the partial banner and cik null; never no_sec_filer`.
  - `cikForTicker('BRK-B') reads the cached company_tickers.json; an unknown ticker → null`.
  - `ciksForTickers of 20 tickers reads company_tickers.json from R2 once, and maps an unknown one to null`.
  - `reportedCurrency CAD → refused currency`.
  - `recent IPO with no statements takes the symbol-list currency`.
  - `recent IPO with no symbol-list row passes under the IPO label only`.
  - `a 40-F 4 years ago refuses`, and `6 years ago passes`.
  - `a 6022 filer gets companyType bank`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-security.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Resolve a symbol and apply the universe rule`.

### Task 12: `statements.ts`, part 1: the zero rule, signs and semi-annual detection

> **Decision 55 (2026-12-31).** The zero rule's "debt lines" and the "Fields no code may read" bullet below still name FMP's `shortTermDebt` and `longTermDebt`. B4 no longer reads them, and Task 6c's amendment settles what takes their place here (Global Constraints).

**Files:**

- Create `api/_lib/stocks/statement-fields.ts` and `api/_lib/stocks/statements.ts`
- Test: `api/__tests__/stocks-statements.test.ts`

**Interfaces:**

```ts
// statement-fields.ts: the lists the rules read
export const GOING_CONCERN_FIELDS: readonly string[]; // revenue, totalAssets, weightedAverageShsOutDil, weightedAverageShsOut, netCashProvidedByOperatingActivities, totalLiabilities
export const OFTEN_ZERO_FIELDS: readonly string[]; // goodwill, intangibleAssets, preferredStock, minorityInterest, researchAndDevelopmentExpenses, commonStockRepurchased, commonDividendsPaid, preferredDividendsPaid, inventory, shortTermDebt, longTermDebt, longTermInvestments, totalInvestments, acquisitionsNet
// As found, Phase 0: stockBasedCompensation is out (WMT's and JPM's 0 in every record is false), capitalLeaseObligations* are out (never read),
// totalInvestments is in (WMT's 0 is real: cashAndShortTermInvestments equals cash)
export const FINANCIAL_NA_FIELDS: readonly string[]; // costOfRevenue, grossProfit, operatingIncome, totalCurrentAssets, totalCurrentLiabilities
export const NO_CLASSIFIED_BALANCE_SHEET: readonly CompanyType[]; // bank, insurer, lender_broker, reit (catalog finding 3; §18)
export const OUTFLOW_SIGN: Readonly<Record<string, 1 | -1>>; // As found, Phase 0 (the owner kept these, 2026-12-19):
// capitalExpenditure −1, investmentsInPropertyPlantAndEquipment −1, commonDividendsPaid −1, netDividendsPaid −1,
// preferredDividendsPaid −1 (FMP's 0 everywhere hid its sign; assumed as commonDividendsPaid), commonStockRepurchased −1,
// acquisitionsNet −1 (a signed net: + after a net cash inflow, so it reads negative), incomeTaxesPaid +1 (a net refund stays negative),
// interestPaid +1. 6.12's debt repayments (Phase 2) have no FMP field seen yet
export const FLOW_STATEMENT_FIELDS: readonly string[]; // every income-statement and cash-flow field the catalog reads, by its stored name (cfInventory, cfNetIncome, …): the fields the Q4 rule covers
// OFTEN_ZERO_FIELDS' inventory is the BS balance; the CF change is cfInventory, which isn't in the list
// statements.ts
export interface RawStatementSet {
  income: unknown[];
  balance: unknown[];
  cashFlow: unknown[];
} // one period kind, FMP records
export interface NormalizedStatements {
  annual: StatementPeriod[];
  quarterly: StatementPeriod[];
  semiAnnual: boolean;
  notes: string[];
  refiled: RefiledSet; // B18 (Task 7's type): normalizeStatements sets { figures: [], filings: [], notChecked: [] }; Tasks 13b and 13c add to it
}
export function normalizeStatements(
  annual: RawStatementSet,
  quarter: RawStatementSet,
  companyType: CompanyType,
  opts: { filesTenQ: boolean }, // EDGAR's projection has a 10-Q; true when EDGAR is unavailable, since Phase 1 accepts only US filers
): NormalizedStatements;
```

**Behaviour:**

- **Records.** Each statement's records go through `partitionRecords` (Task 2). The good ones are joined per period on `date` and `period`, and periods are ordered oldest first.
- **Names two statements share.** FMP reuses four value-field names across statements, with different meanings (Phase 0 probe output, the same four for WMT, AAPL and KO):
  - `inventory` and `accountsReceivables` are the balance in `BS` but the period's change in `CF` (WMT FY2026: 58,851M and −1,443M).
  - `netIncome` is to common in `IS` but includes the noncontrolling interest in `CF` (WMT: 21,893M and 22,270M).
  - `depreciationAndAmortization` is in both `IS` and `CF`.
  - So the join never lets one overwrite another. `IS` and `BS` fields keep FMP's names. A `CF` field whose name also appears in `IS` or `BS` is stored with a `cf` prefix: `cfInventory`, `cfAccountsReceivables`, `cfNetIncome`, `cfDepreciationAndAmortization`. A `BS` field whose name also appears in `IS` gets a `bs` prefix (none today).
  - The rule goes by name, not a fixed list. A collision beyond these four is prefixed the same way, and `notes` gets `"FMP's {statement} {field} also appears in another statement; stored as {prefixed}"`.
  - A row reads the statement its catalog Inputs cell names: `CF` `netIncome` is `cfNetIncome` (3.7), and B8's D&A "from the cash-flow statement" is `cfDepreciationAndAmortization`. `IS` `netIncome` stays `netIncome` (B2's EPS, 1.1, 3.3).
- **Duplicates.** When two records share `date` and `period`, the one with the later `acceptedDate` wins (FMP's restatement), and `notes` gets `"FMP sent two {period} {date} records; kept the later filing"`.
- **Fields no code may read.** `capitalLeaseObligations`, `capitalLeaseObligationsCurrent`, `capitalLeaseObligationsNonCurrent`, `totalDebt` and `netDebt` are left out of `values`: each holds operating leases (Global Constraints). The zero rule's "debt lines" are `shortTermDebt` and `longTermDebt`.
- **Fields that don't exist for the type.** For a company type in `NO_CLASSIFIED_BALANCE_SHEET`, every `FINANCIAL_NA_FIELDS` field is `na` ("n/a for {type}: no such line in its statements, catalog finding 3"), whatever FMP sends, zero or not. Catalog finding 3 says these lines "must not be attempted, whatever FMP's `totalCurrentAssets` or `ebit` show"; FMP fills them for banks with figures of its own. So a bank's gross margin (3.5), EBIT-margin stability (3.6), EBIT ÷ EV (1.13) and EBIT growth (5.1) are `na`, never a number. This runs before the zero rule. Probe 0.1 prints JPM's values, and As found records them.
- Every period passes the zero rule, not just the latest. The rule's cases:

| Field                                                                                                                               | A zero becomes                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A going-concern field                                                                                                               | `missing` ("reported as 0")                                                                                                                                  |
| `interestExpense` while debt lines sum above 0                                                                                      | `missing` ("0 while the company has debt")                                                                                                                   |
| `capitalExpenditure`, `depreciationAndAmortization` or `cfDepreciationAndAmortization` while `propertyPlantEquipmentNet` is above 0 | `missing`                                                                                                                                                    |
| `costOfRevenue`, when `grossProfit` equals `revenue` for a non-financial company                                                    | `missing`                                                                                                                                                    |
| `shortTermInvestments`, checked against the total                                                                                   | the value 0 when `cashAndShortTermInvestments` equals `cashAndCashEquivalents`; otherwise `missing`. A company with none keeps its net debt (B5) and EV (B6) |
| An often-zero field                                                                                                                 | the value 0                                                                                                                                                  |
| Any other field                                                                                                                     | `missing` ("reported as 0; unchecked"), as the catalog's source tag X says. A field joins `OFTEN_ZERO_FIELDS` only when a probe shows it holds real zeros    |

- **Malformed records.** A record `partitionRecords` puts in `invalid`, or one that lacks `acceptedDate`, `filingDate` or `reportedCurrency`, throws `FmpPayloadError` when its `date` falls within the latest 12 quarters or 3 fiscal years. An older one is dropped, and `notes` gets `"Dropped N malformed FMP records, the newest dated {date}"`. One bad 1996 record can't fail every lookup of an old company. A bad record with no readable `date` counts as recent.

- Outflows: an outflow value is multiplied by its `OUTFLOW_SIGN`, so every outflow is a positive amount. The net fields and the section totals keep "positive = cash in".
- **The Q4 rule** (As found, Phase 0; the owner approved it 2026-12-19). FMP derives a quarterly `Q4` flow value as the fiscal year's value minus the first nine months, so a false 0 in the FY record becomes a large false Q4. Apple's FY2026 `incomeTaxesPaid` is 0 at FMP, and its Q4 reads −26,555M; EDGAR has FY 34,588M and Q4 8,033M.
  - So for each `Q4` period and each `FLOW_STATEMENT_FIELDS` field: when the same `fiscalYear`'s `FY` period has that field `missing`, or there is no such `FY` period, the Q4 value is `missing` ("FMP derives Q4 from the FY figure, which is missing").
  - It runs after the zero rule, on both sets, every year. Balance-sheet fields are untouched: a Q4 balance is the year-end balance itself.
- **Semi-annual.** `semiAnnual` is true when the quarterly records of the last two fiscal years have only `Q2` and `Q4` and `opts.filesTenQ` is false. A 10-Q filer with those gaps isn't semi-annual: FMP is missing quarters. Its TTM figures are then `missing` ("FMP lacks {period} {fiscalYear}"), never half a year's figures doubled into a P/E.

- [ ] **Step 1: Write the failing tests,** one per case of the zero rule:
  - `Apple-style interestExpense 0 with debt → missing`;
  - `revenue 0 → missing`;
  - `capex 0 with PP&E → missing`;
  - `costOfRevenue 0 with gross = revenue, non-financial → missing`;
  - `bank costOfRevenue 0 → na`;
  - `a bank's operatingIncome of 5,000 and grossProfit = revenue → both na` (a nonzero value is na too);
  - `a lender_broker's and a REIT's totalCurrentAssets → na whatever its value`;
  - `goodwill 0 → 0`;
  - `the rule applies to an old period, not just the latest`.

  Then the rest:
  - one sign test per field in `OUTFLOW_SIGN`, e.g. a raw capex of −500 normalizes to +500;
  - `acquisitionsNet of +300 (a net cash inflow, as WMT, KO and TSM show) normalizes to −300`;
  - `incomeTaxesPaid of −1,512 (JPM 2025 Q3, a net refund) stays −1,512`;
  - `stockBasedCompensation 0 → missing "reported as 0; unchecked"` (WMT, JPM);
  - `totalInvestments 0 → 0`;
  - `Q4 rule: FY incomeTaxesPaid 0 → missing, so the Q4 of −26,555 is missing too` (the Apple case);
  - `Q4 rule: a Q4 whose FY value is present keeps its value; a Q4 balance-sheet field is untouched; a Q4 with no FY record is missing`;
  - `changeInWorkingCapital keeps its sign`;
  - `Q2 and Q4 only, filesTenQ false → semiAnnual`;
  - `Q2 and Q4 only, filesTenQ true → not semiAnnual, and a note names the missing quarters`;
  - `periods are joined on date and period, oldest first`;
  - `WMT FY2026: BS inventory 58,851 and CF inventory −1,443 → values.inventory 58,851 and values.cfInventory −1,443`;
  - `IS netIncome 21,893 and CF netIncome 22,270 → netIncome 21,893 and cfNetIncome 22,270, whichever statement is joined last`;
  - `a CF field named like a BS field that isn't one of the four is stored with the cf prefix, with the note`;
  - `a 0 in a field no list names → missing "reported as 0; unchecked"` (a general company's `accountPayables`);
  - `shortTermInvestments 0 with cashAndShortTermInvestments = cash → 0; with them differing → missing`;
  - `a malformed record in the last 12 quarters throws; an older one is dropped with the note`;
  - `two records for one period → the later acceptedDate wins, with the note`;
  - `a null researchAndDevelopmentExpenses in the latest quarter → missing "FMP sent no value", and nothing throws`;
  - `capitalLeaseObligations, capitalLeaseObligationsCurrent, capitalLeaseObligationsNonCurrent, totalDebt and netDebt are left out of every period's values`.

- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-statements.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Normalize FMP statements: zero rule, signs, Q4 rule, semi-annual`.

### Task 13: Splits, share classes and dividend payments

**Files:**

- Create `api/_lib/stocks/splits.ts` and `src/utils/stocks/share-classes.json`
- Modify `api/_lib/stocks/statements.ts`
- Test: `api/__tests__/stocks-splits.test.ts` and `api/__tests__/stocks-dividends.test.ts`

**Interfaces:**

```ts
export const SPLIT_JUMP_TOLERANCE = 0.2;
export const SPLIT_TEST_MIN_FACTOR = 1.5;
export interface SplitEvent {
  date: string;
  factor: number;
} // numerator ÷ denominator; 10 for NVDA 2024-06-10
export interface ShareRecord {
  key: string;
  acceptedDate: string;
  dilutedShares: number | null;
}
export interface SplitAdjustment {
  factorByKey: Record<string, number>;
  labels: string[];
}
export function detectSplitAdjustment(
  records: ShareRecord[], // one series: the annual records, or the quarterly ones, never both
  splits: SplitEvent[],
  todayShares: { count: number; asOf: string | null } | null,
  // FMP shares-float outstandingShares and its asOf (Task 24: the source filing's date, never FMP's daily stamp), before class conversion like the records at this step;
  // for a peer, { count: marketCap ÷ price, asOf: null }, since the screener doesn't say how current its count is
  today: string,
): SplitAdjustment;
export function adjustDividendPayments(
  payments: {
    date: string;
    dividend: number;
    declarationDate?: string | null;
    recordDate?: string | null;
    paymentDate?: string | null;
    frequency?: string | null;
  }[], // as FMP's schema passes them; an empty or missing date or frequency becomes null in the output
  splits: SplitEvent[],
  today: string, // a split still ahead of today adjusts only the declared payments on or after it (× its factor)
): DividendPayment[];
// statements.ts gains:
export function applyShareAdjustments(
  s: NormalizedStatements,
  adj: SplitAdjustment,
  classRatio: number | null,
): NormalizedStatements;
```

**The detection rule.** The signature doesn't determine it, so it is spelled out here. It runs once on the annual series and once on the quarterly series, because FMP can restate one and not the other. Over one merged list, an unrestated annual record next to restated quarters would look like a jump and multiply quarters already restated. The two results merge into one `factorByKey`, since keys don't overlap.

```text
splits: ignore date > today; keep |ln factor| ≥ ln 1.5 for the jump test; smaller factors → label
        "small split's adjustment unchecked" (unless As found 1a set a rule for them)
records: sorted by acceptedDate; pairs = adjacent (r[i], r[i+1]); after the last record filed before the split,
         the "after" side is the first record filed on or after the split date, else todayShares, but only when
         todayShares.asOf is on or after the split date. A count from before the split, or of unknown date, can't
         tell restated records from unrestated ones: with no record filed since the split, that is
         "split adjustment unchecked: no share count dated after the {date} split yet", nothing applied
for each split (oldest first):
  matches(pair) = ratio within 20% of factor AND |ln ratio − ln factor| < |ln ratio|
  noJump(pair)  = |ratio − 1| ≤ 0.2
  scan every pair whose later record was filed within 3 years before the split, plus the pair across it
  (the bound keeps an old merger that doubled the share count from matching a 2-for-1 split):
    the last pair that matches → every record at or before its earlier side gets × factor
    none matches and the pair across the split is noJump → already restated, nothing applied
    otherwise → label "split adjustment unchecked", nothing applied
```

**Share classes.** `share-classes.json` is `{ "BRK-B": { "ratio": 1500, "note": "Class B is 1/1,500 of a Class A share" } }`, with the BRK-A form as As found 1a decides. Every share count is multiplied by `ratio` when one applies.

**Which counts.** `applyShareAdjustments` scales every share count a period holds: `weightedAverageShsOut` and `weightedAverageShsOutDil`, but not Task 13c's EDGAR count, which applies its own splits and class ratio.

**Dividends.** `adjustDividendPayments` divides each payment dated before a split (one dated on or before today) by that split's factor, and multiplies a declared payment dated on or after a split still ahead of today by its factor, unless As found 1a says FMP's `dividend` is already adjusted. In that case it passes the payment through, and the test says why.

- [ ] **Step 1: Write the failing tests:**
  - `NVDA: quarters filed before 2024-06-10 with ~2.5B diluted shares then ~25B → earlier records × 10`.
  - `restated history (no jump at the split) → nothing applied`.
  - `WMT: FY ended 2024-01-31 filed 2024-03-15 already post-split; ordered by acceptedDate the jump falls between Q3 and the 10-K → earlier quarters × 3`.
  - `partial restatement: the jump sits two quarters before the split → only records before it × factor`.
  - `ratio 1.5 at a 2-for-1 → "split adjustment unchecked"`.
  - `a 3% stock dividend (factor 1.03) → "small split's adjustment unchecked", nothing applied`.
  - `a split dated after today is ignored`.
  - `a share-doubling merger 6 years before a restated 2-for-1 split doesn't match`.
  - `no record filed since the split → compares with today's shares when their asOf is after the split`.
  - `NVDA the day after a 10-for-1, statements unrestated and shares-float's source filing dated before the split (its asOf, Task 24) → "split adjustment unchecked", not "already restated"`.
  - `a peer's todayShares (asOf null) with no record since the split → unchecked`.
  - `quarterly records restated and annual ones not → only the annual records are adjusted`.
  - `both weighted averages are scaled`.
  - `BRK-B counts × 1,500`.
  - Dividends: `a $0.40 payment before a 10-for-1 → $0.04`, or the As found pass-through case; `declaration, record and payment dates and frequency pass through unchanged`; `an empty or missing declarationDate, recordDate, paymentDate or frequency → null`; `a split still ahead of today: payments before it stay as paid, and a declared payment dated on or after it is multiplied by its factor, onto today's basis (NVDA's $0.01 declared for 2024-06-11, read on 2024-06-01 → $0.10)`.
- [ ] **Step 2: Run them.** `npx vitest run api/__tests__/stocks-splits.test.ts api/__tests__/stocks-dividends.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement them.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Detect unadjusted splits, convert share classes, adjust payments`.

### Task 13b: EDGAR's finance-lease liability for each period

> **Decision 55 (2026-12-31).** This task's B4 rule, EDGAR's finance-lease liability added to FMP's debt lines, is superseded: B4 is built from the filing's own debt and lease tags. The lease fetch, the carry and the `missing` reasons stay. The rest is rewritten from Task 6c's results before this task starts (Global Constraints).

**Why.** B4 adds EDGAR's finance-lease liability to FMP's debt lines (Global Constraints). FMP's periods and EDGAR's facts don't line up one to one: EDGAR can trail a filing, has nothing before XBRL, and a CIK can be new (Task 4). This task decides each period's figure once, on the server, so the engine (Task 14) and the peers (Task 23) read one field.

**Files:**

- Create `api/_lib/stocks/finance-leases.ts` and `src/utils/stocks/refiled.ts` (B18's tolerance and EDGAR's two matching limits, below)
- Modify `api/_lib/stocks/edgar-client.ts` (the combined line, `AssetsCurrent` and every filing's value, below) and `src/utils/stocks/types.ts` (`NormalizedStatements` gains `currentAssetsReported`, under Task 7's shared-types rule), set in `api/_lib/stocks/statements.ts`
- Test: `api/__tests__/stocks-finance-leases.test.ts` and `src/__tests__/stocks/refiled.test.ts`; modify `api/__tests__/stocks-edgar-leases.test.ts`

**Interfaces:**

- **Consumes:** `FinanceLeaseFacts` (Task 4b); `NormalizedStatements` and `StatementPeriod` (Tasks 7 and 12).
- **Produces:**

```ts
// edgar-client.ts (amended 2026-12-21, owner Q2): scope 'full' also fetches the combined line
export const COMBINED_DEBT_LEASE_TAG = 'LongTermDebtAndCapitalLeaseObligations';
// FinanceLeaseFacts gains: combinedLineEnds: string[]; // the end dates of the CIK's combined-line facts, ascending; [] for scope 'recent'
// and (amended 2026-12-22) currentAssetsEnds: string[]; // the end dates of the CIK's AssetsCurrent facts, ascending, both scopes
// NormalizedStatements (Task 12) gains currentAssetsReported: boolean | null; normalizeStatements sets null
// the cache key becomes stocks:edgar:lease:v2:{cik}:{scope}, so a v1 copy without the field is never read as "no combined line"
// (amended 2026-12-25, spec decision 41) ConceptFact gains accn: string; // the kept fact's accession number, dashed
//   (normalizeAccession), in ConceptFactSchema too (projectFacts drops row.accn today); and versions: FiledValue[]; // one per
//   other filing (by accession) whose value for that end isn't exactly the kept one, oldest filed first; [] when every filing
//   agrees. Two filings that give the same other value are two versions: Task 15 merges equal reruns. An accession that gives
//   two values for one end gives no version for it, as getCoverShares treats two cover values; the fact kept is chosen as today.
//   The fact kept is still the one filed last. The client applies no tolerance: a share count compares only after Task 13c's
//   split rule. SharesOutstandingFacts' facts carry both fields, so the share cache becomes stocks:edgar:shares:v2:{cik}; the
//   lease cache's v2 above covers the lease facts
// (amended 2026-12-26, spec decision 42) FinanceLeaseFacts gains balanceSheetFilings: (FilingRef & { end: string })[];
//   for each Assets end, the first-filed fact's filing among the original 10-K, 10-KT and 10-Q forms (no /A): that period's
//   own filing, which Task 13d reads. Ascending by end, both scopes; an end whose only facts are amendments has none. The
//   lease cache's v2 covers it too, since Task 13b isn't live

// refiled.ts (B18)
export const FILING_TOLERANCE = { pct: 0.01, usd: 1_000_000 } as const; // the spec's parity tolerance; edgar-check.ts (P2) imports it
export const LEASE_MATCH_DAYS = 7;
export const EDGAR_LAG_DAYS = 200; // how far the newest period may run ahead of EDGAR's newest balance sheet
// (amended 2026-12-26) The two limits live here, not in finance-leases.ts: Task 14's building-blocks.ts, which runs in the
//   browser, reads EDGAR_LAG_DAYS, and src/ can't import from api/. finance-leases.ts, Task 13c and Task 13d import them
export function filedValuesDiffer(
  a: number,
  b: number,
  kind: 'usd' | 'other',
): boolean;
// true when |a − b| is above 1% of the larger |value| and, for 'usd' (a dollar total), above $1M. 'other' is a share
//   count or a per-share figure: 1% alone. Two zeros never differ
export function addRefiled(
  set: RefiledSet,
  figure: RefiledFigure,
  substitutes: { filing: FilingRef; substitute: RefiledSubstitute }[],
): RefiledSet;
// a new set: the figure appended unless its key is there, and each substitute put in its filing's entry (one per accession,
//   kept oldest filed first), with the figure's key in that entry's figures. A substitute for a field, set and date the entry
//   already holds is kept once, with both keys lists joined: the caller computes each with every fact that filing gives
//   another value

// finance-leases.ts (LEASE_MATCH_DAYS and EDGAR_LAG_DAYS come from refiled.ts, above)
export const LEASE_FACT_CARRY_DAYS = 380; // a fiscal year plus two weeks: a 53-week year is 371 days, and AAPL's Q3 is 273 days after its year-end lease fact
export function applyFinanceLeases(
  s: NormalizedStatements,
  leases: FinanceLeaseFacts | { unavailable: string }, // the reason, e.g. "EDGAR 503"
): NormalizedStatements; // sets values.financeLeaseLiability and sources.financeLeaseLiability on every period of both sets,
// and currentAssetsReported: true when currentAssetsEnds holds the newest balanceSheetEnds end, false when it doesn't, null when leases is unavailable or balanceSheetEnds is empty (an Assets 404, or a CIK with no filing yet)
```

**Why the carry.** Many filers tag the finance-lease liability only in the 10-K's lease note, while `Assets` is tagged every quarter. AAPL tags `FinanceLeaseLiability*` at fiscal year-ends only (1,230M at 2025-09-27, 1,456M at 2026-09-26), and `Assets` at every quarter end. So "a balance sheet with no lease line" doesn't mean "no leases": a quarter between two year-end facts takes the earlier one, labeled with its date. WMT tags every quarter and never needs the carry.

**The rule for one period P.** "At P" means the EDGAR `end` nearest P's `date`, within `LEASE_MATCH_DAYS`. A "lease fact" is any of `byTag`'s facts. The first case that holds decides:

| Case                                                                                                                                                                              | `financeLeaseLiability`                                                                                                       | `sources` entry                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| A lease fact at P                                                                                                                                                                 | `FinanceLeaseLiability`; else `…Current` + `…Noncurrent` (one absent counts 0); else the same two steps with the pre-842 tags | `"EDGAR {tags}, {end}"`                                                                                                      |
| No lease fact at P; the newest lease fact before P is at most `LEASE_FACT_CARRY_DAYS` earlier                                                                                     | that end's figure, by the row above. Any period, not just the newest: AAPL's Q1 to Q3, or a quarter EDGAR hasn't posted yet   | `"EDGAR {tags}, as of {end}; EDGAR has no {P date} figure"`                                                                  |
| No lease fact within `LEASE_FACT_CARRY_DAYS` before or after P, an `Assets` fact at P, and a `combinedLineEnds` end at P or at most `LEASE_FACT_CARRY_DAYS` before it (KO, CMCSA) | 0                                                                                                                             | `"EDGAR: finance leases reported inside the debt line (LongTermDebtAndCapitalLeaseObligations, {combined end}); none added"` |
| No lease fact within `LEASE_FACT_CARRY_DAYS` before or after P, and an `Assets` fact at P                                                                                         | 0                                                                                                                             | `"EDGAR: no finance-lease liability within a year of the {end} balance sheet"`                                               |
| EDGAR has no `Assets` at P yet: P is the newest period of its set, and the newest `Assets` end E is at most `EDGAR_LAG_DAYS` before it                                            | E's figure by the four rows above (a fact at E, a carry from before E, or 0)                                                  | `"{E's entry}; EDGAR has no {P date} figures yet"`                                                                           |
| Anything else: a period before XBRL, before a new CIK's first filing (XOM), a long EDGAR lag, or a lease fact only after P                                                        | `missing` ("EDGAR has no finance-lease figure for {P date}")                                                                  | none                                                                                                                         |
| `leases` is `{ unavailable }`                                                                                                                                                     | `missing` ("unavailable: EDGAR finance leases {reason}") on every period                                                      | none                                                                                                                         |

- With `{ unavailable }`, `notes` also gains `"EDGAR finance leases unavailable ({reason}); total debt, net debt and EV are unavailable"`.
- **Filings under another filer (amended 2026-12-27, spec decision 43; built in Task 13e, which adds `coFiled` and `leases.refused`).** The lag row is for a period no filer holds yet. With Task 13e's `coFiled` facts merged in, a period whose filing SEC files under the company's partnership has its own `Assets` fact and reads as any other. A refused period (a `leases.refused` entry whose `reportDate` is within `LEASE_MATCH_DAYS` of P) is decided before every row of the table: `missing` ("EDGAR's {form} for {P date} failed the check that it is the company's (Data tab)"), with no `sources` entry, so neither the carry row nor the lag row answers it with an older balance sheet's figure (owner, after the second spec review, 2026-12-27: "Missing now, labeled"). Its B4, B5 and B6 then read `missing` with that reason (Task 14).
- A lease fact after P with none at or before it means the filer may have had the lease at P and not tagged it, so it's `missing`, never 0.
- **A gap longer than the carry (owner, 2026-12-21).** COST has no lease fact between 2021-08-29 (1,052M) and 2024-09-01 (1,351M non-current), so its four balance sheets 2023-09-03 to 2024-05-12 fall to the "Anything else" row: `missing`, and total debt and the ratios built on it show `missing` with the reason. The owner chose this over carrying the 2021 figure or drawing a line between the two (spec As found, Phase 1a: SEC). `LEASE_FACT_CARRY_DAYS` stays 380.
- **The combined line (amended 2026-12-21, owner Q2).** KO has never tagged a lease fact and CMCSA's only one is dated 2019-01-01; both tag `LongTermDebtAndCapitalLeaseObligations` (KO 42,119M at 2025-12-31). Their leases sit inside the debt line, so they add 0 from the lease tags, and the note says so instead of "no finance-lease liability". It changes the label only: both rows give 0.
  - In `edgar-client.ts`, scope `full` makes one more request (8: the six lease tags, `Assets` and `COMBINED_DEBT_LEASE_TAG`; 9 with `AssetsCurrent`, below), projected as the other tags are (USD, the periodic forms, one fact per end), into `combinedLineEnds`. A 404 gives `[]`. Scope `recent` doesn't fetch it (4 requests, 5 with `AssetsCurrent`; `combinedLineEnds: []`): a peer's figure is 0 either way.
- **Current assets (amended 2026-12-22, catalog §18's fee-business rule).** Both scopes also request `us-gaap/AssetsCurrent` (9 requests for `full`, 5 for `recent`), projected as the other tags, into `currentAssetsEnds`; a 404 gives `[]`. FMP fills `totalCurrentAssets` with figures of its own for filers with no classified balance sheet (spec As found, JPM), so EDGAR decides whether a fee business has one (Task 14's `unclassifiedBalanceSheet`).
- **Already inside FMP's debt** (overtaken by decision 55: the stop fired and B4 no longer reads FMP's lines; kept for the record). If Task 6b's lease verdict finds filers whose FMP `shortTermDebt` or `longTermDebt` already holds their finance leases, that's a stop (Task 6b), not a case here. 12 of the 16 filers that tag finance leases separately also tag the combined line (As found, Phase 1a: SEC), so adding the lease figure could count it twice where FMP's debt is the combined line. Task 6b also checks that KO's and CMCSA's FMP debt holds the combined line.
- The rule reads no FMP lease field. A WMT-shaped period whose `capitalLeaseObligations*` (finance plus operating) differ from EDGAR's finance figure takes EDGAR's.
- **Filings that disagree (B18, amended 2026-12-25, spec decision 41).** Each lease fact the rule reads, at P or carried, whose `versions` hold a value that `filedValuesDiffer(…, 'usd')` from the fact kept becomes one `RefiledFigure`, keyed `{tag}:{end}`: `picked` the fact kept, `others` those versions. For each filing in `others`, every period that reads the fact (the period at its end, and each period carrying it) gets a substitute: that period's figure by the rule above with every lease fact this filing gives another value at that value, and the rest as kept. `addRefiled` puts them in `s.refiled`, so a filing that changes both the current and the non-current tag at one end gives one substitute per period, not two. Each such period's `sources` entry adds `"; the filings disagree (B18)"`. A 0 row reads no fact, so it has nothing to compare, and no lease facts at all adds no `notChecked` line (KO): unlike a share count, which the page reads from elsewhere when EDGAR has none (Task 13c), a lease line of 0 reads no figure. With `{ unavailable }`, `s.refiled.notChecked` gains `"finance leases: unavailable: EDGAR finance leases {reason}"`, so B18 never reads an unchecked part as agreeing (Task 14).

- [ ] **Step 1: Write the failing tests:**
  - `WMT 2026-01-31: 856 current + 5,905 non-current → 6,761, whatever FMP's lease fields say` (FMP's were 2,487 and 19,846).
  - `the total tag wins over current + noncurrent`.
  - `only the noncurrent tag at P → that value`.
  - `a 2017 period with only CapitalLeaseObligations* facts reads them`.
  - `an EDGAR end 3 days off FMP's date matches; 10 days off doesn't`.
  - `AAPL 2026-06-27: Assets at P, lease facts only at year-ends → 1,230 carried from 2025-09-27 (273 days), labeled as of that date, never 0`.
  - `a 53-week year: the last quarter before the next year-end, 365 days after the last lease fact → carried`.
  - `a lease fact 400 days before P, none after, and Assets at P → 0, with its source`.
  - `a lease fact 100 days after P, none at or before it, and Assets at P → missing, never 0`.
  - `no lease facts at all and Assets at P → 0, with its source`.
  - `KO-shaped: no lease facts, Assets and a combined-line fact at P → 0, "reported inside the debt line", never "no finance-lease liability"`.
  - `CMCSA-shaped: one lease fact 2,829 days before P, the combined line 90 days before P → 0, inside the debt line`.
  - `COST-shaped: lease facts 735 days before and 364 days after P, Assets at P → missing, never 0 and never the older figure`.
  - In `stocks-edgar-leases.test.ts`: `full fetches the six lease tags, Assets, the combined line and AssetsCurrent (9 requests); recent fetches the three ASC 842 tags, Assets and AssetsCurrent (5) and gives combinedLineEnds []`, `a 404 on AssetsCurrent gives currentAssetsEnds []`, `a 404 on the combined line gives []`, and `caches under stocks:edgar:lease:v2:{cik}:{scope}`; `balanceSheetFilings: an end first reported by its 10-Q and again as a comparative in the 10-K → the 10-Q, with its dashed accn, form and filed date; an end with only a 10-K/A fact → no entry; both scopes carry it; an Assets 404 → []`.
  - `WMT-shaped newest quarter missing from EDGAR, last lease fact 92 days earlier → carried, labeled as of its date`.
  - `newest quarter missing from EDGAR, no lease facts, newest Assets 92 days earlier → 0, labeled with that balance sheet's date; 250 days earlier → missing`.
  - `AAPL-shaped EDGAR lag: newest lease fact 2025-09-27, newest Assets 2026-06-27, P 2026-12-27 → 1,230 as of 2025-09-27 (E's carry), never 0`.
  - `an older quarter missing from EDGAR, no lease facts, no Assets at P → missing, never 0` (the lag case is only for the newest period of each set).
  - `an older quarter before a new CIK's first filing (pre-XBRL, or XOM's new CIK) → missing "EDGAR has no finance-lease figure for {date}"`.
  - `leases unavailable → every period missing "unavailable: EDGAR finance leases EDGAR 503", with the note`.
  - `currentAssetsReported: an AssetsCurrent fact at the newest Assets end → true; none → false; leases unavailable or no Assets end → null`.
  - B18: `a lease fact at P filed as 1,300M, then corrected to 1,230M (5.4%, $70M) → one figure keyed {tag}:{end}, picked 1,230M with its filing, one other; one filing entry whose substitute for P is 1,300M; the source ends "the filings disagree (B18)"`; `1,230M and 1,235M (0.4%) → refiled unchanged`; `a current + noncurrent pair whose noncurrent tag has a second version → the figure is the noncurrent fact, and the substitute is current as kept plus that version`; `one filing that gives both the current and the noncurrent tag other values → two figures, one filing entry, one substitute for P carrying both`; `a carried figure whose fact has a second version → substitutes for the fact's own period and each period carrying it, in one filing entry`; `no lease facts → refiled unchanged`; `leases unavailable → notChecked gains "finance leases: unavailable: EDGAR finance leases EDGAR 503", and no figures`.
  - In `refiled.test.ts`, `filedValuesDiffer`: `(2.70, 3.00, 'other')` true; `(2.79, 2.786, 'other')` false; `(1.0e9, 1.005e9, 'usd')` false; `(1.0e8, 1.05e8, 'usd')` true; `(1.0e7, 1.15e7, 'usd')` true (13%, $1.5M); `(5.0e6, 5.5e6, 'usd')` false (9% but only $0.5M); `(0, 0, 'usd')` false; `(−1.2e8, −1.3e8, 'usd')` true. `addRefiled`: `two figures from one filing → one filing entry listing both keys`; `the same figure added twice → listed once`; `filings stay oldest filed first whatever the order added`; `a second substitute for the same field, set and date from one filing → kept once, with both substitutes' keys`; `the input set is not changed`.
  - In `stocks-edgar-leases.test.ts`: `a fact filed 3.00 then corrected to 2.786 keeps 2.786 with versions [3.00, with its filing's form, filed date and dashed accession]` (the last filed wins, as before); `the same value in three filings → versions []`; `an other value given in two filings → two versions, one per filing, oldest first`; `an older accession giving two values for one end → no version from it`; `the kept fact carries its dashed accn, and an undashed accn is normalized`; `share facts carry versions and cache under stocks:edgar:shares:v2:{cik}`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-finance-leases.test.ts src/__tests__/stocks/refiled.test.ts api/__tests__/stocks-edgar-leases.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Fit EDGAR's finance leases to each statement period`.

---

### Task 13c: EDGAR's point-in-time share count for each period

**Why.** The owner's decision (2026-12-19; spec As found, Phase 0): a past period's share count is EDGAR's `CommonStockSharesOutstanding` at the period end, not FMP's weighted average over the period. BVPS history and past market caps then sit on the same basis as today's `shares-float` count. Apple at 2026-09-26: 14,532M outstanding, where the diluted weighted average is 14,720M.

**The cover-page backup (amended 2026-12-21, owner Q1: "Cover count as backup").** Task 6a found 8 of 17 single-class companies with no balance-sheet count in most quarters: WMT, KR, FDX, DAL, KO, VZ and T have 0 of 12, and NVDA has year-ends only. For each of them, the `dei:EntityCommonStockSharesOutstanding` cover count of the filing that first reported the balance sheet (matched by accession) exists for 12 of 12 quarters, all in the band, dated 0 to 55 days after the quarter end (spec As found, Phase 1a: SEC). So a period with no balance-sheet count takes that cover count, labeled with its own date. A period with neither still falls back to the weighted average (Task 14).

**Files:**

- Create `api/_lib/stocks/point-in-time-shares.ts`
- Modify `api/_lib/stocks/edgar-client.ts` (`getCoverShareFacts`)
- Test: `api/__tests__/stocks-point-in-time-shares.test.ts` and `api/__tests__/stocks-edgar-cover-shares.test.ts`

**Interfaces:**

- **Consumes:** `SharesOutstandingFacts` (Task 4b); `NormalizedStatements` after `applyShareAdjustments` (Task 13); `SplitEvent` (Task 13); `LEASE_MATCH_DAYS` and `FinanceLeaseFacts`' `balanceSheetFilings` (Task 13b).
- **Produces:**

```ts
// edgar-client.ts
export interface CoverShareFact {
  periodEnd: string; // the balance-sheet end its filing first reported
  asOf: string; // the cover page's own date: the dei fact's end
  value: number;
  form: string;
  filed: string;
}
export interface CoverShareFacts {
  cik: string;
  facts: CoverShareFact[]; // one per periodEnd, ascending; [] when the CIK has no all-class cover count
  fetchedAt: string;
}
export async function getCoverShareFacts(
  cik: string,
  balanceSheetFilings: FinanceLeaseFacts['balanceSheetFilings'], // the same lookup's lease facts' (Task 13b): each Assets end's own filing
  newestFilingDate?: string, // as getFinanceLeaseFacts
): Promise<CoverShareFacts>; // the subject only, like getSharesOutstandingFacts

// point-in-time-shares.ts
export const PIT_SHARES_BAND = [0.75, 1.33] as const; // a count must sit within this multiple of the period's split-adjusted diluted weighted average
export const COVER_MAX_LAG_DAYS = 100; // the longest cover date seen was 55 days after its quarter end; the SEC's latest 10-K deadline is 90 days
export function applyPointInTimeShares(
  s: NormalizedStatements, // split-adjusted and class-converted (Task 13)
  facts: SharesOutstandingFacts | { unavailable: string },
  cover: CoverShareFacts | { unavailable: string },
  splits: SplitEvent[],
  classRatio: number | null, // share-classes.json's ratio for the quoted class; null for a single-class filer
): NormalizedStatements; // sets values.sharesOutstandingPit and sources.sharesOutstandingPit on every period of both sets
```

**The rule for one period P.** "At P" means the fact whose `end` (for a cover fact, its `periodEnd`) is nearest P's `date`, within `LEASE_MATCH_DAYS`. The first case that holds decides:

| Case                                                                                                                                               | `sharesOutstandingPit`                                                                    | `sources` entry                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `classRatio` is set and isn't 1 (BRK)                                                                                                              | `missing` ("EDGAR's count mixes share classes; weighted average used")                    | none                                                                                                             |
| A balance-sheet fact at P (`facts` isn't `{ unavailable }`)                                                                                        | its value × the factor of every split dated after the fact's `filed` date                 | `"EDGAR CommonStockSharesOutstanding, {end}"`, plus `", × {factor} for the {date} split"` for each split applied |
| No balance-sheet fact at P; a cover fact at P whose `asOf` is at most `COVER_MAX_LAG_DAYS` after its `periodEnd` (`cover` isn't `{ unavailable }`) | its value × the factor of every split dated after its `asOf`                              | `"EDGAR cover-page count as of {asOf}, from the {form} for {periodEnd}"`, plus the split text above              |
| `facts` or `cover` is `{ unavailable }`                                                                                                            | `missing` ("unavailable: EDGAR share counts {reason}"; with both, the first one's reason) | none                                                                                                             |
| Anything else                                                                                                                                      | `missing` ("EDGAR has no share count for {P date}")                                       | none                                                                                                             |

- **Why "after `filed`".** A filing states its share counts on the basis in force when it was filed (SEC Staff Accounting Bulletin Topic 4C restates them for a split before issuance), and the fact filed last wins (Task 4b). So only a split after that filing is missing from the count.
- **Why "after `asOf`" for a cover count.** The cover page states the shares outstanding on its own date, not on the balance-sheet basis, so a split between the quarter end and that date is already in it. WMT's FY2024 10-K: the 3-for-1 split took effect 2024-02-26 and the cover is as of 2024-03-13, so the count is post-split and isn't multiplied again.
- **Why the cover's own date in the label.** The cover count is 0 to 55 days newer than the balance sheet, so a buyback in between shows in it. The label says so rather than passing it off as the period-end count (the owner's wording: "labeled with its own as-of date").
- **`getCoverShareFacts`** (amended 2026-12-27: its own `Assets` request is dropped, since Task 13b's lease facts already fetch `Assets`). One request through `acquireEdgarSlot`: `dei/EntityCommonStockSharesOutstanding` (`units.shares`), kept to the periodic forms (`FACT_FORMS`) and instant facts. Each `balanceSheetFilings` entry gives the accession of the original filing that first reported that balance sheet. A cover row whose `normalizeAccession(accn)` is one of those maps to that end; one accession with two different cover values gives no fact for that end, as in `getCoverShares`. Redis `stocks:edgar:cover:v1:{cik}` holds the cover rows kept (accession, end, value, form, filed), not the mapped facts, so each call maps them on its own `balanceSheetFilings` and a newer lease copy never meets an older mapping; the share facts' freshness, refetch-after-a-new-filing, stale-copy and error rules apply. A 404 gives `facts: []`. It is the probe's own method (`coverageFiler` in `scripts/_probe-stocks-sec-1a.ts`), which found XOM's new CIK reporting its 2025-12-31 balance sheet first in a 10-Q dated 181 days later; `COVER_MAX_LAG_DAYS` keeps such a count out.
- **The band check.** An `ok` count outside `PIT_SHARES_BAND` × P's `weightedAverageShsOutDil` becomes `missing` ("EDGAR's count differs from the weighted average by {x}%"), and `notes` gains one line naming those periods. It catches a one-class count, a unit error, and a split the row above missed. When P's weighted average is itself missing, the count stands, and its source ends `"; unchecked: no weighted average"`.
- The band check covers cover counts too: WMT's 12 cover counts sit in the band once the split rule is applied (As found, Phase 1a: SEC).
- **No carry.** A period with no fact of its own falls back to its weighted average (Task 14), never an older count: unlike a lease balance, a share count moves every quarter with buybacks. A cover count isn't a carry: it comes from the filing that reported P's own balance sheet.
- **Filings that disagree (B18, amended 2026-12-25).** A balance-sheet fact at P compares each of its `versions`, multiplied by the factor of every split dated after that version's own `filed` date (the rule above), with the kept count. Each version that `filedValuesDiffer(…, 'other')` from it and sits inside `PIT_SHARES_BAND` is an `others` entry of one `RefiledFigure` for the fact, keyed `CommonStockSharesOutstanding:{end}`, with `picked` the kept count as computed. Its filing's substitutes cover every period that reads the fact: a fiscal year and its Q4 share one balance-sheet end, so each gets one. `addRefiled` (Task 13b) merges them with Task 13b's, so a filing that changes a lease figure and a share count is one filing entry, and one rerun. A version outside the band isn't an `others` entry: `notes` gains a line naming it, as the band check does for a kept count. When the kept count itself fails the band, the period is `missing` as before, and its versions aren't read. A cover count has no versions: it's read from one filing. `s.refiled.notChecked` gains `"share counts: {reason}"` when the facts are `{ unavailable }` (`"unavailable: EDGAR share counts {reason}"`), when `classRatio` is set and isn't 1 (`"EDGAR's count mixes share classes"`), or when the facts are `[]` (`"EDGAR has no CommonStockSharesOutstanding facts"`).

- [ ] **Step 1: Write the failing tests:**
  - `AAPL 2026-09-26: a fact of 14,532.3M at P → 14,532.3M, with the EDGAR source`.
  - `NVDA-shaped: 2,460M at 2024-04-28, filed 2024-05-29, then a 10-for-1 split on 2024-06-10 → 24,600M, with the split in the source`.
  - `a count from a filing made after the split (a restated comparative) is not multiplied again`.
  - `no fact within 7 days of P → missing "EDGAR has no share count for {date}", and no older count is carried`.
  - `a GOOGL-shaped fact at 0.5× the period's diluted weighted average → missing with the 50% gap, and a note`.
  - `P's weighted average missing → the count stands, labeled unchecked`.
  - `BRK-B (class ratio 1,500) → every period missing "EDGAR's count mixes share classes"`.
  - `facts and cover unavailable → every period missing "unavailable: EDGAR share counts EDGAR 503"`.
  - `facts [] (a 404) and cover [] → every period missing "EDGAR has no share count for {date}"`.
  - `WMT-shaped: no balance-sheet fact at P, a cover fact for P as of 33 days later → that count, labeled "EDGAR cover-page count as of {asOf}, from the 10-Q for {P}"`.
  - `a balance-sheet fact at P wins over the cover fact for P`.
  - `WMT FY2024: cover as of 2024-03-13, after the 3-for-1 split of 2024-02-26 → not multiplied; a 2-for-1 split dated after the as-of date → × 2, in the source`.
  - `a cover fact dated 181 days after its periodEnd (XOM-shaped) → not used: missing "EDGAR has no share count for {date}"`.
  - `a cover count at 0.5× the diluted weighted average → missing with the gap, and the note`.
  - `facts unavailable, a cover fact for P → the cover count; facts unavailable, no cover fact for P → missing "unavailable: …"`.
  - B18: `NVDA-shaped: 2,464M filed before the 10-for-1 split and 24,643M filed after → split-adjusted 24,640M, within 1%: no refiled entry`; `a count filed as 3,700M, then 3,741M in a later 10-K (1.1%) → an entry for sharesOutstandingPit at P with picked 3,741M and one other`; `a version at 10× the weighted average → no others entry, a note names it`; `a kept count outside the band → missing, versions not read, no entry`; `a cover count → never an entry`; `a fiscal year-end count with a differing version → substitutes for the FY period and its Q4, in one filing entry`; `statements from applyFinanceLeases whose refiled holds a lease figure from filing F, and a differing share count from F → one filing entry for F with both figures`; `BRK-B → notChecked gains "share counts: EDGAR's count mixes share classes"`; `facts unavailable → "share counts: unavailable: EDGAR share counts EDGAR 503"`; `facts [] → "share counts: EDGAR has no CommonStockSharesOutstanding facts"`.
  - In `stocks-edgar-cover-shares.test.ts`: `maps each cover row to the Assets end its accession first reported, matching dashed and undashed accessions`; `a cover row from a later filing of the same end (a 10-K comparative or an amendment) is not that end's`; `two values under one accession → no fact for that end`; `drops 8-K and S-1 rows`; `a 404 → facts []`; `caches under stocks:edgar:cover:v1:{cik} and serves a copy under 24 h old`; `refetches after a newer filing, and serves the old copy when the refetch gets a 503`; `a 503 with no cached copy throws EdgarHttpError 503`; `throws EdgarNotConfiguredError before fetching`; `one request, through acquireEdgarSlot, and no Assets request`; `a cached copy maps its rows on the call's balanceSheetFilings, so an end added to them since the copy was cached is mapped`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-point-in-time-shares.test.ts api/__tests__/stocks-edgar-cover-shares.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Fit EDGAR's share counts to each statement period`. (1b lands after Task 13e.)

### Task 13d: A REIT's property-sale gains and real-estate impairments for each period

**Why.** Spec decision 42 (owner, 2026-12-26; rules revised after the spec review the same day): a REIT's FFO (catalog 7.20) shows from Phase 1, for the REIT and its peers. FFO takes property-sale gains out of net income and adds real-estate impairments back. FMP has no field for either, so they come from EDGAR and are fitted to each FMP period on the server, as the finance leases are (Task 13b). They are flows, not balances: a fact has a `start` as well as an `end`, and a fourth quarter is seldom tagged on its own. The rules below are the spec's "How decision 42 works"; their evidence is the spec's As found, "REIT gains and impairments". The owner took the defaults of the spec's open questions 9 to 13 (2026-12-26). From Phase 3, `reit-ffo.ts` and Task 14's FFO part are owner reads (open question 13); in Phase 1 they ship without a hold, since no trade number reads them.

**Files:**

- Create `api/_lib/stocks/reit-ffo.ts`
- Modify `api/_lib/stocks/edgar-client.ts` (`getReitFlowFacts`) and `src/utils/stocks/types.ts` (`RefiledField` gains two names and `NormalizedStatements` gains `reitPostedThrough`, under Task 7's shared-types rule)
- Test: `api/__tests__/stocks-reit-ffo.test.ts` and `api/__tests__/stocks-edgar-reit-flows.test.ts`

**Interfaces:**

- **Consumes:** `FACT_FORMS`, `normalizeAccession`, `acquireEdgarSlot` and the lease facts' cache rules (Task 4b); `FinanceLeaseFacts` with its `balanceSheetFilings`, `FiledValue`, `filedValuesDiffer`, `addRefiled`, `LEASE_MATCH_DAYS` and `EDGAR_LAG_DAYS` (Task 13b); `NormalizedStatements` (Tasks 7 and 12).
- **Produces:**

```ts
// edgar-client.ts
export const REIT_GAIN_TAGS = [
  'GainLossOnSaleOfProperties',
  'GainLossOnSaleOfPropertiesNetOfApplicableIncomeTaxes',
  'GainLossOnSaleOfPropertiesBeforeApplicableIncomeTaxes',
  'GainsLossesOnSalesOfInvestmentRealEstate',
  'GainLossOnDispositionOfAssets',
  'GainLossOnDispositionOfAssets1',
  'GainLossOnSaleOfPropertyPlantEquipment',
  'DisposalGroupNotDiscontinuedOperationGainLossOnDisposal',
] as const; // spec decision 42's order, for scope 'full' (the REIT itself)
export const REIT_GAIN_TAGS_RECENT = [
  'GainLossOnSaleOfProperties',
  'GainsLossesOnSalesOfInvestmentRealEstate',
  'GainLossOnDispositionOfAssets',
  'GainLossOnDispositionOfAssets1',
  'GainLossOnSaleOfPropertyPlantEquipment',
] as const; // scope 'recent' (a peer): the 25 REITs last used the other three for 2019 to 2021
export const REIT_IMPAIRMENT_TAGS = ['ImpairmentOfRealEstate', 'AssetImpairmentCharges'] as const;
export interface FlowFact {
  start: string;
  end: string;
  value: number; // the first filing's value, its sign as filed: a gain positive, a loss negative
  form: string;
  filed: string;
  accn: string; // dashed (normalizeAccession)
  versions: FiledValue[]; // the later filings' values for the same start and end, in Task 13b's shape; here the fact kept is the first filed
  accns: string[]; // every accession that gave this start and end a fact, whatever its value, oldest filed first
}
export interface ReitFlowFacts {
  cik: string;
  scope: 'full' | 'recent';
  byTag: Record<string, FlowFact[]>; // one fact per (start, end), ascending by end, then start; a tag the CIK never reported is []
  fetchedAt: string;
}
export async function getReitFlowFacts(
  cik: string,
  scope: 'full' | 'recent', // 'full' for a REIT subject (Task 24), 'recent' for each REIT peer of a REIT subject (Task 23)
  freshness: {
    newestFilingDate?: string; // as getFinanceLeaseFacts; a peer passes none
    notBefore: string; // the same lookup's lease facts' fetchedAt: a cached gains copy fetched before it is fetched again
  },
): Promise<ReitFlowFacts>;

// types.ts: NormalizedStatements (Task 12) gains reitPostedThrough: string | null; normalizeStatements sets null

// reit-ffo.ts
export const FLOW_LENGTH_DAYS = { quarter: [80, 100], half: [170, 195], nine: [260, 285], year: [350, 380] } as const; // a 13- or 14-week quarter and a 52- or 53-week year fit
export function applyReitFlows(
  s: NormalizedStatements,
  facts: ReitFlowFacts | { unavailable: string }, // the reason, e.g. "EDGAR 503"
  leases: FinanceLeaseFacts | { unavailable: string }, // the same lookup's lease facts (Task 4b): each period's own filing
): NormalizedStatements; // sets values.propertySaleGains and values.realEstateImpairments, with their sources, on every
// period of both sets, and reitPostedThrough: the date of the newest quarterly period whose own filing EDGAR has posted;
// null when either argument is unavailable or EDGAR has posted none
```

**The client.** One request per tag through `acquireEdgarSlot`, from `units.USD`, kept to `FACT_FORMS` and to facts with a `start` (the lease projection drops those): 10 for `full` (`REIT_GAIN_TAGS` and `REIT_IMPAIRMENT_TAGS`), 7 for `recent` (`REIT_GAIN_TAGS_RECENT` and the impairment tags). One fact per `(start, end)`: the one filed first wins, with that filing's `form`, `filed` and `accn`, and `versions` hold the later filings' values, built as Task 13b builds them (spec decision 42, after its second review: a later 10-Q's comparative can restate a year to date or flip its sign, CPT's nine months of 2025 +132.9M and then −132.9M, and a quarter worked out from two to-date facts must not mix the two; B18 reruns on the later values). `accns` keeps every accession that gave that start and end any value, a comparative included, since the blank rule below asks whether a filing carried the line. A 404 gives `[]` for that tag, not an error. Redis `stocks:edgar:reit:v1:{cik}:{scope}`, with the lease facts' freshness, refetch-after-a-new-filing, stale-copy, Zod-on-read and error rules (Task 4b): a malformed body, or a failure with no copy to serve, throws. A cached copy whose `fetchedAt` is before `freshness.notBefore` is fetched again, as one older than a new filing is, and when that refetch fails the older copy is served, as a stale copy is.

**A period's own filing.** For a period P, the `leases.balanceSheetFilings` entry whose `end` is within `LEASE_MATCH_DAYS` of P's `date` (Task 13b: the first original 10-K, 10-KT or 10-Q with an `Assets` fact there). P is unposted when it has no own filing and its `date` is after the newest `balanceSheetFilings` end, or when its own filing was filed on or after the gains copy's `fetchedAt` date (an older copy served after a failed refetch can't hold it). An unposted P gets both values `missing` ("EDGAR hasn't posted the {form} for {P date} yet", or for the second case "EDGAR's REIT gains are from {fetchedAt date}, before the {form} for {P date}"; `form` 10-K for a fiscal year or a fourth quarter, 10-Q otherwise) and no rule below runs. `reitPostedThrough` is the newest quarterly period's `date` that has an own filing and isn't unposted. With Task 13e's `coFiled` facts merged into the lease facts (amended 2026-12-27, spec decision 43; built in Task 13e, which adds `coFiled` and `leases.refused`), a period whose filing SEC files under the company's partnership has its own filing, so "unposted" is left for a filing no filer holds yet, or one that fails Task 13e's check. For the second, an unposted P with a `leases.refused` entry within `LEASE_MATCH_DAYS` of its `date`, both values read `missing` ("EDGAR's {form} for {P date} failed the check that it is the company's (Data tab)"), and `reitRefused` is the earliest such quarter after `reitPostedThrough`, as `{ form, date }`, else null (Task 13e; spec open question 15). A P with an own filing is never refused this way, whatever other filing lists the company.

**One tag's value for P.** A fact "ends at P" when its `end` is within `LEASE_MATCH_DAYS` of P's `date`. Its length is `end − start` in days, read against `FLOW_LENGTH_DAYS`. Two facts share a start when their starts are within `LEASE_MATCH_DAYS`. For one tag, P's value is the first rule that gives one:

| Rule | P | Value | `sources` entry |
| --- | --- | --- | --- |
| Its own fact | a fiscal year or a quarter | the tag's year-long or quarter-long fact that ends at P | `"EDGAR {tag}, {start} to {end}"` |
| To date less to date | a second, third or fourth quarter | the tag's six-, nine- or twelve-month fact ending at P, less the same tag's three-, six- or nine-month fact from the same start ending at the quarter before. That earlier figure counts as 0 only when every quarter from the fiscal year's start to the quarter before reads 0: for a gain, by the blank rule; for an impairment, because neither tag has a fact of any length ending at it. Otherwise this tag gives P nothing | `"EDGAR {tag}, {n} months to {end} less {m} months to {end'}"`, or `"…less nothing tagged to {end'}"` |

So one tag's year is never reduced by another tag's nine months (CPT's 2024 impairment: the year under both tags in its 10-K, the nine months under the second only; its four quarters sum to $41.0M, not $82.0M).

**The gain for P.** Each tag of the scope's list gives P its value or nothing. Tags are never added together.

- **One value, or several within the parity tolerance** (`filedValuesDiffer(…, 'usd')` false against the first): the first tag's.
- **Two non-zero values that differ by the tolerance and in sign:** `missing` with the reason `"disputed: {tag} {value} vs {tag} {value}"`, which Task 7's `missing` turns into state `disputed` (CPT's third quarter of 2026: 973.5M and −1,109.7M).
- **Otherwise** (they differ, with one sign, or one is 0): the highest value, the bigger gain or the smaller loss (a 0 beside a loss is 0). FFO subtracts it, so the choice never makes FFO read high. It is sourced with its rule and `"; {other tag} gives {value}: the higher is taken out"` for each other (ESS's 2016: 14.0M under the first tag and 154.6M under the fourth → 154.6M; AVB's 2025: 340M and 336M → 340M, never 676M; −10M and −50M → −10M).
- **No tag gives P a value, but a gain fact of some length ends at P:** `missing` ("the gain for {P date} can't be split out of {n} months to date"). A to-date figure holds a gain that may fall in P, so 0 would be wrong.
- **The blank rule.** No gain fact of the scope ends at P, and all of these hold:
  1. P has an own filing O;
  2. some tag of the scope has a fact whose `accns` hold O's `accn`, ending within `LEASE_MATCH_DAYS` of P's `date` a year earlier, year-long for a fiscal year, and quarter-, half- or nine-month for a quarter;
  3. no tag of the scope has a fact starting on or after P's fiscal-year start and ending at an earlier quarter of that year (for a fiscal year, its first three quarters) whose `value` or a `versions` value is non-zero. A REIT that sold something earlier in the year still shows its to-date total, so a blank at the year or at a later quarter isn't a 0; with such a fact, P is `missing`.

  Then `0`, sourced `"no gain tagged for {P date}; its {O.form} filed {O.filed} tags {tag} for {year-ago end}: read as 0"`. HST's 2024 reads 0 this way; VTR's 2022 doesn't, since its 10-K tags the line only for 2020, two years back.
- **Anything else:** `missing` ("no property-sale gain tagged for {P date}: FFO can't take it out"). PLD's recent periods tag none of the tags, so they are `missing`.

**The impairment for P.** The first tag of `REIT_IMPAIRMENT_TAGS` that gives P a value; either tag's source adds `"; may include assets other than real estate"`, since Realty Income's `ImpairmentOfRealEstate` holds its whole provision (spec, "How decision 42 works"; owner, 2026-12-26). The two aren't nested (DLR's 2017: 29.0M and 3.1M), so the second is never added to the first. A negative value reads `0`, sourced `"EDGAR's {tag} for {P date} is negative ({value}), so nothing is added back"`. No value: `0`, sourced `"no real-estate impairment that can be worked out for {P date}: read as 0"`. A missing add-back makes FFO read low, never high.

**When EDGAR fails.** With `facts` or `leases` `{ unavailable }`, both values are `missing` on every period ("unavailable: EDGAR REIT gains {reason}", or "unavailable: EDGAR balance sheets {reason}" for the lease facts), `reitPostedThrough` is null, and `notes` gains `"EDGAR REIT gains and impairments unavailable ({reason}); FFO is unavailable"`. Without the lease facts no period's own filing is known, so neither the blank rule nor Task 14's lag rule can run.

**Filings that disagree (B18, spec decision 41).** Each fact a rule read whose `versions` hold a value that `filedValuesDiffer(…, 'usd')` from the kept one becomes one `RefiledFigure`, keyed `{tag}:{start}:{end}`, `picked` the fact kept and `others` those versions. Each filing in `others` gives a substitute for every period that read the fact (a fourth quarter reads the twelve-month fact and the nine-month one), worked out by the same rules, the comparison of tags included, with that filing's value for every fact it gives another value and the rest as kept. `addRefiled` merges them with Task 13b's and 13c's, so one filing is one rerun. `{ unavailable }` adds `"REIT gains and impairments: unavailable: {reason}"` to `notChecked`.

`applyReitFlows` doesn't read the company type: Task 24 calls it for a REIT only, and Task 23 for a REIT subject's REIT-industry peers. For every other company the two values stay absent, `reitPostedThrough` stays null (`normalizeStatements` sets it), and Task 14's `ffo` is `na`.

- [ ] **Step 1: Write the failing tests:**
  - `O-shaped: a year-long GainLossOnSaleOfProperties fact at the fiscal year end → that value, with its source`.
  - `two tags within the tolerance (340M and 339M) → the first tag's, with no second name in the source`.
  - `AVB-shaped: 340M under the first tag and 336M under the fourth → 340M, the higher, its source naming both; never 676M`.
  - `ESS-shaped 2016: 14.0M under the first tag and 154.6M under the fourth → 154.6M, the higher, its source naming both`.
  - `two losses, −10M under the first tag and −50M under the fourth → −10M, never −50M`; `0 under one tag and −12M under another → 0`.
  - `CPT-shaped: 973.5M under one tag and −1,109.7M under another → missing "disputed: …", and Task 7's missing gives state disputed`.
  - `0 under one tag and 12M under another → 12M`.
  - `DLR-shaped: no first to fourth tag, the fifth and seventh with the same value → the fifth's`.
  - `a quarter with its own three-month fact → that fact`.
  - `Q3 with only nine- and six-month facts from the same start → their difference, sourced so`.
  - `Q4: the year 1,000 less nine months 700 → 300`; `Q4 with a year fact, and Q1 to Q3 each 0 by the blank rule → the year's value, "less nothing tagged"`; `an impairment: Q1 41M under the second tag, nothing tagged at Q2, nine months 41M → Q3 gets nothing from that tag (Q1 doesn't read 0), so Q1 is never counted twice`.
  - `CPT-shaped impairments: the year 41.0M under both tags, the quarters to nine months 41.0M under AssetImpairmentCharges only → Q4 gets nothing from the first tag and 0 from the second, and the four quarters sum to 41.0M, not 82.0M`.
  - `CPT-shaped first-filed: the nine months filed as 132.9M, then −132.9M in a later 10-Q, the year 260.9M → Q4 128.0M, never 393.8M; the later value is in versions, and B18's entry for that filing has substitutes for Q3 and Q4`.
  - `a six-month fact from another start isn't subtracted`; `a 120-day fact fits no rule`.
  - `an EDGAR end 3 days off FMP's date ends at P; 10 days off doesn't`.
  - `a nine-month gain ending at Q3 with no six-month fact → missing "can't be split out of 9 months to date", never 0`.
  - `HST-shaped: no gain fact ends at 2024, and the 2024 10-K tags the line for 2023 → 0, sourced with the 10-K and the tag`.
  - `VTR-shaped: no gain fact ends at 2022, and the 2022 10-K tags the line only for 2020 → missing "no property-sale gain tagged for 2022-12-31: FFO can't take it out", never 0`.
  - `a blank Q2 whose own 10-Q tags the year-ago six months, with any tag's three months at Q1 12M → missing, never 0; with it 0 or absent → 0`; `a blank fiscal year whose 10-K tags the year-ago line, with a nine-month gain of 12M under another tag → missing, never 0`.
  - `a blank quarter with no own filing → missing, never 0`.
  - `PLD-shaped: none of the tags → every period missing`.
  - `scope recent: a peer's facts hold no GainLossOnSaleOfPropertiesNetOfApplicableIncomeTaxes, and its periods read the five tags only`.
  - `no impairment fact → 0, labeled`; `only AssetImpairmentCharges → its value, with "may include assets other than real estate"`; `only ImpairmentOfRealEstate → its value, with the same words`; `DLR-shaped 2017: 29.0M and 3.1M → 29.0M, never 32.1M`; `an ImpairmentOfRealEstate fact of −41.0M → 0, sourced "is negative (−41.0M), so nothing is added back"`.
  - `a loss on sale stays negative`.
  - `PLD-shaped lag: balanceSheetFilings through 2026-03-31, FMP quarters through 2026-09-30 → the two later quarters missing "EDGAR hasn't posted the 10-Q for {date} yet", and reitPostedThrough 2026-03-31`; `an unposted fiscal year → "the 10-K for {date}"`; `every quarter posted → reitPostedThrough is the newest quarter's date`.
  - `a gains copy fetched 2026-11-01 beside lease facts whose own filing for 2026-09-30 was filed 2026-11-06 → that quarter missing "EDGAR's REIT gains are from 2026-11-01, before the 10-Q for 2026-09-30", never "no property-sale gain tagged", and reitPostedThrough 2026-06-30`.
  - `facts unavailable → both values missing on every period, the note, notChecked and reitPostedThrough null`; `leases unavailable → the same, "unavailable: EDGAR balance sheets EDGAR 503"`.
  - B18: `a year-long gain filed as 120M, then 95M in a later 10-K → one figure keyed {tag}:{start}:{end} and a substitute for that year; the fourth quarter worked out from it gets one too, in the same filing entry`; `120M and 120.5M → no figure`; `a filing whose other value makes two tags differ in sign → its substitute for that period is missing "disputed: …"`; `with Task 13b's output, a filing that changes a gain and a lease figure → one filing entry with both`.
  - In `stocks-edgar-reit-flows.test.ts`: `full makes ten requests and recent seven, each through acquireEdgarSlot`; `keeps duration facts from the periodic forms and drops instants, 8-Ks and non-USD units`; `two facts for one start and end keep the one filed first, with the later in versions`; `a cached copy fetched before notBefore is fetched again, and when that refetch gets a 503 the older copy is served`; `accns lists each accession that gave a start and end a fact once, oldest filed first, a comparative's included, whatever its value`; `a 404 tag → []`; `caches under stocks:edgar:reit:v1:{cik}:{scope}, serves a copy under 24 h old, refetches after a newer filing, and serves the old copy when the refetch gets a 503`; `a 503 with no copy throws EdgarHttpError 503`; `a malformed body throws`; `an invalid cached value fetches fresh; a Redis read error fetches; a write error logs and continues`; `throws EdgarNotConfiguredError before fetching`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-reit-ffo.test.ts api/__tests__/stocks-edgar-reit-flows.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Fit a REIT's EDGAR gains and impairments to each period`.

### Task 13e: Filings whose data SEC files under another filer

> **Decision 55 (2026-12-31).** `COFILED_TAGS` below lists the lease tags but no debt tag. A filing SEC files under another filer needs its debt tags read the same way, so Task 6c's amendment adds them here (Global Constraints).

**Why.** Spec decision 43 (owner, 2026-12-27: "Read the partnership too"). A REIT and its operating partnership often file one combined 10-Q, and SEC files its structured data under one of the two, and can move it from one to the other: Prologis's first-quarter 10-Q of 2026 is under Prologis, Inc. (CIK 1045609), its next two under Prologis, L.P. (CIK 1045610). The company's own `companyconcept` facts then stop early, and Tasks 13b to 13d read its newest periods as not posted. This task finds those filings and folds the holding filer's facts for them into the four getters before each picks one fact per period, so every rule of Tasks 13b to 13d runs on them unchanged. The rules are the spec's "How decision 43 works"; the evidence is its As found, "Filed under another filer". The subject's, and through Task 23 each kept peer's in FMP's Real Estate or Utilities sector (spec open question 14, owner 2026-12-27, narrowed after the second review).

**Files:**

- Create `api/_lib/stocks/edgar-cofiled.ts`
- Modify `api/_lib/stocks/edgar-client.ts`: the projection's `periodicFilings`, with its cache key `stocks:edgar:sub:v2:`; a `coFiled` argument on `getFinanceLeaseFacts`, `getSharesOutstandingFacts`, `getCoverShareFacts` and `getReitFlowFacts`; exports of `ConceptRow`, `ConceptRowSchema`, `fetchConceptRows`, `cachedFacts` (with its `FactsCache` type and a new `stale` hook) and a new `getEdgarText`, which `edgar-cofiled.ts` uses (`edgar-client.ts` imports `CoFiledFacts` back as a type only, so the two have no import cycle at run time); `getCoverShares` gains `coFiled` (Task 24's split check); and its header's "The requests of one lookup run one after another, and a failed one fails the lookup", which Task 24 contradicts, becomes "…, and a failed one throws: the caller decides what it costs (Task 24 degrades that block)".
- Modify `api/_lib/stocks/finance-leases.ts` (a refused period is `missing` before every row), `api/_lib/stocks/reit-ffo.ts` (`applyReitFlows` sets `reitRefused`), `api/_lib/stocks/statements.ts` (`normalizeStatements` sets `reitRefused: null`, as it does `reitPostedThrough`) and `src/utils/stocks/types.ts` (`NormalizedStatements` gains `reitRefused`, under Task 7's shared-types rule). With the tests below, that is 6 source files and 7 test files, past CLAUDE.md's 5-file guide for a phase. It lands whole, since the getters, the merge and their readers are tested together, and the owner treats the guide as soft.
- Test: `api/__tests__/stocks-edgar-cofiled.test.ts`; modify `api/__tests__/stocks-edgar-client.test.ts`, `stocks-edgar-leases.test.ts`, `stocks-edgar-cover-shares.test.ts`, `stocks-edgar-reit-flows.test.ts`, `stocks-finance-leases.test.ts` and `stocks-reit-ffo.test.ts`

**Interfaces:**

- **Consumes:** `SubmissionsProjection` and `FilingRow` (Task 4); `acquireEdgarSlot`, `normalizeAccession`, `FACT_FORMS`, the lease facts' cache rules and the EDGAR error classes (Task 4b); `FinanceLeaseFacts`, `FilingRef`, `filedValuesDiffer`, `LEASE_MATCH_DAYS` and `COMBINED_DEBT_LEASE_TAG` (Task 13b); the getters of Tasks 13c and 13d, and `REIT_GAIN_TAGS` and `REIT_IMPAIRMENT_TAGS` (Task 13d).
- **Produces:**

```ts
// edgar-client.ts: SubmissionsProjection gains
//   periodicFilings: FilingRow[]; // every original 10-K, 10-KT and 10-Q filed in the window, newest first
// and the projection's cache key becomes stocks:edgar:sub:v2:{cik}, so a v1 copy without the field is never read as "no filings"

// edgar-cofiled.ts
export const COFILED_FACTS_MAX_BYTES = 16 * 1024 * 1024; // a holding filer's companyfacts body; the nine partnerships' were 0.12 to 1.55 MB
export const INDEX_HEADERS_MAX_BYTES = 1024 * 1024;
export const COFILED_TAGS: readonly { key: string; unit: 'USD' | 'shares' }[]; // key '{taxonomy}/{tag}': the six lease tags, Assets,
//   AssetsCurrent and COMBINED_DEBT_LEASE_TAG (USD); us-gaap/CommonStockSharesOutstanding and dei/EntityCommonStockSharesOutstanding
//   (shares); REIT_GAIN_TAGS and REIT_IMPAIRMENT_TAGS (USD): 21
export interface CoFiledFiling extends FilingRef {
  reportDate: string; // the filing's period, from the projection
  factsCik: string; // the filer whose CIK holds its data, 10 digits
  filerName: string; // as the index headers give it ("COMPANY CONFORMED NAME")
}
export interface CoFiledUnread {
  form: string;
  reportDate: string;
  accn: string; // dashed
  reason: string; // the Data tab's words, below
  refused: boolean; // true when the check refused it (its two reasons); false when no filer's data was read
}
export interface CoFiledFacts {
  cik: string; // the company's, 10 digits
  filings: CoFiledFiling[]; // filed elsewhere and read, oldest filed first; [] for a company with nothing filed elsewhere
  unread: CoFiledUnread[]; // filed elsewhere and not read, oldest filed first
  rows: Record<string, ConceptRow[]>; // by COFILED_TAGS key: the holding filers' rows, in the tag's unit, from the accessions of filings only
  periodicAccns: string[]; // the dashed accessions of the projection's periodicFilings this copy examined, sorted
  fetchedAt: string;
}
export async function getCoFiledFacts(
  cik: string,
  projection: SubmissionsProjection,
): Promise<CoFiledFacts>;

// edgar-client.ts: each getter gains a last argument coFiled?: CoFiledFacts
//   getFinanceLeaseFacts(cik, scope, newestFilingDate?, coFiled?)
//   getSharesOutstandingFacts(cik, newestFilingDate?, coFiled?)
//   getCoverShareFacts(cik, balanceSheetFilings, newestFilingDate?, coFiled?)
//   getReitFlowFacts(cik, scope, { newestFilingDate?, notBefore, coFiled? })
// and each one's cached copy gains coFiledAccns: string[]; // every coFiled.filings accession the call passed, dashed and sorted,
//   whether or not it gave this getter a row; [] without coFiled
// getCoverShares(cik, accession, coFiled?): an accession among coFiled.filings is matched in
//   coFiled.rows['dei/EntityCommonStockSharesOutstanding'] by the same rule, with no request
// FinanceLeaseFacts gains refused: { form: string; reportDate: string }[]; // the call's coFiled.unread entries with refused;
//   never cached, [] without coFiled
// types.ts: NormalizedStatements gains reitRefused: { form: string; date: string } | null; // set by applyReitFlows, else null

// edgar-client.ts, exported
export async function getEdgarText(
  url: string, // https://www.sec.gov/… or https://data.sec.gov/…; any other origin is a plain Error before any request
  maxBytes: number,
): Promise<{ text: string; complete: boolean }>;
// One request through acquireEdgarSlot, with SEC_USER_AGENT, gzip and the 10 s timer. It reads the body as a stream,
// counting bytes after decompression, and stops at maxBytes (complete false, the rest cancelled). A non-2xx is
// EdgarHttpError with its status, a 404 included (the caller decides); a network failure or timeout EdgarUnreachableError.
// FactsCache<T> gains stale?: (value: T) => boolean; // a copy it marks is fetched again, as one older than a new filing
//   is, and served when that refetch fails; unlike refusal, which cachedFacts treats as a miss
```

**The filings filed elsewhere.** `getCoFiledFacts` reads the company's own `us-gaap/Assets` (`companyconcept`, one request, `units.USD`, every form). A `projection.periodicFilings` row is filed elsewhere when no own `Assets` row's `normalizeAccession(accn)` is its accession. With none: `filings: []`, `unread: []`, `rows: {}`, and no other request.

**Which filer holds one.** For each filing filed elsewhere, oldest filed first:

1. If a filer whose `Assets` this call has already read, holding or not, has a row from this accession, it holds this one, with no request.
2. Otherwise, the filing's index headers: `https://www.sec.gov/Archives/edgar/data/{the company's CIK without leading zeros}/{accession without dashes}/{accession}-index-headers.html`, one `getEdgarText` request up to `INDEX_HEADERS_MAX_BYTES` (a page cut off there is read as far as it goes). Its filers are each `COMPANY CONFORMED NAME:` with the `CENTRAL INDEX KEY:` after it, in order; a CIK that isn't 1 to 10 digits is skipped, and a name's HTML entities are decoded (`&amp;` to `&`). The text is SEC's, read as data only. A 404: `unread`, "EDGAR has no index for the {form} for {reportDate}"; a page that names no filer: `unread`, "the index of the {form} for {reportDate} names no filer". These and step 4's are `refused: false`.
3. Each filer other than the company, in that order, whose `Assets` this call hasn't read yet: its `us-gaap/Assets` (one request; a 404 is passed over). The first whose rows include this accession holds the filing.
4. A filing with one filer, or that no filer holds: `unread`, reason "EDGAR has no data yet for the {form} for {reportDate} under any of its {n} filers" ("under its only filer" for one).

**The check that the data is the company's.** It runs as each filing's holder is found, so filings are checked oldest filed first. A trusted value at an `end` is the company's own last-filed `Assets` value there, or the own-period value of a filing this call accepted, whichever was filed later. A filing's own-period value is its holder's `Assets` row from its accession whose `end` is within `LEASE_MATCH_DAYS` of its `reportDate`; for an accession outside `periodicFilings`, the row with the latest `end`.

1. **The chain.** Before checking a filing held by F, take every accession in F's `Assets` rows that the chain hasn't taken yet, whose rows' `form` is 10-K, 10-KT or 10-Q, filed after the newest `filed` among the company's own `Assets` rows of those forms and before this filing. Check each as in step 2, oldest first. So a switch older than the window is reached from the company's own last filing. An accession not in `periodicFilings` only carries the chain: its rows are never kept.
2. **The comparison.** Take F's `Assets` rows from the accession at every `end` other than its own period's that has a trusted value. When there is at least one, and none `filedValuesDiffer(…, 'usd')` from the trusted value, the filing is accepted, and its own-period value is trusted from then on. Otherwise it adds nothing to the chain and, for a `periodicFilings` filing, goes to `unread` with `refused: true`: "EDGAR files the {form} for {reportDate} under {filerName}, whose {end} balance sheet reads {value} against the company's {value}: not read", the values in billions to two places ("$22.19B"), or with no trusted end, "EDGAR files the {form} for {reportDate} under {filerName}, with no balance sheet in common with the company's to check it against: not read".

**What's read.** For each holding filer with a filing that passed, its `companyfacts` (`https://data.sec.gov/api/xbrl/companyfacts/CIK{10 digits}.json`), one `getEdgarText` request up to `COFILED_FACTS_MAX_BYTES`. A body that isn't `complete` is dropped and each of its filings goes to `unread`: "{filerName}'s EDGAR data is over the 16 MB this page reads"; after a 404, "{filerName}'s EDGAR data isn't there" (both `refused: false`). A complete body that doesn't parse as JSON, or fails its schema, is `EdgarPayloadError`. The schema reaches only the tags read: the body is an object with `facts`, and each `COFILED_TAGS` entry present is an object with `units`. Nothing else in the body is checked, so a bad row in a tag this page doesn't read never fails the lookup. From the body, for each `COFILED_TAGS` entry, the rows in its unit whose `normalizeAccession(accn)` is one of that filer's passed filings go to `rows[key]`, each checked with `ConceptRowSchema`; one that fails it is `EdgarPayloadError`, as a bad row is in `fetchConceptRows`.

**Caching and errors.** Redis `stocks:edgar:cofiled:v1:{cik}`, with the lease facts' freshness (24 h, and refetched once the projection's newest 10-Q, 10-K or 10-KT `filingDate` is on or after the copy's `fetchedAt` date), stale-copy, Zod-on-read and error rules (Task 4b). A copy whose `periodicAccns` aren't the projection's `periodicFilings` accessions is `stale` (`FactsCache.stale`): fetched again, and served when that refetch fails. A 404 on the own `Assets` gives no own rows, so every periodic filing is filed elsewhere and, with no trusted end, refused; on a filer's `Assets` the filer is passed over (step 3); on a header page or a `companyfacts`, the `unread` reasons above. Any other failure, with no copy to serve, throws; a malformed body throws `EdgarPayloadError`. Each request goes through `acquireEdgarSlot`, with `SEC_USER_AGENT` and a 10 s timer, one after another.

**The merge in the getters.** Given `coFiled`, each getter adds `coFiled.rows[key]` for every tag it reads to that tag's own rows before its projection: `Assets`, its scope's lease tags, `AssetsCurrent` and the combined line in `getFinanceLeaseFacts`; `CommonStockSharesOutstanding` in `getSharesOutstandingFacts`; the `dei` count in `getCoverShareFacts`; its scope's gain and impairment tags in `getReitFlowFacts`. A tag whose own request is a 404 still takes the merged rows. The projections don't change: one fact per end, or per start and end; the last-filed or first-filed rule; `versions`; `accns`; `balanceSheetFilings`, where a merged filing counts as one of the company's original forms. A cached copy whose `coFiledAccns` aren't the call's (every `coFiled.filings` accession, dashed and sorted; `[]` without `coFiled`) is `stale`: fetched again, as one older than a new filing is, and served when that refetch fails, as a stale copy is, its merged periods then reading as not posted yet. A copy with the same set is served under the freshness rules as before. `getFinanceLeaseFacts` returns its copy with `refused` from the call's `coFiled.unread` (the `refused: true` entries' `form` and `reportDate`), never cached. `getCoverShares`, given `coFiled` and an accession among `coFiled.filings`, matches it in `coFiled.rows['dei/EntityCommonStockSharesOutstanding']` by its own rule (two different values: null) and makes no request.

**The notes.** Task 24 adds, for each `filings` entry, "EDGAR files the data of the {form} for {reportDate} under {filerName} (CIK {factsCik without its leading zeros}); read from there", and for each `unread` entry its reason. When `getCoFiledFacts` throws, the four getters get no `coFiled`, and the note reads "EDGAR's check for filings under another filer failed ({error message}): a period whose data is filed elsewhere reads as not posted yet".

- [ ] **Step 1: Write the failing tests:**
  - In `stocks-edgar-client.test.ts`: `periodicFilings holds every original 10-K, 10-KT and 10-Q filed in the window, newest first, and no 10-Q/A, 8-K or filing older than the window`; `caches under stocks:edgar:sub:v2:{cik}`.
  - In `stocks-edgar-cofiled.test.ts`:
    - `every periodic filing has an own Assets row → one request; filings [], unread [], rows {}`.
    - `PLD-shaped: the Q2 and Q3 10-Qs have no own Assets row, their headers list the company and the partnership, and the partnership's Assets has rows from both → one header request, one partnership Assets request and one companyfacts request; filings names both with factsCik and filerName; rows hold only those two accessions' rows, of the 21 tags`.
    - `the check: the Q3 10-Q's 2025-12-31 Assets equals the company's own 10-K value → read; 22.19B against 20.75B (VMRK-shaped) → unread, refused true, with both values, and none of its rows kept; no end in common → unread "no balance sheet in common"`.
    - `DUK-shaped: 8 filers; the first three other filers' Assets are 404s and the fourth holds the filing → those four Assets requests, in header order, then the fourth's companyfacts`.
    - `a filing whose headers list one filer → unread "under its only filer", and no other request`; `no filer holds it → unread "under any of its 3 filers"`.
    - `a filer's Assets is read once per call, however many filings it is checked for`; `filing A held by F2 after F1 was read and passed over, then filing B held by F1 → B found among F1's rows, with no header request`.
    - `the chain: a 10-K under the partnership whose 2025-12-31 comparative matches the company's own, then a 10-Q whose only comparative is that 10-K's 2026-12-31 → both read`; `a refused 10-K, then a 10-Q whose only comparative is its year-end → both unread and refused, the second "no balance sheet in common"`; `a switch older than the window: the partnership's Assets rows hold six periodic accessions after the company's newest own filing, two of them in the window → all six checked, oldest first, and rows kept for the two in the window only`.
    - `a header page that 404s → unread "EDGAR has no index", refused false`; `a header page naming no filer → unread "names no filer"`; `a companyfacts 404 → its filings unread "isn't there"`; `an own Assets 404 → every periodic filing filed elsewhere, and each refused for want of a trusted end`.
    - `a CIK in the headers that isn't 1 to 10 digits is skipped`; `a header page over 1 MB stops at the cap`.
    - `a companyfacts body over 16 MB → that filer's filings unread "over the 16 MB", and nothing from it kept`.
    - In `stocks-edgar-client.test.ts`: `getEdgarText stops at maxBytes, counting decompressed bytes, with complete false`; `refuses an origin other than www.sec.gov and data.sec.gov before fetching`; `a 404 is EdgarHttpError 404`; `goes through acquireEdgarSlot`; `a request with no answer in 10 s is EdgarUnreachableError timeout`; `a connection failure is EdgarUnreachableError network`.
    - `BXP-shaped: companyfacts rows from the partnership's own 10-K, which isn't in the company's list, and rows of other tags are dropped`.
    - `caches under stocks:edgar:cofiled:v1:{cik}; serves a copy under 24 h old; refetches after a newer filing and when the projection's periodicFilings accessions aren't the copy's periodicAccns; serves the old copy when either refetch gets a 503`.
    - `a 503 on any request with no copy throws EdgarHttpError 503`; `a malformed companyfacts body throws`; `a row failing ConceptRowSchema in a tag outside COFILED_TAGS is never checked, and one in a read tag for a passed filing throws EdgarPayloadError`; `an invalid cached stocks:edgar:cofiled:v1 value fetches fresh; a Redis read error fetches; a write error logs and continues`; `throws EdgarNotConfiguredError before fetching`; `every request goes through acquireEdgarSlot`.
  - In the getters' tests: `coFiled Assets rows join the company's own: balanceSheetEnds and balanceSheetFilings gain the merged periods, with the merged accessions`; `a merged lease fact restating a year-end the company's own 10-K gave → the later filing kept, and the own value a version`; `a merged gain for a period the company's own filing first reported → the own value kept, the merged one a version, its accession in accns`; `a tag whose own request is a 404 still takes the merged rows`; `a copy cached with coFiledAccns [] is fetched again for a coFiled with two filings, and that copy serves the next call with the same two`; `cover facts map merged dei rows to the merged balanceSheetFilings`; `a copy cached with coFiledAccns of two filings that holds no merged row (a getter whose tags the partnership never tagged) serves the next call with the same two, with no request`; `a copy whose coFiledAccns differ, refetched into a 503 → the old copy served`; `getFinanceLeaseFacts returns refused from the call's coFiled, and the cached copy holds none`; `getCoverShares with an accession among coFiled.filings reads coFiled.rows and makes no request`; in `stocks-finance-leases.test.ts`, `a refused period is missing with the refusal before every row: with a lease fact 90 days earlier (the carry row's case), and with only an Assets end 92 days earlier (the lag row's case)`; in `stocks-reit-ffo.test.ts`, `a refused newest quarter → both values missing with the refusal, and reitRefused set to it`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-edgar-cofiled.test.ts api/__tests__/stocks-edgar-client.test.ts api/__tests__/stocks-edgar-leases.test.ts api/__tests__/stocks-edgar-cover-shares.test.ts api/__tests__/stocks-edgar-reit-flows.test.ts api/__tests__/stocks-finance-leases.test.ts api/__tests__/stocks-reit-ffo.test.ts` (Step 4 runs the same seven). Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Read EDGAR's data for a filing SEC files under another filer`. Then land 1b on `main` and push.

## Phase 1c: the engine

The rows each task computes are listed by catalog id. Each row computes its Formula cell exactly as the catalog states it, over the normalized inputs. A row with several figures returns the headline as `value` and the others in `figures`.

**Formulas the catalog doesn't vouch for.** A P1 row whose catalog entry says `unverified`, "from memory" or "read the paper before coding" is checked against its source first (catalog Appendix B). Record the source and any correction in the catalog row with Edit. A form that can't be confirmed ships as `notBuilt(id, 'paper')`, which reads "waits until its source is checked". Tasks 16 and 17 name the ones known so far.

Every row file exports `ROWS: Record<string, RowDef>`, and `metrics/index.ts` (Task 15) merges them into `ROW_DEFS`; each of Tasks 16–20 adds its file there. A row names the inputs it needs, so `computeAll` can mark it `unavailable` with the failed source before calling it:

```ts
export interface RowContext {
  inputs: StockInputs;
  quote: Quote | null;
  settings: StockSettings;
  blocks: BuildingBlocks; // Task 14's computed blocks, memoized once per computeAll
  traits: CompanyTraits;
  typeReason: (id: string) => string | null; // Task 15's reads rule for a row or B id, so a leg can check before it reads one
  figureReason: (figure: RuledFigure) => string | null; // figureNotApplicable for this company
}
export type Need =
  | 'quote'
  | 'dividends'
  | 'priceHistory'
  | 'peers'
  | 'rates'
  | 'macro'
  | 'employees';
export interface RowReads {
  rows: string[]; // ids whose values every leg uses, B ids included
  figures: RuledFigure[]; // Task 8's figures that every leg uses
  legRows?: string[]; // ids only some legs use: the computer marks such a leg na with ctx.typeReason(id)
  legFigures?: RuledFigure[]; // figures only some legs use: the computer marks such a leg na with ctx.figureReason(figure)
  definitions?: string[]; // ids the row cites only for a definition: 1.13 cites 1.1 for EPS
}
export interface RowDef {
  compute: (ctx: RowContext) => MetricResult;
  needs: Need[]; // the statements are always present, so they aren't a need
  reads: RowReads;
  span: 'one' | 'several'; // B18 (owner, 2026-12-25: one-year rows only). 'one': one period's level or ratio: one balance
  //   sheet, fiscal year or trailing twelve months, a year's begin-and-end average included, and a block's multi-year default
  //   (B9's 5-year median tax rate) too. 'several': it compares or combines years: growth, a CAGR, a trend, a streak, a
  //   year-on-year score, an own-history rank, or a row that reads a 'several' row. Task 15's recheck compares only 'one' rows
}
```

**What a row reads** (catalog §18, "Rows that read what a type can't supply"; owner, 2026-12-22). Each row declares it, and Task 15's reads rule turns the row `na` for a company type when anything it reads is `na` for that type, before its computer runs. A citation that only borrows a definition goes in `definitions`, which the rule never follows: 1.13's earnings yield stays defined on a loss, though an unprofitable company's 1.1 is `na`. So do 1.28's citation of 2.13 ("already inside 2.13") and 3.16's of 2.12 (Greenwald's formula): under `rows`, §18's drop of 2.12 and 2.13 for unprofitable companies would take NCAV, owner earnings and 1.24 with them. A row that is `na` only through its legs (a REIT's 1.13) has no type reason, so a row that reads one of those legs declares the leg's figure itself (15.3's `legFigures: ['gaapEarnings']`). What only some legs read goes in `legRows` or `legFigures`: the computer marks that leg `na` with the reason, and the other legs stay. A bank's 1.13 keeps its earnings yield though its `ebitEv` reads B7, and a bank's 3.3 keeps its ROE though its five-part DuPont reads operating income. A row that swaps in a figure the type has keeps the swap in its computer and lists the figure it swaps out under `legFigures`: 5.1 and 5.2 read FFO per share for a REIT. Task 15's `reads.test.ts` checks every declaration against the catalog, so each of Tasks 16–20 is checked by its own gate run.

**Where these live, and no import cycles.** `RowContext`, `Need` and `RowDef` live in `src/utils/stocks/metrics/row-def.ts`, which Task 15 creates. `scripts/_lib/import-cycles.test.mjs` fails the gate on any new import cycle among the files of `src/` and `api/`. `compute.ts` imports `metrics/index.ts`, and that imports every row file. So no file under `metrics/` may value-import `compute.ts`, `metrics/index.ts` or `peer-figures.ts` (Task 19); `import type` is fine, since it is erased.

**Figure keys.** Own history and peer ranks work on figures, not rows. Summary item 3 ranks figures that aren't a row's headline: P/FCF after SBC inside 1.7, and a bank's P/TBV inside 1.6. A `FigureKey` (Task 7) is a row id, meaning that row's `value`, or `{rowId}:{key}`, meaning the figure with that `key` in its `figures`. The rows the ranks read use exactly these figure keys:

| Row  | Figure keys                                                       |
| ---- | ----------------------------------------------------------------- |
| 1.6  | `pb`, `ptbv`                                                      |
| 1.7  | `pfcf`, `fcfYield`, `pfcfAfterSbc`, `fcfYieldAfterSbc`            |
| 1.8  | `plain` (EV ÷ plain EBITDA; a REIT only, spec decision 45)        |
| 1.13 | `ey` (EPS ÷ price), `ebitEv`                                      |
| 1.20 | `ebitEv`, `roc` (EBIT ÷ (net working capital + net fixed assets)) |
| 3.12 | `rdToSales`, alongside its other figures                          |
| 4.10 | `plain` (net debt ÷ plain EBITDA; a REIT only, spec decision 45) |
| 10.19 | `ffo`, `ffoPerShare`, `pffo`, `ffoYield` (P1, a REIT only); `pAffo`, `affoYield` (`not_built` until P2) |
| 15.3 | `fcf` (FCF yield − DFII10), `earnings` (earnings yield − DFII10)  |

### Task 14: Building blocks B1–B18

> **Decision 55 (2026-12-31).** B4's sum below (`shortTermDebt` + `longTermDebt` + `financeLeaseLiability`) and its tests are superseded. Task 6c's amendment rewrites them (Global Constraints).

**Files:**

- Create `src/utils/stocks/metrics/building-blocks.ts` and `src/utils/stocks/metrics/series.ts`
- Test: `src/__tests__/stocks/building-blocks.test.ts`

**Interfaces:**

```ts
export interface BuildingBlocks {
  ttm(field: string): NormValue; // B1: 4 quarters, or 2 halves when semiAnnual; balances = latest quarter
  avg(field: string): NormValue; // (begin + end) ÷ 2
  sharesPointInTime(period?: StatementPeriod): NormValue; // B2, see "Point-in-time shares" below
  sharesDilutedPeriod: NormValue;
  sharesBasicPeriod: NormValue; // B2, class-converted
  epsDiluted(period?: StatementPeriod): NormValue; // (netIncome − preferredDividendsPaid) ÷ weightedAverageShsOutDil
  bookValuePerShare(period?: StatementPeriod): NormValue; // totalStockholdersEquity ÷ sharesPointInTime(period)
  dividendsPerShare(period?: StatementPeriod): NormValue; // commonDividendsPaid ÷ weightedAverageShsOut
  ffo(period?: StatementPeriod): NormValue & { basis?: string }; // a REIT's FFO (catalog 7.20, spec decision 42): netIncome
  //   + cfDepreciationAndAmortization − propertySaleGains + realEstateImpairments (Task 13d). A term missing → missing with
  //   that term's reason (Task 13d's "no property-sale gain tagged…", "disputed: …"); na "n/a: a REIT's figure" for every
  //   other type. With no period, the trailing figure ("A REIT's trailing FFO" below), with its basis
  ffoPerShare(period?: StatementPeriod): NormValue & { basis?: string }; // (ffo − preferredDividendsPaid) ÷
  //   weightedAverageShsOutDil, as epsDiluted; with no period, every term over ffo()'s window or fiscal year, and its basis
  marketCap: NormValue;
  totalDebt: NormValue & { noDebt?: boolean }; // B4 = shortTermDebt + longTermDebt + financeLeaseLiability (Task 13b) of the latest quarter
  netDebt: NormValue;
  netDebtExLongTermSecurities: NormValue;
  ev: NormValue;
  ebit: NormValue;
  ebitda: NormValue & { basis?: string; plain?: number }; // for a REIT, EBITDAre from net income up (catalog B8), less
  //   property-sale gains and plus real-estate impairments from Phase 1 ("A REIT's EBITDAre" below; spec decision 45);
  //   plain: a REIT's figure without those two terms, whenever its other terms are values
  taxRate: NormValue;
  nopat: NormValue;
  fcf: NormValue;
  fcfAfterSbc: NormValue;
  fcff: NormValue;
  investedCapitalOperating: NormValue;
  investedCapitalFinancing: NormValue;
  excessCash: NormValue;
}
export const OPERATING_CASH_SHARE = 0.02; // B15
export const TAX_RATE_CLAMP = [0, 0.35] as const; // B9
export function buildBlocks(
  inputs: StockInputs,
  quote: Quote | null,
): BuildingBlocks;
export function blockResults(
  b: BuildingBlocks,
  inputs: StockInputs,
): Record<string, MetricResult>; // B1–B18 rows for the Data tab; computeAll (Task 15) merges them into its map
export function buildTraits(
  inputs: StockInputs,
  b: BuildingBlocks,
): CompanyTraits;
// unprofitable: TTM net income to common ≤ 0 AND the latest fiscal year's ≤ 0 (for a REIT, FFO instead: net income +
//   cfDepreciationAndAmortization, 7.20's approximation, since §18 rules out its GAAP earnings). Both must agree, so one
//   loss quarter in a cyclical doesn't switch on §18's unprofitable rules; it shows Task 17's "earnings are negative" instead.
//   (Amended 2026-12-26, spec decision 42: a REIT's trait stays on this approximation, not on ffo(), since ffo() was missing
//   for 10 of the 24 large REITs still listed on 2026-12-26 and the trait must be decided for every one.)
// recentIpo: security.labels holds the recent-IPO label
// unclassifiedBalanceSheet: the statements' currentAssetsReported is false (Task 13b: EDGAR has no AssetsCurrent
//   fact at the newest Assets end); true or null (EDGAR unavailable) reads as classified
```

The B16 and B17 rows pass `inputs.rates` and the history basis through, labeled "on restated figures".

**B18 (amended 2026-12-25, spec decision 41).** The row lists `inputs.statements.refiled`. `value` is the number of marked figures. `text` is "None: the filings agree" when nothing is marked and `notChecked` is empty, "None among the figures checked; not checked: {notChecked, joined by '; '}" when nothing is marked and a part wasn't compared, and otherwise "{n} figures the filings disagree on, from {m} filings" ("1 filing" for one), with "; not checked: …" added when a part wasn't compared. `inputs` holds, for each figure, one `MetricInput` for `picked`, labeled "{label}, used", and one for each `others` entry, labeled with the figure's `label`: value the value, source `"{form} filed {filed}, {accn}"`. Its state is `ok` when at least one of P1's parts (finance leases, share counts and, for a REIT, its gains and impairments) was compared: a marked figure isn't an error. When neither was, it is `unavailable` if a reason starts "unavailable:", else `missing`, with the reasons joined.

**A REIT's trailing FFO (amended 2026-12-26, spec decision 42).** `ffo()` with no period finds a window of four quarters, then takes every term over it: net income, depreciation, the gains and the impairments, and for `ffoPerShare()` the preferred dividends and the shares as `epsDiluted()` takes them. So FMP's quarters always match EDGAR's.

- **The window.** With `reitPostedThrough` null or on or after the newest quarter's `date`, the newest four quarters, as `ttm()` takes them, with no `basis`. With it earlier by at most `EDGAR_LAG_DAYS` (Task 13b), the four quarters ending at it, with `basis` "through {date}: EDGAR hasn't posted {list} yet", where the list names each later quarter as "the {form} for {date}" joined by " or " (10-K for a fourth quarter, 10-Q otherwise). Earlier by more: `missing` ("EDGAR's newest filing is for {date}, more than 200 days before {newest quarter date}"). With `reitRefused` set (Task 13e; spec open question 15, the owner's choice, 2026-12-27), `missing` ahead of both: "EDGAR's {form} for {date} doesn't match the company's earlier filings (Data tab): FFO isn't built on the older quarters, which may describe a different company".
- **A quarter that can't be worked out.** When a quarter of the window has an `ffo(quarter)` that isn't a value, the trailing figure is the newest fiscal year's `ffo(period)` when that is a value, with `basis` "fiscal {year}: the quarter to {date} can't be worked out ({reason})". Otherwise `missing` with the first such quarter's reason, so a `disputed: ` or `unavailable: ` prefix carries its state.
- A past day's inputs (Task 19) keep the same `reitPostedThrough`, so a day whose newest quarter EDGAR hasn't posted runs through the same quarter as today.

**A REIT's EBITDAre (B8; spec decision 45, owner, 2026-12-28).** Over the newest four quarters, as `ttm()` takes them: net income + interest + taxes + `cfDepreciationAndAmortization` − `propertySaleGains` + `realEstateImpairments`, each quarter's gain and impairment from Task 13d's `values`.

- **A quarter whose gain or impairment isn't a value** (no gain tagged, disputed, EDGAR unavailable, not posted, or refused by Task 13e's check): the plain figure without those two terms, state `ok`, with `basis` "gains not removed: {the first such quarter's reason}". When the two values are absent, because `applyReitFlows` didn't run (a peer from the sector round or `stock-peers`, Task 23), the reason is "not read for this peer".
- **`plain`.** For a REIT, `ebitda.plain` holds the plain figure whenever net income, interest, taxes and D&A are values, whichever figure `value` holds, so a series or a rank can stay on one basis (Task 19).
- **The window.** It never takes `ffo()`'s older window or fiscal year: EV's balance sheet is the newest quarter's. A past day's inputs (Task 19) take the same rule over that day's four quarters, and Task 19 keeps a REIT's 1.8 series on `ebitda.plain`.
- **The labels.** B8's own row carries the basis as its `label`. The rows built on it add it too: 1.8, 1.11 and 4.10 in their `label`, as 10.19 adds `ffo()`'s. 1.16's 1.8, 1.17's 1.8 and 3.14's 4.10 leg name their own plain basis instead (Task 19's rank rows).
- **The plain figures.** For a REIT, 1.8 and 4.10 carry the figure `plain`: EV ÷ `ebitda.plain` and net debt ÷ `ebitda.plain`, labeled "on plain EBITDA (property-sale gains and impairments left in)". It has its own state, whatever the value's: `na` "undefined: plain EBITDA isn't positive" when `ebitda.plain` isn't positive, as the value is `na` "undefined: EBITDA isn't positive" when B8's isn't (Review Focus 4; Tasks 17 and 18), and otherwise the state and reason of EV (1.8) or net debt (4.10) when that isn't a value. It equals the value when B8 is plain. The drawer shows it with the row's other figures; the row itself shows only its value and `label`. A REIT's peer ranks read it as `1.8:plain` and `4.10:plain` (Task 19; spec decision 45, the owner's "One basis for all" and "Always plain", 2026-12-28).
- For every other company type, B8 is as before.

**Total debt (B4).** The sum of the period's `shortTermDebt`, `longTermDebt` and `financeLeaseLiability`. Its inputs list all three, the last with its `sources` entry, so the drawer shows the EDGAR tag and date.

- **"No debt"** when all three are 0 and `interestExpense` is 0 or missing: `noDebt` is true and net debt is minus the cash (the spec's `statements.ts` rules).
- **A missing line** makes B4 `missing` with that line's reason. An "unavailable: EDGAR finance leases …" reason therefore reaches B5, B6, B13, B14 and every row built on them as state `unavailable` (Task 7's `missing`).

**Point-in-time shares.** As found, Phase 0: FMP has no per-period point-in-time count. `enterprise-values` `numberOfShares` equals the period's `weightedAverageShsOut` in all 60 records probed (6 symbols, annual and quarterly), so it is the basic weighted average and is no longer fetched. **The owner's decision (2026-12-19): past periods take EDGAR's count at the period end** (Task 13c), so the history sits on the same basis as today's.

- **Today** (market cap, today's BVPS): `inputs.sharesOutstanding` (FMP `shares-float`, dated by its source filing, Task 24). Without it, the latest quarter's `weightedAverageShsOutDil`, with the input labeled "weighted average of the latest quarter; lags buybacks". After a recent split Task 24 can't settle, it is `{ missing }`: B3 is `missing` with that reason, and there's no fallback.
  - **A count that disagrees with the statements.** When the class-converted count is outside 0.75–1.33× the latest quarter's split-adjusted, class-converted `weightedAverageShsOutDil`, the weighted average is used instead, labeled `"FMP's share count differs from the statements by {x}%; weighted average of the latest quarter"`. Buybacks don't move a count 25% in a quarter. The usual cause is a one-class count for a multi-class filer: GOOGL's Class A alone would be about half, and market cap, P/E and every EV row would be off about 2×. Task 6b records GOOGL's and BRK-B's basis.
- **A past period** (BVPS history, past market caps): `values.sharesOutstandingPit` (Task 13c), EDGAR's `CommonStockSharesOutstanding` at the period end, or else the cover-page count of the filing that reported it, as of its own date (owner, 2026-12-21), with its source. Apple at 2026-09-26: 14,532M, where the diluted weighted average is 14,720M.
  - Where that value is `missing` (EDGAR lacks the period, or the filer has no all-class count), the period's `weightedAverageShsOutDil`, labeled "weighted average; lags buybacks".
- Every count is class-converted (Task 13) before use; Task 13c converts its own.

- [ ] **Step 1: Write the failing tests:**
  - `TTM sums four quarters`.
  - `semi-annual TTM sums Q2 + Q4 and never four quarters`.
  - `BRK-B market cap: 1.4M A-equivalent shares × 1,500 × price`.
  - `market cap uses shares-float; without it the latest quarter's diluted weighted average, labeled "lags buybacks"`.
  - `a GOOGL-shaped shares-float count at 0.5× the diluted weighted average → the weighted average, labeled with the 50% gap; at 0.97× → shares-float`.
  - `sharesOutstanding { missing } (a split Task 24 couldn't settle) → B3 missing with its reason, and no weighted-average fallback`.
  - `a past period's BVPS divides by its sharesOutstandingPit (EDGAR), with that source`.
  - `a past period whose sharesOutstandingPit is missing divides by its diluted weighted average, labeled "weighted average; lags buybacks"`.
  - `B4 = shortTermDebt 100 + longTermDebt 400 + financeLeaseLiability 30 = 530, with the EDGAR source on the lease input`.
  - `B4 is missing when financeLeaseLiability is missing, and keeps its reason`.
  - `with financeLeaseLiability "unavailable: EDGAR finance leases EDGAR 503", the B4, B5 and B6 rows are unavailable naming EDGAR`.
  - `EPS rebuilt: (100 − 5) ÷ 19 = 5`.
  - `DPS = commonDividendsPaid ÷ basic weighted shares, not diluted`.
  - `no debt: shortTermDebt, longTermDebt and financeLeaseLiability 0 and interest 0 → totalDebt 0 with noDebt, netDebt = −cash`.
  - `EBIT falls back to incomeBeforeTax + interestExpense when operatingIncome is missing`.
  - `a bank's EBIT and EBITDA are na: operatingIncome is na for it (Task 12), and the fallback is for missing only`.
  - `tax rate: 5-year median 0.42 clamps to 0.35`.
  - `excess cash leaves 2% of revenue`.
  - `FCF = CFO − capex with capex positive`.
  - `EV adds no operating-lease liability`.
  - `traits: a TTM loss with a profitable last fiscal year → not unprofitable; both losses → unprofitable; the IPO label → recentIpo`.
  - `traits: currentAssetsReported false → unclassifiedBalanceSheet; true or null → not`.
  - `traits: a REIT with a GAAP loss and positive FFO in both periods → not unprofitable`.
  - `a REIT's ffo(): TTM net income 400 + D&A 600 − gains 150 + impairments 50 → 900, no basis; ffoPerShare: (900 − 20 preferred) ÷ 220 diluted → 4.00`; `a loss on sale of −30 adds 30`; `a general company's ffo → na`; `a REIT whose ffo is missing keeps its unprofitable trait from net income + D&A`.
  - `PLD-shaped lag: reitPostedThrough 2026-03-31, newest quarter 2026-09-30 → ffo() sums the four quarters to 2026-03-31, FMP's net income and D&A included, with basis "through 2026-03-31: EDGAR hasn't posted the 10-Q for 2026-06-30 or the 10-Q for 2026-09-30 yet"; ffoPerShare() takes its preferred dividends and shares over the same quarters`; `reitPostedThrough 250 days before the newest quarter → missing "EDGAR's newest filing is for …"`; `reitRefused set, with reitPostedThrough 92 days earlier → missing "doesn't match the company's earlier filings", not the lag window`.
  - `HST-shaped: the newest quarter's gain missing, the newest fiscal year's FFO 700 → 700, basis "fiscal 2025: the quarter to 2026-09-30 can't be worked out (…)"`; `that year missing too → missing with the quarter's reason`; `CPT-shaped: a disputed quarter and a disputed year → missing with the "disputed: " reason`; `facts unavailable → missing "unavailable: EDGAR REIT gains EDGAR 503"`.
  - `B18: a REIT whose gains are unavailable, its leases and share counts compared → ok, "…not checked: REIT gains and impairments: unavailable: EDGAR REIT gains EDGAR 503"`.
  - `a REIT's EBITDA is EBITDAre: net income + interest + taxes + cfDepreciationAndAmortization − propertySaleGains + realEstateImpairments, and reads no operatingIncome` (catalog B8; owner, 2026-12-22; spec decision 45).
  - `a REIT with no propertySaleGains or realEstateImpairments key (a sector-round peer) → the plain figure, basis "gains not removed: not read for this peer"`; `ebitda.plain is the plain figure whether or not the gains were removed`.
  - `a REIT's EBITDAre takes out the four quarters' gains (30 and 10) and adds their impairments (5): a plain 1,000 → 965` (spec decision 45).
  - `one quarter's propertySaleGains missing "no property-sale gain tagged…" → 1,000, state ok, basis "gains not removed: no property-sale gain tagged…"`; `a disputed quarter → the plain figure, its basis carrying "disputed: …"`; `with reitPostedThrough one quarter before the newest → still the newest four quarters, the plain figure, its basis naming the unposted 10-Q`.
  - `B18 with no refiled figures → ok, value 0, text "None: the filings agree"`; `leases not checked, share counts compared → ok, "None among the figures checked; not checked: finance leases: unavailable: EDGAR finance leases EDGAR 503"`; `both parts not checked, one unavailable → unavailable with both reasons`; `BRK-B-shaped share counts with no lease facts → ok, "None among the figures checked; not checked: share counts: EDGAR's count mixes share classes"`; `B18 with two figures from one filing → value 2, "2 figures the filings disagree on, from 1 filing", inputs list each figure's picked (", used") then its other, each with "{form} filed {filed}, {accn}"`.
- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/building-blocks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add building blocks B1 to B18`.

### Task 15: The catalog registry and `computeAll`

> **Decision 55 (2026-12-31).** The recheck's fake rows below read `financeLeaseLiability`. With B4 built from the debt tags, a filing that moves a debt tag moves B4 too, so Task 6c's amendment widens the recheck's figures and these tests (Global Constraints).

**Files:**

- Create `src/utils/stocks/catalog.json`, `src/utils/stocks/catalog.ts`, `src/utils/stocks/compute.ts`, `src/utils/stocks/metrics/row-def.ts` (the Phase 1c intro's types) and `src/utils/stocks/metrics/index.ts` (the registry: `export const ROW_DEFS: Record<string, RowDef>`, empty until Tasks 16–20 add each file's `ROWS`)
- Test: `src/__tests__/stocks/catalog.test.ts`, `src/__tests__/stocks/compute.test.ts` and `src/__tests__/stocks/reads.test.ts`

**Interfaces:**

```ts
export interface CatalogRow {
  id: string;
  name: string;
  group: string;
  tab: Tab;
  phase: Phase;
  partPhases: Phase[]; // the phases later than `phase` that complete part of the row, oldest first; [] for most rows (spec decision 44)
  tier: 'core' | 'ext' | 'dropped' | 'deferred';
  formula: string;
  inputs: string; // the Inputs cell as plain text, which Task 15's reads check parses
}
export type Tab =
  | 'Summary'
  | 'Value'
  | 'Business'
  | 'Safety'
  | 'Dividend'
  | 'Options'
  | 'Owners'
  | 'Filings'
  | 'Context'
  | 'Models'
  | 'Data';
export const CATALOG: readonly CatalogRow[];
export function catalogRow(id: string): CatalogRow | undefined;
export const SHIPPED_PHASE: Phase = 'P1'; // the newest phase shipped. computeAll's notBuilt rule and MetricRow's part label
// read it, and each later phase's plan raises it, so 5.1's "part in P2" goes when P2 ships (spec decision 44). Phases
// ship in order through P5; if a later one ships out of order (P6 follows the SPX IV spec's schedule), its plan
// replaces the constant with the set of shipped phases
export type MetricMap = Record<string, MetricResult>;
export function computeAll(
  inputs: StockInputs,
  quote: Quote | null,
  settings: StockSettings,
): MetricMap;
export const RANK_CHANGE_POINTS = 5; // B18's recheck: percentile points (spec, "How decision 41 works")
export function answerChanges(a: MetricResult, b: MetricResult): string[]; // computeAll's order, step 5: what moved, [] for none
```

**`catalog.json`:**

- One entry per id in the metrics doc: 471 numbered rows plus B1–B18.
- `phase` comes from each group's Phase line, with its exceptions. Every row the group lines leave out takes its group's phase. An exception naming part of a row ("5.5's stated organic figure", "5.1's and 5.2's dividends-per-share series", "the Claude half of 17.7") adds its phase to the row's `partPhases` when that phase is later than the row's (spec decision 44). An exception whose target isn't a phase ("13.19's portfolio share → deferred", "→ dropped", "→ not built until its paper is read") adds nothing, and so does a clause with no arrow ("7.20's FFO is computed from P1, … while the 7.20 row itself stays P2"), except group 16's code checks, whose Phase line says in words that its rows are P2 rows with their reading in P5. A part that ships before the row's group phase makes that earlier phase the row's, and the group's phase joins its `partPhases`: group 16's code checks ship in P2, so 16.4 is P2 with ['P5']. A clause that names no row after one that does ("10.0's XBRL statement tests → P2, and its tie-break by Claude … → P5"; "B18's check … → P2, and of the panel's filings → P7") is a part of the row the clause before it names. A part that is only Claude's commentary on an otherwise complete row adds nothing; the catalog names on its Phase lines only the parts that count. Group 10's rule, "every input marked F … arrives in P5", adds P5 to the `partPhases` of each row with an F input among others, and makes P5 the phase of a row whose inputs are all F (10.3, 10.6 and the rest it lists). A "needs universe" mention adds nothing: its Phase 7 part replaces the peer set, which the row already labels "vs N peers".
- `tab` comes from "Groups by tab".
- `formula` is the Formula cell as plain text.
- `inputs` is the Inputs cell as plain text.
- Generate it once with a scratch script (not committed), then check the phases against each Phase line by hand.

**`computeAll`'s order:**

1. Build the blocks, and the traits with `buildTraits` (Task 14).
2. For each catalog row that isn't dropped: apply `notApplicableReason`, then the reads rule, then the row's `needs`, then its computer. `10.0` is computed here: its `text` is the security's company type, with the label when SIC and FMP's sector disagree.
3. A row whose phase is later than `SHIPPED_PHASE` (P1) returns `notBuilt(phase)`.
4. Deferred rows return `notBuilt('deferred')`.
5. **The recheck (B18; amended 2026-12-25, spec decision 41: one filing at a time, owner).** Entries of `inputs.statements.refiled.filings` whose substitutes are the same (each one's field, set, date and value; never its source, which names its filing) are merged into one rerun, their filings oldest first, and the merged substitute's source names each of them, oldest first. For each rerun: a copy of `inputs` whose statements carry its substitutes (`values[field]` and `sources[field]` of each period it names) and an empty `refiled`, and steps 1 to 4 again on it with the same `quote` and `settings`. Every row whose `RowDef.span` is `'one'`, and B1 to B17, each one period's figure, is compared with its first-run result by `answerChanges` (below). B18 describes the marks themselves, which a copy doesn't carry, so it isn't compared. A `'several'` row isn't compared either (owner, 2026-12-25: one-year rows only): one filing's years beside later filings' would mix two bases. J&J's 2022 revenue growth is +1.6% on the figures used and would read −14.7% with the February 2022 10-K's 2021 ($93,775M, before the Kenvue recast) beside the restated 2022 ($79,990M), a figure no filing reported. Its guard, if it has one, still goes through the rules below: 7.27 reads ten years.
   - **The copies are built once per `inputs` object**, in a module-level `WeakMap` keyed on it (R1: an entry goes with its inputs). A 60 s quote tick reuses them, so 1.16's per-inputs memo (Task 19) holds for each copy as it does for `inputs`, and a tick recomputes only today's points.
   - A row whose answer moved gains `{ kind: 'changed', filings, figures, moved, result }`: the rerun's filings, the labels of the figures they give another value, what moved, and the rerun's result. The row shows its first-run result.
   - **A guarded row** (one whose first run or a rerun sets `guardHeld`) is treated as any other row of its span when `guardHeld` is the same on every run. When the guard holds on some runs and fails on others, a fit is never shown (decision 41: only when it holds on every filing's values):
     - the row shows the first run if its guard failed there, else the first rerun in filed order where it failed;
     - each rerun whose `guardHeld` differs from the first run's gains only `{ kind: 'guard', filings, figures, heldOn }`, `heldOn` `'picked'` when the guard held on the first run and `'other'` when it held on the rerun, and never a `changed` entry;
     - each rerun whose `guardHeld` matches the first run's is compared with it by `answerChanges` when the guard failed on both (neither carries a fit) and the row's span is `'one'`. It gains no entry when the guard held on both, since its fit isn't shown, or when the row's span is `'several'`, as 7.27's is.
   - Only the subject's statements change between runs: the quote, the settings, the rates and the peers' figures stay as they are. A peer is never rerun (Task 19).
   - With `refiled.filings` empty, steps 1 to 4 run once.
   - A substitute naming a period the statements don't hold is skipped, and a rerun left with none isn't run. Task 24 trims them with the periods, so this only guards an inconsistent response.

**`answerChanges(a, b)`** (in `compute.ts`) returns what moved, in this order, and `[]` when nothing did. A number moves when one side is null and the other isn't, the signs are opposite, or the gap is above `FILING_TOLERANCE.pct` of the larger.

- `'state'` and `'guard'`, when the state or `guardHeld` differ;
- `'text'`, when `text` with its numbers masked differs (a run of digits with its sign, commas and decimal point reads as one number), holds a different count of numbers, or one of its numbers moves;
- `'value'`, when `value` moves;
- `'figure:{key}'`, for each figure matched by `key` that moves;
- `'rank:{key}:{part}'`, for each rank in `ranks` matched by key: `part` is `own` or `peers` when one side is null, `pct5y`, `pct10y` or `percentile` when they are more than `RANK_CHANGE_POINTS` apart, and `own.median` or `peers.median` when a median moves.

A smaller move isn't a change: total debt into an EV multiple, or "about 3.1 years" against "about 3.12 years".

**Needs.** For each of a row's `needs`: with `quote` null, the row is `unavailable('quote', 'no price yet')`; with a block marked `unavailable`, the row is `unavailable` with that block's `source` and `reason`. The first need that fails decides.

**The reads rule** (Phase 1c intro, "What a row reads"). A row's type reason, worked out once per id and `computeAll`:

- For a B id: the first figure in `blockFigures(id, type)` that `figureNotApplicable` rules out.
- For a row: `notApplicableReason`; else the first figure in `reads.figures` that `figureNotApplicable` rules out; else the first id in `reads.rows` that has a type reason.
- A reason carried from an input keeps that input's subject: "n/a for {subject}: reads {name} ({id})". The name is the input's catalog name with a trailing parenthetical dropped, its first letter lowercased only when its second is lowercase too: "n/a for REITs: reads owner earnings (3.16)", "n/a for banks: reads EBIT (B7)", "n/a for recent IPOs: reads compound growth rates (5.1)".
- `definitions`, `legRows` and `legFigures` are never followed here. `ctx.typeReason` and `ctx.figureReason` give a computer the same answers for its legs. A row with no `RowDef` yet (a later phase's) gets the matrix only.

- [ ] **Step 1: Write the failing tests:**
  - In `catalog.test.ts`, which uses the real registry:
    - `catalog ids equal the ids in the metrics doc's group tables`. Read the doc with `fs`.
      - Take only lines under `## Shared building blocks` and under the group headings `## 1.` to `## 24.`.
      - Read only tables whose header row's first cell is `Id`. That leaves out Damodaran's rating-band tables in 4g, whose first cells include `4.25` (checked: reading every table there counts 4.25 twice), and the shapes under the score and pack tables.
      - Keep a row when its first cell is `B<n>` (in the building-blocks section) or `<g>.<n>`, where `<g>` is that section's group number.
      - Expect 471 numbered ids plus B1–B18, with no id twice. (This reading gave 441 on 2026-12-17; the dividend pass of 2026-12-21 added 7.29 to 7.48, the value pass the same day added 1.34, 1.35, 2.27, 2.28, 3.30 and 5.17, the owner added 7.49 on 2026-12-22, 7.50 on 2026-12-23, 2.29 and 2.30 on 2026-12-24 and B18 on 2026-12-25, so the same reading gives 471 and B1–B18. Checked on 2026-12-25 with this reading, before B18 was added: 471 and B1–B17.)
      - If the count is off, check the test's reading before touching `catalog.json`. Never edit the catalog to match a count.
    - `9 rows are dropped and 8 deferred`.
    - `10.19's phase is P1 and 7.20's P2`: group 10's Phase line names 10.19 whole (spec decision 42), and group 7's says only that 7.20's FFO is computed from P1, so 7.20 keeps its group's phase.
    - `partPhases (spec decision 44): 4.14 is P1 with ['P5']; 17.7 is P2 with ['P5']; 10.1 is P2 with ['P5']; 10.3 is P5 with []; 10.19 is P1 with ['P2', 'P3', 'P5']; B18 is P1 with ['P2', 'P7']; B17 is P1 with ['P2', 'P7']; 24.2 has []; 3.24 is P1 with ['P7']; 7.20 is P2 with ['P5']; 10.0 is P1 with ['P2', 'P5']; 12.9 is P4 with ['P6']; 16.4 is P2 with ['P5']; 13.19 is P4 with []; 15.3 is P1 with []`.
    - `every phase a cell names after the row's own is in its partPhases, or exempt`: read every cell of the row (the raw table, not `inputs` alone) for `P<n>` and "Phase <n>". Exempt are a P7 inside a "needs universe" clause, an "untested" until P7 in any row (the flags, 7.14, 7.48, 10.44, 24.1: the label names the wait), and the entries in the test's own `PHASE_MENTION_EXEMPT` map, keyed by row and phase (`'17.46:P5'`), each with its reason. The map starts with:
      - Claude's commentary on the row: 1.17:P5, 2.12:P5, 4.3:P5, 9.3:P5, 11.13:P5, 13.8:P5, 17.42:P5, 17.46:P5, 17.47:P5, 24.6:P5.
      - A REIT's base value, `n/a` until P5: 2.15:P5, 13.4:P5.
      - A wait the row's label names: 7.50:P5 ("Not rated yet"), 2.23:P4 (the interim floor before 10.12), and 24.5:P7 ("on restated figures"; B17 itself carries the P7 part).
      - A peer set before P7, "vs N peers": 3.26:P7, 15.8:P7.
      - An owner read's timing: 7.1:P4, 7.29:P4, 7.30:P4, 7.32:P4, 7.15:P3, 10.12:P3, 7.20:P3.
      - A phase named for another row or a design spec section: B2:P4, B6:P3, B6:P9, 2.30:P8, 7.44:P3, 8.12:P4, 9.12:P7.
      The second spec review's scan of all 489 rows found no other mention. A row it flags later gets its Phase line fixed, or an entry with its reason. On 2026-12-28 this would have caught 4.14, 4.15, 17.2, 17.25 and B18 in their Inputs, and B16, B17, 2.23, 3.24, 3.30, 10.0, 12.9, 17.46, 20.9 and 24.6 in other cells; their Phase lines now name them. When it fails, fix the Phase line or add a reasoned entry; never loosen the pattern.
    - `every row has a tab from Groups by tab`.
    - `every P1 row has a computer` (`it.todo` until Task 20).
  - In `compute.test.ts`, which mocks the registry with `vi.mock('../../utils/stocks/metrics/index.js', …)`. The factory gives fake `1.1` (needs `quote`, value = price ÷ 10), `1.16` (needs `priceHistory`) and `3.5` (needs nothing). This is a mock at the module boundary (R3), and the module exists from this task on:
    - `10.0 shows the company type, with the label when FMP's sector differs`.
    - `2.6 is not_built "arrives in P3"`.
    - `a bank's 1.8 is na before its computer runs`.
    - `a new quote changes 1.1 but not 3.5`.
    - `priceHistory unavailable → 1.16 unavailable naming FMP; 1.1 still ok`.
    - `quote null → 1.1 unavailable "no price yet"`.
    - The factory adds fake `3.16` (reads `figures: ['gaapEarnings']`), `1.24` (reads `rows: ['3.16']`), `1.13` (`definitions: ['1.1']`, `legRows: ['B7']`, its computer returning `ctx.typeReason('B7')` as a figure) and `5.4` (reads `rows: ['B11']`; §18 names 5.4 for no type; a fake: the real 5.4 lists B11 under `legRows`, Task 20), and gives every fake a `reads`:
      - `a REIT's 1.24 → na "n/a for REITs: reads owner earnings (3.16)", and neither computer runs`;
      - `a general company's 3.16 and 1.24 compute`;
      - `an unprofitable company's 1.1 is na and its 1.13 computes: 1.1 is only its definition`;
      - `a bank's 5.4 → na "n/a for banks: reads free cash flow (B11)"`;
      - `a bank's 1.13 computes, and its ctx.typeReason('B7') is "n/a for banks: reads operating income (EBIT)"`;
      - `a recent IPO's fake row reading a row §18 turns off for a recent IPO → "n/a for recent IPOs: reads …"`.
    - The recheck (B18): the factory adds a fake `'one'` row reading a period's `financeLeaseLiability` and `sharesOutstandingPit`, a fake `'several'` row reading two years' `financeLeaseLiability`, and a fake guarded row that sets `guardHeld` (`'several'`, as 7.27 is, unless a test says `'one'`):
      - `refiled.filings [] → each computer runs once`;
      - `one filing's lease substitute moves the fake row 5% → a changed entry naming that filing and the figure, with the rerun's result; the row's own value is the first run's`;
      - `a 0.5% move → no entry`;
      - `the 'several' row moves 5% on a rerun → no entry, and its value is the first run's` (owner: one-year rows only);
      - `one filing giving the lease figure and the share count other values → one rerun with both substitutes, and one entry naming both figures` (the J&J shape: a recast's lines move together);
      - `two filings → two reruns, an entry for each that changes the row, in filed order`;
      - `two filings giving the same values, with sources that name each → one rerun, one entry naming both, and the copy's sources name both, oldest first` (P&G's FY2017 and FY2018 10-Ks);
      - `with one marked figure, B18 gains no refiled entry` (B18 is real here: `blockResults` isn't mocked);
      - `the guarded row holds on the first run and fails on a filing's → it shows that rerun's result, with a guard entry heldOn 'picked' and no changed entry`;
      - `the guarded row fails on the first run and holds on a filing's → it shows the first run's result, with a guard entry heldOn 'other' and no changed entry`;
      - `the guarded row holds on the first run, fails on filing A's and holds on filing B's with another c → it shows A's result; A has a guard entry heldOn 'picked'; B has no entry`;
      - `the guarded row fails on every run and a rerun's median moves 3% → no entry; the same with a 'one' guarded row → a changed entry, which carries no fit`;
      - `every rerun gets the same quote and settings`;
      - `a substitute for a quarter the statements don't hold → skipped; a filing with only such substitutes → no rerun, and each computer runs once`;
      - `a new quote on the same inputs reruns on the same copy objects` (the fake row records the inputs it is given).
    - `answerChanges`: `value 58 vs 59 → ['value'] (1.7%)`; `21.3 vs 21.35 → []`; `ok vs missing → starts with 'state'`; `text "Fair" vs "Good deal" → ['text']`; `text "about 3.1 years" vs "about 3.12 years" → []`; `text "3 of 5 years" vs "4 of 5 years" → ['text']`; `guardHeld true vs false → includes 'guard'`; `both null, same state → []`; `−0.1 vs 0.1 → ['value'] (sign)`; `a figure moving 2% under an unchanged headline → ['figure:{key}']`; `pct5y 40 vs 44 → []; 40 vs 46 → ['rank:1.6:pb:pct5y']`; `peers null on one side → ['rank:{key}:peers']`; `a rank's own median moving 2% → ['rank:{key}:own.median']`.
  - In `reads.test.ts`, on the real registry, over every id in `ROW_DEFS` (none until Task 16, so these pass empty here and bite from Task 16):
    - `every row's reads cover what its catalog cells cite`:
      - Every catalog id in its Inputs cell's `D (…)` lists and every parenthesized catalog id in its Formula cell (`(3.16)`, `(B11)`; a number that isn't an id, such as `(0.8)`, is skipped), less its own, is in `reads.rows`, `reads.legRows` or `reads.definitions`. An `X: as N.N` entry reads row N.N's Inputs cell in its place.
      - Every field its Inputs cell names that the test's own map ties to a figure is in `reads.figures` or `reads.legFigures`. The map: `netIncome`, `cfNetIncome`, `eps`, `epsDiluted` and "EPS rebuilt" to `gaapEarnings`; `operatingIncome` and `ebitda` to `operatingIncome`; `freeCashFlow` to `fcf` (no code reads it: FCF is B11, CFO − capex, which the block check covers); `totalCurrentAssets` and `totalCurrentLiabilities` to `currentAccounts`.
      - A list in the test exempts a figure a row's own text keeps for the types it applies to, each with its reason, starting with 7.20's and 10.19's `gaapEarnings` (FFO starts from net income, and §18 keeps it). The runtime check below reads the same list. A REIT's B8 needs no entry: `blockFigures('B8', 'reit')` is `[]`.
      - If the reading gets a cell wrong, fix the reading, never the catalog.
    - `the reads graph has no cycle` (over `rows`, `legRows` and `definitions`). 5.1 cites 7.20, not 10.19, for a REIT's FFO per share for this reason (Task 20).
    - `a row's span matches what it reads` (B18; owner, 2026-12-25):
      - A row that reads a `'several'` row in `reads.rows` or `reads.legRows` declares `'several'`.
      - In the Proxy run below, a `'one'` row fails when it read one field from two periods more than 375 days apart. A TTM's quarters and a year's begin and end balance sheets sit inside that; `buildBlocks`' own reads, B9's 5-year median among them, count as the blocks'.
      - Year-on-year rows sit inside 375 days too, so a list in the test names rows that must declare `'several'` whatever they read: 5.1, 5.2, 5.6, 5.12 and 1.16; and 5.8, 1.6 and 1.13 must declare `'one'`. Each counts once P1 has its `RowDef`.
    - `no row computes on a field its type can't supply`:
      - One made-up company per type, with `companyType` set to it and its statements as Task 12 leaves them (`FINANCIAL_NA_FIELDS` `na` for `NO_CLASSIFIED_BALANCE_SHEET`'s types), plus an unprofitable general company, a recent IPO and a fee business whose `currentAssetsReported` is false.
      - Each period's `values` and the `BuildingBlocks` object are wrapped in Proxies that record what is read, and each `ROW_DEFS[id].compute` is spied on to note which row is running. `buildBlocks` runs with recording paused, step 1's call and 1.16's daily ones alike, so a block's own reads count as the block's, not the row's.
      - A row that comes back `ok` fails the test when it read a field the map ties to a figure ruled out for that company and not in its `legFigures` (a row that reads both `netCashProvidedByOperatingActivities` and `capitalExpenditure` counts as reading `fcf`: FCF built by hand); when it read a block key whose B id has a type reason for that company and isn't in its `legRows` (the test's table of keys: `ebit` B7, `ebitda` B8, `nopat` B10, `fcf` and `fcfAfterSbc` B11, `fcff` B12, `investedCapitalOperating` B13, `investedCapitalFinancing` B14, and the rest of `BuildingBlocks`); or when an id in its `reads.rows` has a type reason or came back `na` for that company.
- [ ] **Step 2: Run them.** `npx vitest run src/__tests__/stocks/catalog.test.ts src/__tests__/stocks/compute.test.ts src/__tests__/stocks/reads.test.ts`. Expected: FAIL, apart from `reads.test.ts`, which passes on the empty registry.
- [ ] **Step 3: Implement it.** `ROW_DEFS` stays empty until Tasks 16–20 fill it. The "every P1 row has a computer" test stays `it.todo` until Task 20 turns it on.
- [ ] **Step 4: Run them again.** Expected: PASS, apart from the todo.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the catalog registry and computeAll`.

### Task 16: Quality and profitability (group 3, P1 rows)

**Files:**

- Create `src/utils/stocks/metrics/quality.ts`
- Test: `src/__tests__/stocks/quality.test.ts`

**Rows:**

- Computed: 3.1 (both figures; the "leases capitalized (ROIC only)" figure shows `missing` "no FMP field for operating lease liabilities", as 4.10's lease-adjusted figure does, until the parity source lands: it needs operating-lease right-of-use assets and liabilities, which Phase 1 doesn't fetch, and never reads FMP's `capitalLeaseObligations*` or the finance-lease figure in their place; the WACC spread is `not_built` P3), 3.2 to 3.13, 3.16 to 3.23, 3.24 (the unstandardized level only; the standardized form is `not_built` P7, as the catalog says), 3.25, 3.27 (from the `employees` block, `unavailable` when it is) and 3.29.
- Elsewhere: 3.14 and 3.26 are Task 19's.
- 3.12's figures include `rdToSales` (R&D ÷ revenue), which 3.26's top-third cut ranks (Phase 1c intro, "Figure keys").
- `not_built`: 3.15 (P5), 3.28 (P3) and 3.30 (P2).
- `R_AND_D_LIFE_YEARS` for 3.2 defaults to 5 for every industry until a later phase sets values by industry. Plan call: the spec leaves the industry table open.
- **Produces** `ownerEarningsRange(ctx): { a: NormValue; b: NormValue; c: NormValue }` (3.16), which Task 17 uses for 1.24.

- [ ] **Step 0: Check the unverified forms** (Phase 1c intro): 3.23 and 3.29, which the catalog gives "from memory", plus any other row in this task that it marks `unverified`.
- [ ] **Step 1: Write the failing tests,** one case per row with hand-checked numbers, plus each row's n/a or `missing` branch. These cases are required:
  - `3.1 with and without goodwill on average capital; negative capital → na "n/a, negative capital"`.
  - `a fee business without current assets: 3.1 divides by B14, labeled "capital from the financing side"` (3.1 lists B13 under `legRows` and swaps in B14 when `ctx.typeReason('B13')` is set; owner, 2026-12-22).
  - `3.1's leases-capitalized figure is missing "no FMP field for operating lease liabilities", never computed from the finance-lease figure`.
  - `3.5 bank with FMP's grossProfit = revenue → na, not 100%` (grossProfit is na for a bank whatever FMP sends, Task 12).
  - `3.6 bank → na, not an EBIT-margin stability`.
  - `3.6 needs 10 years: 6 years → missing "needs 10 years; has 6"`.
  - `3.7 CFO ÷ NI over 1, 3 and 5 years`.
  - `3.16 shows three estimates and their range`.
  - `3.17 is missing when interest expense is missing (finding 2)`.
  - `3.18 is missing when a balance-sheet item is missing, never zero-filled`.
  - `a bank's 3.3: ROE and the three-part DuPont compute; the five-part is na "n/a for banks: reads operating income (EBIT)"` (§19 bank item 4 reads 3.3). `A REIT's 3.3 is na, reading GAAP earnings`.
  - `a bank's 3.4: ROA computes; ROCE and the cash return are na` (`legRows: ['B7', 'B11', 'B13']`, `legFigures: ['currentAccounts', 'gaapEarnings']`: its ROA reads `netIncome`, so a REIT's ROA is `na` too).
- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/quality.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the quality and profitability rows`.

### Task 17: Valuation multiples (group 1, P1 rows)

**Files:**

- Create `src/utils/stocks/metrics/valuation-multiples.ts`. This is plain ratios, not `valuation/`.
- Test: `src/__tests__/stocks/valuation-multiples.test.ts`

**Rows:**

- Computed: 1.1, 1.4 (labeled "on history"), 1.5 to 1.13, 1.14 (real EPS deflated with `CPIAUCSL` from `inputs.macro`), 1.18, 1.23, 1.24 (from 3.16's range), 1.25, 1.26, 1.27, 1.28 and 1.29.
- **10.19's Phase 1 part** (spec decision 42, a REIT only; amended 2026-12-26). Figures `ffo` (Task 14's `ffo()`, TTM dollars), `ffoPerShare`, `pffo` = price ÷ `ffoPerShare` and `ffoYield` = `ffoPerShare` ÷ price; `value` is `pffo`. FFO per share at or below 0 makes `pffo` `na` ("undefined: FFO is negative; see the FFO yield"), as 1.1 does, and `ffoYield` stays. A missing `ffo` makes all four missing with its reason. `pAffo` and `affoYield` are `not_built` ("arrives in P2"), and the base value `not_built` ("arrives in P3"). For every other type the row is `na` ("n/a: a REIT's row"). It sits here, not in a group 10 module, because it is a plain multiple; P2's REIT pack takes it over.
  - Its `RowDef`: `span: 'one'`, `needs: ['quote']`, `reads: { definitions: ['2.1', '2.7', '5.1', '7.20', '10.21'] }`. Those are the base value's citations, which P3 moves to `rows`; Task 15's exemption list holds its `gaapEarnings`, as it does 7.20's.
  - Each P1 figure's label adds `ffo()`'s `basis` when it has one ("through 2026-03-31: EDGAR hasn't posted …", "fiscal 2025: …").
  - Each P1 figure's label also carries, always, `"built from SEC data, not the company's own FFO: it adds back all the depreciation on the cash-flow statement and none of its joint ventures', so it can differ from the company's figure by a few percent, more for a REIT that owns much through joint ventures (2025 check: within 2% a share for 4 of 5 REITs, Essex 5% low)"` (spec decision 42, "Labeled as SEC-built"; owner, 2026-12-26).
  - 7.20 itself stays `not_built` ("arrives in P2", Task 15): its FFO part is Task 14's `ffo()`, shown here.
- Elsewhere: 1.16, 1.17 and 1.20 are Task 19's.
- `not_built`: 1.2 (P5), 1.15 (P3), 1.19 (P3), 1.21 (P5), 1.22 (P2), 1.30 (P3), 1.31 (P2), 1.32 (P2), 1.33 (P2), 1.34 (P2) and 1.35 (P2).
- 1.3 is a tombstone and is skipped.

- [ ] **Step 0: Check the unverified forms** (Phase 1c intro). They are 1.27, whose catalog row says "read the paper before coding" because the net-debt sign is in doubt; 1.28's NNWC weights; and any other row in this task the catalog marks `unverified`.
- [ ] **Step 1: Write the failing tests:**
  - `1.1: price 150, TTM NI 100, preferred 0, diluted 10 → 15`.
  - `1.1 with TTM NI −20 → na "undefined: earnings are negative; see 1.13"`.
  - `1.6 shows P/B and P/TBV as figures pb and ptbv; negative equity → na`.
  - `1.7's figures pfcf, fcfYield, pfcfAfterSbc and fcfYieldAfterSbc`.
  - `1.13's figures ey and ebitEv; a bank's ebitEv is na, and so is a REIT's`.
  - `10.19 for a REIT: price 60, ffoPerShare 4.00 → pffo 15 and ffoYield 6.67%; pAffo not_built "arrives in P2"`; `FFO per share −0.50 → pffo na "undefined: FFO is negative; see the FFO yield", ffoYield computes`; `ffo missing (no gain tagged) → every figure missing with that reason`; `ffo disputed → every figure disputed`; `ffo through EDGAR's lag → each figure's label carries the basis`; `each P1 figure's label carries the SEC-built note, with or without a basis`; `10.19 for a bank → na "n/a: a REIT's row"`; `7.20 for a REIT → not_built "arrives in P2"`.
  - `a bank's ey computes and its ebitEv is na; a REIT's ey is na "n/a for REITs: reads GAAP earnings", so its whole 1.13 is na` (1.13 declares `rows: ['B6']`, `legRows: ['B7']`, `legFigures: ['gaapEarnings']`, `definitions: ['1.1']`).
  - `a REIT's 1.14 and 1.24 are na, each reason naming what it reads`.
  - `1.8 EV ÷ TTM EBITDA`; `1.8 with TTM EBITDA −5 → na "undefined: EBITDA isn't positive"` (Review Focus 4); `1.8 for a REIT whose B8 has the basis "gains not removed: …" adds it to its label` (spec decision 45).
  - `a REIT's 1.8 with EV 16,900, EBITDAre 1,080 and ebitda.plain 1,050 → value 15.65 and figure plain 16.10, labeled "on plain EBITDA (property-sale gains and impairments left in)"; with B8 plain, the figure equals the value; EBITDAre −20 and ebitda.plain 50 → the value is na "undefined: EBITDA isn't positive" and the figure plain is 338.00; ebitda.plain −10 → the figure plain is na "undefined: plain EBITDA isn't positive"; a general company's 1.8 has no plain figure` (spec decision 45).
  - `1.13 earnings yield is defined when earnings are negative, an unprofitable company's included`.
  - `1.14 with 6 years of EPS → missing "needs 7 years; has 6"`.
  - `1.14 deflates each year's EPS by CPIAUCSL`.
  - `1.24 shows the range from 3.16's estimators`.
  - `1.28 needs a classified balance sheet: bank → na`.
  - `computeAll with the real rows: a new quote changes 1.1 and leaves 3.5 alone` (Task 15 tested the mechanism on fakes).
- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/valuation-multiples.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the valuation multiples`.

### Task 18: Financial-strength basics (4g) and 15.3

> **Decision 55 (2026-12-31).** The B4 test below (`STD + LTD + 6,761`) is superseded: B4 is built from the filing's own debt and lease tags. Task 6c's amendment rewrites it with figures from its As found (Global Constraints).

**Files:**

- Create `src/utils/stocks/metrics/strength.ts` and `src/utils/stocks/metrics/macro-rows.ts`
- Test: `src/__tests__/stocks/strength.test.ts`

**Rows:**

- Computed: 4.9, 4.10 (the lease-adjusted figure shows `missing` "no FMP field for operating lease liabilities" until the parity source lands), 4.13, 4.14 (core only when FCF is negative), 4.15, 4.22, 4.23 and 4.24.
- 15.3 is computed in `macro-rows.ts`.
- Every other row in group 4 is `not_built` with its phase.

- [ ] **Step 1: Write the failing tests:**
  - `4.9 with interestExpense missing (the Apple case) → missing, with the reason naming finding 2`.
  - `4.9 EBIT 85 ÷ interest 10 → 8.5`.
  - `4.10 net debt ÷ EBITDA; bank → na`; `4.10 with net debt 5,000 and EBITDA −10 → na "undefined: EBITDA isn't positive", never −500` (Review Focus 4); `4.10 for a REIT whose B8 has the basis "gains not removed: …" adds it to its label` (spec decision 45).
  - `a REIT's 4.10 with net debt 5,900, EBITDAre 1,080 and ebitda.plain 1,050 → value 5.46 and figure plain 5.62; a general company's 4.10 has no plain figure` (spec decision 45).
  - `4.13 a bank's current ratio → na`.
  - `4.14 burn from the last two quarters, annualized ÷ 12`.
  - `4.14 for a bank and for a REIT → na with figureNotApplicable's fcf reason` (4.14 declares `figures: ['fcf']`: its burn, CFO − capex, is FCF in any form, though its Inputs cell cites no B11).
  - `4.23 years to repay = net debt ÷ FCF`.
  - `4.15, 4.23 and 4.24 read B4: on a WMT-shaped company (finance leases 6,761 from EDGAR, operating leases 15,572 not counted), debt ÷ equity uses STD + LTD + 6,761`. FMP's `totalDebt` is never in `values` (Task 12), so a row can't reach it.
  - `15.3's figures fcf = FCF yield − DFII10 and earnings = earnings yield − DFII10`.
  - `15.3 for a bank: fcf is na, earnings computes`.
  - `15.3 for a REIT: fcf and earnings are both na, earnings with 1.13's ey reason` (15.3 declares `legRows: ['1.7']`, `legFigures: ['gaapEarnings']` and `definitions: ['1.13']`: a REIT's 1.13 is `na` only through its legs, which the reads rule doesn't follow, so 15.3's earnings leg checks the figure itself).
  - `15.3's fcf is na wherever 1.7 is (bank, insurer, lender_broker, reit, utility), with 1.7's reason`. A 15.3 that computed its own FCF yield would show a number where 1.7 shows n/a, and a bar in Summary item 3.
  - `15.3 with rates unavailable → unavailable naming FRED`.
  - `4.9 for a bank or a lender_broker → na` (the matrix, Task 8).
- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/strength.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the financial-strength basics and 15.3`.

### Task 19: Own history (1.16, B17) and peer ranks (1.17, 1.20, 3.14, 3.26)

> **Decision 55 (2026-12-31).** The test below on a past day's 1.8 ("EV includes the period's EDGAR finance lease") is superseded: a period's B4 comes from its debt and lease tags, and a period they can't build leaves those days without a 1.8 point. Task 6c's amendment rewrites it (Global Constraints).

**Files:**

- Create `src/utils/stocks/metrics/history.ts` (1.16) and `src/utils/stocks/metrics/peer-rank.ts` (1.17, 1.20, 3.14 and 3.26, and the pure ranking helpers)
- Create `src/utils/stocks/peer-figures.ts` (`computePeerFigures`). It sits outside `metrics/` because it calls `computeAll` (Phase 1c intro, "no import cycles").
- Test: `src/__tests__/stocks/history.test.ts`, `src/__tests__/stocks/peer-rank.test.ts` and `src/__tests__/stocks/peer-figures.test.ts`

**Interfaces:**

```ts
// history.ts
export const HISTORY_FIGURES: readonly FigureKey[] = [
  '1.1',
  '1.5',
  '1.6:pb',
  '1.6:ptbv',
  '1.7:pfcf',
  '1.7:pfcfAfterSbc',
  '1.8',
  '1.9',
  '1.10',
  '10.19:pffo', // a REIT only (spec decision 42): na for every other type, so left out
  '15.3:fcf',
  '15.3:earnings',
]; // ranked on the yield form, so loss years stay in the sample
export function sessionDateFor(acceptedDate: string): string;
// NY time; at or after that day's close (getMarketCloseHourET in src/data/marketHours.ts: 16:00, or 13:00 on a half day) → the next calendar day.
// EARLY_CLOSE_DATES covers 2025–2028 only, so an older half day reads as a 16:00 close: a filing accepted between
// 13:00 and 16:00 that day joins that day's close, one session early. Plan call: rare, and one day in a daily series.
export function firstCloseOnOrAfter(
  closes: DailyClose[],
  date: string,
): DailyClose | null;
export function ownHistory(key: FigureKey, ctx: RowContext): OwnHistory | null; // null when the series can't be built
// peer-rank.ts
export const PEER_FIGURES: readonly FigureKey[] = [
  '1.1',
  '1.5',
  '1.6:pb',
  '1.6:ptbv',
  '1.7:pfcf',
  '1.7:pfcfAfterSbc',
  '1.7:fcfYield',
  '1.8',
  '1.8:plain', // a REIT and its peers: 1.8 on ebitda.plain, the basis a REIT's peer rank uses (spec decision 45)
  '1.9',
  '1.10',
  '10.19:pffo', // a REIT and its REIT peers (spec decision 42; Task 23 fits the peers' gains)
  '1.13:ey',
  '1.13:ebitEv',
  '1.20:roc',
  '3.1',
  '3.6',
  '3.7',
  '3.9',
  '3.12:rdToSales',
  '4.9',
  '4.10',
  '4.10:plain', // likewise
]; // every figure a peer rank reads. Each one's row needs at most 'quote', and 11 fiscal years and 8 quarters compute it
export const PEER_RANK_BASIS: Readonly<Record<FigureKey, FigureKey>> = {
  '15.3:fcf': '1.7:fcfYield',
  '15.3:earnings': '1.13:ey',
};
// 15.3 can't be computed for a peer, which has no rates. DFII10 is the same number for every company, so ranking
// the yield gives 15.3's rank exactly
export function figureValue(results: MetricMap, key: FigureKey): number | null; // null unless that row or figure is ok
export function peerPercentile(
  subject: number,
  peers: number[], // inputs.peers.data.peers[i].values[basisKey], the rank's basis key (Task 19), nulls left out
): { percentile: number; median: number; n: number };
// peer-figures.ts
export function computePeerFigures(
  peer: PeerInputs,
  companyType: CompanyType,
): Record<FigureKey, number | null>; // PeerFigures.values, which Task 23 fills
// Runs on the server (Task 23). It builds the peer's StockInputs from its statements, its price as the quote,
// sharesOutstanding = marketCap ÷ price, every block unavailable ("not fetched for peers") and statements.refiled
// emptied, so a peer is never rechecked (B18 reruns the subject only: spec decision 41), runs computeAll,
// and reads each PEER_FIGURES key with figureValue
```

**The rank rows.** Each carries its ranks in `ranks` (Task 7), keyed by figure:

- **1.16** (needs `priceHistory`): one entry per `HISTORY_FIGURES` key that applies to the company type, with `own` from `ownHistory`. A key whose row has a type reason (Task 15's reads rule) is left out, so a bank ranks `1.6:ptbv` and `15.3:earnings`, never `1.9`. So is `10.19:pffo` for every type but a REIT (amended 2026-12-26): its `na` there comes from 10.19's own computer ("n/a: a REIT's row", Task 17), not from the reads rule. A row that is `na` for another reason, such as a P/E on negative earnings, keeps its key and ranks on the yield form. A `15.3` key with `macro` unavailable gets `own: null` and the reason, and the other keys still rank. Its `value` is the years of history the series spans.
- **A REIT's EBITDA basis in the peer ranks (spec decision 45; the owner's "One basis for all" and "Always plain", 2026-12-28).** For a REIT subject, 1.17's `1.8` and 3.14's `4.10` rank the subject and every peer on `1.8:plain` and `4.10:plain`, whatever basis anyone's B8 took. Their `basisKey` is that plain key, and the `ranks` entry keeps the key `1.8` or `4.10`. The label adds "ranked on plain EBITDA (property-sale gains and impairments left in), so every peer compares alike", written "(property-sale gains and impairments left in, {the subject's plain figure} here)" when the subject's B8 removed the gains (its `ebitda.basis` doesn't say "gains not removed"). A subject whose plain figure isn't a value gets `peers: null` with that figure's own reason: "undefined: plain EBITDA isn't positive", or EV's or net debt's (an EDGAR lease request that failed, say), even when the value it shows computes. One whose shown value is `na` (EBITDAre isn't positive) still ranks when its plain figure computes. N counts the peers with a plain figure, so a peer whose EV (1.8) or net debt (4.10) is missing isn't in it. For a REIT subject every peer is normalized as a REIT (Task 23), so every peer with an ok B8 has the plain figures. Every other company type ranks `1.8` and `4.10` on those keys, with no basis label.
- **1.17** (needs `peers`): the same keys, with `peers`. The subject's figure comes from `figureValue`, and each peer's from `values[key]`, both read on the rank's `basisKey`: the key itself, unless `PEER_RANK_BASIS` or a REIT's EBITDA basis (above) names another. A `15.3` key ranks through `PEER_RANK_BASIS`, and its label adds "ranked on FCF yield (the real 10-year is the same for every peer)", or "earnings yield" for `15.3:earnings`. Its `value` is N, the peer count.
- **1.20** (needs `quote`): its figures `ebitEv` and `roc` compute for any company whose type supplies EBIT and current assets (not a bank, insurer, lender or broker, or REIT: Task 15's reads rule), a peer included. With the peers block ok, `ranks` holds their ranks. Without it, the figures stay and `ranks` gives the reason. Its `value` is `ebitEv`. The catalog marks 1.20 `unverified`, so the Phase 1c intro's check applies, and a 1.20 that ships as `notBuilt(id, 'paper')` leaves `1.20:roc` null for peers.
- **3.14** (needs `peers`): the ranks of 3.1, 3.6, 3.7, 3.9, 4.9 and 4.10 against the peers, as a table. Its `value` is the count of legs ranked.
- **3.26** computes its five-lag slopes for any company. With the peers block ok, it ranks `3.12:rdToSales`. Outside the top third it is `na` ("n/a: R&D ÷ sales is outside the top third of N peers"). Inside it, the row shows its slopes. Without peers, the slopes show and the reason reads "top-third cut unavailable: {peers reason}".

**How a history series is built (the owner chose daily, 2026-12-17):**

- One point per trading day: that day's close against the TTM figures in force that day. Those are the figures from the newest statement whose session date (`sessionDateFor(acceptedDate)`) is on or before the day; a statement whose session date isn't a trading day takes effect at `firstCloseOnOrAfter`. Five years is about 1,260 points.
- Not chosen: one point per quarterly statement (about 20 points in 5 years), which misses a selloff in the middle of a quarter.
- **A past day's figures come from Task 14's `buildBlocks`, never from arithmetic of history's own.** For each set of statements in force (one per filing, about 40 in 10 years), history builds the inputs once, with `statements` cut to the periods whose session date is on or before the set's first day. Each day of the set then calls `buildBlocks(thoseInputs, quote)`, with a `Quote` whose price is that day's close, so a past EV has B4's finance-lease term, its "no debt" case and its unavailable rule, exactly as today's does. One pass over the days serves every key in `HISTORY_FIGURES`: each day's blocks are built once and every key reads them, so 10 years is about 2,500 calls in all, not 2,500 per key, all arithmetic.
  - `history.ts` imports `buildBlocks` from `src/utils/stocks/metrics/building-blocks.ts` (Task 14).
  - **The share count on a past day.** `thoseInputs.sharesOutstanding` is the period in force's `sharesPointInTime` (EDGAR's count, Task 13c, else that period's diluted weighted average), so a past market cap uses the count at that balance-sheet date.
  - **Today's point uses the same basis.** It takes today's count (Task 14) only when the newest period's `sharesOutstandingPit` is `ok`. Otherwise it takes the latest quarter's diluted weighted average, as the past points do, so one series never mixes the two bases: a multi-class filer's history stays on the weighted average throughout.
  - A day whose blocks give a figure `missing` or `unavailable` has no point for that figure. The series skips it; it never stands in a value without the missing term.
  - **A REIT's EBITDA keeps one basis (spec decision 45; the owner's "Plain too", 2026-12-28).** For a REIT, 1.16's `1.8` series reads `1.8:plain` on every day, today's point included: EV ÷ that day's `ebitda.plain`, whether that day's B8 removed the gains or fell back. So no day is left out for its gains, nothing switches while EDGAR lags FMP's newest 10-Q, and the drawer's history and peer bars mark the same figure. Its `OwnHistory.label` adds "on plain EBITDA (property-sale gains and impairments left in)". A day whose plain figure isn't a value has no point, as any missing term leaves none. Every other company type's 1.8 series reads `1.8` as before.
  - **No point today** (amended 2026-12-26). When today's yield-form value for a key has no value (`missing`, `unavailable` or `disputed`: a REIT whose trailing FFO is `missing`), that key's `own` is null with today's reason: there is nothing to rank, and an older day's value never stands in. A key whose multiple is `na` today (a P/E on negative earnings) still has its yield-form point, and ranks.
- The series is labeled "on restated figures".
- 15.3's point subtracts that week's `DFII10` from `inputs.macro`.
- **The series don't depend on the quote.** `ownHistory` memoizes the per-day blocks and each key's series per `inputs` object in a module-level `WeakMap`, so a 60 s quote tick recomputes only today's point and the percentiles. An entry goes when its inputs object does (R1).

**The peer labels:**

- Every peer figure says `"vs N peers"`.
- In Phase 1, `inputs.peers` labels it "screened on FMP data only".

- [ ] **Step 1: Write the failing tests:**
  - In `history.test.ts`:
    - `acceptedDate 2024-11-01 16:05:00 joins the next session's close`.
    - `acceptedDate 15:59:59 joins the same day's close`.
    - `a 14:00 filing on a half day in EARLY_CLOSE_DATES joins the next session's close`.
    - `the daily series steps to a statement's figures on its session date, not before`.
    - `10 years of daily history call buildBlocks once per trading day, shared by all 12 keys` (a spy counts the calls).
    - `a past day's 1.6:pb divides by the period in force's EDGAR count; today's point uses shares-float when the newest period's EDGAR count is ok, and the diluted weighted average when it is missing`.
    - `a past day's 1.8 uses that period's B4: on a WMT-shaped history, EV includes the period's EDGAR finance lease, and a period whose finance lease is missing leaves those days without a 1.8 point`.
    - `a REIT's 1.8 series reads EV ÷ ebitda.plain on every day: one tagged today but not in 2022 keeps its 2022 points, today's point is 16.10 while the row shows 15.65, and its OwnHistory.label adds "on plain EBITDA (property-sale gains and impairments left in)"; a general company's 1.8 series reads 1.8` (spec decision 45).
    - `a Saturday acceptance joins Monday's close` (the first close on or after).
    - `percentile rank within 5 and 10 years on the yield form, a loss year included`.
    - `fewer than 8 quarters → null and the row shows missing`.
    - `1.16 ranks 1.7:pfcfAfterSbc on FCF after SBC, not plain FCF`.
    - `a bank's 1.16 ranks 1.6:ptbv and 15.3:earnings, and leaves out 1.9 and 15.3:fcf`.
    - `a REIT's 1.16 ranks 10.19:pffo on the FFO yield; a day whose statements in force have a missing gain has no point; a general company's 1.16 leaves 10.19:pffo out`; `a REIT whose trailing FFO is missing today → 10.19:pffo's own is null with that reason, though past days have points`; `a general company with a negative TTM EPS → 1.1 is na today, and its own still ranks on the earnings yield`.
    - `15.3's keys with macro unavailable → own null with the reason naming FRED; the other keys still rank`.
    - `a new quote on the same inputs reuses the cached series`.
  - In `peer-rank.test.ts`:
    - `peer percentile and median with n; a peer whose figure is null is left out of n`.
    - `figureValue reads a row's value for a bare id and a figure for rowId:key, and null when it isn't ok`.
    - `every PEER_FIGURES key's row needs nothing beyond the quote` (the real registry).
    - `1.17 ranks 15.3:fcf through 1.7:fcfYield, with the basis label and basisKey 1.7:fcfYield; a plain key such as 1.1 has basisKey 1.1`.
    - `a bank's 1.17 ranks 1.6:ptbv, not P/B`.
    - `a REIT's 1.17 ranks 10.19:pffo against the peers that have one, and n leaves out a peer whose FFO is missing`.
    - `1.20 keeps ebitEv and roc when peers are unavailable, and its ranks give the reason`.
    - `3.14 ranks 3.1, 3.6, 3.7, 3.9, 4.9 and 4.10`.
    - `a REIT subject whose gains are removed, with 8 peers (2 plain): 1.17's 1.8 and 3.14's 4.10 rank the subject and all 8 on 1.8:plain and 4.10:plain, ranks keeps the keys 1.8 and 4.10, basisKey is the plain key, 1.17's 1.8 label adds "ranked on plain EBITDA (property-sale gains and impairments left in, 16.1× here), so every peer compares alike", and 3.14's 4.10 leg the same with "5.6× here"`; `with every peer's gains removed too → still 1.8:plain and 4.10:plain`; `a plain REIT subject → the same keys, the label without "here"`; `a REIT subject whose ebitda.plain is −10 and EBITDAre 40 → 1.8's peers null, reason "undefined: plain EBITDA isn't positive"`; `a REIT subject whose EDGAR lease request failed → 1.8:plain is unavailable, and 1.8's peers null with that unavailable reason`; `a REIT subject whose EBITDAre is −20 and ebitda.plain 50 → 1.8 is na and its peer rank computes on 1.8:plain`; `a peer whose debt is missing (so its EV and net debt are) → in neither n`; `a general company's 1.17 ranks 1.8 and its 3.14 ranks 4.10, basisKey the key itself, no basis label` (spec decision 45).
    - `3.26 outside the peers' top third by rdToSales → na; inside it → its slopes`.
    - `1.17's label carries "vs 12 peers" and "screened on FMP data only"`.
  - In `peer-figures.test.ts`:
    - `computePeerFigures returns every PEER_FIGURES key, and null for one whose row isn't ok`.
    - `a peer's figures use its price as the quote and marketCap ÷ price as its shares`.
    - `a REIT-typed peer's values carry 1.8:plain and 4.10:plain: for one from the sector round they equal 1.8 and 4.10, for one whose gains were read they don't; a general peer's are null` (spec decision 45).
    - `a peer whose statements carry refiled filings → computeAll runs once for it` (a spy on a fake row's computer).
- [ ] **Step 2: Run them.** `npx vitest run src/__tests__/stocks/history.test.ts src/__tests__/stocks/peer-rank.test.ts src/__tests__/stocks/peer-figures.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement them.**
- [ ] **Step 4: Run them again.** Expected: PASS. The gate's import-cycle test must pass too.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add own-history and peer ranks`.

### Task 20: Growth (group 5, P1 rows), and turning on the P1 completeness test

**Files:**

- Create `src/utils/stocks/metrics/growth.ts`
- Test: `src/__tests__/stocks/growth.test.ts`
- Modify `src/__tests__/stocks/catalog.test.ts`

**Rows:**

- Computed: 5.1 (n = 3, 5 and 10, on every series the catalog lists, with EPS and BVPS rebuilt per B2 (the DPS series is `not_built`, "arrives in P2": catalog 5.1 and 5.2 read the payment record), plus `5.1:revenuePerShare` = revenue ÷ diluted weighted-average shares and `5.1:fcfPerShare` = FCF ÷ diluted weighted-average shares, which §19 item 7 shows and the catalog row doesn't list; revenue per share computes for every type), 5.2, 5.3, 5.4, 5.5 (the code proxy flag only; the stated figure is P5), 5.6, 5.7 and 5.8.
  - 5.8 uses its payout inline (`commonDividendsPaid ÷ netIncome`), since 7.8 is P2.
  - 5.1's FCF-per-share series is `na` for a bank, lender_broker or insurer (§19 item 7; Task 8).
  - For a REIT, 5.1's and 5.2's EPS series is FFO per share (Task 14's `ffoPerShare(period)` for each fiscal year; amended 2026-12-26, spec decision 42), since the catalog swaps it in. A rate whose start or end year has no FFO takes that year's state and reason, with the year named in its label ("FFO for FY2019"), so a `disputed` or `unavailable` year keeps its state: Task 7's `missing()` reads the reason's prefix, and a "needs FFO…" prefix would turn both into `missing`. 5.2's fit takes the state of the first year in its window that has none. 5.1 declares `definitions: ['7.20']` (amended 2026-12-26): its catalog D list cites 7.20 for a REIT's FFO per share, which it reads through Task 14's `ffoPerShare`. Citing 10.19, whose definitions cite 5.1, made a cycle in the reads graph (Task 15), and a real one from P3, when 10.19's citations move to `rows`. Their EBIT, FCF and FCF-per-share series are `na` (`legFigures` and `legRows: ['B11']`).
  - 5.3's and 5.4's FCF legs are `na` for a REIT, a bank, a lender_broker and an insurer, and 5.6's and 5.7's EPS legs for a REIT (`legRows: ['B11']`, `legFigures: ['gaapEarnings']`); their revenue and SBC legs compute.
  - 5.8 declares `legRows: ['3.3', '6.6']` and `definitions: ['7.8']` (its payout is inline).
- `not_built`: 5.10 and 5.11 (P5), and 5.12 to 5.17 (P2).

- [ ] **Step 1: Write the failing tests:**
  - `5.1 CAGR: 100 → 161.05 over 5 years = 10%`.
  - `5.1 with 2 years of history → 3-, 5- and 10-year all missing "needs N years; has 2"`.
  - `5.1 on a negative start value → na`.
  - `5.1 and 5.2 on dividends per share → not_built, "arrives in P2"`.
  - `5.3 per-share minus total`.
  - `5.5 flags years with acquisitions above 5% of revenue`.
  - `5.7 compares the same quarter a year earlier; semi-annual compares halves`.
  - `5.1 for a bank: the FCF-per-share series is na, EPS and BVPS compute`.
  - `5.1:revenuePerShare: revenue 1,000 on 100 diluted shares, then 1,610.51 on 100 five years later → 10%; it computes for a bank and a REIT too`.
  - `5.1 for a REIT: the EPS series is FFO per share (2.00 → 2.4333 over 5 years = 4%), EBIT, FCF and FCF per share are na, revenue and BVPS compute`; `a REIT with FFO missing for its start year → that rate missing with that year's reason and "FFO for FY{year}" in its label, and the other rates compute; a disputed start year → that rate disputed; an unavailable one → unavailable`; `5.2 for a REIT with one missing year in its 5-year window → missing`.
  - `a REIT's 5.3, 5.4, 5.6 and 5.7: the revenue and SBC legs compute; the FCF and EPS legs are na`, and `a bank's 5.3 and 5.4: the FCF legs are na`.
- [ ] **Step 2:** Turn the todo into `it('every P1 row has a computer', …)` in `catalog.test.ts`.
- [ ] **Step 3: Run them.** `npx vitest run src/__tests__/stocks`. Expected: FAIL.
- [ ] **Step 4: Implement it.**
- [ ] **Step 5: Run them again.** Expected: PASS.
- [ ] **Step 6: Gate and commit:** `feat(stocks): Add the growth rows and check every P1 row is computed`. Then land 1c on `main` and push.

---

## Phase 1d: I/O, endpoints and scripts

### Task 21: `rates.ts`, the curve and the `macro` history

**Files:**

- Create `api/_lib/stocks/rates.ts`
- Test: `api/__tests__/stocks-rates.test.ts`

**Interfaces:**

```ts
export const CURVE_SERIES = [
  'DGS1MO',
  'DGS3MO',
  'DGS6MO',
  'DGS1',
  'DGS2',
  'DGS10',
  'DFII10',
  'T10Y2Y',
  'T10Y3M',
  'VIXCLS',
] as const;
export const WEEKLY_HISTORY_SERIES = [
  'DGS3MO',
  'DGS10',
  'DFII10',
  'T10YIE',
  'DFF',
  'VIXCLS',
  'DAAA',
  'DCOILWTICO',
  'DHHNGSP',
  'BAMLH0A0HYM2',
] as const;
export const MONTHLY_SERIES = ['CPIAUCSL'] as const;
export const QUARTERLY_SERIES = ['GDPDEF', 'GNPDEF'] as const;
export interface Curve {
  points: Record<string, { value: number; date: string }>;
  source: 'fred' | 'fred-csv' | 'fmp';
}
type Series = { date: string; value: number }[];
export interface MacroHistory {
  weekly: Record<string, Series>;
  monthly: Record<string, Series>;
  quarterly: Record<string, Series>;
  source: 'fred' | 'fred-csv';
}
export async function getCurve(fmp: FmpSession): Promise<Block<Curve>>;
export async function getMacroHistory(): Promise<Block<MacroHistory>>;
```

**Behaviour:**

- **Source.** With `FRED_API_KEY`, use `/fred/series/observations` (JSON) with `observation_start`. Without it, use `fredgraph.csv?id={series}&cosd={YYYY-MM-DD}`: keyless, `observation_start` is silently ignored and the whole history comes back from 1962 (As found, Phase 0). Both use a 20 s timeout.
  - The CSV's header is `observation_date,{series}`. Any other header is a malformed payload.
  - A `cosd` on a holiday starts at the next trading day.
- **Missing values.** Each series takes its last valid observation. A holiday is `"value": "."` in the JSON and an empty value (`2024-01-15,`) in the CSV; both are skipped. JSON values are strings, parsed with `Number.parseFloat`.
- **Weekly history.** Fetch daily from 20 years ago, then keep the last valid value of each week ending Friday. Monthly and quarterly series are kept as they come.
- **The curve's fallback.** It falls back to FMP `treasury-rates` (`month1` to `year30`). `DFII10`, `T10Y2Y`, `T10Y3M` and `VIXCLS` are then absent, so the rows that read them show `unavailable` naming FRED.
- **Caching.**
  - The curve sits in Redis under `stocks:rates:v1` for 3,600 s.
  - The history sits in R2 under `stocks/macro/fred.json.gz` for 24 h, read through `getRaw`/`putRaw` keyed outside `stocks/raw/`. FRED data is public.
- **Failure.** When everything fails, the result is a `Block` marked `unavailable`.

- [ ] **Step 1: Write the failing tests:**
  - `uses the JSON API when FRED_API_KEY is set`.
  - `uses the keyless CSV when it is not`.
  - `skips "." holiday values in the JSON`.
  - `skips an empty holiday value in the CSV`.
  - `the CSV request carries cosd, and a CSV whose header isn't observation_date,{series} is malformed`.
  - `downsamples to weekly last-of-week`.
  - `falls back to FMP treasury-rates, with source fmp and no DFII10`.
  - `serves Redis within 1 h; a Redis error fetches fresh`.
  - `returns unavailable when FRED and FMP both fail`.
  - `a malformed FRED payload counts as a failure`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-rates.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the Treasury curve and the FRED macro history`.

### Task 22: `market.ts`, the quote and the long history

**Files:**

- Create `api/_lib/stocks/market.ts`
- Test: `api/__tests__/stocks-market.test.ts`

**Interfaces:**

```ts
export async function getQuote(symbol: string, fmp: FmpSession): Promise<Quote>; // throws QuoteUnavailableError when both fail
export class QuoteUnavailableError extends Error {
  readonly sources: string[];
}
export async function getLongHistory(
  symbol: string,
  fmp: FmpSession,
): Promise<Block<DailyClose[]>>; // FMP historical-price-eod/full, 30 years, raw cache 12 h
```

**Behaviour:**

- **Schwab first.** Call `schwabFetch('/quotes?symbols=' + encodeURIComponent(toSchwabSymbol(symbol)) + '&fields=quote')` and read `lastPrice`, `netChange` and `tradeTime`.
- **FMP fallback.** Any `ok: false` falls back to FMP `quote` (`price`, `change`, `timestamp`; As found 0.1 confirms the names). That includes `SCHWAB_TOKEN_EXPIRED`, which also increments `metrics.increment('stocks.quote_schwab_logged_out')`. So does a symbol listed under `errors`. The result carries `source: 'fmp'`.
- A missing change is `null`; a missing price fails that source.
- **The long history's row cap.** On Basic, `historical-price-eod/full` returned at most 5,000 rows, the newest ones: AAPL from 2000-01-01 came back from 2007-02-05 (As found, Phase 0). Unless As found 1a shows Ultimate lifts the cap, `getLongHistory` asks for two windows with `from` and `to`, today−30 y to today−15 y and today−15 y to today (about 3,780 sessions each), and merges them by `date` with no duplicates. The merged series is cached as one raw object. Either window failing makes the block `unavailable`, and so does a window whose oldest or newest row falls outside its own `from`–`to` (FMP ignoring `to` would send the newest rows for both); a half history never passes as a whole one.
- **Phase 1 scope.** Phase 1 has no Schwab daily bars and no UW calls. The long history is FMP's (spec, the `P` source tag). Plan call: nothing in Phase 1 reads Schwab bars.

- [ ] **Step 1: Write the failing tests:**
  - `Schwab quote → source schwab, with change from netChange`.
  - `SCHWAB_TOKEN_EXPIRED → FMP quote, source fmp`.
  - `symbol under errors → FMP`.
  - `a malformed Schwab quote (no lastPrice) → FMP`.
  - `both fail → QuoteUnavailableError`.
  - `long history through the raw cache`.
  - `30 years come from two 15-year windows, merged by date with the shared boundary day once`.
  - `a window whose rows fall outside its from–to range (FMP ignoring to) → the long history is unavailable, never a merged 20 years passed off as 30`.
  - `the older window failing → unavailable block`.
  - `long history FMP 500 → unavailable block`.
  - `malformed history → unavailable`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-market.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the quote with the FMP fallback and the long history`.

### Task 23: `peers.ts`

> **Decision 55 (2026-12-31).** A peer's B4 is built the way the subject's is. Task 6c's amendment replaces the "Peers' finance leases" bullet below with the debt tags' requests (Global Constraints).

**Files:**

- Create `api/_lib/stocks/peers.ts`
- Test: `api/__tests__/stocks-peers.test.ts`

**Interfaces:**

```ts
export const PEER_MIN = 8;
export const PEER_MAX = 20;
export const PEER_BANDS = [
  [0.25, 4],
  [0.1, 10],
] as const;
export interface PeerInputs {
  symbol: string;
  name: string;
  price: number;
  marketCap: number;
  normalized: NormalizedStatements; // split-adjusted; server-side only, never sent to the browser
}
export interface PeerSet {
  peers: PeerFigures[]; // Task 7: each peer's PEER_FIGURES values from computePeerFigures (Task 19)
  basis: string;
  labels: string[];
}
export async function selectPeers(
  subject: {
    symbol: string;
    industry: string | null;
    sector: string | null;
    marketCap: number;
    companyType: CompanyType;
  },
  fmp: FmpSession,
): Promise<Block<PeerSet>>;
```

**Behaviour:**

- **The subject's market cap** for the bands is the profile's `marketCap`. It only picks peers; the page's B3 comes from the engine.
- **Candidates.** Call the screener, with As found 1a's path and filters, for the industry within 0.25–4× and on NYSE, NASDAQ and AMEX. A malformed screener row is skipped, not fatal.
  - The subject is never its own peer: drop its symbol, and any candidate with its CIK (when the screener row carries one, As found 1a) or else its `companyName`. That also drops a share-class twin, such as GOOG for GOOGL.
  - Twins among the candidates collapse the same way: the nearer one stays.
- **Order of work, which bounds the calls.**
  - Rank every candidate by `|ln(cap ÷ subjectCap)|` first.
  - Then walk the ranked list. Check layer 1 from the screener row, or with a profile call when As found says the screener lacks the flags. Layer 1's SIC exclusion reads `sec-profile`'s `sicCode`, since `profile` has none: one `sec-profile` call per candidate the walk reaches, unless As found 1a shows the screener row carries the SIC code. Fetch the statements and splits of each candidate that passes, until 20 are fetched. A profile check is made only on a candidate the walk reaches, so a 300-company industry costs no more than a small one.
  - Drop any non-USD reporter, and keep walking in batches of 5 until 8 USD peers remain or the list runs out.
  - **The cap.** At most 28 companies are touched in one lookup: the 20 nearest plus 8 replacements, each costing up to 9 FMP calls (a profile, a `sec-profile` for layer 1's SIC check, the split list and six statements). With the subject's 22 or so, the worst case is about 274 calls, so 10 lookups a minute (2,740) stay under FMP's 3,000 (the spec budgets about 224).
- **Widening.** With fewer than 8 peers, widen to 0.1–10×, then use the sector in place of the industry, then FMP `stock-peers` (`basis: 'same exchange only'`). The cap covers every round.
- **Peers' statements.** 11 fiscal years and 8 quarters, through the raw cache. The limit is in the key (Task 10), so these never stand in for a lookup of the peer itself. Normalize them with `normalizeStatements` under the subject's company type, with `filesTenQ: true`. Plan call: peers share the subject's industry.
- **Peers' filings under another filer (owner, 2026-12-27, narrowed after the second spec review; spec decision 43, open question 14).** Before its EDGAR requests, each kept peer with a CIK whose `sector` is `Real Estate` or `Utilities` gets `getSubmissionsProjection(cik)` (Task 4), then `getCoFiledFacts(cik, projection)` (Task 13e), and its lease and gains getters take the result as `coFiled`, so each is read once with the filings found. When either request throws (`getSubmissionsProjection` throws; it never returns null), the peer's getters take no `coFiled`: its newest filings filed elsewhere run under the lag rules, labeled, until its newest EDGAR balance sheet is more than `EDGAR_LAG_DAYS` behind FMP's newest quarter, when its lease figure and FFO read `missing` and it drops out of those ranks. The labels gain `"{N} peers' EDGAR filing checks failed: their newest filings under a partnership read as not posted"` when N > 0. A peer of any other sector makes neither request and its getters take no `coFiled`, so a filing of its filed elsewhere reads as not posted, under the same lag rules, labeled; no co-filer outside REITs and utilities was seen. Checking every peer would cost a bank with JPM, BAC, C, WFC, GS and MS as peers 50 or more requests and about 20 MB each hour, since a projection is cached 1 h and JPMorgan's reads 11 older pages. About 2 requests a checked peer, plus about 3 for one whose newest filings are under its partnership: about 60 for 20 REIT peers, about 8 s at 8 a second, again once the 1 h projection copies lapse.
- **Peers' finance leases.** Each kept peer's `getFinanceLeaseFacts(cik, 'recent', undefined, coFiled)` (Task 4b; `coFiled` from the bullet above), then `applyFinanceLeases` (Task 13b), so its B4, net debt and EV count finance leases the way the subject's do. A peer's figures use the values picked: `computePeerFigures` empties its `refiled` (Task 19).
  - The peer's CIK comes from its screener row when As found 1a shows the row carries one, else from Task 11's `ciksForTickers`, called once per lookup for every kept peer that lacks one, so `company_tickers.json` is read and parsed once, not once per peer.
  - With no CIK, or when the fetch throws, the peer is kept: `applyFinanceLeases(…, { unavailable })` makes its debt-based figures null, so it drops out of those ranks only (`figureValue` is null unless the figure is ok). The labels gain `"{N} peers without EDGAR finance leases: left out of the debt and EV ranks"` when N > 0.
  - These requests run through the shared EDGAR limiter: at most 5 per peer, 140 for 28 peers, about 17.5 s at 8 a second on a cold lookup, besides the check's (above). Every type requests `AssetsCurrent`: from P2, catalog 10.0's statement test reads it for every company (no `AssetsCurrent` and a `Deposits` tag means bank), and a cached copy then serves whatever type the company reads as. Task 33 measures it.
- **Peers' REIT gains (amended 2026-12-26, spec decision 42).** When the subject is a REIT, each kept peer from a round that screened on the subject's industry (before the sector widening) also gets `getReitFlowFacts(cik, 'recent', { notBefore, coFiled })` once its lease facts resolve, `notBefore` being their `fetchedAt` and `coFiled` the peer's own ("Peers' filings under another filer"; no `newestFilingDate`, as before: the peer's projection serves the check only), and `applyReitFlows` with those lease facts (Task 13d), so its `10.19:pffo` is worked out as the subject's is. A peer from the sector round or from `stock-peers` may not be a REIT, though it is normalized under the subject's type ("Peers' statements"): it makes no gains request, and its `10.19:pffo` is null. No other subject's peers make these requests: 7 per peer, about 140 more for 20 peers, about 18 s at 8 a second on a cold lookup. A peer's refused filing reads as the subject's does (Tasks 13b and 13d): its FFO is `missing`, so it drops out of the P/FFO rank.
  - With no CIK, or when its gains fetch or its lease fetch throws, the peer is kept, with that argument `{ unavailable }` to `applyReitFlows`: its FFO is null, so it drops out of the P/FFO rank only. A peer whose FFO is missing because a gain isn't tagged drops out the same way (PLD, SPG and WELL are peers of many REITs).
  - The labels gain `"{N} peers have no FFO (a gain not tagged, EDGAR unavailable, or outside the REIT's industry): left out of the P/FFO rank"` when N > 0.
- **Peers' splits.** Each peer's `/splits` comes through the raw cache (12 h). `detectSplitAdjustment` runs on each series with `todayShares = { count: marketCap ÷ price, asOf: null }`, then `applyShareAdjustments`. A peer that split within its 8 quarters gets the same correction as a subject, so its per-share figures aren't off by the split factor.
- **A peer that fails is dropped.** It is left out, and the next nearest candidate takes its place, counting toward the 28, when:
  - its statements or splits fetch throws an `FmpError`;
  - `normalizeStatements` throws on a malformed recent record;
  - or its split adjustment comes back "unchecked". A peer carries figures only, with no label to warn of a wrong share basis, so a peer split nothing has been filed since is left out.
  - The labels gain `"{N} peers dropped: FMP data malformed or unavailable"` when N > 0. One bad peer never makes the whole block `unavailable`.
- **Figures, not statements.** For each kept peer, `computePeerFigures(peer, subject.companyType)` (Task 19) runs here on the server, and the `PeerSet` carries only the resulting `PeerFigures`: its `values` beside the peer's symbol, name, price and market cap. A peer's statements would cost about 125 KB each in the response; its figures cost about 1 KB. The browser still computes each percentile from the peer set (spec: "computed in the browser from the peer set").
- **The figures peers rank on.** `PEER_FIGURES` (Task 19) lists only figures that 11 years and 8 quarters can compute. 3.6's 10-year stability and 3.7's 3- and 5-year sums are on it; a row needing more stays off.
- **Labels.** Always `"screened on FMP data only"` in Phase 1.

- [ ] **Step 1: Write the failing tests:**
  - `5 in band → widens to 0.1–10×`.
  - `still short → sector, then stock-peers with "same exchange only"`.
  - `an ETF candidate is dropped`.
  - `a CAD reporter is dropped`.
  - `fetches statements for the 20 nearest only, then the next 5 when CAD reporters leave fewer than 8`.
  - `never touches more than 28 companies, profile checks included`.
  - `the subject is not its own peer, and GOOG is dropped as GOOGL's twin`.
  - `a 300-candidate industry makes profile calls only for the candidates the walk reaches`.
  - `a malformed screener row is skipped`.
  - `a peer whose recent statement is malformed is dropped, the next nearest is fetched, and the label counts it`.
  - `a peer whose statements time out is dropped the same way`.
  - `a peer's unrestated 2-for-1 split inside its 8 quarters is adjusted before its figures are computed`.
  - `a peer whose split nothing has been filed since is dropped and replaced`.
  - `a peer's EV figures count its EDGAR finance leases`.
  - `a peer whose lease fetch throws, or that has no CIK, keeps its other figures, has null debt and EV figures, and the label counts it`.
  - `each kept peer with a CIK in Real Estate or Utilities: getSubmissionsProjection, then getCoFiledFacts, before its lease and gains requests, and both take its coFiled`; `a Financial Services peer with a CIK makes neither request, and its getters take no coFiled`; `a peer whose projection request or check throws keeps its figures, its getters take no coFiled, and the label counts it`; `a peer with no CIK makes neither request`; `a peer whose newest filing is refused has a null 10.19:pffo and a missing financeLeaseLiability, so no B4 or EV`.
  - `a REIT subject's industry peers each get getReitFlowFacts(cik, 'recent', { notBefore: their lease facts' fetchedAt }) with no newestFilingDate and carry 10.19:pffo; a general subject's peers make no such request`; `a REIT subject's peer from the sector round makes no gains request, has a null 10.19:pffo, and the label counts it`.
  - `a REIT peer whose gains fetch or lease fetch throws, or that tags no gain, keeps its other figures, has a null 10.19:pffo, and the label counts it`.
  - `the block carries PeerFigures and no statements`.
  - `screener 500 → falls back to stock-peers`.
  - `both fail → unavailable block`.
  - `label always present`.
- [ ] **Step 2: Run it.** `npx vitest run api/__tests__/stocks-peers.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Select peers with the minimum and widening rules`.

### Task 24: The lookup orchestrator and the two endpoints

> **Decision 55 (2026-12-31).** The EDGAR requests a lookup makes change with the debt tags. Task 6c's amendment updates them here (Global Constraints).

**Files:**

- Create `api/_lib/stocks/lookup.ts`, `api/stocks/lookup.ts` and `api/stocks/quote.ts`
- Modify `api/_lib/stocks/fmp-schemas.ts` (the dividends schema and the header comment)
- Modify `src/main.tsx` (two `protect` entries)
- Test: `api/__tests__/stocks-lookup-build.test.ts` and `api/__tests__/endpoint-stocks.test.ts`

**Interfaces:**

```ts
export interface LookupResponse {
  // declared in src/utils/stocks/types.ts (Task 7), so the hook's schema can check it
  status: 'ok';
  symbol: string;
  security: SecurityRecord;
  inputs: StockInputs;
  quote: Quote | null;
  notes: string[];
  filings: {
    latest: Partial<
      Record<WatchedForm, { accession: string; reportDate: string | null }>
    >;
  };
  nextEarningsDate: string | null;
  inputsVersion: string;
}
export type LookupResult =
  | LookupResponse
  | { status: 'refused'; symbol: string; code: RefusalCode; message: string };
export class LookupFailedError extends Error {
  readonly source: string;
}
export async function buildLookup(
  symbol: string,
  today: string,
): Promise<LookupResult>;
```

**Steps in `buildLookup`, per the spec's "The lookup flow":**

1. Call `resolveSecurity`. A refusal returns at once.
2. Fetch in parallel:
   - **Fresh every time:** splits (with `limit: 1000`), dividends, `earnings` (keeping `date` only) and `shares-float`. Dividends are fetched with `limit: 1000`, so the record reaches back to its start, and go through `partitionRecords`. The block is `unavailable` when every record fails, or when a failed record's `date` is unreadable or within the 24 months before today (the statements' rule, scaled to a payment record). Otherwise the good records go on to step 4, the failed records' dates go in `leftOut`, and a data-quality note gives their count and dates. Update the header comment of `api/_lib/stocks/fmp-schemas.ts`, which names the statements and the screener as the only `partitionRecords` callers. In the same file, `FMP_RECORD_SCHEMAS.dividends` drops `yield` and `adjDividend`, which nothing reads, so a wrong type in either can't drop a record. An empty `/dividends` answer makes the block `unavailable` unless the latest four quarters' `commonDividendsPaid` sum to zero, when it is `ok` with no payments.
   - **Through the raw cache:** annual and quarterly statements (the annual `limit` is 30, the quarterly 120), and the long history.
   - **From EDGAR:** `getFinanceLeaseFacts(security.cik, 'full', newestFilingDate)` and `getSharesOutstandingFacts(security.cik, newestFilingDate)` (Task 4b), and, once the lease facts resolve, `getCoverShareFacts(security.cik, leases.balanceSheetFilings, newestFilingDate)` (Task 13c), when `security.cik` isn't null, with the projection's newest 10-Q, 10-K or 10-KT `filingDate`. Before any of them, `getCoFiledFacts(security.cik, projection)` with the submissions projection step 1 read (Task 13e; amended 2026-12-27, spec decision 43), and each of the four getters, and the split check's `getCoverShares`, gets its result as `coFiled`; when it throws, they get none, and step 4 adds Task 13e's note. With a CIK and no projection (Task 11's `projection` is null when its request failed), it isn't called, the getters get no `coFiled`, and step 4 adds "EDGAR's filing list failed, so filings under another filer weren't checked: a period whose data is filed elsewhere reads as not posted yet". When the lease facts throw, no cover request is made, and step 4 passes the cover as `{ unavailable }` with their reason. When the share facts or the cover facts throw, or there's no CIK, step 4 passes that one as `{ unavailable }` to `applyPointInTimeShares`, past periods fall back to the weighted average, and the lookup still succeeds. When it throws, step 4 passes `{ unavailable: '{error message}' }`, and the lookup still succeeds. For a REIT (Task 8's company type, known from step 1), also `getReitFlowFacts(security.cik, 'full', { newestFilingDate, notBefore, coFiled })` once the lease facts resolve, `notBefore` being their `fetchedAt` (Task 13d; amended 2026-12-26, spec decision 42). The shared limiter runs EDGAR's requests one at a time, so the wait costs nothing. When the lease facts throw, it isn't made, and step 4 passes `{ unavailable }` for both. When it throws, or there's no CIK, step 4 passes `{ unavailable }` to `applyReitFlows`, FFO and the rows that read it show `unavailable` with the reason, and the lookup still succeeds.
   - **The rest:** `getQuote`, `getCurve`, `getMacroHistory`, `selectPeers`, and `historical-employee-count` as the `employees` block.
   - A quote failure leaves `quote: null`, and the page waits for the 60 s refresh. The lookup still succeeds.
   - A `shares-float` failure leaves `sharesOutstanding: null`, which falls back as Task 14 says, with a note naming the source.
   - **Dating `shares-float`.** Its `date` is FMP's daily refresh stamp, not the count's date. The count comes from the filing its `source` names (As found, Phase 0: all 7 probed counts were stamped 2026-12-17, and AAPL's `source` is the 2026-09-26 10-K). So:
     - `SharesOutstanding.asOf` is that filing's `filingDate`: the accession number in the `source` path (the segment before the file name, e.g. `000032019326000026`) matched in the projection's `filings`. With no match or no projection, `asOf` is null, and Task 13 treats the count as undated.
       - As built (2026-12-20, ruling R21): the `source` segment is undashed and the projection's `filings[].accession` is dashed. Run both through Task 4b's `normalizeAccession` before matching, and pass the normalized value to `getCoverShares`, with `coFiled` (Task 13e: a source filing SEC files under the partnership is read from `coFiled.rows`).
     - **No split after the source filing's `reportDate`** (a split with `|ln factor| ≥ ln 1.5`, Task 13): the count is used as is.
     - **A split after that `reportDate`:** the count may be from before it. One `companyconcept` request for `dei/EntityCommonStockSharesOutstanding` finds the source filing's cover count (the fact whose `accn` is that accession) and its date (`end`). The first case that holds decides:
       - The cover date is on or after the split: the count is post-split, used as is.
       - FMP's count is within 1% of the cover count: FMP hasn't adjusted it, so it is multiplied by the factor, labeled `"FMP's count from the {cover date} cover, × {factor} for the {split date} split"`.
       - FMP's count is within 1% of the cover count × the factor: FMP has adjusted it, used as is.
       - Anything else, EDGAR unavailable, or no cover fact (multi-class filers tag it per class, Phase 0 finding 1): `sharesOutstanding` is `{ missing: "FMP's share count may predate the {split date} split" }`, and B3 is `missing` with that reason. It doesn't fall back to the weighted average, which predates the split too.
     - A count settled as post-split (used as is or multiplied) reaches `detectSplitAdjustment` with `asOf` = the split date, so the detection can use it.
   - **No CIK.** When Task 11 accepted the symbol with `cik: null` (the profile's `cik` blank and EDGAR unreachable), step 4 passes `{ unavailable: 'no CIK' }` to `applyFinanceLeases`, and the `dei` request above is skipped (`sharesOutstanding` is `{ missing }` after a split, as above).
   - **Raw-cache writes don't hold the response.** An uncached lookup writes about 150 objects to R2, the peers' included. Each `putRaw` is handed to `waitUntil` from `@vercel/functions` (as `api/_lib/cron-instrumentation.ts` does), so the response goes out first and Fluid Compute keeps the function alive until the writes finish.
3. **The refetch rule.**
   - Each period set is judged on its own. `/A` filings are excluded throughout.
   - **Each statement is judged on its own too.** "The newest `date`" below is the newest of one statement (income, balance sheet or cash flow), and each statement's raw key is refetched while it lags. FMP can post the income statement before the cash flow: judged on the set's newest date, the first one to arrive would stop the refetching, and TTM FCF would stay `missing` or mix old and new quarters for up to 12 h.
     - **The quarterly set** is refetched when the latest 10-Q or 10-K has a `reportDate` more than 7 days after the newest `date` in the quarterly set. The 10-K counts because FMP's quarterly sets carry a `Q4` row dated at the fiscal-year end (As found, Phase 0).
     - **The annual set** is refetched when the latest 10-K's `reportDate` is more than 7 days after the newest `date` in the annual set. A 10-Q never refetches it.
     - **A 10-KT** (Task 4) counts for either set only when As found 1a shows FMP posts a record for a transition period. Otherwise it is skipped, and the newest plain 10-K stands in. Counted against FMP sets that never get the record, it would refetch every 5 minutes, with the lag note, until the next 10-K.
   - While a statement lags, its key is refetched at most once every 5 minutes, using that key's own `refetched-at`. A cold fetch (no cached copy) made while the statement already lags writes `refetched-at` too, equal to its `fetched-at`. Without it the throttle has no timestamp to read, and every lookup in the next 12 h would refetch.
   - While the two still differ, the note reads `"New {form} for the period ended {reportDate}; FMP hasn't posted it yet"`.
   - They are also refetched when a split in the fresh list is dated after `fetched-at` and on or before `today`. A future-dated split is ignored.
4. **Normalize.** Run `normalizeStatements` (with `filesTenQ` from the projection's `latestByForm['10-Q']`, true when the projection is null), then `applyFinanceLeases` (Task 13b) with the step 2 facts or `{ unavailable }`, then, for a REIT, `applyReitFlows` (Task 13d) with the step 2 gain facts and lease facts, each or `{ unavailable }`, then `detectSplitAdjustment` on each series (with `todayShares` from `sharesOutstanding`: its count divided back by the class ratio, since detection runs before class conversion, and its `asOf`; or null), then `applyShareAdjustments` with `share-classes.json`, then `applyPointInTimeShares` (Task 13c) with step 2's share facts and cover facts (each, or `{ unavailable }`), the split list and the class ratio, then `adjustDividendPayments` on the dividend block's good records, with today's date.
5. **Trim.** The response carries all the annual periods and the latest 48 quarters (Global Constraints). Nothing in Phase 1 reads quarters older than 12 years: the 10-year daily history needs the TTM figures in force 10 years ago, which reach back 11. The trim takes `statements.refiled` with it (B18, amended 2026-12-25): each substitute for a quarter trimmed away goes, then each filing entry left with none; an entry's `keys` become those its remaining substitutes carry, and `figures` keeps only the keys some entry still names. `notChecked` stays. So B18 counts no figure the page never reads, and no rerun changes nothing.
6. **Return.** `inputsVersion` is the first 16 hex characters of the sha256, using `node:crypto`, over the sorted `fetched-at` values. Phase 5 replaces it with a hash of the `StockInputs` the lookup returns, without the option chain, and writes that object to R2 (design spec, "Claude pipeline", 2026-12-23); the chain stays in Redis, and its as-of time travels beside it.

**The failure split** (spec "When a source fails"):

- `LookupFailedError` is thrown when the statements fail (any `FmpError`, or a malformed record within the latest 12 quarters or 3 fiscal years), the split list fails, or `SecurityInputsError` is raised. Its `source` names the FMP endpoint.
- Dividends, the long history, peers, the rates and the macro history degrade to a `Block` marked `unavailable`.
- A Redis outage means the lookup answers uncached.
- An R2 get failure means a refetch from FMP. An R2 put failure is logged, and the answer is still returned.

**The endpoints:**

- `GET /api/stocks/lookup?symbol=`:
  - `canonicalSymbol` fails → 400 `{ error: 'invalid_symbol' }`;
  - a refusal → 200 with the `LookupResult`;
  - `LookupFailedError` → 502 `{ error: 'lookup_failed', source, message }`.
- `GET /api/stocks/quote?symbol=`:
  - success → 200 `{ symbol, price, change, time, source }`;
  - an invalid symbol → 400;
  - `QuoteUnavailableError` → 502 `{ error: 'quote_unavailable' }`.
- Both are `withDbReader(…, 'owner', …, { rateLimit: 0 })` with the in-handler limits from Global Constraints, and both send `Cache-Control: no-store`.
- Both compute `today` as the New York calendar date.
- `protect` gains `{ path: '/api/stocks/lookup', method: 'GET' }` and `{ path: '/api/stocks/quote', method: 'GET' }`.

- [ ] **Step 1: Write the failing tests.**
  - **Build tests,** with the modules mocked:
    - `refetches when EDGAR shows a 10-Q FMP hasn't posted, then stops once it has`;
    - `with the new quarter in the income statement but not the cash flow, keeps refetching the cash flow`;
    - `a new 10-K refetches the quarterly set as well as the annual one, until its Q4 row arrives`;
    - `a 10-KT refetches only as As found 1a says FMP posts transition periods` (with no posting: a newer 10-KT and no newer 10-K → no refetch and no lag note);
    - `EDGAR finance leases throw → the lookup succeeds, every period's financeLeaseLiability is "unavailable: EDGAR finance leases …", and a note names it`;
    - `finance leases are applied before the split adjustment and reach the response's periods`;
    - `a 52-week period ending 4 days off FMP's date does not refetch`;
    - `refetches at most once in 5 minutes while FMP lags`;
    - `a cold fetch made while FMP lags writes refetched-at, so a second lookup 1 minute later doesn't refetch`;
    - `a 10-Q newer than the last fiscal year doesn't refetch the annual set or add a note`;
    - `a refused result echoes the symbol`;
    - `quote failure → quote null, lookup ok`;
    - `employees failure → employees unavailable`;
    - `a split after fetchedAt refetches`;
    - `a split dated next month is ignored`;
    - `statements 500 → LookupFailedError naming FMP statements`;
    - `a malformed statement record from last quarter → LookupFailedError naming FMP statements`;
    - `a statements timeout → LookupFailedError, so the endpoint answers 502, not 500`;
    - `splits 500 → LookupFailedError`;
    - `shares-float fails → sharesOutstanding null, with a note; the lookup succeeds`;
    - `EDGAR share facts throw → every past period's sharesOutstandingPit is unavailable and BVPS history uses the weighted average, labeled; the lookup succeeds`;
    - `applyPointInTimeShares runs after applyShareAdjustments, so the band check compares split-adjusted counts`;
    - `shares-float stamped today with an AAPL 10-K source → asOf is that 10-K's filingDate, not today`;
    - `NVDA two days after a 10-for-1, no filing since: FMP's count equals the cover count → × 10, labeled; equals cover × 10 → used as is; matches neither → sharesOutstanding { missing } and B3 missing, never the weighted average`;
    - `a split after the source filing with EDGAR 503 on the dei request → sharesOutstanding { missing } with the reason`;
    - `cik null → finance leases unavailable ("no CIK"), and the lookup succeeds`;
    - `a REIT: getReitFlowFacts is called after the lease facts, with their fetchedAt as notBefore, and applyReitFlows runs after applyFinanceLeases; a REIT whose lease facts throw: no gains request; a general company: no such request, applyReitFlows doesn't run, and neither value is set`; `a REIT whose gains fetch throws → FFO unavailable with the reason, and the lookup succeeds`; `a REIT whose lease fetch throws → FFO unavailable too, naming EDGAR's balance sheets`; `getCoFiledFacts runs before the four EDGAR getters, and each gets its result as coFiled; when it throws, each gets none, the note names the error, and the lookup succeeds`; `a CoFiledFacts with one filing read and one unread → one note each`; `getCoverShareFacts gets the lease facts' balanceSheetFilings; when the lease facts throw, no cover request, and the cover is unavailable with their reason`;
    - `the response carries 30 annual periods and the latest 48 quarters out of 120`;
    - `a marked lease fact read only by a quarter older than the latest 48 → refiled holds no figure, filing or substitute for it; a filing that also marks a kept period keeps that substitute and only its key`;
    - `a full-size synthetic response is under 2 MB serialized`: 30 annual and 48 quarterly periods of 114 fields each, 20 peers' figures, 30 years of daily closes, 20 years of the weekly macro series and 1,000 dividend records. This measures the body before Task 33 does it for real;
    - `raw-cache puts go to waitUntil, and buildLookup resolves while they are pending` (`vi.mock('@vercel/functions')`);
    - `dividends 500 → dividends block unavailable, the rest ok`;
    - `the dividends request sends limit=1000`;
    - `a dividend record failing the schema, dated 30 months ago → left out, its date in leftOut and in a note, the rest ok`;
    - `a failing dividend record dated 6 months ago → dividends unavailable, naming its date`;
    - `a failing dividend record with no readable date → dividends unavailable`;
    - `every dividend record failing → dividends unavailable, not ok with no payments`;
    - `/dividends [] with dividends paid in the last four quarters → dividends unavailable`; `/dividends [] with none paid → ok, no payments`;
    - `a dividend record whose yield is a string → kept`;
    - `the splits request sends limit=1000`;
    - `peers failure → peers unavailable`;
    - `Redis down → answers uncached`;
    - `R2 get throws → refetches from FMP`;
    - `R2 put throws → logged, answer returned`;
    - `inputsVersion changes when a fetchedAt changes`.
  - **Endpoint tests,** following the `endpoint-zero-gamma.test.ts` pattern, with `guardOwnerEndpoint` and `rejectIfRateLimited` mocked through `../_lib/auth-helpers.js`:
    - `guest → 401 and buildLookup not called`;
    - `public → 401`;
    - `rate limited → 429 and done({status:429})`;
    - `invalid symbol → 400`;
    - `refused → 200 with the message`;
    - `LookupFailedError → 502 naming the source`;
    - `quote ok → 200 with the source`;
    - `quote both fail → 502`;
    - `every response sets no-store`;
    - `rejectIfRateLimited called with 'stocks-lookup', 10 and 'stocks-quote', 30`.
- [ ] **Step 2: Run them.** `npx vitest run api/__tests__/stocks-lookup-build.test.ts api/__tests__/endpoint-stocks.test.ts api/__tests__/botid-protect-sync.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the lookup and quote endpoints`.

### Task 24b: The Recent list's store and endpoint

Spec: "The Recent list" (decisions 16 and 28: the last 500, and an owner-only remove).

**Files:**

- Create `api/_lib/stocks/recent.ts`, `api/stocks/recent.ts` and `scripts/stocks-recent-selftest.ts` (run in Task 25 Step 8)
- Modify `src/utils/stocks/types.ts` (`RecentEntry`), `api/stocks/lookup.ts` (the write), `src/main.tsx` (two `protect` entries) and `tsconfig.scripts.json` (list the self-test, as it lists `scripts/_probe-stocks-uw-schwab.ts`: `scripts/_lib/unchecked-writers.test.mjs` counts a script that imports `api/` as a production writer)
- Test: `api/__tests__/stocks-recent.test.ts` and `api/__tests__/endpoint-stocks.test.ts`

**Interfaces:**

```ts
// src/utils/stocks/types.ts, which the browser and the server both import
export interface RecentEntry {
  symbol: string;
  name: string;
  lookedUpAt: string; // ISO time
}
export const RECENT_MAX = 500; // decision 28
// api/_lib/stocks/recent.ts
export const RECENT_KEY = 'stocks:recent:v1'; // sorted set: member = symbol, score = lookedUpAt in epoch ms. The owner's own record: the FMP purge keeps it (decision 29)
export const RECENT_NAMES_KEY = 'stocks:recent:names:v1'; // hash: symbol → company name, from FMP's profile: the FMP purge deletes it
export async function recordLookup(entry: RecentEntry): Promise<void>; // throws on a Redis error
export async function readRecent(): Promise<RecentEntry[]>; // newest first, at most RECENT_MAX; throws on a Redis error
export async function removeRecent(symbol: string): Promise<boolean>; // true when the symbol was there; throws on a Redis error
export const RECORD_RECENT_LUA: string; // the three scripts below, exported for scripts/stocks-recent-selftest.ts
export const READ_RECENT_LUA: string;
export const REMOVE_RECENT_LUA: string;
export function parseRecentReply(reply: unknown): RecentEntry[]; // readRecent's check of the read reply, which the self-test also runs
```

**Behaviour:**

- Each makes exactly one `limiterRedis.eval` call, as `acquireConcurrencySlot` in `api/_lib/uw-concurrency.ts` does: a hung Redis gives up within 1.5 s, and Redis runs each script as one step, so no other lookup's write lands halfway through.
- **`recordLookup`** runs this script with `KEYS = [RECENT_KEY, RECENT_NAMES_KEY]` and `ARGV = [symbol, String(epochMs), name, String(RECENT_MAX)]`:

  ```lua
  local cur = redis.call('ZSCORE', KEYS[1], ARGV[1])
  if (not cur) or tonumber(cur) < tonumber(ARGV[2]) then
    redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
  end
  redis.call('HSET', KEYS[2], ARGV[1], ARGV[3])
  local gone = redis.call('ZRANGE', KEYS[1], 0, -(tonumber(ARGV[4]) + 1))
  if #gone > 0 then
    redis.call('ZREM', KEYS[1], unpack(gone))
    redis.call('HDEL', KEYS[2], unpack(gone))
  end
  return #gone
  ```

  An older time never replaces a newer one. Equal scores rank by member, so the trim always picks the same symbol.

- **`readRecent`** runs this read-only script over the same keys, with `ARGV = [String(RECENT_MAX)]`:

  ```lua
  local rows = redis.call('ZREVRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1, 'WITHSCORES')
  if #rows == 0 then
    return {{}, {}}
  end
  local members = {}
  for i = 1, #rows, 2 do
    members[#members + 1] = rows[i]
  end
  return {rows, redis.call('HMGET', KEYS[2], unpack(members))}
  ```

  `HMGET` needs at least one field, so an empty set returns before it: with no keys yet, the read answers two empty arrays, not an error.

  - `parseRecentReply` checks the reply with one Zod schema: the first array alternates member and score, and the second holds one name per member. Upstash's client parses a numeric-looking string into a number by default (`automaticDeserialization`), so a score is coerced to a number, and a name that came back as a number becomes its string.
  - A missing name comes back as `null` (Redis's nil, which the client leaves as `null`): that entry takes its symbol as the name. One read logs once, with `logger.info` and the count, not once per entry and not as a warning: after the FMP purge every name is missing on every read, which is expected (decision 29). The schema must not run `z.coerce.string()` on a name, which would turn `null` into the text "null".
  - A reply of any other shape, or a names array of another length, throws. The entries come back newest first, with `lookedUpAt` as an ISO string.

- **`removeRecent`** runs this script over the same keys, with `ARGV = [symbol]`:

  ```lua
  local n = redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('HDEL', KEYS[2], ARGV[1])
  return n
  ```

  It answers `n === 1`. Run twice, the second run removes nothing and answers false (R6).

- **The lookup endpoint,** on a `status: 'ok'` result only, hands `recordLookup({ symbol, name: security.name, lookedUpAt })` to `waitUntil`, with `lookedUpAt` the time the lookup answered, as an ISO string. The promise is caught, so a throw is logged with `logger.warn`, counted with `metrics.increment('redis.error')`, and never rejects. A refusal, a 400, a 429 and a 502 record nothing.
- **`/api/stocks/recent`** takes GET and DELETE, so, like the settings endpoint (Task 24c), it follows `api/panel-prefs.ts`'s shape: `metrics.request('/api/stocks/recent')`; a method other than GET or DELETE answers 405; `guardOwnerEndpoint` for both; `rejectIfRateLimited(req, res, 'stocks-recent', 30)` on GET and `rejectIfRateLimited(req, res, 'stocks-recent-remove', 120)` on DELETE; `Cache-Control: no-store`.
  - GET → 200 `{ entries: RecentEntry[] }`.
  - DELETE `?symbol=` → `canonicalSymbol` (Task 1) fails → 400 `{ error: 'invalid_symbol' }`, nothing removed; else 200 `{ removed: boolean }` from `removeRecent`.
  - The store throwing → 503 `{ error: 'recent_unavailable' }`, logged with `logger.error` and counted with `metrics.increment('redis.error')`.
- `protect` gains `{ path: '/api/stocks/recent', method: 'GET' }` and `{ path: '/api/stocks/recent', method: 'DELETE' }`, since `guardOwnerEndpoint` runs `checkBot`.
- **`scripts/stocks-recent-selftest.ts`** runs the three scripts through `limiterRedis.eval` on throwaway keys, `stocks:selftest:recent` and `stocks:selftest:names`, and passes each read reply through `parseRecentReply`, so the check covers the client's decoding as well as the scripts. It exits 1 at the first check that fails:
  - It loads `api/_lib/redis.js` and `api/_lib/stocks/recent.js` with `await import()` after `config({ path: '.env.local' })`. The clients are built when `redis.ts` loads, so a static import would get unconfigured ones (as `scripts/_probe-stocks-uw-schwab.ts` notes).
  - the empty read answers two empty arrays, and parses to `[]`;
  - 11 symbols recorded with rising times and a cap of `'10'` in `ARGV` leave the newest 10 in both keys, and parse newest first with their names (the scripts take the cap as an argument, so the trim is checked without 501 live writes);
  - recording an older time for the newest symbol leaves the order as it was;
  - removing one of the 10 leaves 9 in both keys and answers 1; removing it again answers 0;
  - deleting the names key alone, as the FMP purge does, leaves a read that parses with each ticker as its name.
  - It deletes both keys at the start, so a killed run never fails the next one, and again at the end, failure or not, and checks they're gone. They sit under `stocks:`, so a purge would also clear any it left behind.

- [ ] **Step 1: Write the failing tests.**
  - **Store tests,** with `../_lib/redis.js` mocked:
    - `recordLookup: one eval with both keys and [symbol, epoch ms, name, '500'], and no other Redis call`;
    - `recordLookup: a Redis error throws`;
    - `readRecent: a reply of members, scores and names reads newest first, with ISO times`;
    - `readRecent: one eval with both keys and ['500']; the empty-set reply [[], []] reads as []`;
    - `readRecent: a numeric score or name parsed by the client still reads`;
    - `readRecent: a name of null takes its symbol; three null names log once, with the count`;
    - `readRecent: a malformed reply throws`;
    - `readRecent: a Redis error throws`;
    - `removeRecent: one eval with both keys and [symbol]; a reply of 1 answers true, 0 answers false`;
    - `removeRecent: a Redis error throws`.
  - The scripts themselves run only on Redis, which no test reaches (as with `ACQUIRE_LUA`). The task review reads them against the rules under Behaviour, including that the read script answers two empty arrays for an empty set. Task 25 Step 8 runs both once on live Redis.
  - **Endpoint tests,** in `endpoint-stocks.test.ts`:
    - `lookup ok → recordLookup handed to waitUntil with KO and the security name`;
    - `lookup refused, 400, 429 or 502 → recordLookup not called`;
    - `recordLookup rejects → the lookup still answers 200; the error is logged and counted`;
    - `recent: guest → 401 and the store not called, on GET and DELETE`;
    - `recent: public → 401`;
    - `recent: PUT → 405`;
    - `recent: rate limited → 429 and done({status:429})`;
    - `recent: GET → 200 with the entries newest first and no-store`;
    - `recent: DELETE ?symbol=ko → removeRecent('KO'), 200 { removed: true }`;
    - `recent: DELETE with no symbol or ?symbol=$$ → 400 invalid_symbol, removeRecent not called`;
    - `recent: the store throws on GET or DELETE → 503 recent_unavailable, logged and counted`;
    - `rejectIfRateLimited called with 'stocks-recent', 30 on GET and 'stocks-recent-remove', 120 on DELETE`.
- [ ] **Step 2: Run them.** `npx vitest run api/__tests__/stocks-recent.test.ts api/__tests__/endpoint-stocks.test.ts api/__tests__/botid-protect-sync.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the Recent lookups list and its history store`.

### Task 24c: The settings' store and endpoint

Spec: "Settings and constants" (decision 17).

**Files:**

- Create `src/utils/stocks/settings.ts`, `api/_lib/validation/stocks-settings.ts`, `api/_lib/stocks/settings-store.ts` and `api/stocks/settings.ts`
- Modify `api/_lib/validation.ts` (re-export the schema, as it does `panelPrefsBodySchema`) and `src/main.tsx` (two `protect` entries)
- Test: `api/__tests__/stocks-settings.test.ts` and `api/__tests__/endpoint-stocks.test.ts`

**Interfaces:**

```ts
// src/utils/stocks/settings.ts, which the browser and the server both import
export const SETTINGS_BOUNDS = {
  hurdleRate: { min: 0.01, max: 0.3 },
  marginOfSafety: { min: 0, max: 0.75 },
} as const;
export type SettingsPatch =
  | { field: 'hurdleRate'; value: number }
  | { field: 'marginOfSafety'; value: number | null }; // null clears the override. Phase 3 adds { field: 'dcf'; symbol; value }
export interface SettingsResponse {
  settings: StockSettings;
  stored: boolean; // false until some setting has been saved
}
// api/_lib/validation/stocks-settings.ts
export const settingsPatchSchema: z.ZodType<SettingsPatch>; // discriminated on field, strict, bounds from SETTINGS_BOUNDS
// api/_lib/stocks/settings-store.ts
export const SETTINGS_KEY = 'prefs:stocks:v1'; // hash, one field per setting; outside stocks:*, so the purge never reaches it
export async function readSettings(): Promise<SettingsResponse>; // throws on a Redis error
export async function writeSetting(
  patch: SettingsPatch,
): Promise<SettingsResponse>; // throws on a Redis error
```

**Behaviour:**

- Both use `limiterRedis` from `api/_lib/redis.ts`, never `redis`. The page computes nothing until the first settings read answers, so a hung Redis must give up within 1.5 s, not after the default client's retries (about 64 s in the 2026-09-29 outage, per the `limiterRedis` docblock).
- **`readSettings`** makes one `limiterRedis.hgetall(SETTINGS_KEY)` call.
  - `null`, Upstash's answer for a missing key (not `{}`), gives `{ settings: DEFAULT_SETTINGS, stored: false }`.
  - Each known field is checked on its own: a number, or a string of one, within `SETTINGS_BOUNDS`. The client JSON-parses only safe integers (`deserialize4` in `@upstash/redis` 1.41.1), so `"0"` arrives as 0 and `"0.12"` as the string `"0.12"`. A missing `marginOfSafety` reads `null`, its default. A field that fails takes its default and is logged with `logger.warn`. A field the code doesn't know is ignored. `stored` is true when the hash exists.
- **`writeSetting`** makes one request, `limiterRedis.multi().hset(SETTINGS_KEY, { [field]: String(value) }).hgetall(SETTINGS_KEY).exec()` (for a margin of `null`, `hdel(SETTINGS_KEY, 'marginOfSafety')` in place of the `hset`), and reads the `hgetall` result with the same field checks as `readSettings` (one shared function). A save that landed is never answered 503 by a failed read-back. It writes only that field.
- **`/api/stocks/settings`** follows `api/panel-prefs.ts`'s shape: `metrics.request('/api/stocks/settings')`; a method other than GET or PUT answers 405; `guardOwnerEndpoint` for both; `rejectIfRateLimited(req, res, 'stocks-settings', 30)`; `Cache-Control: no-store`.
  - GET → 200 with `readSettings()`.
  - PUT → `settingsPatchSchema.safeParse(req.body)` with `respondIfInvalid` (400, nothing written), then 200 with `writeSetting(…)`.
  - The store throwing → 503 `{ error: 'settings_unavailable' }`, logged with `logger.error` and counted with `metrics.increment('redis.error')`.
- `protect` gains `{ path: '/api/stocks/settings', method: 'GET' }` and `{ path: '/api/stocks/settings', method: 'PUT' }`, since `guardOwnerEndpoint` runs `checkBot`.

- [ ] **Step 1: Write the failing tests.**
  - **Store tests,** with `../_lib/redis.js` mocked:
    - `readSettings: hgetall null → the defaults, stored false`;
    - `readSettings: a hurdle of '0.12' (a fraction stays a string) and a margin of 0 (a whole number arrives as one) both read`;
    - `readSettings: a stored hurdle of 0.9 takes the default and is logged`;
    - `readSettings: an unknown field is ignored`;
    - `readSettings: a Redis error throws`;
    - `writeSetting: one multi with an hset of that field only and an hgetall, and one exec; answers the whole set, stored true`;
    - `writeSetting: exec rejecting throws`;
    - `writeSetting: a margin of null makes one multi with an hdel of marginOfSafety and an hgetall; the answer's margin is null`;
    - `readSettings: a hash with no marginOfSafety → null`;
    - `readSettings and writeSetting call limiterRedis, never redis`.
  - **Endpoint tests,** in `endpoint-stocks.test.ts`:
    - `settings: guest → 401 and the store not called`;
    - `settings: public → 401`;
    - `settings: DELETE → 405`;
    - `settings: rate limited → 429 and done({status:429})`;
    - `settings: GET → 200 with the set and no-store`;
    - `settings: PUT { field: 'hurdleRate', value: 0.12 } → writeSetting with it, 200 with the set`;
    - `settings: PUT { field: 'marginOfSafety', value: null } → writeSetting with it, 200`;
    - `settings: PUT with a hurdle of 0.5 or null, a margin of -0.1, an unknown field or no value → 400, nothing written`;
    - `settings: the store throws on GET or PUT → 503 settings_unavailable, logged and counted`;
    - `rejectIfRateLimited called with 'stocks-settings', 30`.
- [ ] **Step 2: Run them.** `npx vitest run api/__tests__/stocks-settings.test.ts api/__tests__/endpoint-stocks.test.ts api/__tests__/botid-protect-sync.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Keep the stocks settings on the server`.

### Task 25: The licence purge and the R2 lifecycle rule

**Files:**

- Modify `api/_lib/r2.ts` and `api/__tests__/r2.test.ts`
- Create `api/_lib/stocks/r2-maintenance.ts`, with its test `api/__tests__/stocks-r2-maintenance.test.ts`
- Create `scripts/stocks-purge-fmp.ts` and `scripts/stocks-r2-lifecycle.ts`, thin wrappers over `r2-maintenance.ts`, and list both in `tsconfig.scripts.json`: they write production, so `scripts/_lib/unchecked-writers.test.mjs` fails without them
- Edit the key layout in `.claude/skills/r2-storage/SKILL.md` in the main checkout. It is gitignored (`.gitignore`'s `.claude/skills/*`), so it isn't committed and doesn't exist in the worktree.

**Interfaces:**

```ts
export async function r2ListKeys(prefix: string): Promise<string[]>; // ListObjectsV2, paged
export async function r2DeleteKeys(keys: string[]): Promise<number>; // DeleteObjects in batches of 1,000
// r2-maintenance.ts: the logic both scripts rest on, so it is tested
export const RAW_LIFECYCLE_RULE_ID = 'stocks-raw-2d';
export const PURGE_R2_PREFIXES = ['stocks/raw/'] as const;
export function buildRawLifecycleRule(): LifecycleRule;
// exactly { ID: 'stocks-raw-2d', Status: 'Enabled', Filter: { Prefix: 'stocks/raw/' }, Expiration: { Days: 2 } }
export function assertScopedRule(rule: LifecycleRule): void;
// throws unless Filter.Prefix is a non-empty string starting with 'stocks/', and there is no top-level Prefix.
// A rule with an empty filter applies to the whole bucket: it would expire every fulltape/ and gexbot-eod/ object in 2 days
export function mergeLifecycleRules(
  existing: LifecycleRule[] | null,
  rule: LifecycleRule,
): LifecycleRule[];
// calls assertScopedRule(rule) first; null = NoSuchLifecycleConfiguration; replaces a rule with the same ID;
// every other rule comes back deep-equal to what it was, in order
export function selectPurgeKeys(keys: string[]): string[]; // only keys under PURGE_R2_PREFIXES
export const PURGE_REDIS_KEEP = ['stocks:recent:v1'] as const; // the lookup history's tickers and times: the owner's own (decision 29)
export function selectPurgeRedisKeys(keys: string[]): string[]; // keys matching stocks:*, less PURGE_REDIS_KEEP
```

**The purge script.** It is a dry run by default, and `--apply` deletes.

- **It deletes** every key under `stocks/raw/` and every Redis key matching `stocks:*` that `selectPurgeRedisKeys` selects, via `SCAN` and `UNLINK` in batches. That includes the Recent list's names hash, `stocks:recent:names:v1`, whose company names come from FMP's profile.
- **It prints** counts only, and for each key in `PURGE_REDIS_KEEP` whether it is there (`EXISTS`), in a dry run and after `--apply`.
- **It leaves alone** the Recent list's sorted set `stocks:recent:v1` (tickers and lookup times, the owner's own record; decision 29), the settings key `prefs:stocks:v1` (outside `stocks:*`, so the scan never matches it) and `stocks/filings/`, `stocks/panel/`, `stocks/macro/`, `stocks/french/`, `stocks/erp/`, `stocks/edgar/` and `iv-daily/`. A comment lists them, so each later phase adds its own prefix in its own commit.

**The lifecycle script.**

- It reads the bucket's lifecycle with `GetBucketLifecycleConfiguration` and merges in `buildRawLifecycleRule()` with `mergeLifecycleRules`.
- **Never write a rule set without merging.** The bucket is shared with the Full Tape and GEXBot archives, and a bare put would delete their rules.
- **By default it is a dry run.** It prints the whole configuration before and after the merge, as JSON, and writes nothing.
- **With `--apply`** (gate G2: only after the owner has read the dry run), it writes the merged set with `PutBucketLifecycleConfiguration`. Then it reads the configuration back and exits 1 unless `stocks-raw-2d` is there with `Filter.Prefix` `stocks/raw/` and every other rule is unchanged.
- `--check` only reads: it prints the configuration and exits 1 unless some enabled rule has `Filter.Prefix` `stocks/raw/` and `Expiration.Days` 2. It matches on that content, not the ID, so a rule the owner adds in the Cloudflare dashboard (the AccessDenied fallback, G2) passes whatever name it was given. The fallback's instructions still ask for the name `stocks-raw-2d`, so a later `--apply` replaces that rule instead of adding a second.

- [ ] **Step 1: Write the failing tests** in `r2.test.ts`:
  - `r2ListKeys pages through continuation tokens`;
  - `r2DeleteKeys batches at 1,000`;
  - `r2DeleteKeys reports per-key errors`.
  - In `stocks-r2-maintenance.test.ts`:
    - `buildRawLifecycleRule has exactly the expected shape` (`toStrictEqual`, so a stray top-level `Prefix` fails);
    - `assertScopedRule throws on an empty filter, an empty prefix, a top-level Prefix and a prefix outside stocks/`;
    - `mergeLifecycleRules refuses an unscoped rule`;
    - `no lifecycle configuration → just the new rule`;
    - `an existing stocks-raw-2d is replaced, not duplicated`;
    - `--check passes on a dashboard-made rule named "raw cleanup" with prefix stocks/raw/ and 2 days, and fails on one with 7 days`;
    - `other rules come back deep-equal, in order`;
    - `selectPurgeKeys keeps stocks/raw/ keys and leaves stocks/macro/, stocks/edgar/ and fulltape/ keys alone`;
    - `selectPurgeRedisKeys selects stocks:recent:names:v1 and stocks:edgar:sub:v1:320193, and leaves stocks:recent:v1 and prefs:stocks:v1 alone`;
    - `PURGE_REDIS_KEEP holds RECENT_KEY` (imported from `api/_lib/stocks/recent.ts`), so a bump of the history's key to `v2` fails this test instead of letting the purge delete the history (decision 29).
- [ ] **Step 2: Run them.** `npx vitest run api/__tests__/r2.test.ts api/__tests__/stocks-r2-maintenance.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it,** with the two scripts. Then, in the main checkout, add the skill's key-layout rows for `stocks/raw/`, `stocks/macro/` and `stocks/edgar/`, each with its lifetime.
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the FMP licence purge and the raw-cache lifecycle rule`. Then land 1d on `main` and push. The scripts need the production R2 and Redis keys in `.env.local`, which only the main checkout has, so Steps 6 and 7 run there, after the landing.
- [ ] **Step 6: Dry-run the lifecycle script in the main checkout, then gate G2.** `npx tsx scripts/stocks-r2-lifecycle.ts`. Show the owner the printed before and after configurations, and wait for a yes. Then run it with `--apply`. Expected: the read-back passes. If the put returns AccessDenied, the owner adds the rule in the Cloudflare dashboard instead. Either way, finish with `--check`, which must exit 0.
- [ ] **Step 7: Run the purge in the main checkout.** First `npx tsx scripts/stocks-purge-fmp.ts` (dry run). Expected: counts are printed and nothing is deleted. Then, with the owner's yes from G2, test the delete path once:
  - put a test object `stocks/raw/_purge-test/x.json.gz` and a Redis key `stocks:purge-test`;
  - run with `--apply`;
  - confirm both are gone, that a `fulltape/` key listed before the run is still there, and that `stocks:recent:v1`, if the dry run printed it as there, is printed as there after the run.
  - At this point `stocks/raw/` and `stocks:*` hold caches, which rebuild on the next lookup, and the Recent list's two keys (Task 24b), which don't. The purge deletes the names hash, whose company names come from FMP's profile, and keeps the sorted set: the history survives with each entry named by its ticker until it is looked up again (decision 29).
- [ ] **Step 8: Check the Recent scripts once on live Redis,** in the main checkout, with the same yes: `npx tsx scripts/stocks-recent-selftest.ts`. Expected: every check passes, and both `stocks:selftest:*` keys are gone. If a check fails, fix what it points at (a script or `parseRecentReply` in `api/_lib/stocks/recent.ts`, or the self-test's own setup) and run it again before Phase 1e starts.

---

## Phase 1e: the view shell

### Task 26: The third view

**Files:**

- Modify `src/hooks/useViewMode.ts`, `src/components/ViewToggle.tsx`, `src/App.tsx` and `src/components/AppHeader/index.tsx`
- Create `src/components/Stocks/StocksView.tsx` (a shell rendering `<main id="stocks-main" aria-label="Stocks">`)
- Test: modify `src/__tests__/useViewMode.test.ts`, `src/__tests__/ViewToggle.test.tsx` and `src/__tests__/AppHeader.test.tsx`

**Interfaces:**

- **Produces:** `ViewMode = 'calculator' | 'alerts' | 'stocks'`, and `StocksView({ marketOpen }: { marketOpen: boolean })`.

**Behaviour:**

- **`useViewMode`.**
  - `readViewFromHash` maps `stocks` only when `checkIsOwner()`; anyone else gets `'calculator'`.
  - `setView('stocks')` pushes `'#stocks'`.
  - The `?…` suffix is kept.
- **`ViewToggle`.** It filters `VIEWS` so that `{ value: 'stocks', label: 'Stocks', short: 'Stocks' }` shows only when `checkIsOwner()`.
- **`App.tsx`.**
  - `isAlerts` becomes `const isStocks = view === 'stocks'` alongside it.
  - The shell class: stocks takes the calculator's `min-h-dvh`.
  - The skip link: stocks targets `#stocks-main` with the text "Skip to stocks".
  - The body: stocks renders `<StocksView marketOpen={liveMarketOpen} />`.
  - `BackToTop` shows on stocks; the page is long.
  - `StocksView` is `lazy(() => import('./components/Stocks/StocksView').then((m) => ({ default: m.StocksView })).catch(handleStaleChunk))`, inside `ErrorBoundary` and `Suspense` with `SkeletonSection`.
- **`AppHeader`.** The span around `AccessKeyButton` (`view === 'alerts' ? undefined : 'lg:hidden'`) treats stocks like alerts: the view has no sidebar, so the header's Access Key button is the canonical one.

- [ ] **Step 1: Write the failing tests:**
  - `useViewMode`:
    - `reads stocks for the owner`;
    - `a non-owner at #stocks gets calculator` (`vi.mock('../utils/auth')` with `checkIsOwner` false);
    - `parses #stocks?symbol=KO`;
    - `setView('stocks') pushes #stocks`.
  - `ViewToggle`:
    - `shows Stocks for the owner`;
    - `hides Stocks for a guest`;
    - `onViewChange('stocks')`;
    - the short-label loop gains `['Stocks', 'Stocks']`.
  - `AppHeader`: `stocks view shows the canonical Access Key button`.
- [ ] **Step 2: Run them.** `npx vitest run src/__tests__/useViewMode.test.ts src/__tests__/ViewToggle.test.tsx src/__tests__/AppHeader.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them again.** Expected: PASS. Then run `npm run build`. Expected: `check-build-output` passes, because `lightweight-charts` stays out of the first-paint chunks.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the owner-only Stocks view to the switcher`.

### Task 27: Route state and fetching hooks

**Files:**

- Create `src/hooks/useStocksRoute.ts`, `src/hooks/stock-lookup-schema.ts`, `src/hooks/useStockLookup.ts`, `src/hooks/useStockQuote.ts` and `src/hooks/useStockMetrics.ts`
- Test: `src/__tests__/stocks/stock-hooks.test.ts`
- Modify `src/constants/index.ts` (`POLL_INTERVALS.STOCK_QUOTE: 60_000`)

**Interfaces:**

```ts
export function useStocksRoute(): {
  symbol: string | null; // canonicalSymbol of the URL's value, so #stocks?symbol=ko reads 'KO'
  invalidSymbol: string | null; // the URL's value when canonicalSymbol rejects it; the view shows the hint
  tab: Tab;
  setSymbol(s: string): void;
  setTab(t: Tab): void;
};
// reads and writes #stocks?symbol=KO&tab=dividend with history.replaceState. The URL holds the tab in lowercase,
// mapped to Tab; tab defaults to 'Summary'
export const lookupResponseSchema = z.discriminatedUnion('status', [
  /* ok, refused */
]);
// built without a type annotation, so z.infer keeps its shape; a type test checks
// expectTypeOf<z.infer<typeof lookupResponseSchema>>().toExtend<LookupResult>()
// (toExtend, not toMatchTypeOf, which expect-type 1.2 deprecated; 1.4.0 is installed)
// (amended 2026-12-25, B18) the ok branch's statements carry refiled (RefiledSet, Task 7): figures, filings and notChecked,
//   each FilingRef with accn, form and filed, each substitute with its keys; the toExtend test fails without it
export function useStockLookup(symbol: string | null): {
  status: 'idle' | 'loading' | 'ok' | 'refused' | 'error';
  data: LookupResponse | null;
  refusal: { code: RefusalCode; message: string } | null;
  error: { message: string; source?: string } | null;
  retry(): void;
};
export function useStockQuote(
  symbol: string | null,
  marketOpen: boolean,
): { quote: Quote | null; error: string | null };
export function useStockMetrics(
  lookup: LookupResponse | null,
  quote: Quote | null,
  settings: StockSettings | null,
): MetricMap | null;
// useMemo(computeAll); uses the polled quote when its symbol equals lookup.symbol, else lookup.quote
```

**Behaviour:**

- **`useStockLookup`.**
  - It aborts the fetch for the previous symbol, and ignores any response whose `symbol` doesn't match the current symbol, a refusal included.
  - An HTTP error throws an `Error` with a numeric `.status`.
  - On a schema failure it calls `captureUnlessAuth`, once per symbol through `claimReport`, then throws `INVALID_SHAPE_ERROR`.
- **`useStockQuote`.** It fetches once when the symbol is set, then `usePolling(fn, POLL_INTERVALS.STOCK_QUOTE, [symbol != null, marketOpen])`. It aborts on unmount.
  - On a symbol change it clears `quote` to `null` at once and drops any response for the old symbol. Without that, viewing KO and then PEP while the quote endpoint fails would price PEP's P/E with KO's last price.
- **`useStockMetrics`** returns `null` while `settings` is `null`, so no figure is computed before the settings have answered (Task 27b).

- [ ] **Step 1: Write the failing tests:**
  - `route: reads symbol and tab from #stocks?symbol=KO&tab=dividend; setSymbol replaces the hash`.
  - `route: #stocks?symbol=ko and ?symbol=brk.b read KO and BRK-B, so the lookup's echoed symbol matches`.
  - `route: ?symbol=1ABC gives symbol null and invalidSymbol '1ABC'`.
  - `quote: a symbol change clears the old quote, even when the new symbol's fetch fails`.
  - `metrics: a quote for another symbol is ignored in favour of lookup.quote`.
  - `lookup: idle → loading → ok`.
  - `refused → refusal message`.
  - `502 → error naming the source, retry refetches`.
  - `schema failure → error and one Sentry capture`.
  - `a response whose refiled set holds a figure and a filing entry parses; one whose filing has no accn fails the schema`.
  - `a symbol change aborts the first fetch and drops its late response`.
  - `quote: polls every 60 s only while marketOpen; no poll when closed; cleans up on unmount`.
  - `metrics recompute when the quote changes and when settings change`.
  - `metrics: null settings → null`.
- [ ] **Step 2: Run them.** `npx vitest run src/__tests__/stocks/stock-hooks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement them.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the stocks route, lookup and quote hooks`.

### Task 27b: The settings hook

Spec: "Settings and constants" (decision 17).

**Files:**

- Create `src/hooks/useStockSettings.ts`
- Modify `src/hooks/stock-lookup-schema.ts` (`settingsResponseSchema`)
- Test: `src/__tests__/stocks/stock-settings.test.ts`

**Interfaces:**

```ts
export function useStockSettings(): {
  status: 'loading' | 'ok' | 'error'; // 'loading' only until the first read answers, fails or runs 5 s
  settings: StockSettings | null; // null only while loading; the same object until a value changes
  stored: boolean; // the server's flag from its last answer; false while loading
  fromBrowser: boolean; // on error: true when settings is the browser's last copy, false when it is the defaults
  saveError: string | null;
  save(patch: SettingsPatch): void; // ignored unless status is 'ok'
  retry(): void;
};
```

**Behaviour:**

- It reads `/api/stocks/settings` on mount and on each `visibilitychange` to `visible`, unless a save is in flight or waiting. A new read aborts the one in flight; unmount aborts it and removes the listener, and never touches a save (below). A read with no answer after 5 s is aborted and counts as failed.
- **Only the first read sets `'loading'`.** A later read keeps `status`, `settings` and `stored` as they are until it answers. A good answer sets `'ok'`; a failure sets `'error'`.
- `settingsResponseSchema` takes the margin as a number within `SETTINGS_BOUNDS` or `null` (none set, so a never-saved hash answers `null`), and the hurdle as a number only.
- A 200 must pass `settingsResponseSchema`; a failure calls `captureUnlessAuth` once, through `claimReport`. A schema failure, an HTTP error, a body that isn't JSON, a network failure or the 5 s timeout counts as a failure. A later good read clears it.
- **The browser copy.** Every 200 that carries the whole set, from a read or a save, is written to `localStorage` under `stocks:settings-cache:v1`, by a small writer in `useStockSettings.ts` that the save queue also calls. The copy is read back through the settings part of `settingsResponseSchema`: a copy that fails (corrupt, or an older shape) counts as no copy. On `'error'`, `settings` is that copy (`fromBrowser: true`), or `DEFAULT_SETTINGS` when there is none.
- An answer whose values equal the settings in use, field by field, keeps the same `settings` object, so `useStockMetrics` doesn't recompute.
- **`save(patch)`** sets the field at once and queues the PUT. A save aborts any read in flight.
  - The queue lives at module level in `useStockSettings.ts`, outside the component, so leaving the view never drops a save. It holds one PUT in flight and at most one waiting per field, and the hook reads it through `useSyncExternalStore`.
  - One PUT is in flight at a time, in the order the saves were made, and a save for a field that already has one waiting replaces it. Each PUT is sent with `keepalive: true`, so closing the tab doesn't cut it off. A PUT with no answer after 5 s is aborted and counts as failed.
  - Each PUT's 200 becomes the confirmed set and the browser copy, whether or not the view is still open. `settings` is the confirmed set with the pending values (in flight or waiting) on top.
  - A failed PUT puts its field back to the confirmed value, unless a newer save for that field is waiting. `saveError` reads "Not saved: " and the reason, and the queue goes on. A new save clears `saveError`.
  - Once the queue is empty after a failure, the hook reads once, since a timed-out PUT may still have landed. A read that shows the failed save's value clears `saveError`.

- [ ] **Step 1: Write the failing tests:**
  - `loading → ok with the server's settings; settings is null while loading`.
  - `a 503 with a cached copy → error, the cached settings, fromBrowser true`.
  - `a failed read with no cache → error, the defaults, fromBrowser false`.
  - `a schema failure → error and one Sentry capture`.
  - `a 200 with marginOfSafety null → ok, settings.marginOfSafety null, no Sentry capture`.
  - `a 200 whose body isn't JSON → error`.
  - `a read with no answer after 5 s → error with the browser's copy` (fake timers).
  - `every 200, from a read or a save, writes the cache; a later good read clears the error`.
  - `a save's 200 writes the cache, so a failed re-read afterwards still shows the saved value`.
  - `coming back into view keeps status ok and the same settings object until the read answers; an answer with the same values keeps the object`.
  - `save shows the value at once, PUTs { field, value }, and the answer becomes the confirmed set`.
  - `a failed save puts the field back and sets saveError`.
  - `a read that started before a save and answers after it is dropped`.
  - `coming back into view while a save is in flight or waiting starts no read`.
  - `saves go one at a time: a second save waits for the first, and a third save to the same field replaces the waiting one`.
  - `a hurdle save fails and a margin save then succeeds → the hurdle shows the server's value with saveError; the margin keeps its new value`.
  - `hurdle 12 succeeds, then hurdle 15 fails → the field shows 12`.
  - `while a PUT is in flight, settings shows its value`.
  - `unmount with a save in flight and one waiting → both PUTs are still sent, and the last 200 writes the cache`.
  - `a PUT with no answer after 5 s → a failed save, then one read once the queue is empty; a read showing the saved value clears saveError` (fake timers).
  - `a cached copy that fails the schema counts as no copy → the defaults, fromBrowser false`.
  - `save is ignored while status is error`.
  - `the page coming back into view reads again; unmount removes the listener and aborts the read`.
- [ ] **Step 2: Run them.** `npx vitest run src/__tests__/stocks/stock-settings.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the stocks settings hook`. Then land 1e on `main` and push.

---

## Phase 1f: the page

Load the `react-expert`, `ui-styling` and `fixing-accessibility` skills for these tasks. Use the semantic tokens (`bg-surface`, `text-primary`, `border-edge`, `text-danger`, `text-caution`) and `SectionBox`. Each tab body is `lazy(…).catch(handleStaleChunk)` inside `ErrorBoundary label` and `Suspense` with `SkeletonSection`.

### Task 28: The lookup box, the header and the tab bar

**Files:**

- Create `src/components/Stocks/LookupBox.tsx`, `src/components/Stocks/StockHeader.tsx` and `src/components/Stocks/StockTabs.tsx`
- Modify `src/components/Stocks/StocksView.tsx`
- Test: `src/__tests__/stocks/stocks-shell.test.tsx`

**Behaviour:**

- **`LookupBox`** has a labelled input "Ticker". It uppercases as the owner types. On submit it calls `canonicalSymbol(v)` (Task 1). `null` shows "Enter a ticker like KO or BRK-B" and makes no fetch; anything else goes to `setSymbol`. It takes the route's `invalidSymbol` too, and shows the same hint for a bad deep link.
- **`StockHeader`** shows:
  - the name and sector;
  - the price and the day's change, with the time and source;
  - the market cap (B3);
  - the next earnings date;
  - the next ex-dividend date;
  - the data freshness, from each block's `asOf`;
  - the universe labels and banners;
  - the refetch notes.
    The Claude progress slot reads "Filing analysis arrives in P5".
- **`StockTabs`** is an ARIA `tablist` with all 11 tabs, driven by `useStocksRoute`.
- **States.**
  - A refusal shows its message in a `role="status"` region.
  - A failure shows its source with a Retry button.

- [ ] **Step 1: Write the failing tests:**
  - `typing ko and pressing Enter looks up KO`.
  - `brk.b, BRK/B and " ko " become BRK-B, BRK-B and KO`.
  - `1ABC shows the hint and no fetch`.
  - `an invalidSymbol from the route shows the hint`.
  - `header shows the price source and time`.
  - `a refusal renders its message`.
  - `a failure shows Retry and the source`.
  - `the tablist has 11 tabs and arrow keys move between them`.
- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/stocks-shell.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the lookup box, header and tabs`.

### Task 28b: The lookup history's hook and helpers

Spec: "The Recent list" (decisions 16 and 28).

**Files:**

- Create `src/hooks/useRecentLookups.ts` and `src/utils/stocks/recent-history.ts`
- Modify `src/hooks/stock-lookup-schema.ts` (`recentResponseSchema`, `recentRemoveResponseSchema`)
- Test: `src/__tests__/stocks/recent-lookups.test.tsx` and `src/__tests__/stocks/recent-history.test.ts`

**Interfaces:**

```ts
// Consumes RecentEntry and RECENT_MAX (Task 24b) and LookupResponse (Task 27)
// src/utils/stocks/recent-history.ts (pure)
export const RECENT_ROW_MAX = 5; // decision 28
export const HISTORY_PAGE = 20;
export function formatLookupAge(lookedUpAt: string, nowMs: number): string;
// 'now' under a minute or ahead of nowMs, then '12 min', '2 h', '3 d' to 7 days, then 'Dec 14', or 'Dec 14, 2025' in another year (local time)
export function matchesHistory(entry: RecentEntry, query: string): boolean;
// trimmed query, case-insensitive, a substring of the ticker or the name; an empty query matches all
// src/hooks/stock-lookup-schema.ts
export const recentResponseSchema = z.object({
  entries: z.array(/* RecentEntry */),
});
export const recentRemoveResponseSchema = z.object({ removed: z.boolean() });
// with the same toExtend type tests against { entries: RecentEntry[] } and { removed: boolean }
export function useRecentLookups(current: LookupResponse | null): {
  entries: RecentEntry[]; // newest first, at most RECENT_MAX
  status: 'loading' | 'ok' | 'error';
  remove: (symbol: string) => void;
  removeError: string | null; // the symbol whose last remove the server refused
};
```

**Behaviour of `useRecentLookups`:**

- It fetches `/api/stocks/recent` on mount and on each `visibilitychange` to `visible`. A new read aborts the one in flight; unmount aborts it and removes the listener.
- Each time `current` changes to a new lookup, it moves that symbol to the front of its own copy (`name` from `current.security.name`, `lookedUpAt` now), one entry per symbol and at most `RECENT_MAX`, whatever the fetch's status.
- **Pending actions.** It keeps at most one pending action per symbol, a later one replacing an earlier: `moved` (a lookup reached `ok`) or `removed` (a `remove` call). A list that arrives is merged by applying them: the moved symbols first, newest move first, with the hook's own entries for them; then the list in its order, less every symbol with a pending action; at most `RECENT_MAX`.
  - A `moved` action clears when a read that started after it arrives.
  - A `removed` action clears when its DELETE has succeeded and a read that started after that success arrives. While its DELETE is in flight it holds for every read, including one that started after the remove, since the server may answer that read first.
  - A failed remove clears its own action (below), so a list that arrives later keeps the entry.
- A 503 or any other HTTP error sets `'error'` and keeps the entries the hook has. A later good read clears it. A schema failure sets `'error'` and calls `captureUnlessAuth` once, through `claimReport`.
- **`remove(symbol)`** takes the entry out of its copy at once, records a `removed` action and sends `DELETE /api/stocks/recent?symbol=`.
  - A 2xx is done, `removed: false` included (it was already gone). A body that fails `recentRemoveResponseSchema` also counts as done, so the entry stays out, and calls `captureUnlessAuth` once, through `claimReport`.
  - Any other answer, or a network error: if the symbol's latest action is still this remove, the hook clears the action, puts the entry back in its place by `lookedUpAt` and sets `removeError` to the symbol. If a lookup has moved the symbol since, the lookup wins and nothing is put back.
  - `removeError` clears on the next `remove`, when the next list arrives, or 10 seconds after it was set. The timer is cleared when the error clears and on unmount.
  - Unmount aborts a remove in flight without putting anything back.

- [ ] **Step 1: Write the failing tests:**
  - `hook: reads on mount, newest first, and again when the page comes back into view; unmount removes the listener`.
  - `hook: a re-read that fails keeps the entries and sets error; a later good read clears it`.
  - `hook: an ok lookup moves its symbol to the front with no refetch; a repeat leaves one entry; a 501st symbol drops the oldest`.
  - `hook: a lookup that lands before the list arrives stays in front after the merge`.
  - `hook: a symbol removed while a read is in flight stays out when that read arrives`.
  - `hook: KO looked up and then removed while a read is in flight stays out when that read arrives`.
  - `hook: a remove that fails while a read is in flight puts KO back, and that read keeps KO when it arrives`.
  - `hook: a read that starts before the DELETE answers and arrives with KO still leaves KO out`.
  - `hook: remove sends DELETE ?symbol=KO and takes KO out at once; 200 { removed: false } keeps it out`.
  - `hook: a remove answered 503, or a network error, puts KO back in its place and sets removeError 'KO'; the next remove clears it`.
  - `hook: removeError clears 10 s after it was set, and when the next list arrives` (fake timers).
  - `hook: a remove whose 200 body fails the schema keeps KO out and captures once`.
  - `hook: 503 → status error, and a later lookup still appears`.
  - `hook: schema failure → error and one Sentry capture`.
  - `hook: a 200 whose body isn't JSON → error`.
  - In `recent-history.test.ts`, input/output tables. `nowMs` and every fixture that reads as a date (8 d, last year) sit at 12:00Z, so the date is the same in any time zone from UTC−11 to UTC+11 (the vitest config sets no `TZ`):
    - `formatLookupAge`: 30 s → "now"; a future time → "now"; 12 min → "12 min"; 2 h → "2 h"; 3 d → "3 d"; 6 d 23 h → "6 d"; 8 d in the same year → "Dec 14"; a date last year → "Dec 14, 2025".
    - `matchesHistory`: "ko" matches KO; " Coca " matches The Coca-Cola Company; "" matches everything; "xyz" matches nothing; a name equal to its ticker (after the FMP purge) matches by ticker.
- [ ] **Step 2: Run them.** `npx vitest run src/__tests__/stocks/recent-lookups.test.tsx src/__tests__/stocks/recent-history.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement them.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the lookup history's hook and helpers`.

### Task 28c: The Recent row and the History panel

Spec: "The Recent list" (decisions 16 and 28).

**Files:**

- Create `src/components/Stocks/RecentList.tsx` and `src/components/Stocks/HistoryPanel.tsx`
- Modify `src/hooks/useFocusTrap.ts`: focus on the container itself counts as outside it, so Tab goes to its first element and Shift+Tab to its last
- Test: `src/__tests__/stocks/recent-list.test.tsx` and `src/__tests__/useFocusTrap.test.tsx`

**Interfaces:**

```ts
// Consumes RecentEntry (Task 24b); RECENT_ROW_MAX, HISTORY_PAGE, formatLookupAge and matchesHistory (Task 28b);
// useNowMinute (src/hooks/useNowMinute.ts) and useFocusTrap (src/hooks/useFocusTrap.ts)
export function RecentList(props: {
  entries: RecentEntry[];
  status: 'loading' | 'ok' | 'error';
  current: string | null; // the open symbol
  onPick: (symbol: string) => void;
  onRemove: (symbol: string) => void;
  removeError: string | null;
}): JSX.Element | null; // the row, the History button, and the panel while it is open
export function HistoryPanel(props: {
  entries: RecentEntry[];
  status: 'loading' | 'ok' | 'error';
  current: string | null;
  onPick: (symbol: string) => void;
  onRemove: (symbol: string) => void;
  removeError: string | null;
  onClose: (returnFocus: boolean) => void; // true for Escape and Close, false for a click outside
}): JSX.Element;
```

**Behaviour:**

- **`RecentList`** sits under `LookupBox` (spec "The Recent list").
  - It is a list labelled "Recent lookups" of buttons for the newest `RECENT_ROW_MAX` entries. Each shows the ticker and `formatLookupAge`. Its accessible name adds the company name ("KO, The Coca-Cola Company, 2 h ago"), except when the name is the ticker itself (after the FMP purge, decision 29), which isn't repeated: "EXBK, 25 min ago". The panel's entries follow the same rule.
  - Ages are measured against `useNowMinute()`, so they move on once a minute while the view is open.
  - The open symbol's button has `aria-current="true"`. A click calls `onPick`.
  - After them, once there is any entry, a "History · N" button (N the count of entries) with `aria-haspopup="dialog"` and `aria-expanded` opens `HistoryPanel`.
  - `'error'` shows the entries it has (this visit's lookups), then "Recent lookups unavailable" in muted text. No entries and no error renders nothing.
- **`HistoryPanel`** is a `role="dialog"` with `aria-modal="true"`, labelled "Lookup history", with `useFocusTrap` while it is open. `useFocusTrap` cycles Tab only, so the panel owns its start focus, Escape and the return of focus.
  - Focus starts in its search box, labelled "Search history". The list below shows the entries `matchesHistory` keeps, newest first, `HISTORY_PAGE` at a time, then a "Show 20 more" button while more match. Changing the query goes back to the first page. Each opening starts with an empty query on the first page (owner, 2026-12-23).
  - After "Show 20 more", focus moves to the first new entry's pick button, since the button itself goes away on the last page (owner, 2026-12-23).
  - Each entry: a button with the ticker, the name and `formatLookupAge` that calls `onPick` and then `onClose(true)`; and a ✕ button labelled "Remove {ticker} from history" that calls `onRemove`. After a remove, focus moves to the pick button of the entry that takes its place, which may come up from the next page; when the removed entry was the last match, to the entry before it; and when none is left, to the search box (owner, 2026-12-23).
  - No match reads "No past lookups match '{query}'". `removeError` shows "Couldn't remove {symbol}" in the panel, and in the row when the panel is closed.
  - Escape or a Close button calls `onClose(true)`, and `RecentList` returns focus to the History button. A click outside calls `onClose(false)` and leaves focus where the click put it, so a click in the lookup box lands there.
  - The panel has `tabIndex={-1}`, with no focus ring of its own, and catches Escape in its own `onKeyDown`. A click on its text, which can't take focus, then focuses the panel, so Escape and `useFocusTrap`'s Tab cycle still hear the key. Without it the click leaves focus on the page: Escape does nothing, and after a click on text below the last control, Tab leaves the panel. Checked in Chromium, 2026-12-28; the mockup had this bug until then.
  - Below 640 px wide it is a full-width sheet fixed to the bottom of the screen, at most 88% of the screen's height, with its list scrolling inside. So it opens in view however tall the row above it has wrapped: with five saved calls (Phase 5) the row reaches about 280 px on a 390 × 844 phone, and a panel opened under it would start below the fold (owner, 2026-12-23).
  - `'error'` shows the entries it has, then "Recent lookups unavailable".

- [ ] **Step 1: Write the failing tests:**
  - `row: shows the newest 5 of 7 entries, then "History · 7"`.
  - `row: clicking PEP calls onPick('PEP')`.
  - `row: the open symbol's button is aria-current`.
  - `row: the ages move on after a minute` (fake timers).
  - `row: an error with this visit's KO shows KO, then "Recent lookups unavailable"`.
  - `row: no entries and no error renders nothing, and no History button`.
  - `panel: opens from the History button as an aria-modal dialog with focus in the search box; Escape closes it and focus returns to the button`.
  - `panel: after a click on its heading, focus is on the panel and Escape still closes it, returning focus to the button; after a click on text below its last control, Tab goes to its first control and Shift+Tab to its last` (user-event, whose click focuses the nearest focusable ancestor as a browser does).
  - `useFocusTrap: with focus on the container itself, Tab goes to the first element and Shift+Tab to the last` (in `src/__tests__/useFocusTrap.test.tsx`).
  - `panel: a click in the lookup box closes it and leaves focus in the box`.
  - `panel: 45 entries show 20, "Show 20 more" shows 40 with focus on the 21st, then 45 with focus on the 41st and no button`.
  - `panel: closed after searching "coca" and paging on, it reopens with an empty query on the first page`.
  - `row and panel: an entry whose name is its ticker reads "EXBK, 25 min ago", not "EXBK, EXBK, 25 min ago"`.
  - `panel: "coca" finds KO by name and "pe" finds PEP by ticker; a new query goes back to the first page`.
  - `panel: "zzz" reads "No past lookups match 'zzz'"`.
  - `panel: picking KO calls onPick('KO') and closes the panel`.
  - `panel: the ✕ "Remove KO from history" calls onRemove('KO'), and focus moves to the entry that takes KO's place`.
  - `panel: removing the 20th of 45 moves focus to the entry that came up from the next page; removing the last match moves it to the one before; removing the only match moves it to the search box`.
  - `panel: removeError 'KO' shows "Couldn't remove KO", and the row shows it when the panel is closed`.
- [ ] **Step 2: Run them.** `npx vitest run src/__tests__/stocks/recent-list.test.tsx src/__tests__/useFocusTrap.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement them.**
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the Recent row and the History panel`.

### Task 29: The metric row, the drawer and the settings menu

**Files:**

- Create `src/components/Stocks/MetricRow.tsx`, `src/components/Stocks/MetricDrawer.tsx`, `src/components/Stocks/PercentileBar.tsx` and `src/components/Stocks/SettingsMenu.tsx`
- Test: `src/__tests__/stocks/metric-drawer.test.tsx`

**Behaviour:**

- **`MetricRow`** shows the value formatted by its `unit` with its `label` beside it when set (spec decision 45), or a state badge with its reason: `n/a`, `stale`, `missing`, `disputed`, `unavailable` with Retry, or `not built yet` with "arrives in P3". A row adds "part in {its `catalogRow(id).partPhases` later than `SHIPPED_PHASE`, joined by ', '}" beside its value or badge when any are left, in every state but `not_built` and `na` (spec decision 44). It is a button, and Enter or Space opens the drawer.
  - **B18 (amended 2026-12-25, spec decision 41).** A row with `refiled` entries shows one line under its value for each, naming every filing in the entry as "the {form} filed {filed}":
    - `changed`: "On the {form} filed {filed}'s figures ({the figure labels}): {each item of moved}". `'state'`, `'text'` and `'value'` read as the entry's result, formatted as the row (once, however many of the three moved); `'figure:{key}'` as "{that figure's label} {its value}"; `'rank:{key}:{part}'` as "{the key's label}: {5-year | 10-year | peer} percentile {n}", "… median {value}", or "… {own history | peer} rank unavailable" for a null side.
    - `guard` with `heldOn: 'picked'`: "The fit holds on the figures used and fails on the {form} filed {filed}'s ({the figure labels})".
    - `guard` with `heldOn: 'other'`: "The fit fails on the figures used and holds on the {form} filed {filed}'s ({the figure labels})".
    - When an entry is `guard` with `heldOn: 'picked'`, the row shows the first such rerun's result (Task 15), so its value line ends "on the {form} filed {filed}'s figures", naming that entry's filings: 7.27's median payout is that rerun's, and can differ from 7.8's.
    - A guard line never shows the fit's numbers. The drawer lists the same lines, each figure with its value used and its other value (B18's inputs).
- **`MetricDrawer`** is a dialog built on `useFocusTrap`, with `tabIndex={-1}` and Escape in its own `onKeyDown`, as `HistoryPanel` has (Task 28c), so a click on its text keeps Escape and Tab inside it. It shows:
  - the formula (`catalogRow(id).formula`);
  - each input with its source and as-of date;
  - for each of the row's figure keys that 1.16's or 1.17's `ranks` holds: the own-history sparkline, as hand-rolled SVG, and the peer percentile, as a `PercentileBar` with "vs N peers" and the label. Under the bar, each ranked peer's symbol and value for the rank's `basisKey` (from `PeerFigures`), sorted, with the subject's place marked at its own value for that key, so the percentile traces to its inputs;
  - on a rank row (1.16, 1.17, 1.20, 3.14 and 3.26), its whole `ranks` as a table, one line per key: the figure's name, the subject's value on the rank's `basisKey`, and the same percentile bar, label and peer list. 3.14's legs show here and nowhere else, as the catalog's "shown as a table" asks (Claude's call, 2026-12-28, after spec decision 45's review);
  - the state and its reason;
  - `figures`.
    Escape closes it, and focus returns to the row.
- **`SettingsMenu`** (⚙) takes the `useStockSettings` result and holds the hurdle rate and the margin of safety as percentages, with `min` and `max` from `SETTINGS_BOUNDS`. The DCF edits read "arrive in P3". A margin of `null` reads "By uncertainty (catalog 2.23)" over an empty field: typing one sets the override, and a "Use uncertainty" button, shown while one is set, sends `{ field: 'marginOfSafety', value: null }` (owner, 2026-12-22).
  - A field saves on Enter or when it loses focus, not on each keystroke, by calling `save({ field, value })` with the percentage as a fraction. A value outside the bounds, an empty field or anything that isn't a number isn't sent: the field shows the allowed range. A field left unchanged sends nothing.
  - Spec decision 53 (2026-12-30) adds three things. A refused value stays in the field with `aria-invalid="true"`, and its error, linked by `aria-describedby`, names the range and the value still in use ("Enter 1 to 30. The page still uses 10%."). Escape puts back the value in use. A line under the menu's title reads "A change applies when you press Enter or leave the field; Escape puts back the value in use.", and each field's `aria-describedby` names it too.
  - With status `'ok'`, `stored: false` shows "Using the defaults". `saveError` shows under the fields.
  - While status is `'loading'`, the fields are disabled and the menu says "Loading settings".
  - On `'error'` the fields are disabled, and the menu says "Settings from this browser; the server's copy is unavailable" (or "Using the defaults; the server's copy is unavailable" with no browser copy), with Retry. The ⚙ button's accessible name then adds "not synced".

- [ ] **Step 1: Write the failing tests:**
  - `ok value formats by unit`.
  - `each state renders its badge and reason`.
  - `not_built reads "arrives in P3"`.
  - `a row whose partPhases is ['P5'] shows "part in P5" beside its value, and beside a missing badge; a not_built row with partPhases shows none; an na row (10.19 for a bank) shows none; with `SHIPPED_PHASE` mocked to 'P2', 5.1's ['P2'] shows none` (spec decision 44).
  - `Enter opens the drawer; Escape closes it and returns focus, also after a click on the drawer's formula text`.
  - `drawer lists inputs with sources and dates`.
  - `a changed entry shows the other answer under the row's value, naming the filing and its figures`.
  - `a changed entry whose only move is a figure names that figure and its other value, never the row's unchanged headline`.
  - `a changed entry on 1.16 with a rank move reads "{label}: 5-year percentile 46"`.
  - `a guard entry heldOn 'picked' reads "The fit holds on the figures used and fails on the {form} filed {filed}'s …", and the row shows its own result, the run where the guard failed, its value line ending "on the {form} filed {filed}'s figures"`.
  - `a guard entry heldOn 'other' reads "The fit fails on the figures used and holds on the {form} filed {filed}'s …", and no fitted c or target appears anywhere in the row or drawer`.
  - `percentile bar text says "vs 12 peers"`.
  - `the drawer lists the 12 peers' values for the figure, sorted, with the subject's place marked`.
  - `a REIT's 1.8 drawer lists the peers' 1.8:plain values and marks the subject at its plain 16.1, not its shown 15.6` (spec decision 45).
  - `the 3.14 drawer shows one line per ranked leg; a REIT's 4.10 leg reads "ranked on plain EBITDA (property-sale gains and impairments left in, 5.6× here)" and lists the peers' 4.10:plain values`.
  - `typing 12 in the hurdle and pressing Enter calls save({ field: 'hurdleRate', value: 0.12 }) once`.
  - `a hurdle of 45 isn't sent, and the field shows 1–30%`.
  - `typing 50 over a 10% hurdle sends nothing until Enter, which refuses it: the field keeps 50, marked invalid, and says the page still uses 10%` (spec decision 53).
  - `Escape after typing puts back the value in use and sends nothing` (spec decision 53).
  - `an empty hurdle field and a blur with no change send nothing`.
  - `ok with stored false shows "Using the defaults"; saveError shows under the fields`.
  - `a null margin reads "By uncertainty (catalog 2.23)" with no "Use uncertainty" button; with a margin set, "Use uncertainty" calls save({ field: 'marginOfSafety', value: null })`.
  - `status error disables the fields, names the copy in use, and Retry calls retry; with stored false it doesn't say "Using the defaults"`.
  - `status loading disables the fields and says "Loading settings"`.
- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/metric-drawer.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add metric rows, the metric drawer and settings`.

### Task 30: The Summary tab, the Data tab and the group tabs

> **Decision 55 (2026-12-31).** The Data tab's B18 list and its "leases unavailable" reason below name only the finance-lease figure. Task 6c's amendment widens them to the debt tags B4 reads (Global Constraints).

**Files:**

- Create `src/components/Stocks/tabs/SummaryTab.tsx`, `src/components/Stocks/tabs/DataTab.tsx`, `src/components/Stocks/tabs/GroupTab.tsx` and `src/components/Stocks/summary-items.ts`
- Test: `src/__tests__/stocks/stocks-tabs.test.tsx`

**Interfaces:**

```ts
export interface SummaryItem {
  n: number;
  title: string;
  phase: Phase;
  rowIds: string[];
  bankRowIds?: string[]; // banks and lender_brokers (Task 8)
  insurerRowIds?: string[];
  rankKeys?: FigureKey[]; // item 3 only: the figures its bars rank
  bankRankKeys?: FigureKey[];
  insurerRankKeys?: FigureKey[];
  reitRowIds?: string[]; // a REIT (spec decision 42)
  reitRankKeys?: FigureKey[];
}
export const SUMMARY_ITEMS: readonly SummaryItem[]; // catalog §19 items 1–10, with the bank and insurer substitutions in §19's table
// item 3: rankKeys ['1.9', '1.7:pfcfAfterSbc', '15.3:fcf']; bankRankKeys ['1.1', '1.6:ptbv', '15.3:earnings'];
// insurerRankKeys ['1.1', '1.6:pb', '15.3:earnings']; reitRankKeys ['10.19:pffo'] (catalog §19: P/FFO from P1, P/AFFO from P2);
// item 7's rowIds read 5.1's revenue-per-share, EPS and FCF-per-share series; its reitRowIds 5.1's FFO-per-share and
//   revenue-per-share series
```

**Behaviour:**

- **`SummaryTab`** renders the 10 items in order.
  - Items 3, 4, 6 and 7 compute in Phase 1, as does 1.24 inside item 1.
  - Item 7 shows revenue, EPS and FCF per share growth over 3, 5 and 10 years (`5.1:revenuePerShare`, 5.1's EPS series and `5.1:fcfPerShare`, Task 20), as catalog §19 lists them.
  - Every other item, and every later-phase part, shows `not built yet` naming its phase.
  - A bank, lender_broker or insurer uses §19's Phase 1 substitutions: P/E and P/TBV or P/B in item 3, ROE with DuPont in item 4, and EPS and book value per share in item 7. Other items show `n/a` with their reasons.
  - A REIT (amended 2026-12-26, spec decision 42): P/FFO against its own history and its peers in item 3, with "P/AFFO arrives in P2" beside it; FFO per share and revenue per share in item 7, with EPS and FCF per share `n/a` (§18). A missing FFO shows its reason in the bar's place, never a blank bar.
  - Item 3 draws one pair of `PercentileBar`s per rank key: own history from `results['1.16'].ranks[key].own`, peers from `results['1.17'].ranks[key].peers`. A null rank shows its `reason`, never a blank bar.
  - **B18 (amended 2026-12-25).** A Summary item drawn from a row with a `refiled` entry (for item 3, a `changed` entry on 1.16 or 1.17 whose `moved` names that rank key, or any `guard` entry) adds "Another filing's figures change this: see {row id}" under it, linking to the row, whose lines carry the other answer.
- **`GroupTab`** renders the catalog rows for its tab with `MetricRow`. It serves Value, Business, Safety, Dividend, Options, Owners, Filings, Context and Models. Plan call: the spec's 1f names only the Summary and Data tabs, but the P1 rows in groups 1, 3, 4 and 5 live on Value, Business and Safety. One generic tab shows them, and every later row there reads `not built yet`.
- **`DataTab`** shows:
  - B1–B18, each through `MetricRow`, so B8's basis label and B16's to B18's "part in" show (spec decisions 44 and 45), with each of B18's figures listing the value used and each value that differs, each with its form, filed date and accession number, and each part not checked with its reason;
  - the universe verdict's labels;
  - each block's source and as-of date, with `unavailable` blocks named;
  - the notes;
  - "on restated figures" where it applies.

- [ ] **Step 1: Write the failing tests:**
  - `summary shows items 3, 4, 6, 7 computed and 1, 2, 5, 8, 9, 10 not built with phases`.
  - `a bank's item 3 shows P/E and P/TBV, and item 4 ROE with DuPont`.
  - `a lender_broker (SIC 6211) gets the bank's item 3, and item 6 shows n/a for interest coverage`.
  - `a REIT's item 3 shows P/FFO bars from 1.16 and 1.17 with "P/AFFO arrives in P2"; with FFO missing, the reason "no property-sale gain tagged…" in their place`; `a REIT's item 7 shows FFO per share and revenue per share growth`.
  - `a general company's item 7 shows revenue, EPS and FCF per share growth over 3, 5 and 10 years`.
  - `a general company's item 3 bar for P/FCF after SBC reads 1.16's and 1.17's ranks for 1.7:pfcfAfterSbc`.
  - `item 3's 15.3 peer bar says "vs 12 peers" with the FCF-yield basis label`.
  - `GroupTab Value lists 1.1 ok and 2.6 "arrives in P3"`.
  - `Data tab names an unavailable block's source`.
  - `Data tab shows "on restated figures"`.
  - `Data tab lists a marked figure under B18 with the value used and the one that differs, each with its form, filed date and accession; with none, "None: the filings agree"; with leases unavailable, the not-checked reason`.
  - `Data tab shows B8's "gains not removed: …" for a REIT whose gains fall back, and B18's "part in P2, P7"` (spec decisions 44 and 45).
  - `item 3 for a key whose 1.16 has a changed entry moving that key's pct5y shows "Another filing's figures change this: see 1.16"; a move on another key doesn't`.
- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/stocks-tabs.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Add the Summary, Data and group tabs`.

### Task 31: Wire the view together

**Files:**

- Modify `src/components/Stocks/StocksView.tsx`
- Test: `src/__tests__/stocks/stocks-view.test.tsx`

- [ ] **Step 1: Write the failing test.** `StocksView` composes:
  - `useStocksRoute`;
  - `useStockLookup`;
  - `useStockQuote(symbol, marketOpen)`;
  - `useStockSettings`, whose `settings` feed `useStockMetrics` and whose result feeds the `SettingsMenu`;
  - `useRecentLookups(lookup.data)` and the `RecentList` under the box, whose `onPick` sets the symbol and whose `onRemove` and `removeError` are the hook's `remove` and `removeError`;
  - the header, the tabs and the active tab.

  With no symbol, the view renders only the box and the Recent row: no header and no tabs. When the lookup is `ok` but `useStockSettings` is still `'loading'`, the view shows the lookup's progress state until the settings answer.

  The tests render the view with a fetch mock that routes by URL: `/api/stocks/lookup` serves a synthetic lookup, `/api/stocks/recent` an empty list (KO and PEP in the no-symbol test), `/api/stocks/settings` the defaults with `stored: false`, and `/api/stocks/quote` the ticks.
  - `a quote tick changes the Value tab's 1.1 row without a second lookup fetch` (it counts lookup calls only; 1.1 is on the Summary only for banks and insurers).
  - `with no symbol, only the box and the Recent row render`: the row's KO and PEP buttons are there, and there is no header and no tab bar.
  - `a lookup that answers while the settings are loading shows the progress state, then the header and tabs once the settings answer`.

- [ ] **Step 2: Run it.** `npx vitest run src/__tests__/stocks/stocks-view.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(stocks): Wire the Stocks view to its hooks`.

### Task 32: E2E on the owner path

**Files:**

- Create `e2e/stocks.spec.ts`, `e2e/fixtures/stocks-lookup-ko.json` and `e2e/fixtures/stocks-lookup-pep.json` (synthetic numbers; each fixture's `symbol` matches the symbol it is served for, since `useStockLookup` drops a mismatched response)

**Setup:** the `tracker.spec.ts` pattern:

- an owner `sc-hint` cookie, as in `e2e/tracker.spec.ts`;
- a catch-all `route.abort()` on `**/api/**`, registered first;
- `route.fulfill` for `**/api/stocks/lookup**` (KO and PEP are ok, SPY is the ETF refusal), for `**/api/stocks/quote**`, for `**/api/stocks/recent**` (PEP, then KO) and for `**/api/stocks/settings**` (the defaults, `stored: false`);
- `emulateMedia({ reducedMotion: 'reduce' })`.

- [ ] **Step 1: Write the specs:**
  - `the Stocks button opens #stocks`.
  - `#stocks?symbol=KO deep-links to KO's Summary`.
  - `typing KO renders the header and Summary`.
  - `SPY shows "SPY is an ETF; this page covers stocks only."`.
  - `a Recent entry reopens its symbol` (PEP's button looks up PEP).
  - `the History panel finds PEP by name and reopens it` (open "History · 2", type "pepsi", pick PEP).
  - `a metric opens with Enter and closes with Escape, focus restored`.
  - `axe scan of each of the 11 tabs has no violations`, scoped as in `options-alerts.spec.ts`.
  - `axe scan with the History panel open has no violations`.
  - `on a 390 × 844 viewport the open History panel sits fully in view, fixed to the bottom` (its bounding box inside the viewport).
- [ ] **Step 2: Run them.** `npm run test:e2e -- e2e/stocks.spec.ts`. Expected: PASS.
- [ ] **Step 3: Gate and commit:** `test(stocks): Add the owner-path E2E for the Stocks view`.

### Task 33: Measure and record, then land Phase 1

> **Decision 55 (2026-12-31).** The measured lookup includes the EDGAR requests the debt tags add, for the subject and its kept peers. Task 6c's amendment sets the count to measure against (Global Constraints).

**Files:**

- Create `scripts/_probe-stocks-lookup-size.ts`, and list it in `tsconfig.scripts.json`: `buildLookup` writes the raw cache, so `scripts/_lib/unchecked-writers.test.mjs` counts the probe as a production writer
- Modify the design spec's As found section

- [ ] **Step 1: Measure.** Write the probe. It calls `buildLookup` locally (with `.env.local`) for KO, AAPL, JPM, O, BRK-B and DLR (whose two newest 10-Qs SEC files under its partnership, spec decision 43), and prints for each: the uncompressed JSON size, the time cold, the time cached, the count of FMP calls, and the count and total time of EDGAR requests (Tasks 4, 4b, 13e and 23). For DLR, also the requests and time of Task 13e's check (the index headers, the partnership's `Assets` and its `companyfacts`), whether its FFO's four quarters reach 2026-09-30 (the spec's As found, "Filed under another filer", quotes a run whose output wasn't saved), and how many of its peers were checked. Also, for each, the number of B18 marked figures and of reruns (Tasks 13b, 13c and 15), and `computeAll`'s time, timed in the probe under Node as a stand-in for the browser's main thread, cold and on a second quote, once with `refiled` emptied and once with one forced rerun: a filing entry whose substitute moves the newest `financeLeaseLiability` 5% (when that is 0 or missing, as KO's is, the newest `sharesOutstandingPit`). P1's figures marked none of the ten companies the spec's 2026-12-25 scan read, so the forced rerun is what times the recheck. For O, also the count and time of the REIT gain and impairment requests, the subject's and the peers' (Tasks 13d and 23), and how many of its peers have a P/FFO (spec decision 42).
  - Expected: under 2 MB, and a cached time under 1 s.
  - Past 3 MB is a stop. Bring it to the owner before splitting the long history out.
  - For the recheck, expected: one rerun adds about one `computeAll` cold, and little on a quote tick.
  - A stop: 36 reruns, the most the spec's Appendix A scan found over the full history (JPM's, "How decision 41 works"), would put a cold `computeAll` above 3 s or a quote tick above 200 ms at one rerun's measured added cost. Bring the owner the times and a cap on reruns to choose.
- [ ] **Step 2: Check the production FRED path.** Run `vercel env ls production` (read-only) and look for `FRED_API_KEY`. Record which path production uses.
- [ ] **Step 3: Check Vercel's response limit.** Re-read the 4.5 MB limit on Vercel's limits page with `search_vercel_documentation`, and record it.
- [ ] **Step 4: Record "As found, Phase 1"** with Edit: the sizes and times, the FRED path, the Vercel limit, and any deviation from this plan.
- [ ] **Step 5: Commit and land.** `docs(spec): Record the stocks Phase 1 measurements`. Land 1f on `main` and push. Then the owner checks `theta-options.com/#stocks` with a real ticker.

---

## Plan calls

These are this plan's calls, not the spec's. The owner may override any of them.

- **Phase 1 fetches only what Phase 1's rows and header need.** Insider trades, 13F, transcripts and UW data join the lookup in the phase that first reads them.
  - The spec's Phase 1 failure-split test names insider trades. Here the same rule is tested on dividends, peers and the long history (Task 24).
- **The quote has no Schwab daily bars in Phase 1.** Nothing reads them yet.
- **A blank state of incorporation is treated as foreign**, so a blank code reads 60 months of filings.
- **Peers' statements run through our engine**, not FMP's `-ttm` ratios, so peer percentiles compare like with like. Peers take the subject's company type, and get the same split correction as a subject. A peer whose split adjustment comes back unchecked is dropped, since its figures carry no label.
- **Peers' figures are computed on the server**, and the response carries only those figures. The browser still ranks the subject against them. Sending 20 peers' statements would put the response near Vercel's 4.5 MB cap.
- **The response carries the latest 48 quarters**, not the cache's 120. No Phase 1 row reads further back.
- **A peer whose data fails is dropped and replaced**, with a count in the labels. One bad peer doesn't blank the peer block.
- **Point-in-time shares come from FMP's `shares-float` for today, and from EDGAR's `CommonStockSharesOutstanding` for past periods** (the owner's decision, 2026-12-19; Task 13c), falling back to the diluted weighted average, labeled "lags buybacks", where EDGAR has none. `enterprise-values` is no longer fetched: its `numberOfShares` is the basic weighted average (As found, Phase 0).
- **Decision 55 (2026-12-31).** The two lease calls below still hold for the lease tags. B4's other addends now come from the filing's debt tags too, and Task 6c's amendment sets their carry, their lag, their zero rule and what a failed EDGAR fetch leaves (design spec decision 55).
- **Finance leases, period by period (Task 13b):**
  - An EDGAR date within 7 days of FMP's period date is the same period.
  - A period with no lease fact of its own takes the newest earlier one within 380 days, labeled with its date. Many filers (AAPL) tag finance leases only at the fiscal year-end, while tagging `Assets` every quarter.
  - A 0 needs EDGAR's balance sheet for the period (`Assets`) and no lease fact within 380 days either side. Only the newest period of a set may lean on an older balance sheet, at most 200 days. Any other gap is `missing`, never 0.
  - A filer that tags only one of current and non-current has the other counted as 0.
- **A failed EDGAR lease fetch keeps the lookup going.** The subject's debt, net debt and EV show `unavailable` naming EDGAR; a peer stays in the ranks that don't need its debt.
- **An "unavailable: …" reason carried by an input makes the row `unavailable`** (Task 7's `missing`), so a failed source reads the same through every row it reaches.
- **The Q4 rule covers every income-statement and cash-flow field**, and a Q4 with no FY record at all counts as one whose FY value is missing.
- **A 10-KT counts as a 10-K** for the universe rule's periodic-report check, and for the refetch rule only if FMP posts transition periods (As found 1a).
- **The long history is two 15-year windows** while FMP caps a call at 5,000 rows.
- **Refusal messages for the codes the spec doesn't word** (Task 9's table): foreign filer, not active, exchange, OTC, and a US filer with no 10-K or 10-Q in its window (`no_periodic_report`, a new code).
- **Half days before 2025 read as full days** in the session-date rule, because `EARLY_CLOSE_DATES` starts in 2025. A filing made on an older half-day afternoon joins that day's close, one session early.
- **Raw-cache writes are handed to `waitUntil`**, so an uncached lookup answers before its R2 writes finish.
- **An arithmetically undefined value is `na`** with its condition as the reason.
- **One generic group tab** shows the P1 rows on Value, Business and Safety. The spec's 1f lists only Summary and Data.
- **3.2's R&D life is 5 years for every industry** until a later phase sets values by industry.
- **R2 raw bodies are stored gzipped**, as `application/gzip` with no `Content-Encoding`.
- **A 0 in a field no list names is `missing`** until a probe shows the field holds real zeros.
- **A malformed FMP record older than 12 quarters or 3 fiscal years is dropped** with a note. A newer one fails the lookup.
- **"Unprofitable" (§18) means a loss in the TTM figures and in the latest fiscal year.**
- **A symbol EDGAR has no filer for is refused**, with wording the spec doesn't fix: "Can't confirm {symbol} files with the SEC: EDGAR has no filer for it."
- **The lookup path fails fast.** The FMP client retries once on its own, not through `withRetry`. FMP and EDGAR time out at 10 s, R2 reads at 5 s.
- **Peers carry 11 fiscal years and 8 quarters**, and the figures they're ranked on are limited to what that can compute. A lookup touches at most 28 companies (the 20 nearest plus 8 replacements), about 274 FMP calls in the worst case.
- **Ranks work on figures, not rows** (Phase 1c intro, "Figure keys"). Summary item 3 ranks P/FCF after SBC and a bank's P/TBV, which are figures inside 1.7 and 1.6.
- **15.3 is ranked against peers through FCF yield and earnings yield.** A peer has no rates, and the real 10-year is the same number for every company, so the ranks come out the same. The bar's label says so.
- **Lenders and brokers take the bank's column in §19**, as §18's "As banks" implies: P/E and P/TBV in item 3, no interest coverage in item 6.
- **Banks, insurers, lenders and brokers, and REITs never get FMP's gross profit, operating income or current assets and liabilities**, whatever FMP sends (catalog finding 3). For a REIT, B7's EBIT reads operating income, so interest coverage (4.9) is `na`; B8's EBITDA is EBITDAre built from net income up in Phase 1, less property-sale gains and plus real-estate impairments where EDGAR gives them (catalog B8, Task 14; spec decision 45), so EV/EBITDA (1.8) and net debt ÷ EBITDA (4.10) compute (corrected 2026-12-27: this note said they waited for P2).
- **Right after a split, with no filing since and a share count dated before the split, the adjustment is "unchecked"**, not "already restated". The page shows the label rather than assume FMP restated.
- **A young CIK is read in full** for the redomicile check, and the "reaches back" label is dropped. A successor that reuses an older CIK is missed outside the window.
- **The lookup response carries the first quote**, so the header has a price before the first 60 s refresh.
- **Formulas the catalog doesn't vouch for** (1.27, 1.28, 3.23, 3.29, and any other P1 row it marks so) are checked against their source before they're coded. One that can't be confirmed reads "waits until its source is checked".
- **Own-history percentiles use a daily series** (each day's close against the figures in force that day). The owner chose this on 2026-12-17.
- **Fixtures are synthetic**, and `cases.json` holds classification flags only.
- **Phase 1 waits for the settings** though no Phase 1 row reads them. The wait is bounded (about 3 s in a Redis outage, 5 s at most), Phase 3's rows need it, and building it now means its shape never changes.
- **What a row reads is declared, not parsed** (catalog §18's rule). The catalog's cells cite some ids for a definition only (1.13 cites 1.1 for EPS), so a rule worked out from the cells would turn off an unprofitable company's earnings yield. Task 15's `reads.test.ts` makes each cited id a read, a leg's read or a definition.
- **Whether a fee business has a classified balance sheet comes from EDGAR** (`AssetsCurrent` at the newest `Assets` end, Task 13b), since FMP fills `totalCurrentAssets` for filers that have none. With EDGAR's facts unavailable, the business reads as classified.
- **When Phase 3 builds 2.6, B13 goes under its `legRows`**, since §18 gives fee businesses the FCFF DCF: a fee business without current assets divides its sales-to-capital by B14, invested capital from the financing side (owner, 2026-12-22).
- **Capex alone isn't a ruled figure.** FCF in any form is (B11, B12, `freeCashFlow`), so a bank's capex rows still compute.
- **A REIT's 5.1 and 5.2 EPS series are FFO per share from Phase 1** (spec decision 42, owner, 2026-12-26), not GAAP EPS, as the catalog swaps them. FFO reads its gains and impairments from EDGAR (Task 13d). On 2026-12-26, 10 of the 24 large REITs still listed had no FFO for their latest year, since they tag their gains under names of their own or none (spec decision 42, "What it can't cover"), so theirs is `missing`, never net income plus depreciation.
- **Task 24b touches 9 files and Task 24c 8** (code, config and tests), past CLAUDE.md's 5-file guide for a phase. Each lands whole: its store, endpoint, schema and `protect` entries are tested together, and the owner treats the guide as soft for a change that only works whole.
