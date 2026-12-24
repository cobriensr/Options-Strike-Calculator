# Stocks view: a long-term stock research dashboard

**Status:** draft, written 2026-12-16 at the end of a brainstorming session. Revised the same night after the first adversarial review (29 findings: 28 settled here, 1 answered by the owner as decision 13). Revised again after the second review (18 findings: 17 settled here, 1 answered by the owner as decision 14). Revised a third time, on 2026-12-17, after the final review; the owner answered its one owner question as decision 15. Then aligned with the metric catalog's own review (chain calls, history slots, share classes, small splits). Awaiting the owner's approval. Amended on 2026-12-21 for the catalog's dividend pass: the per-share rule, single dividend payments, the Dividend tab's dashboard, Phases 2 and 3, a test, and open question 6. Amended again the same day for the catalog's value pass: Phase 3's valuation list names Graham's 1974 form, Lynch's fair value (2.27) and Radar's fair-value band (2.28). Amended on 2026-12-22 for the Recent list (decision 16), then revised after its two reviews. Amended again the same day to keep the settings on the server (decision 17), then revised after its review. Amended on 2026-12-23 after three reviews of the Claude pipeline: decisions 30–34, and the pipeline's inputs, readers, failure states, budgets and checks rewritten.
**Companion:** `2026-12-16-stocks-view-metrics.md` (the metric catalog: every formula the page computes, with its inputs mapped to FMP fields). Where the two disagree, this spec wins.
**Research behind it:** `docs/tmp/stocks-research/` (gitignored scratch: `codebase.md`, `edgar.md`, `vendors.md`, `fmp.md`, `in-house-sources.md`, `metrics.md`, `metrics-additions.md`, `ml-ideas.md`). This spec restates every fact it relies on. The catalog carries the formulas.

## Goal

A third top-level view, `#stocks`, where the owner types a ticker and gets a deep, fully traceable research dashboard for **long-term stock purchases**. It answers four questions:

1. Buy or not.
2. At what entry price.
3. Whether to sell cash-secured puts to get in, and at which strikes.
4. For a dividend payer, how the yield compares with risk-free rates and how safe the dividend is.

## Why

The owner trades 0DTE SPX in this app and wants the same rigor for long-term holdings: numbers computed from filings and prices rather than anyone's opinion, every number explainable, and Claude reading the filings a person would not have time to read.

## Owner decisions (2026-12-16)

These are settled. Don't reopen them in review or build.

1. **Placement.** A third view in the existing hash switcher, beside Calculator and Options Alerts, at `theta-options.com/#stocks`.
2. **Owner-only.** Guests and the public never see the tab, and every stocks endpoint is owner-only.
3. **Scope is lookup only.** A ticker goes in and a dashboard comes out. Watchlists, alerts and awareness of the owner's holdings are out for now. Saved analyses must not block adding them later.
4. **Deep is the point.** "Any and all" metrics, ratios and formulas used in stock research. More information is better than less.
5. **No analyst opinion anywhere.** That rules out consensus estimates, estimate revisions, price targets, ratings and earnings surprise against consensus, plus anything built on them. Only calculable metrics are used.
   - Market prices, option prices and filed financials are facts.
   - Records of what people did with money are facts too: insider trades, 13F holdings, short interest.
   - Management guidance may appear only as a quote, never as a model input.
6. **Vendor: FMP (Financial Modeling Prep) Ultimate** ($139/mo month to month, $99/mo billed yearly). It is the only paid vendor. Alpha Vantage is dropped.
   - Pay month to month while the page is being built.
   - Probe first with FMP's free Basic key.
7. **Stocks only.** No OTC, no ETFs, ETNs or funds of any kind.
8. **ADRs.** Exchange-listed ADRs are included, in a phase after US companies. OTC ADRs are never included.
9. **Collateral earns no interest.** Cash set aside for a cash-secured put earns nothing in the owner's account.
10. **Keep account, interest and tax details out of the way.** Use simple defaults, add no settings for them, and ask no further questions about them.
11. **ML may use FMP data despite FMP's licence**, as personal use. See "Licensing". Each model still takes its data from the source that gives an honest result.
12. **The implied-volatility collector is part of this spec**, combined with the SPX IV capture spec (Phase 6), not built ahead of it.
13. **Foreign companies listed directly, not as ADRs, wait for Phase 9 with the ADRs.** Examples: SHOP, ENB, TD, CNQ, SPOT. They file 20-F or 40-F, not 10-K, so they have no 10-K for Claude to read, no Form 4 insider trades, no 8-Ks and no proxy. They often report under IFRS in another currency, and their dividends carry home-country withholding. _Correction, 2026-12-17:_ SHOP and ENB now file 10-K. ENB still waits, because it reports in CAD (layer 1's currency check). SHOP waits under decision 15.
14. **The IV collector never takes UW's 10th websocket connection permanently.** Phase 6a may borrow it for one measuring session. If the global IV channels are too heavy to share a connection with the SPX feeds, the collector falls back to per-ticker channels for a capped list and goes without skew.
15. **Recent switchers wait too (2026-12-17).** A company that filed a foreign annual report (20-F or 40-F) in the last 5 years waits for Phase 9, even if it now files 10-K, 10-Q and Form 4 in US dollars. Shopify waits: its last 40-F was in February 2024. Companies incorporated abroad that have filed 10-Ks for longer are accepted now (Medtronic, Accenture, Linde).
16. **A Recent list, not a watchlist (2026-12-22; amended by decision 28).** Under the lookup box, the view lists the symbols looked up, newest first, and one click reopens one. The list is kept on the server, owner-only, so the phone and the desktop share it, and it never wakes Neon. Only a successful lookup adds a symbol: nothing is pinned, watched or alerted on, so it fits decision 3. From Phase 5 each entry also shows its saved verdict, the verdict's date and whether it is stale. See "The Recent list".
17. **Settings are kept on the server (2026-12-22).** The hurdle rate, the margin of safety and the DCF edits are stored on the server, owner-only, so the phone and the desktop show the same entry prices and judge a saved verdict's settings the same way. They never wake Neon. See "Settings and constants".

18. **The valuation's headline is a deal grade (2026-12-22).** What matters is whether today's price is a good deal, not a fixed margin. Summary item 1 opens with a grade on five steps, Great deal to Expensive, from today's price against the base value, the lines set by the company's uncertainty tier (catalog 2.23), with the expected return against the hurdle beside it; a failed check joins the grade on the same line (decision 22). Example: a cyclical with a $100 value trading at $72 reads "Good deal: 28% below its value; 11.8% a year expected vs your 10% hurdle".
19. **The margin of safety comes from uncertainty (2026-12-22).** The entry target's margin (catalog 2.15) is the company's uncertainty tier from 2.23, Morningstar's convention of 20% to 75%, not a flat 25%. The ⚙ setting stays as an override, none by default.
20. **A yield-against-inflation row (2026-12-22).** The Dividend tab's yield table (catalog 7a) gains 7.49: the yield less CPI's 12-month change and less the 10-year breakeven, side by side.
21. **The Call box speaks in deal grades (2026-12-22).** The synthesis's verdict is the deal grade (catalog 2.23) with its price lines, such as "Good deal at $72; Great deal under $60", or Don't buy when the company fails one of decision 33's filing checks (a going concern, a material weakness, a restatement), whatever the price, naming it. Missing your hurdle never makes Don't buy; it sits beside the grade (decision 22; owner, 2026-12-23). It replaces Buy, Buy below a price, or Don't buy.
22. **A failed check sits beside the grade (2026-12-23).** The headline grade never stands alone: when a check fails, it sits beside the grade on the same line: "Good deal at $72 · Great deal under $60 · fails your hurdle: 8.9% a year vs your 10% · meets it up to $64.20" (the line decision 30 builds; the price is decision 35's). The checks: the expected return (catalog 2.16) under the hurdle, from Phase 3; a going concern, a material weakness or a restatement, from Phase 5. A missed hurdle only ever sits beside the grade. A failed filing check makes the verdict Don't buy, with the price's grade beside it: "Don't buy: going concern · Good deal on price" (owner, 2026-12-23). The headline and the Call box use the same line (decision 30), so they can't disagree. Why: a side note found the mockup REIT reading "Good deal" at the top and "Don't buy" in the Call box.
23. **The DCF's growth starts are capped at 20% (2026-12-23).** As for REITs, each DCF path starts at its rate capped at 20% a year, then fades to the terminal rate by year 10 (catalog 2.24). Example: a cruise line's 45% post-pandemic rebound as the bull's start projected revenue to about 8 times today's by year 10; a 20% start gives about 3 times. A capped path says so beside its value, and a company with one is at least High tier (catalog 2.23). A genuine fast grower is capped too, until you set its growth in a DCF edit.
24. **Perpetual growth is capped at the 10-year yield (2026-12-23).** Every one-stage form, which values a company as growing at one rate forever (the justified P/E, P/B, P/TBV and P/S, and the Gordon dividend discount), caps that rate at the 10-year Treasury yield, the ceiling the DCF's terminal rate already has (catalog Appendix C item 12). Example: a bank earning 17.3% on tangible equity and paying out 40% grew at 10.4% a year uncapped, above its 10% cost of equity, which made its justified price to tangible book negative; with growth capped at 4.45% it reads 2.31 times. ROE itself stays uncapped.
25. **An income line under the deal grade (2026-12-23).** For a dividend payer, a second line answers whether it's a good buy for income, which the grade doesn't: "Good income buy" when the forward yield beats the 10-year Treasury, no sign of a coming cut or yield-trap flag fires, and 5-year dividend growth at least matches inflation; otherwise "Weak income buy", naming each failed check (catalog 7.50). Example: "Good deal at $84.20 · Great deal under $73", then "As an income buy: Weak (2.85% yield, under the 10-year's 4.45%)". It heads the Dividend tab and the Summary's dividend item from Phase 2, and sits under the grade and in the Call box from Phase 3. It never changes the grade or the verdict. Banks, lenders and insurers follow decision 27.
26. **Banks, insurers and lenders are at least Medium uncertainty (2026-12-23).** Their value is mostly book, which the model never varies, so their spread alone reads Low almost always (the mockup bank's was 8.4%), while the losses that sink a bank shrink book itself. Each is at least Medium (catalog 2.23), and High when a book-risk check fails: a balance-sheet screen (10.44, from Phase 2) or bond losses above 25% of tangible equity (10.12, from Phase 5; the 25% confirmed at the Phase 3 owner read). From Phase 5, a bank is High until 10.12 has been checked (owner, 2026-12-23; re-confirmed the same day on the corrected figures below). Example: the Medium floor moves the mockup bank's Great-deal line from $35.76 (Low) to $31.29, about 0.78 times book; until 10.12 has been checked, High puts it at $26.82, about 0.67 times book.
27. **A bank's income line waits for its own cut checks (2026-12-23).** The cut signs that read free cash flow or operating profit don't apply to a bank or lender, and none of the rest look at capital or loan losses. Six bank signs take their place (catalog 7.15), two of them the Federal Reserve's own conditions for a bank to cut (SR 09-4): four quarters of net income short of the dividends, and capital close to its minimum. Three arrive in Phase 2 (earnings against the dividend, the balance-sheet screens, charge-offs climbing) and three in Phase 5 (the capital cushion, bond losses, reserves against bad loans). A bank or lender reads "Good income buy" only once all six are built; until then, one that fails no check reads "Not rated yet: the capital and credit checks come in Phase 5". Insurers read "Not rated yet" until a later pass designs their own signs (catalog 7.50, Appendix C item 15). Example: a bank yielding 5% with no Phase 2 sign firing reads "Not rated yet" through Phase 4, and Good or Weak from Phase 5.
28. **A lookup history of 500, with a History panel (2026-12-23).** The Recent list keeps the last 500 symbols looked up, not 10, so a busy week doesn't push out Monday's companies. The newest 5 stay as buttons under the lookup box. A "History · N" button beside them opens a panel with a search box (ticker or company name) and every kept lookup, newest first, 20 at a time: the ticker, the name, when, and from Phase 5 the saved call and its stale mark. A ✕ on each removes it. A symbol looked up again moves back to the top, so one the owner keeps revisiting never ages out. It stays a history, not a watchlist (decision 3): nothing is pinned, ranked by verdict or alerted on. Example: after 30 lookups in a week, typing "banc" in the panel finds Monday's Example Bancorp. See "The Recent list".
29. **Ending FMP keeps the lookup history (2026-12-23).** The FMP purge deletes the history's company names, which come from FMP, and keeps its tickers and lookup times, which are the owner's own. Afterwards each entry shows its ticker as its name until the symbol is looked up again with a vendor (Licensing). Example: "EXBK · Example Bancorp · Dec 17" becomes "EXBK · EXBK · Dec 17".
30. **Code writes the verdict line, and Claude explains it (2026-12-23).** The Call box's verdict line is built by code: the deal grade with its price lines and a missed hurdle or any held check beside it, or Don't buy naming each failed filing check, with the price's grade beside it (catalog 2.23, decisions 21 and 22). The headline uses the same function, so the two can't disagree. Claude writes the reasons and picks the put plan, and can't change the grade. The synthesis no longer picks a separate entry price: the grade's price lines are the entry prices. Example: at $85, with code's grade Fair, the Call box reads Fair whatever the reasons say.
31. **Filing checks wait for Analyze (2026-12-23).** Nothing calls Claude by itself. Until Analyze has run on a symbol's current filings, each check only the readers can make reads "not run": the grade shows "Good deal · filing checks not run", a bank or lender's income line reads "Not rated yet", and a REIT has no base value. A check a reader couldn't finish reads "not checked" and holds the grade the same way, so a check never passes because it didn't run.
32. **Don't buy still shows the put plan, with a warning (2026-12-23).** When the verdict is Don't buy, the Call box still shows Claude's put pick, marked "Assignment means buying a company that fails: going concern".
33. **What fails a filing check (2026-12-23).** These are decision 22's three Phase 5 checks:
    - **A restatement:** an 8-K Item 4.02, the company saying its past statements can't be relied on, filed in the last 24 months. A 10-K/A, a 10-Q/A or a late-filing notice shows as a flag beside the grade and doesn't fail it, since many amendments only add the pay tables or fix an exhibit. A quiet correction shows as a flag too and doesn't fail it (owner, 2026-12-23): past figures corrected inside a later 10-K or 10-Q with no 4.02, the kind accountants call a "little r" revision, made when the company judges the error too small for a warning. Example: "Past figures revised in the 2026 10-K: revenue and receivables, 2024–2025".
    - **A material weakness:** fails from the filing that reports one until a later 10-K's Item 9A says the controls are effective. A 10-Q saying it was remediated isn't enough, since only the year-end audit tests the fix.
    - **A going concern:** fails while the latest 10-K's audit report or notes, or a 10-Q filed after it, state substantial doubt. Once a 10-K has stated it, the check fails until a later 10-K no longer does: a 10-Q saying management's plans now alleviate the doubt is shown beside the verdict and doesn't clear it, since a 10-Q isn't audited (owner, 2026-12-23, as for a material weakness). Example: "Don't buy: going concern (2026 10-K) · the Q3 10-Q says a refinancing alleviates it". Doubt a filing states as alleviated from the start, with no earlier filing stating it, passes, with a note beside the grade: "going-concern doubt alleviated by plans: a refinancing".
34. **A daily Claude limit of $25 (2026-12-23).** The server adds up what each Analyze run cost, from the usage the API reports, per ET date. Once the day's total reaches the limit, Analyze reads "Today's Claude limit of $25 is reached" until midnight ET. A run that starts under the limit finishes. The limit is a setting in the ⚙ menu. At $25 that is about 5 to 13 full analyses a day: about 13 for a company like Apple, about 5 for a bank like JPMorgan, whose run is projected at $4–5 (As found › Claude, plus the industry-tables reader and the synthesis's metric payload; Phase 5 measures both).
35. **The price that meets your hurdle (2026-12-24).** Beside the expected return, the grade line names the highest price at which that return still meets your hurdle (catalog 2.29). When the return misses the hurdle, the note beside the grade reads "fails your hurdle: 8.8% a year vs your 10% · meets it up to $42.53", and the grade's second line still shows "8.8% a year expected vs your 10% hurdle", without the price; when it meets it, as the mockup bank does at $43.10, that second line reads "15.5% a year expected vs your 10% hurdle · meets it up to $53.47". The price comes from running 2.16's own function at trial prices and is the highest whole cent that meets the hurdle, and the words follow the hurdle check itself (decision 22), so the two never disagree. When the return and the hurdle print the same at one decimal, both print to two, three if they still tie, so the printed figures agree with the words: "fails your hurdle: 9.96% a year vs your 10.00%" (owner, 2026-12-24). It shows wherever the expected return does, a REIT's "No grade" before Analyze included. It is a second price beside the deal lines, not an entry price: the entry target stays the Great-deal line (decision 30), and it never changes the grade or the verdict (decision 22). It moves with the hurdle and the company's inputs, not with the price. Example: the mockup REIT pays $2.76 a year ($0.69 a quarter), and its base path grows 3.8% a year fading toward 2.5%, 3.5111% a year over the first 5 years, so at $52.40 it expects 8.8% a year, and it meets a 10% hurdle up to $42.53: $2.76 ÷ (10% − 3.5111%) is $42.534, rounded down. Phase 3.
36. **The price against today's deal lines (2026-12-24).** The Value tab charts the price over the last 2 years (1 year at a click; owner, 2026-12-24: today's lines over older prices would show a company whose value grew as a deal it wasn't), with today's Great, Good, Fair and Pricey lines drawn across it and the earnings, ex-dividend and 10-K and 10-Q dates marked beneath it (catalog 2.30). Beside it, for the span shown, the days the close spent in each grade's zone and the last day in each. Above them, one line counts the closes better than today's grade, under the line one step better (under the Great-deal line when today's price is a Great deal). The chart says the lines are today's: the value was different then, so it counts the prices the market offered, not past grades. Example, for a price graded Fair today: "Closed under today's Good-deal line (Good and Great deal together) on 41 of the last 502 sessions, most recently March 13, 2026". With no base value (a REIT before Analyze) it shows the price alone and says why. Phase 3.
37. **Since you last looked (2026-12-24).** Opening a symbol you looked up on an earlier day shows one line under the header naming what has changed since: the price, the grade, whether the price meets your hurdle, the base value, new 10-Ks, 10-Qs and 8-Ks, the regular dividend, and from Phase 5 whether the saved analysis has gone stale since then. Example: "Since Dec 2 (22 days): price −6.1% · Fair → Good deal · base value $91.40 → $88.10 · 10-Q filed Dec 10 · dividend raised 4.0% · your analysis is out of date". When the grade moved because your margin, your DCF inputs or the company's uncertainty tier changed, the grade item says so. Per-share figures are compared after any split in between, and a figure that couldn't be read on either day is named as not compared, never shown as a change. It compares with your last lookup on an earlier day by the Central date, so opening a symbol twice in one day doesn't reset it. It is a line on the page, not an alert: nothing runs in the background and nothing is sent (decision 3). Phase 3; the analysis item Phase 5. See "Since you last looked".

### Calls made by Claude, not confirmed by the owner

- **Which security types count as stocks.**
  - In: REITs.
  - Out: BDCs (they are funds under the 1940 Act), SPACs, preferred shares, warrants, rights, units, exchange-traded notes and baby bonds, royalty trusts, MLPs and other partnerships (K-1 tax forms).
- **Page layout:** a Summary first, then ten tabs (below).
- **No Neon in the lookup path.**
- **When a saved verdict counts as stale:** the price has moved 5% or more, or it is 7 days old, plus the other triggers listed under "Saved analyses and when they go stale".
- **The metric engine runs in the browser as well as on the server,** so settings, DCF edits and price ticks recompute without a refetch.
- **Which AFFO seeds a REIT's base value, and how code checks it** (catalog 10.19): the latest fiscal year's AFFO per share as reported, inside a verified quote; outside 0.5 to 1.2 times the code's FFO per share for that year, the base value is n/a with the quote shown. Confirmed at the Phase 5 owner read.
- **How the Recent list is stored and kept to 500 (decision 28), and which stale triggers its row checks: every one but a reader's inputs and the grade at today's price, which the page checks when the entry is opened** ("The Recent list").
- **How the settings are stored and kept in step across devices** ("Settings and constants"): one Redis field per setting, so a change on one device never overwrites a different setting changed on another; a re-read whenever the page comes back into view; no figure computed until the first read has answered, failed or run 5 s; saves sent one at a time; no editing while the server's copy can't be read; the bounds (hurdle rate 1% to 30%, margin of safety 0% to 75%, the daily Claude limit $5 to $200).
- **How the Claude pipeline reads, fails and recovers** ("Claude pipeline", 2026-12-23): the snapshot of the inputs the page graded; a seventh reader for industry tables; the three states a check comes back in; extracted figures reaching `computeAll`; the token, time and input budgets; one same-model retry and no client-side fallback model; the comment letters read from the company's text replies, with the staff's PDF letters listed by date; phrase hits the reader must answer for; which readers re-run, decided by the server from each reader's candidates and the reader index; the $6 reservation against the daily limit; the chain session's rule; a bank's tier at Medium in Phases 3 and 4, before the bond-loss check exists; the `submissions` projection widened to 36 months so 17.24 and 17.26 keep their three years.
- **How decisions 35 to 37 work** (2026-12-24, revised after the spec review the same day): the hurdle price as the highest price at which 2.16 meets the hurdle, found on a price grid and then by bisection to the cent, rounded down, with a closed form for a REIT, and its two wordings following the hurdle check (catalog 2.29); the chart's spans, split-adjusted closes, markers, day counts and the zone its headline counts (2.30); "since you last looked" kept per symbol in one Redis hash, written by the browser once a lookup's headline is computed and its settings have been read, compared with the last lookup on an earlier Central date, per-share figures restated by later splits, a field nobody could read named as not compared, bounded by the Recent list and deleted by the FMP purge ("Since you last looked").

## Goals, non-goals, anti-goals

### Goals

- Every number on the page can be opened to show its formula, its inputs with sources and dates, its own history and its rank among peers.
- A missing value is never shown as zero. Each value carries a **state**, and the page shows the state with its reason:
  - **n/a:** doesn't apply to this kind of company.
  - **stale:** the source stopped reporting it.
  - **missing:** no source has it.
  - **disputed:** FMP and the filing disagree.
  - **not built yet:** a later phase computes it, named by phase. Without this state, a row the page can't compute yet would be shown as "missing", which wrongly says no source has it.
- Numbers appear within seconds. Claude's reading fills in over 1–3 minutes.
- Claude never does arithmetic. Every claim in its output cites a metric id or quotes a filing, and code checks both.

### Non-goals (this spec)

- Watchlists, alerts, portfolio awareness, saved screens. The Recent list (decision 16) is a history of lookups, not a watchlist.
- Guest access.
- Any security type excluded under decision 7.
- Analyst data of any kind (decision 5).
- A model that predicts stock returns. The research rejected it (`ml-ideas.md` X3): the best published models explain 0.33–0.40% of monthly returns (Gu, Kelly and Xiu), mostly from microcaps and distressed names the owner won't buy.
- A "fraud score". The research rejected it (`ml-ideas.md` X1): base rate 0.7%, and the best published model's top-1% precision fell from 4.5% to 2.5% once a leak was fixed, below the older logistic model.
- One combined "AI score".
- Position sizing (catalog group 14). It needs a portfolio value, which decisions 3 and 10 rule out.

### Anti-goals: any of these makes the page a failure even if it works

- A number the owner can't trace to its inputs.
- A verdict that states a figure code didn't compute.
- A blank or failed input rendered as 0.
- A "cheap" or "safe" label from a threshold that history shows carries no signal. Until Phase 7 tests them, every flag says "untested" beside it.
- A verdict shown as current after the price, the option expiries or the settings it was built on have moved.
- Showing data under UW's or FMP's licences to anyone but the owner.

## Constraints

- **Auth and licensing.**
  - Unusual Whales data and anything computed from it must sit behind owner or guest auth (CLAUDE.md data-licensing rule). FMP's personal licence is stricter: owner only (`fmp.md` §5).
  - So every stocks endpoint is **owner-only**:
    - `GET` readers use `withDbReader(…, 'owner', …)` (`DbReaderAuth` in `api/_lib/request-scope.ts`).
    - The `POST` uses `withRequestScope('POST', …)` with `guardOwnerEndpoint` (`api/_lib/auth-helpers.ts`).
  - The frontend hides the tab unless `checkIsOwner()` (`src/utils/auth.ts`). That check is cosmetic; the server guard is the gate.
- **Rate limits for the owner.** `withDbReader` skips its own rate limiter for the owner (`withDbReader`: `rateLimit > 0 && !isOwner(req) && …`). An owner-only route would therefore never be limited. Each stocks endpoint passes `rateLimit: 0` to the wrapper and calls `rejectIfRateLimited(req, res, '<name>', <limit>)` (`api/_lib/auth-helpers.ts`) itself, as `api/analyze.ts` does.
  - **This departs from an owner decision.** `request-scope.ts` records that the owner is exempt from reader limits (owner decision, 2026-11-17, beside `READER_RATE_LIMITS`). The stocks routes limit the owner anyway because each uncached lookup spends about 224 FMP calls, and a runaway client loop would hit FMP's 3,000-a-minute cap in about 13 lookups. The owner sees this departure when approving the spec.
- **Bot protection.** Each new endpoint path goes in the `protect` array in `src/main.tsx`. `api/__tests__/botid-protect-sync.test.ts` fails otherwise.
- **Neon sleeps 18:00–05:00 CT** to save cost (memory `neon-overnight-sleep`), and a lookup at night must not wake it. Lookups read and write only Redis, R2 and the outside APIs. Neon is used only by work that already runs in its window.
- **Websocket over REST (CLAUDE.md, owner rule).** It doesn't apply to on-demand lookups, which have no polling schedule. It does apply to the IV collector (Phase 6).
- **UW's shared concurrency.** Every UW REST call goes through `uwFetch` and the account-wide 3-in-flight semaphore (`UW_CONCURRENCY_CAP` in `api/_lib/uw-concurrency.ts`, a Redis sorted set shared by every instance), which the intraday crons the owner trades on also use. A lookup makes about 13 UW calls, all inside the lookup (the catalog's groups 8, 9, 12 and 23 list them). The 60 s price refresh makes none.
- **Owner reads (CLAUDE.md).** These modules hold the trade math and stop for the owner's read before they ship:
  - intrinsic value and entry price (Phase 3), including every input that sets the discount rate: the adjusted beta, the credit-spread table behind the cost of debt, and the equity risk premium (they live in `valuation/` with it)
  - all put and option math (Phase 4), including the option term rate's interpolation
  - from Phase 4, the dividend-series code that sets `q`: specials, the cadence and the forward yield (catalog 7.1, 7.29, 7.30, 7.32; owner decision, 2026-12-21). Before Phase 4 it ships without a hold, since no trade number reads it
  - the volatility forecast and real-world odds (Phase 8)
  - a REIT's AFFO, read from its filings (Phase 5, in `api/_lib/stocks/analysis/`), as the input that sets its base value (catalog 7.20, 10.19)

  Plain ratios (P/E, margins) are not trade math. Because the engine lives in `src/utils/stocks/`, these files also fall under the CLAUDE.md list "most of it is in `src/utils/`".

- **The repo's Black-Scholes can't price a 30–90 day stock put.**
  - `blackScholesPrice` and `impliedVolatility` (`src/utils/black-scholes.ts`) take no rate and no dividend, and `DEFAULTS.RISK_FREE_RATE` is unused (rate effectively 0).
  - Phase 4 adds a new function with a rate `r` and a dividend yield `q`.
  - It leaves the 0DTE functions untouched: same-day SPX pricing doesn't need `r` or `q`, and the existing callers keep their behavior.
- **Code shared with `api/`.** `src/utils/**/*.ts` is already in `API_COMPILED_SRC` (`eslint.config.ts`), so the engine's relative imports need `.js` extensions, which ESLint enforces.
  - **JSON imports need the import attribute.** Every JSON file the engine imports (`thresholds.json`, `rule.json`, below) is imported `with { type: 'json' }`, as `api/_lib/flow-regime.ts` imports `flow-regime-baseline.json`. No lint rule enforces it, and a bare JSON import passes dev and tests but can fail in the production Function under Node's ESM rules (inferred, not run).
  - So Phase 1 adds a scope test that fails on a JSON import without the attribute in any `API_COMPILED_SRC` file.
- **R1–R7** (CLAUDE.md) apply throughout. Specifically:
  - R1: module-level caches in `api/` are bounded.
  - R4: every fetch path has failure-mode tests.
  - R6: the analyze lease (below) documents renew, fail and expire.
  - R7: new env vars land in code, `env.ts`, `docs/ENVIRONMENT.md` and `.env.example` in one commit.

## Approaches considered

|                | Where the financial figures come from                                                                                                                                     | Cost                       | Trade-off                                                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A (picked)** | Bought from one vendor (FMP Ultimate). Claude reads the filings from EDGAR. EDGAR also cross-checks the latest period. UW supplies options, IV, short interest and borrow | $99–139/mo                 | A vendor figure can be wrong. The EDGAR cross-check catches recent errors, not old history                                                                                                                                                                   |
| B              | Parsed from EDGAR's raw XBRL by our own code; a vendor only for splits and transcripts                                                                                    | ~free                      | Every number traces to a filing, but this is the biggest build. Tags fragment and go stale, `companyfacts` missed the latest 10-Q for 3 of 21 sampled filers, CIKs change, splits aren't restated, and banks, REITs and foreign filers are thin (`edgar.md`) |
| C              | Fiscal.ai + Finnhub Estimate-2 or Zacks + Alpha Vantage + Sharadar                                                                                                        | $360–420/mo, yearly prepay | Best quality, four integrations, no public price for Fiscal.ai. Its estimate products also conflict with decision 5                                                                                                                                          |

The owner picked A with FMP Ultimate alone. EDGAR's as-filed bulk data still comes in for the universe-wide work (Phase 7), so B's strength (as-filed, survivorship-free figures) is used where it matters: anything tested on history.

## Licensing

- **FMP** (Terms of Service effective 2026-11-17, read on the live page 2026-12-16):
  - Personal use, owner only. A per-ticker cache with an expiry is fine.
  - A standing universe-wide archive is a grey zone (ADUP 4(b), 4(c)). So the universe work (Phases 7 and 8) reads FMP's universe data, reduces it to percentile tables and fitted coefficients, and keeps only those.
  - Delete everything FMP-derived if the subscription ends: `scripts/stocks-purge-fmp.ts` does it. It starts in Phase 1 and grows with each phase that adds an FMP-derived store, in that phase's own commit:
    - Phase 1: `stocks/raw/` and the Redis `stocks:*` keys but one. The Recent list's names hash, `stocks:recent:names:v1`, goes, since its company names come from FMP's profile. Its sorted set, `stocks:recent:v1`, stays: it holds only tickers and the times the owner looked them up, the owner's own record, so the lookup history survives with each entry showing its ticker as its name (decision 29). The settings key, `prefs:stocks:v1`, stays too: it sits outside `stocks:*` and holds only the owner's own inputs (decision 17).
    - Phase 3: `stocks:seen:v1` ("Since you last looked"), whose prices, grades and dividends are built on FMP data. It is one of the `stocks:*` keys the purge already takes, so the purge needs no change, only a test that it goes.
    - Phase 5: `stocks/analysis/` (its snapshots hold metric values built on FMP data) and `stocks/inputs/` (the inputs each lookup graded on, "Claude pipeline").
    - Phase 2: `stocks/universe/` (the universe list and, from Phases 7 and 8, the tables and coefficients fitted on FMP prices).
    - Phases 7 and 8: any local `ml/` output built from FMP data.
    - It leaves `stocks/filings/`, `stocks/panel/`, `stocks/macro/`, `stocks/french/`, `stocks/erp/` and `iv-daily/` alone: they hold SEC, FRED, Ken French, Shiller and Damodaran, and UW data, not FMP's.
  - Sending FMP data to an AI provider is allowed (AI Use Policy §2) if the provider doesn't train on inputs (§3(f)). Anthropic's Commercial Terms state "Anthropic may not train models on Customer Content from Services" (read 2026-12-16), so Claude may read FMP data.
  - **AI Use Policy §1 forbids using FMP data to "train, fine-tune, … develop, benchmark, evaluate, calibrate" any model, your own included, and as ground truth.** The owner has decided to use FMP data for personal ML anyway (decision 11).
  - The FMP agreement allows FMP to ask in writing how the data is used (ADUP 6). The owner accepts that risk.
- **The ML source rule** (data quality, independent of licence):
  - FMP keeps no first-filed values, recomputes derived fields retroactively (its changelog, December 2026), and doesn't document coverage of delisted companies (`fmp.md` §2–3).
  - So anything tested on history (flag outcomes, base rates, distress, dividend cuts) uses **EDGAR's as-filed Financial Statement Data Sets** (2009 Q1 onward, every filer including later-delisted ones).
  - FMP is fine for today's cross-section and for one live ticker's own history, labeled "on restated figures".
- **SEC EDGAR** is public. It requires a declared `User-Agent` with a contact address, server-side only (no CORS), at most 10 requests a second across everything that calls it.
- **Ken French's data library** (factor returns and breakpoint files) is free. Its terms of use haven't been read; Phase 0 reads them.
- **UW**: as the app's existing rule.

## Architecture

### Where the code lives

The engine is pure code shared by the server and the browser. The I/O stays in `api/`.

| Folder                                 | What                                                                                                                                                                                                                                                                                                                                                                                                                     | Who runs it        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| `src/utils/stocks/`                    | **The engine.** Pure functions, no I/O: `types.ts` (`StockInputs`, `MetricResult`, `MetricState`), `metrics/` (one file per catalog group), `valuation/` (**owner reads**), `options/` (**owner reads**), `forecast/` (Phase 8, **owner reads**), `flags/` (with `thresholds.json`), `universe/` (with `rule.json`), `analysis-keys.ts` (the reader input keys) and `compute.ts` (`computeAll(inputs, quote, settings)`) | Browser and server |
| `api/_lib/stocks/`                     | **The I/O.** Vendor clients, the universe rule, normalization, caching, the Claude pipeline                                                                                                                                                                                                                                                                                                                              | Server only        |
| `src/components/Stocks/`, `src/hooks/` | The view and its hooks                                                                                                                                                                                                                                                                                                                                                                                                   | Browser            |

`MetricResult` is `{id, value, unit, state, reason?, inputs[], formulaId, history?, peerPercentile?, evidence?}`. `MetricState` is `'ok' | 'na' | 'stale' | 'missing' | 'disputed' | 'unavailable' | 'not_built'`.

- `missing`: the source answered and has no value for this company.
- `unavailable`: the source failed on this lookup (a 5xx, a timeout, a malformed payload). Its `reason` names the source ("unavailable: FMP insider trades timed out"), and the page offers a retry. Without it, an outage would read as "missing" and say the company doesn't report the figure.

**Why both sides run the engine:**

- In the browser, a settings change, a DCF edit or a price tick re-runs `computeAll` on the inputs already loaded. No refetch, and no 224-call lookup per edit.
- **The exception is option math.** The put grid is computed at the option chain's own underlying price, not the ticking quote, because premiums and IV come from the chain. Mixing a 13:30 price with 08:45 premiums would make every cell inconsistent. The grid shows "chain as of {time} at ${spot}", has a **Refresh chain** button, and shows a banner when the live price has moved more than 1% from the chain's.
- On the server, the analyze endpoint runs the same `computeAll` to build the payload Claude reads and the code checks. One implementation, so the page and the verdict can't disagree on a formula.

### Frontend (`src/`)

- **View switch:**
  - `ViewMode` (`src/hooks/useViewMode.ts`) gains `'stocks'`.
  - `readViewFromHash` maps `stocks` and keeps tolerating a `?…` suffix, so `#stocks?symbol=KO&tab=dividend` deep-links. `setView` pushes `#stocks`.
  - `ViewToggle` (`src/components/ViewToggle.tsx`) appends `{ value: 'stocks', label: 'Stocks', short: 'Stocks' }` to `VIEWS`, shown only when `checkIsOwner()`.
  - A non-owner landing on `#stocks` gets the calculator. The rule lives in `useViewMode`, so App doesn't branch on it.
- **`App.tsx`:**
  - Today it branches on `const isAlerts = view === 'alerts'` for the shell class, the skip link, the body and `{!isAlerts && <BackToTop />}`.
  - Those binary ternaries become a three-way switch.
  - `StocksView` is lazy-loaded (`lazy(() => import(…).catch(handleStaleChunk))`) so it stays out of the entry chunk.
  - `scripts/check-build-output.mjs` must stay green, and `lightweight-charts` must not move into the entry preload.
- **`src/components/Stocks/`:**
  - The lookup box (symbol validated client-side as `^[A-Z][A-Z0-9.\-]{0,9}$`) and the header (name, sector, price and its time, market cap, next earnings, next ex-dividend, data freshness, Claude progress). From Phase 3, the "since you last looked" line under the header (decision 37).
  - The **Recent row** under the lookup box: the newest 5 symbols looked up, one click each, and a History panel with every kept lookup (the last 500), searchable, each removable (decisions 16 and 28, "The Recent list").
  - The Call box: the latest verdict with its staleness banner.
  - The **Value tab** (Phase 3) opens with the deal grade, its price lines and the hurdle price (catalog 2.23 and 2.29, decision 35), then the price against today's deal lines (2.30, decision 36), then group 1 and the rest of group 2.
  - Tabs: **Summary, Value, Business, Safety, Dividend, Options, Owners, Filings, Context, Models, Data**. Each tab is its own lazy chunk under an `ErrorBoundary` with a `Suspense` skeleton. The catalog's "Groups by tab" table maps groups to tabs.
  - The **Dividend tab** opens with a dashboard above group 7's tables (amended 2026-12-21), headed by the income line (catalog 7.50, decision 25). A stock that doesn't pay a regular dividend (catalog group 7's header defines it) shows one line saying so, with its last payment if it made one, and group 7's rows below show `na`. One that stopped within the last 24 months keeps the dashboard, led by the omission (7.23) and its record (7.38). Each block drills down into its catalog rows:
    - a strip: forward and trailing yield (7.1), the annual dividend and payments per year (7.29, 7.30), the streak and its class (7.12, 7.37), the Chowder number (7.13), and the next ex-date, declared or expected (7.24, 7.30);
    - growth over 1, 3, 5 and 10 years beside EPS and FCF-per-share growth, with acceleration, DEG and the real rate (7.11, 7.34 to 7.36);
    - a chart of the regular dividend by year, raises marked and specials apart, with the payout on earnings as its own line chart beneath it, by fiscal year and labeled with the fiscal year-end month when that isn't December, a "not covered (loss)" year drawn as a labeled marker at the chart's top edge, not a point (7.29, 7.33, 7.32, 7.8; catalog group 7, "Payouts on a loss");
    - the payout variants side by side: earnings, free cash flow before and after stock pay, total payout, owner earnings, smoothed and stressed (7.8 to 7.10, 7.26, 7.43, 7.45);
    - the yield against its own past: its percentile, the Weiss bands and the price at the median yield (7.39, 7.40, 7.7), and against the market (7.41);
    - safety: the table, the signs of a cut, the trap check, cash cover and the record of cuts and freezes (7.14, 7.15, 7.17, 7.44, 7.38);
    - the calendar and raise timing (7.30, 7.31);
    - income from buying today: yield on cost after 5 and 10 years, payback, and the crossover with the T-bill (7.42, 7.6);
    - shareholder yield (1.18).
  - The dashboard is built in Phase 2. A block whose rows are a later phase's shows them as "not built yet", like any row.
  - The **metric drawer**: formula, inputs with source and as-of date, own-history sparkline, peer percentile, state and reason, and for a flag its evidence line.
  - The Summary's rows are the catalog's §19, which has no forward P/E (decision 5).
- **Fetching:**
  - `useStockLookup(symbol)`: fetches the lookup once per symbol, validates it with Zod, and calls `captureUnlessAuth` on failure. It then runs `computeAll`, which re-runs on a settings change or a new quote.
  - `useStockQuote(symbol)`: polls `/api/stocks/quote` every 60 s while `marketOpen`, with cleanup (CLAUDE.md polling rule). **Refresh chain** calls the same endpoint once with `chain=1` (Phase 4).
  - `useRecentLookups(current)`: reads `/api/stocks/recent` when the view opens and each time the page comes back into view, moves each lookup that reaches `ok` to the front of its own copy, and removes an entry on request ("The Recent list").
  - `useStockSettings()`: reads `/api/stocks/settings` when the view opens and each time the page comes back into view, and saves each change ("Settings and constants").
  - From Phase 3, `useLastSeen(symbol)`: takes the lookup's `lastSeen`, picks the baseline, builds the "since you last looked" line, and sends the page's own record to `PUT /api/stocks/seen` once per lookup ("Since you last looked").
  - `useStockAnalysis(symbol)`: reads `/api/stocks/analysis`, and starts and streams `/api/stocks/analyze`.
    - It reads NDJSON **incrementally** with `res.body.getReader()`, a `TextDecoder` and line splitting, so reader progress shows as it arrives.
    - `useChartAnalysis.ts` is not the model here: it buffers the whole body with `res.text()` and parses only the last line.
    - On a 409 `analyze_running`, or when the stream drops, it polls `/api/stocks/analysis` every 5 s until the run lands or its lease is gone (at most 15 minutes), with cleanup on unmount ("What the browser is told"). A 409 `inputs_changed` or a 429 shows its message and doesn't poll.
- **Settings** (hurdle rate, margin of safety, DCF edits) are kept on the server (decision 17) and applied by `computeAll` in the browser, which computes no figure until they have answered. When Claude runs, the browser sends the settings it computed with in the analyze request, and the saved verdict keeps them.
- **Charts:** `lightweight-charts` for price and time series, hand-rolled SVG for bars and percentile bars. No new charting library.

### Backend endpoints

| Path                           | Method                                                                                                                                                         | Wrapper and limit                                                                                                                                                                                                                        | Returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/api/stocks/lookup?symbol=`   | GET                                                                                                                                                            | `withDbReader(…, 'owner', {rateLimit: 0})`; `rejectIfRateLimited(…, 'stocks-lookup', 10)` in the handler                                                                                                                                 | The security record, the `StockInputs` bundle (normalized statements, prices, dividends, splits, ownership, peers' inputs, rates, option chain with its as-of time and spot), data-quality notes, the universe-check result, and `filings`: the `submissions` projection's rows the readers watch (every 8-K with its item codes, the two 10-Ks and each 10-Q after the latest, the shelf and 424B5 filings, the comment letters, the 13D filings, the amendments and late-filing notices), and the latest transcript date, so the browser can tell when a reader's inputs changed and run the restatement check. From Phase 5 they are part of the snapshot ("Claude pipeline"). No computed metrics: the browser computes them. From Phase 3: `filings` also carries every 10-K and 10-Q filed in the last 25 months, for the chart's markers and the "since" line; `lookedUpAt`, the time the Recent write uses; and `lastSeen`, the symbol's stored records for "since you last looked", each checked against its schema on the server, `null` when it has none, fails the schema or Redis can't be read |
| `/api/stocks/quote?symbol=`    | GET                                                                                                                                                            | `withDbReader(…, 'owner', {rateLimit: 0})`; `rejectIfRateLimited(…, 'stocks-quote', 30)`                                                                                                                                                 | Last price, change, time and source. Schwab first (`schwabFetch`), FMP `/quote` if the Schwab login has lapsed. No UW. With `chain=1` (Phase 4), also the option chain with its as-of time and spot: Schwab, falling back to UW. The chain request is bounded (see `market.ts`). It writes the chain to Redis and returns its as-of time, which the next analyze request sends; it doesn't change `inputsVersion`, because the snapshot holds no chain (see "Claude pipeline")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `/api/stocks/analyze`          | POST `{symbol, settings, mode: 'full' \| 'synthesis', inputsVersion, chainAsOf, gradedPrice, gradedAt}` (Phase 5; `chainAsOf` null when the page has no chain) | `withRequestScope('POST', …)` + `guardOwnerEndpoint`; `rejectIfRateLimited(…, 'stocks-analyze', 3)`; `maxDuration` 780 in `vercel.json`                                                                                                  | NDJSON stream: reader progress, findings, the verdict; a 30 s keep-alive ping as in `api/analyze.ts`. Errors, each named by its `error` field: 409 `analyze_running` or `inputs_changed`, 429 `claude_daily_limit` or the rate limit, 503 when Redis can't be read ("Analyze runs")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `/api/stocks/analysis?symbol=` | GET                                                                                                                                                            | `withDbReader(…, 'owner', {rateLimit: 0})`; `rejectIfRateLimited(…, 'stocks-analysis', 30)`                                                                                                                                              | The latest saved analysis with its snapshot, and `running: true` while a lease is held                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `/api/stocks/recent`           | GET; DELETE `?symbol=`, one entry (decision 28)                                                                                                                | `guardOwnerEndpoint` for both, in a GET and DELETE handler shaped like the settings endpoint's, since `withDbReader` serves GET only; `rejectIfRateLimited(…, 'stocks-recent', 30)` for GET and `'stocks-recent-remove', 120` for DELETE | GET: every kept entry, at most 500, newest first: the symbol, the company name and when it was last looked up ("The Recent list"). From Phase 5, a GET with `symbols=` (at most 25) answers instead `{ verdicts }`, for those symbols only and without the list: the saved verdict line, the fields its stale marks need, and the latest price, under `'stocks-recent-verdicts', 60`. DELETE removes one symbol and answers `{ removed }`. A Redis error answers 503                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `/api/stocks/settings`         | GET; PUT `{ field, value }`, one setting                                                                                                                       | `guardOwnerEndpoint` for both, in a GET and PUT handler shaped like `api/panel-prefs.ts` (which also lets guests in; this one doesn't), since `withDbReader` serves GET only; `rejectIfRateLimited(…, 'stocks-settings', 30)`            | `{ settings, stored }`: the hurdle rate, the margin of safety and, from Phase 3, the DCF edits, with the default for any setting never saved. A PUT answers the same, read back in the same transaction as its write. A Redis error answers 503 ("Settings and constants")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/api/stocks/seen`             | PUT `{ symbol, at, record }` (Phase 3)                                                                                                                         | `guardOwnerEndpoint`, in a PUT handler shaped like the settings endpoint's; `rejectIfRateLimited(…, 'stocks-seen', 30)`                                                                                                                  | `{ stored, reason }`: `stored: true` when the record was kept or the same record is already stored; `stored: false` with `reason: 'not-recent'` when the symbol isn't in the Recent list, or `reason: 'newer'` when a newer record is already stored. A body that fails its schema is a 400; a Redis error answers 503 ("Since you last looked")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

`withDbReader` never opens a database connection (checked in review), so it fits these readers.

Ten lookups a minute is the limit because each one costs about 224 FMP calls, and FMP's plan allows 3,000 a minute. A cached lookup costs about 10.

### Backend modules (`api/_lib/stocks/`)

| Module            | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `symbols.ts`      | One canonical symbol (FMP's form, e.g. `BRK-B`) and a converter per vendor: Schwab, UW, EDGAR's ticker map. Phase 0 verifies each vendor's form for `BRK-B`, `BF-B` and a symbol with a dot. As built, it lives in `src/utils/stocks/symbols.ts`, because the browser uses it and `src/` can't import from `api/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `fmp-client.ts`   | FMP stable API client: key from `FMP_API_KEY`, per-lookup concurrency 10, typed responses with Zod. **Strips analyst fields at the boundary:** `epsEstimated`, `revenueEstimated`, `forwardPriceToEarningsGrowthRatio`, `priceToFairValue`, and anything from the estimates, price-target, grade, rating or DCF endpoints (the catalog's "Analyst data kept out at ingest" has the full list). Never calls those endpoints                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `edgar-client.ts` | `submissions`, and the finance-lease facts and point-in-time share counts through `companyconcept` (Phase 1; the owner's lease and share decisions, As found), then `companyfacts`, the filing index, `FilingSummary.xml` and document text (Phase 2). `User-Agent` from `SEC_USER_AGENT`. Redis cache of the `submissions` projection (below) by CIK for 1 h                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `edgar-rate.ts`   | A rate limiter shared by every instance, 8 a second. As built (2026-12-20): one Redis counter per 125 ms bucket (`stocks:edgar:rate:{bucket}`, `INCR` then `EXPIRE 2`) with one slot each, so no one-second window holds more than 9 claims; a per-second counter could pass 16 across a second boundary. A caller told it is n-th in a bucket waits n-1 buckets and asks again. If Redis is down, each instance falls back to 4 a second in process, in 250 ms buckets                                                                                                                                                                                                                                                                                                                                                                           |
| `security.ts`     | Resolves a symbol to a security record and applies the **universe rule** (below). Refuses in plain words, e.g. "SPY is an ETF; this page covers stocks only."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `statements.ts`   | Normalizes FMP statements (annual and quarterly) into `StockInputs`. See the normalization rules below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `edgar-check.ts`  | The parity check (below), Phase 2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `market.ts`       | The Schwab quote and daily bars (`schwabFetch`), FMP's long daily history, the UW chain, IV, term structure, short interest and borrow (`uwFetch`). Schwab can fail when the weekly login lapses: market fields then fall back to FMP and UW, with the source shown. **The chain request is bounded:** puts and calls (`contractType=ALL`: the catalog's skew, straddle and put-call parity rows need calls), expiries from about 7 days out (or from the first expiry after the next earnings date, if that's sooner) to about 120 (`fromDate`, `toDate`) and a strike window around spot (`strikeCount`, sized by measurement in Phase 4). An unbounded Schwab chain overflowed a ~10 MB response buffer for SPX on 2026-12-15 (`api/cron/fetch-strike-iv.ts`). Every chain fetched is stored in Redis for analyze (`stocks:chain:v1:{symbol}`) |
| `rates.ts`        | The Treasury curve, and the FRED history for `StockInputs.macro` (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `french.ts`       | Ken French's factor and breakpoint files for `StockInputs.factors` (Phase 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `raw-cache.ts`    | The R2 cache of raw FMP responses (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `recent.ts`       | The Recent list (below): records a successful lookup, keeps the newest 500, removes one on request, and reads the list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `seen.ts`         | "Since you last looked" (below): reads and checks a symbol's records for the lookup, and writes the page's record. The Recent list's own scripts (`recent.ts`) delete a symbol's fields when they trim or remove it, so the two can't drift apart                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `analysis/`       | The Claude pipeline, the lease and the saved-analysis records (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

`FMP_API_KEY` and `SEC_USER_AGENT` are new, both in Phase 1. `FRED_API_KEY` exists (`docs/ENVIRONMENT.md`; today `api/_lib/market-events.ts` uses it for release dates).

### The lookup flow

1. **Resolve the symbol** (`symbols.ts`) and apply the universe rule (`security.ts`).
   - The rule fetches its own inputs first, in parallel: FMP `/profile` and `/sec-profile`, EDGAR's `submissions` projection (below), and the currency from the latest quarterly income statement (`limit=1`, its `reportedCurrency`).
   - A company with no statements yet (a recent IPO) takes its currency from its row in FMP's `/financial-statement-symbol-list` (`reportingCurrency`, cached in R2 for 24 h). With no row there either, it can pass only under the recent-IPO label, which is safe because it has no statement figures to mix currencies.
   - A refusal returns at once. Step 2 reuses these responses.
2. **Fetch, in parallel:**
   - **From FMP, fresh on every lookup:** quote, splits, dividends. They are cheap, and they change between filings.
   - **From FMP, through the raw cache** (12 h): annual and quarterly statements for 30 years, insider trades, 13F summary, transcript list, the peer list and peers' TTM data, long daily history.
   - **Market data and rates.**
3. **Check the cached statements against EDGAR and the split list.** The cached statements are refetched from FMP when either of these holds:
   - **A newer filing.** The latest 10-K or 10-Q in `submissions` (amendments don't count) covers a period ending more than 7 days after the newest period in the cached statements: EDGAR's `reportDate` against FMP's `date`, both period-end dates.
     - **Why period ends, not times.** FMP's `acceptedDate` carries no time zone (it reads as New York time; `fmp.md`), so no step compares a clock time from one source with a clock time from the other.
     - **Why 7 days.** It absorbs 52- and 53-week fiscal calendars, and quarters end about 91 days apart, so two neighboring periods can't be confused.
     - **Why the data, not the cache's age.** FMP posts statements about 15 minutes after a filing (`fmp.md`). A refetch made in that gap returns the old set, and a fetch-time comparison would then call it fresh for 12 hours.
     - While the two still differ, each lookup refetches again, at most once every 5 minutes (`refetchedAt` in the object's metadata).
     - The header says "New {form} for the period ended {reportDate}; FMP hasn't posted it yet" until they match.
   - **A newer split.** The fresh split list has a split dated after the cache's `fetchedAt` and on or before today. A split announced for a later date is ignored until that date.
4. **Normalize** (`statements.ts`) and assemble `StockInputs`. Per-share history is restated here (see **Splits** below).
5. **Return.** The browser runs `computeAll`.

**When a source fails.** A lookup either fails as a whole or degrades one block, never guesses:

- **The lookup fails** (an error page naming the source, with a retry) when it can't trust anything without the source: the universe rule's inputs (except an EDGAR outage, below), the statements, and the split list. Without the split list, every per-share history could be off by a split factor.
- **A block degrades** (its rows show `unavailable` with the source named; the rest of the page works): dividends, insider trades, 13F, the transcript list, peers, the long daily history (own-history percentiles), market data and the chain (after their fallbacks), and the rates (after FRED's FMP fallback).
- **EDGAR down** follows the universe rule's own handling ("When EDGAR is unavailable").

**Size.** The research budget is about 224 FMP calls (Phase 2 adds one `/dividends` call per peer, for catalog 7.1's peer percentile, 7.25 and 7.48, and one for SPY, for 7.41, both through the 12 h raw cache, since only the subject's record must be fresh. With Phase 2's other new calls, the Phase 2 plan recounts the worst case, about 274 calls in Phase 1 (plan, Task 23), against the 300 a lookup that ten lookups a minute leave within FMP's 3,000, and lowers the lookup limit if it is over), 10–12 MB of vendor JSON and about 10 s for 30 years of everything (`fmp.md` §7). The normalized response is much smaller.

- Target: under 2 MB uncompressed, measured in Phase 1 on five tickers.
- Vercel caps a Function's response body at 4.5 MB (its limits page; re-check in Phase 1). If a measured response passes 3 MB, the long price history moves to its own request.
- Whether to stream the header first is the builder's call, by measured latency.

### The Recent list

Decisions 16 and 28. Under the lookup box, the view shows the newest 5 symbols the owner looked up as buttons, and a History panel holds every one kept: the last 500. Before the first lookup of a visit, the row is all the page shows below the box.

- **What adds an entry.** A lookup that returns `status: 'ok'`. A refusal, a failed lookup (400, 429 or 502) and a quote don't. A symbol already in the list moves to the front, so each appears once.
- **Where it lives.** Two Redis keys, neither with an expiry: a sorted set `stocks:recent:v1`, whose member is the canonical symbol and whose score is `lookedUpAt` in epoch milliseconds, and a hash `stocks:recent:names:v1` from the symbol to its company name (from the security record). An entry leaves when 500 newer symbols push it out, or when the owner removes it. No Neon (Constraints). The tickers and times are the owner's own; only the names come from FMP, so the FMP purge deletes the names hash and keeps the sorted set (decision 29, "Licensing").
- **The write.** One Lua script, run with `limiterRedis.eval` as `acquireConcurrencySlot` in `api/_lib/uw-concurrency.ts` runs its own, so Redis applies it as one step. It sets the symbol's score only when the new time is later, sets its name, and removes every member past the newest 500 from both keys and, from Phase 3, its two fields from `stocks:seen:v1` ("Since you last looked").
  - Two lookups at once can't trim a symbol the other has just refreshed, since neither script sees the other half-done. A slow lookup that answers after a newer lookup of the same symbol can't move it back.
  - Run twice, the script leaves the same state (R6). Both keys hold at most 500 once it finishes (bounded on write, R1). `lookedUpAt` is when the lookup answered.
  - The lookup endpoint hands the write to `waitUntil`, as it does the raw-cache writes, so it never holds the response. A hung Redis gives up within 1.5 s (`limiterRedis`).
  - A failed write is logged and counted (`redis.error`) and changes nothing else: the lookup has already answered.
- **The read.** `GET /api/stocks/recent` reads both keys in one read-only Lua script, so it never sees one trimmed and not the other, and returns every entry newest first: at most 500, about 40 KB with the names. No keys yet reads as an empty list. A symbol with no name (after the FMP purge, or a write that set none) reads with its ticker as its name. A Redis error answers 503 `{ error: 'recent_unavailable' }`.
- **The remove.** `DELETE /api/stocks/recent?symbol=KO` removes one symbol from both keys, and from Phase 3 its two `stocks:seen:v1` fields, in one Lua script. The symbol is checked as the lookup checks it (400 otherwise). Removing a symbol that isn't there answers 200 `{ removed: false }`, so a retry is harmless (R6). A Redis error answers 503. A lookup of that symbol that lands after the remove adds it back, which is right: it was looked up again.
- **In the browser.** `useRecentLookups` reads the list when the view opens and again each time the page comes back into view, as the settings do, so a desktop left on the view picks up lookups made on the phone. When a lookup reaches `ok`, it moves that symbol to the front of its own copy, so the row is right without waiting on the write. A list that arrives is merged with what the owner did since, and for each symbol the latest action wins. A symbol looked up stays in front until a read that started after the lookup arrives, since its write may not have landed. A symbol removed stays out until its remove has succeeded and a read that started after that arrives. A remove that failed doesn't count. A read that fails keeps the entries the row already shows.
  - The row shows the newest 5. Each entry is a button showing the ticker and its age ("now", "12 min", "2 h", "3 d"), with the company name in its accessible name. Ages move on once a minute while the view is open, and a time ahead of the browser's clock reads "now". The open symbol's button is `aria-current`. A click looks the symbol up, as typing it would.
  - **The History panel** (decision 28). A "History · N" button after the row's buttons, N the count kept, opens it once there is any entry. It is a dialog: a search box that filters by ticker or company name as the owner types (case-insensitive, over the list already loaded, with no server call), then the matching entries newest first, 20 at a time, with "Show 20 more". Each entry is a button with the ticker, the name and the age (past 7 days, the date: "Dec 14", with the year when it isn't this year) that looks the symbol up and closes the panel, and beside it a ✕ button, "Remove KO from history". No match reads "No past lookups match 'xyz'". Escape or its Close button closes it and returns focus to the History button. A click outside closes it and leaves focus where the click put it, so a click in the lookup box lands there. Each opening starts with an empty search. On a phone it is a full-width sheet across the bottom of the screen, at most 88% of its height, so it opens in view however tall the row has wrapped (owner, 2026-12-23; the plan's Task 28c has where focus goes after a remove and after "Show 20 more").
  - A remove takes the entry out of the row and the panel at once. When the server refuses it, the entry comes back in its place with the note "Couldn't remove KO", which clears after 10 seconds, on the next remove, or when the next list arrives.
  - When the read fails, the row and the panel still show the symbols looked up during this visit, then the note "Recent lookups unavailable". The box works as usual. An empty list with no error shows nothing.
- **A reopen is cheap.** Within 12 h of the last lookup the raw cache answers most of it: about 10 FMP calls, not about 224 ("The raw cache").
- **From Phase 5, the verdict on each entry.**
  - The pointer `stocks:analysis:v1:{symbol}` ("Saved analyses and when they go stale") also carries what the row needs to judge the verdict: its one-line label, its `runAt`, its as-of price, the earliest expiry the put plan cites, the trading session of the chain it was priced on, and a fingerprint of the settings it used. Verdicts come only for the entries on screen, through a read of their own: `GET /api/stocks/recent?symbols=KO,PEP` (at most 25) answers `{ verdicts }` for those symbols only, without the list, under its own rate limit (`'stocks-recent-verdicts', 60`). The hook keeps each verdict for the visit and asks only for on-screen symbols it has none for: the row's 5 once the list arrives, and each page the panel shows, 300 ms after the owner stops typing, so a search runs over the loaded list and costs at most one verdict read when it settles. A verdict read never aborts or replaces a list read, and a list read never aborts a verdict read. The endpoint reads those symbols' pointers with one `MGET` and no R2 read.
  - The endpoint also fetches one batch quote for those symbols: Schwab's `/quotes?symbols=` (as `api/quotes.ts` calls it), then FMP's batch quote if the Schwab login has lapsed (its path checked when Phase 5 is planned).
  - Each entry shows the verdict and its date. The Call box's own staleness code marks it stale on every trigger the row can check: the price has moved 5% or more, a cited expiry has passed, the chain is from an earlier session, the settings differ, or the verdict is 7 days old. The settings come from the server (decision 17), so every device judges them the same way. The row and the Call box both compare with `settingsFingerprint(settings, symbol)` in `src/utils/stocks/settings.ts`, which the analyze run also calls to store the fingerprint: the hurdle rate, the margin of safety and that symbol's DCF edits, as JSON with its keys sorted. It is a comparison key, not a secret, so it isn't hashed (R2), and it is short enough to keep whole.
  - Two triggers need the page: "a reader's inputs have changed", which compares a fresh lookup's filings with the readers' records, and "the grade or checks differ", which needs `computeAll`'s grade at today's price. So an entry with no mark is never called current: its accessible description says "filings and grade are checked when opened", and the page checks every trigger then.
  - When the batch quote fails, the price trigger reads "price not checked" and the others still run. An entry with no saved verdict shows none.

### Since you last looked

Decision 37, from Phase 3; the analysis items from Phase 5.

- **What is kept.** One Redis hash, `stocks:seen:v1`, with no expiry and two fields a symbol: `KO`, the latest record (`cur`), and `KO:prev`, the one before it (`prev`). A symbol never holds a colon, so the names can't collide. Each value is `{day}|{at}|{record JSON}`: `day` the Central date of `at` as `YYYY-MM-DD`, `at` the lookup's `lookedUpAt` in epoch milliseconds as 13 digits. Both are fixed width, so the write's script compares them as text and never parses the JSON. A record is what the page showed for one lookup:
  - `price`: the price the headline used, with its time and source;
  - `grade`: catalog 2.23's word, or `null` with no grade; `tier`: the uncertainty tier the lines came from;
  - `base`: the base value, or `null`;
  - `margin`: the margin-of-safety setting, `null` when the tier's is used; `dcfFp`: `dcfEditsFingerprint(settings, symbol)`, that symbol's DCF edits as JSON with the keys sorted at every level, or `null` with none;
  - `hurdle`: the hurdle rate and whether 2.16 met it, or `null` when 2.16 is `n/a`;
  - `filings`: the accession, form and filing date of the newest 10-K, the newest 10-Q and the newest 8-K, from the lookup's `filings`;
  - `dividend`: the annual regular rate on both of catalog 7.1's bases, forward (the latest regular payment × the cadence) and trailing (7.29's regular payments of the last 12 months), the cadence (7.30) and whether it is suspended (7.23), or `null` for a company that pays none;
  - from Phase 5, `analysisRunAt`: the saved analysis's `runAt`, or `null` with none; and `analysisStale`: whether the Call box's staleness code called it out of date at that lookup.

  Any of these the page couldn't fill because its source was unavailable (the quote, EDGAR, the dividends block, from Phase 5 the analysis read) is stored as `"unknown"`, never as `null`: `null` means "none", `"unknown"` means "couldn't tell". Fields added in a later phase are optional in the schema, so older records still read. At most 1,000 small fields, a few hundred KB. No Neon (Constraints).

- **The write.** The page sends `{ symbol, at, record }` once per lookup, `at` being the lookup's `lookedUpAt`, when the headline is first computed and the settings' first read has answered ("Settings and constants"). When that read failed or ran out its 5 s, the page writes nothing for this lookup, since the margin and DCF edits it computed with may not be the stored ones. From Phase 5 it also waits for the saved-analysis read to answer or fail. A later settings change or price tick sends nothing. `PUT /api/stocks/seen` checks the body with a Zod schema (400 otherwise), works out `day` from `at` in Node, and runs one Lua script through `limiterRedis.eval`, so a hung Redis gives up within 1.5 s:
  - It does nothing unless the symbol is in `stocks:recent:v1`, so the hash never holds a symbol the History doesn't (bounded on write, R1). The lookup's own Recent write runs in `waitUntil` and can land after the page's write; the endpoint then answers `stored: false` with `reason: 'not-recent'`, and the page sends the record once more after 5 s, and no more. That retry keeps its own timer, so moving on to another symbol doesn't drop it; only leaving the page does.
  - It reads the stored `cur`'s `day` and `at` from the value's first 24 characters. A new record with a later `day` moves `cur` to `prev` and takes its place; one with the same `day` and a later `at` replaces `cur` and leaves `prev`. One with the same `at` changes nothing and answers `stored: true`, so a retry is harmless; one with an earlier `at` changes nothing and answers `stored: false` with `reason: 'newer'`, which the page doesn't retry, so a slow write can't move it back (R6). The order is the server's `lookedUpAt`, which the lookup returned to the page, not the browser's clock.
  - A Redis error answers 503, which the page logs and otherwise ignores: the line is a convenience.
- **Trim and remove.** The Recent list's write deletes both fields of every symbol it trims past 500, and its remove deletes both fields of the removed symbol, inside their own scripts ("The Recent list"). So the ✕ forgets both, and a symbol looked up again after a remove starts with no baseline.
- **The read.** The lookup reads the symbol's two fields with one `HMGET` through `limiterRedis`, beside its other fetches. The server splits each value, checks the record against its schema and returns `lastSeen: { cur, prev }`. A field that is missing or fails the schema reads `null` (a failure is logged); `HMGET` answers `null`, not a list, when neither field exists, and that reads as `{ cur: null, prev: null }`, not as a failure; when Redis fails (logged and counted as `redis.error`), `lastSeen` is `null`. A failed read never fails the lookup.
- **The baseline.** The page compares with `cur` when `cur`'s `day` is before today's Central date, otherwise with `prev`. So the first lookup of a day compares with the last lookup on an earlier day, and a second lookup that day keeps the same baseline. With no baseline (a first lookup, or only today's), no line shows. Central, not Eastern, because the owner works in Central time: two looks at 10:45 PM and 11:15 PM CT fall on one day.
- **Splits in between.** Before comparing, the page restates the baseline's per-share figures (its price, base value and regular payment) by every split in the lookup's split list whose ex-date falls after the session the baseline's price came from (the price's own time, as an Eastern date) and on or before today's session, as the per-share history is restated ("Splits"). So a split that took effect on the morning of a lookup made before the open, whose price was the prior close, is restated too. A 2-for-1 split between the two looks turns a $200 baseline into $100, so it reads as no change, not "price −50%" and "dividend cut 50%".
- **The line.** Under the header: "Since {date} ({n} days):", then each item that changed, in this order, joined by " · ". Code builds every figure in it from the two records and today's page; nothing in it is Claude's.
  - The price, always: "price −6.1%", from the baseline's price to today's quote.
  - The grade, when its word changed: "Fair → Good deal", or "no grade → Fair" when one side has none. When the margin, the DCF edits or the tier differ between the two, it says which, in brackets: "Fair → Good deal (your margin changed)", "(your DCF inputs changed)", "(tier High → Medium)". The hurdle never moves the grade, so it is never named here.
  - The hurdle, when whether the price meets it changed: "now meets your 10% hurdle" or "now fails your 10% hurdle", with "(was 8%)" when the rate changed too. From no hurdle check (2.16 `n/a`) it reads the same; to none, "no hurdle check now".
  - The base value, when it moved 1% or more: "base value $91.40 → $88.10", with "(your DCF inputs changed)" when `dcfFp` differs; "base value none → $88.10" or "$88.10 → none" when one side has none (a REIT's first Analyze).
  - Filings: each 10-K or 10-Q filed after the baseline's newest of that form, by date ("10-Q filed Dec 10"), and the 8-Ks filed after the baseline's newest 8-K, as a count ("2 new 8-Ks"). A baseline older than the 25 months `filings` covers leaves the filings uncompared.
  - The dividend, on its annual regular rate, never on one payment: the forward rate for a quarterly or monthly payer, the trailing 12 months for a semi-annual or annual one, whose interim and final can differ by design, both sides on the basis today's cadence calls for. "dividend raised 4.0%", "dividend cut 25%", "dividend suspended" or "dividend started"; a changed cadence goes in brackets, "dividend raised 4.0% (paid monthly, was quarterly)", or alone, "paid monthly, was quarterly", when the rate held.
  - From Phase 5: "your analysis is out of date" when the Call box's staleness code says so now (the same function, so the two can't disagree) and `analysisStale` was false at the baseline, so it shows on the look where the analysis went stale, not on every look after; and "a new analysis ran Dec 9" when `analysisRunAt` is newer than the baseline's.
  - A field that is `"unknown"` on either side, or uncompared, is left out of the items and named at the end: "· not compared: filings, dividend". So "Since Dec 2 (22 days): price +0.8%; nothing else changed" appears only when every field was compared.
- **Not a watch.** It is read only when the owner opens the symbol. Nothing compares in the background, and nothing is sent anywhere (decision 3).
- **Licence.** Its records hold prices, grades and dividends built on FMP data, so the FMP purge deletes the hash with the other `stocks:*` keys ("Licensing").

### The raw cache

| What                                                                        | Where | Key                                                                                                                                           | Lifetime                                                                                                                   |
| --------------------------------------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Raw FMP responses that change only with filings                             | R2    | `stocks/raw/{symbol}/{endpoint}-{period}.json.gz` (`period` is `annual`, `quarter` or `none`), with `fetchedAt` and `refetchedAt` in metadata | Used while under 12 h old, and refetched early by lookup-flow step 3. Deleted by an R2 lifecycle rule after 2 days (below) |
| FMP's `/financial-statement-symbol-list` (currency fallback)                | R2    | `stocks/raw/_lists/financial-statement-symbol-list.json.gz`                                                                                   | 24 h                                                                                                                       |
| The `submissions` projection by CIK (below)                                 | Redis | `stocks:edgar:sub:v1:{cik}`                                                                                                                   | 1 h                                                                                                                        |
| EDGAR finance-lease facts by CIK (B4; As found, Phase 0)                    | Redis | `stocks:edgar:lease:v2:{cik}:{scope}` (v2 adds the combined debt-and-lease line, As found, Phase 1a: SEC)                                     | Fresh for 24 h, kept 7 days so a failed refetch can serve the older copy. Public data                                      |
| EDGAR point-in-time share counts by CIK (B2; As found, Phase 0)             | Redis | `stocks:edgar:shares:v1:{cik}`                                                                                                                | Fresh for 24 h, sooner after a new filing; kept 7 days so a failed refetch can serve the older copy. Public data           |
| EDGAR cover-page share counts by CIK (B2's backup; As found, Phase 1a: SEC) | Redis | `stocks:edgar:cover:v1:{cik}`                                                                                                                 | Fresh for 24 h, sooner after a new filing; kept 7 days so a failed refetch can serve the older copy. Public data           |
| The latest option chain (Phase 4)                                           | Redis | `stocks:chain:v1:{symbol}`, with its as-of time and spot                                                                                      | 1 h. Analyze reads it (see "Claude pipeline")                                                                              |
| `companyfacts` by CIK (Phase 2; several MB for a large filer)               | R2    | `stocks/edgar/facts/{cik}.json.gz`                                                                                                            | 24 h, refetched early on a newer 10-K or 10-Q. Public data                                                                 |
| Filing section text (Phase 5)                                               | R2    | `stocks/filings/{cik}/{accession}/{section}.txt`                                                                                              | Kept. Public data, and the readers re-read it on a re-run                                                                  |
| Treasury curve                                                              | Redis | `stocks:rates:v1`                                                                                                                             | 1 h                                                                                                                        |

- Raw responses, not computed metrics, are cached. Every lookup recomputes from them, so there is no metrics cache to go stale on a split, a dividend change or a settings change.
- R2 holds the raw responses because a 30-year statement set is close to 1 MB of JSON (`fmp.md` §7), too big to be comfortable as one Redis value.
- **The raw cache must not grow into an archive.** A freshness check on read deletes nothing, and each lookup also writes about 20 peers' data, so over months `stocks/raw/` would become the standing FMP copy the Licensing section avoids.
  - An R2 lifecycle rule deletes `stocks/raw/` objects 2 days after they were written.
  - Phase 1d sets it with a one-time script through the S3 API's `PutBucketLifecycleConfiguration`, which R2 accepts, if the R2 token has bucket-settings permission. Otherwise it's a one-time **owner action** in the Cloudflare dashboard (`r2-storage` skill). The Phase 1d checklist doesn't pass until it's set.
  - The purge script covers cancellation (see "Licensing" for what it deletes).
- R1: no module-level cache in these modules except the per-instance EDGAR fallback counter.

**The `submissions` projection.** A large filer's `submissions` JSON runs to several MB (JPMorgan's is 4.65 MB). Its `recent` block can also cover less than the 36 months the flags need: JPMorgan's reaches back only to 2025-12-16, and the rest sits in 73 further files listed under `filings.files`. So `edgar-client.ts`:

- reads `recent`, then each `filings.files` page whose `filingTo` falls inside the last 36 months, newest first. The readers read 24 months of it, and catalog 17.24 and 17.26 count 8-K items over three years. Phase 1 built it with 24 (`US_WINDOW_MONTHS` in `edgar-client.ts`); Phase 2 widens it with those flags, and the cached projection, which records its `windowMonths`, accepts 36. A cold JPMorgan lookup took 11 more pages (about 4 MB) for 24 months and needs an estimated 17 for 36, on the universe step's critical path, so Phase 2 fetches the pages 4 at a time (inside the SEC's 10 requests a second) and measures that lookup;
- keeps one row per filing in that window: form, filing date, report date, accession, 8-K items, primary document. As built in Phase 1, `keepRows` keeps every 8-K but only the newest row of each other form (`Kept.newestByForm` in `edgar-client.ts`), which the universe rule and the refetch check need. Phase 2 keeps every row of the forms the flags and readers read one by one: 10-Q, the comment letters (`UPLOAD`, `CORRESP`), S-3, S-3ASR and 424B5, the 10-K/A and 10-Q/A amendments, the late-filing notices (`NT 10-K`, `NT 10-Q`) and Schedule 13D filings (catalog 9.6: `SC 13D`, `SCHEDULE 13D` and their amendments). Every other form keeps only its newest row, so JPMorgan's 26,495 424B2 rows in a year stay one;
- also keeps, whatever their age, the latest 10-Q, DEF 14A, 20-F and 40-F, the latest two 10-Ks (with 10-KT; from Phase 2, since the risk reader compares this year's Item 1A with last year's, and 16.4 and 16.15 read last year's too; Phase 0's probe read a hand-saved copy), and the company fields (CIK, SIC, exchanges, tickers, state of incorporation);
- caches that projection in Redis, never the raw JSON.

The universe rule, the refetch check, the 8-K flags and the readers' input keys all read the projection.

### `statements.ts` normalization rules

**A zero is checked before it counts as a value.** FMP returns 0 where a line wasn't reported: Apple's `interestExpense` shows 0, and a Chinese bank's `costOfRevenue` and `ebit` show 0 (`fmp.md` §8). The rules below apply to every period, not just the latest.

| Kind of line                         | A 0 is read as                                                                                                                                                                                                                 | Examples                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Must be non-zero for a going concern | **missing**                                                                                                                                                                                                                    | revenue, total assets, shares outstanding, operating cash flow, total liabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Contradicted by another line         | **missing**                                                                                                                                                                                                                    | interest expense 0 while total debt > 0 (the Apple case); capex 0 or D&A 0 while net PP&E > 0; cost of revenue 0 while gross profit equals revenue, for a non-financial                                                                                                                                                                                                                                                                                                                                                                                        |
| Doesn't apply to the company type    | **n/a**                                                                                                                                                                                                                        | cost of revenue, gross profit, EBIT and current assets for banks and insurers (the catalog's section 18 gives the matrix). A row that reads one of these, or a row the matrix turns off, is n/a too, and its reason names that input (catalog section 18, "Rows that read what a type can't supply"). The company type comes from SIC (`submissions`) and FMP's sector and industry in Phase 1, through `src/utils/stocks/company-types.json` (the catalog's section 18 code list, other financials included); the catalog's XBRL tests (10.0) join in Phase 2 |
| Often genuinely zero                 | **0**                                                                                                                                                                                                                          | goodwill, intangibles, preferred stock, noncontrolling interest, R&D, buybacks, dividends paid, inventory, each single debt line                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Total debt                           | **"no debt"** when every debt line and finance-lease line is 0 and interest expense is 0 or missing. Otherwise the sum of the lines. The finance-lease line comes from EDGAR, never FMP (the owner's lease decision, As found) | a debt-free company shows "no debt", and net debt is minus its cash                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

From Phase 2, the EDGAR parity check overrides these rules for its fields in the latest period.

**Semi-annual reporters** have only Q2 and Q4 records. TTM sums the two halves; it never sums four quarters.

**Cash-flow signs.** `statements.ts` turns every outflow field the catalog uses into a positive amount: capex, common and preferred dividends paid, net dividends paid, buybacks, acquisitions, debt repayment, income taxes paid and interest paid (the catalog's B11 lists them). Net fields and section totals keep "positive = cash in". FMP doesn't document the sign of each (`fmp.md`), so Phase 0 records each field's sign on the Basic-key symbols, and a test per field holds the rule. No formula guesses a sign.

**Splits.** FMP's FAQ doesn't say whether old statement share counts are restated for later splits, or how soon after a split (`fmp.md`). So the rule reads the data itself instead of trusting a one-time probe:

- **Detecting unadjusted records.** For each split, compare diluted weighted-average shares in the last record **filed** before the split's date with the first record filed on or after it. Records are ordered by `acceptedDate`, not by period end.
  - **Why filing order.** Accounting rules (ASC 260) restate share counts for a split that happens after a period ends but before its report is issued. Walmart's 10-K for the year ended 2024-01-31 was filed after its 3-for-1 split of 2024-02-26, so it should already show post-split shares (Phase 1a checks). Ordering by period end would compare that 10-K with the next quarter, find no jump, and leave the earlier quarters unadjusted.
  - If no record has been filed since the split, compare with today's share count from the profile.
  - A share ratio within 20% of the split factor, and nearer the factor than 1 in log terms, means the earlier records are unadjusted, and the factor is applied to them.
  - No jump (a ratio within 20% of 1) means FMP has already restated them.
  - A jump that matches neither case (a ratio of 1.5 at a 2-for-1 split, say, in a quarter with a large acquisition paid in stock) applies no factor, and the history is labeled "split adjustment unchecked".
  - **Every adjacent pair** of records filed before the split is scanned, not only the pair at the split. FMP may have restated only the recent comparatives and left older records as filed. The jump's position marks which records are unadjusted.
  - **The test works only for factors of at least 1.5** (or at most 1/1.5 for a reverse split). A 10-for-1 jump between neighboring quarters can't come from buybacks or issuance; a 3% stock dividend or a 5-for-4 split can't be told apart from ordinary share changes.
  - **Smaller factors** (stock dividends such as TR's or CBSH's, 5-for-4 splits): Phase 1a probes whether FMP's `/splits` lists them (its `splitType`) and whether old records are restated, and the rule for them follows the probe. Until then, such a name's per-share history carries the label "small split's adjustment unchecked".
- **Per-share values are always rebuilt.** EPS and book value per share are computed by code from totals ÷ the adjusted share count, never taken from FMP's per-share fields. Dividends per share for payout are common dividends paid ÷ basic weighted shares (catalog B2), which matches the statements payout divides by. Dividend growth, the streak, raise timing and the record tests read the regular dividend series instead: the single payments below, specials dropped, as catalog 7.29 defines it (yearly totals on four date bases, the streak taking the longest, and the trailing annual dividend that 7.11's growth reads). A window longer than the payment record uses the rebuilt figure at both ends, labeled (open question 6, default; amended 2026-12-21). So a mixed state can't leave one field adjusted and another not.
- **Single dividend payments** come from FMP's `/dividends` record, because no total carries one payment. They feed the trailing and forward yield, Phase 4's `q`, the ex-dividend dates and, from Phase 2, the payment record (catalog 7.29 to 7.32: the regular series, the schedule, raise timing, specials and frequency changes). So each payment keeps its declaration and record dates and FMP's `frequency` label beside its ex-date, payment date and amount; a date FMP sends as `""` becomes null in `adjustDividendPayments` (catalog B2 lists the rows). A record that fails FMP's schema and is more than 24 months old is left out with its ex-date kept, so Phase 2 reads it as paid, amount unknown. One within 24 months, one without a readable date, or every record failing makes the block `unavailable`, never an empty record that reads as a non-payer. An empty answer from FMP reads as a non-payer only when the latest four quarters' `commonDividendsPaid` sum to zero; otherwise the block is `unavailable`. A declared payment with an ex-date on or after a split that is still ahead of today is multiplied by that split's factor, onto today's basis.
  - Code applies the split list's factors to each payment's `dividend` by its ex-date. `adjDividend` isn't used, because FMP doesn't define it (`fmp.md`).
  - The figure rebuilt from totals is their check.
- Phase 1a tests the rule on NVDA (10-for-1, June 2024), AAPL (4-for-1, August 2020) and WMT (3-for-1, February 2024), and records on NVDA whether FMP's `dividend` field is already split-adjusted.

**Share classes.** Where a company's share classes carry different economic weight, share counts are converted to the quoted class's units before any per-share figure or market cap.

- The ratios live in `src/utils/stocks/share-classes.json`: Berkshire's Class B is 1/1,500 of a Class A share. Berkshire reports Class A-equivalent shares (about 1.4 million), so without the conversion BRK-B's P/E would read about 0.01.
- Classes with equal economic weight (GOOGL and GOOG, META, BF-A and BF-B) need nothing.
- EDGAR's cover-page share count (`dei:EntityCommonStockSharesOutstanding`) returns 404 for GOOGL and META and is stale for BRK (`edgar.md` §3.7). The parity check uses weighted-average diluted shares, which it already does.
- Phase 1a probes FMP's share basis for BRK-B and GOOGL.

**Currency.** Phases 1–8 cover companies that report in US dollars (the universe rule refuses the rest until Phase 9), so price-to-statement ratios never mix currencies. Phase 9 converts each statement figure at the period's rate before any ratio uses it.

**Own history.** A ratio's history joins each statement to the first close on or after its `acceptedDate`, never the period end, which would look ahead. `acceptedDate` is parsed as New York time, so a filing accepted after the 16:00 close joins the next session's close. Because FMP overwrites restated periods, the series is labeled "on restated figures". Phase 7 brings first-filed values for US filers.

### The universe rule (`security.ts`)

A symbol is accepted only when every check below has a value and passes. **It fails closed:** a check that can't be evaluated because its field is absent refuses the symbol, saying so, e.g. "Can't confirm XYZ is a common stock: FMP gives no exchange for it."

**Layer 1, FMP** (`/profile` and `/sec-profile`; both carry `isEtf`, `isFund`, `isAdr`, and `/sec-profile` carries `sicCode`):

- `isEtf = false`, `isFund = false`, `isActivelyTrading = true`.
- `exchange` is NYSE, NASDAQ or AMEX (NYSE American).
- `sicCode` is not 6722 or 6726 (investment companies and offices), 6770 (blank checks, i.e. SPACs) or 6792 (oil royalty traders).
  - SIC is the one field where a blank is an answer, not a gap: it matches no excluded code, so it passes here and in layer 2. The fund-forms check in layer 2 catches what a blank SIC would let through: ARCC, a BDC, has none in EDGAR.
- **Reports in US dollars:** the statements' `reportedCurrency` is USD. Otherwise the symbol is refused until Phase 9: "XYZ reports in CAD; foreign reporters come in a later phase."
  - This catches directly listed foreign companies (decision 13) without EDGAR.
  - It also keeps every ratio in one currency.
  - TD, RY, ENB and CNI report in CAD, so they are refused as symbols and left out as peers.
  - SHOP passes this check, because it reports in USD. Layer 2's recent-switcher rule holds it (decision 15).
- If `isAdr = true`: refused until Phase 9, with "ADRs come in a later phase."
- **ETNs and baby bonds** have no flag in FMP's documented fields. Phase 1a looks up an ETN and a baby bond and records what catches them. If nothing structured does, a name pattern on `companyName` ("ETN", "Notes due", "% Senior Notes") refuses them.
- **Preferreds, warrants, rights and units:** Phase 1a finds the field or symbol pattern that separates them from common stock.

**Layer 2, EDGAR `submissions`** (from Phase 1):

- **A domestic filer:** the filer's recent filings include a 10-K or 10-Q, or it is a **recent IPO**. A recent IPO has, in the last 12 months and with no 10-K or 10-Q yet, an S-1, S-11 or 424B prospectus, or a Form 10-12B or 10-12G registration (a spin-off). It is accepted with the label "Recent IPO: no periodic report yet; most numbers unavailable".
- **Foreign filers:** a filer of 20-F, 40-F, 6-K or F-1 and no 10-K or 10-Q is refused until Phase 9 (decision 13). This catches the rare foreign filer that reports in US dollars.
- **Recent switchers:** a 20-F or 40-F filed in the last 5 years refuses the symbol until Phase 9, even when 10-Ks have followed (decision 15): "SHOP filed foreign annual reports (40-F) until 2024; recent switchers come in a later phase."
  - A company incorporated abroad that has filed 10-Ks for longer is accepted: Medtronic, Accenture and Linde are incorporated in Ireland and pass.
  - **Phase 1:** for a company incorporated outside the US (EDGAR's `stateOfIncorporation`), the `submissions` projection reads `filings.files` back 5 years instead of 24 months (36 from Phase 2).
  - **From Phase 2:** `tickers.json` carries each CIK's last 20-F or 40-F date from the full bulk history, so a switcher that has since moved its incorporation to the US is caught too.
  - **A redomicile under a new CIK** hides the predecessor's filings. A successor-issuer 8-K12B in the last 5 years gets the label "redomiciled within 5 years; the predecessor's filings aren't checked". Phase 1a checks Ferguson (FERG), reported to have moved to Delaware in 2024.
- **Funds:** no N-2, N-2/A, N-2ASR, N-CSR, N-CSRS, N-PORT or N-54A in its filings (registered funds and BDCs). Phase 1a confirms this catches a BDC such as ARCC.
- **Venue:** `exchanges` for the symbol isn't OTC only.
- **Industry:** EDGAR's `sic` agrees with layer 1's exclusions.
- **Partnerships (MLPs):**
  - **Expected result: refused**, as Claude's call above, when Phase 1a finds a reliable field or form signal (for example the "units" share class).
  - **Fallback, if it finds none:** a name ending "L.P." or "LP", or containing "Partners", gets a warning label instead. The Phase 1 test table then expects the label.

**When EDGAR is unavailable:**

- **`SEC_USER_AGENT` unset:** the lookup refuses with "EDGAR not configured". It's a one-time setup, asked when Phase 1 starts.
- **EDGAR unreachable** (5xx or timeout):
  - A symbol whose FMP `country` is US proceeds on layer 1 alone, with a banner "Universe check partial: EDGAR unavailable."
  - A symbol whose `country` isn't US is refused: "Can't confirm XYZ files US reports while EDGAR is unavailable; try again later." Some 10-K filers are incorporated abroad (Linde, Medtronic, Accenture), so outside EDGAR outages, `country` is never a reason to refuse.

**One rule, three languages' worth of users.**

- **One definition.** The rule's data lives in `src/utils/stocks/universe/rule.json`: exchanges, excluded SIC codes, excluded forms, name patterns, the currency.
- **Who applies it:**
  - `security.ts` (TypeScript), per symbol at lookup.
  - The weekly `stocks` step in `nightly/` (Python), for the whole universe.
- **A parity test.** A shared fixture, `src/utils/stocks/universe/cases.json`, runs in vitest and pytest, so the two can't drift. Its cases are the Phase 1a test set plus each refusal message.
- **The universe list.**
  - **Producer:** the weekly `nightly` step writes `stocks/universe/tickers.json` to R2, with one row per accepted symbol (symbol, CIK, SIC, market cap, optionable, the date of its last 20-F or 40-F).
  - **Its inputs:** FMP's `profile-bulk` (`isEtf`, `isFund`, `isAdr`, `exchange`, `country`, market cap); FMP's `/financial-statement-symbol-list` (`reportingCurrency`; `fmp.md`); and EDGAR's nightly bulk `submissions.zip` (forms, SIC, exchanges) for every filer at once.
  - **`submissions.zip` is 1.59 GB.** The step downloads it to the container's temp disk, reads only the entries for CIKs that pass layer 1, and deletes it. Phase 2 measures its time and disk on Railway before it ships. If either doesn't fit nightly's budget, the step fetches per-CIK `submissions` for those CIKs instead, through the 8-a-second limiter (a few thousand CIKs, about 10 minutes; Phase 2 counts them).
  - **`optionable`** comes from UW REST: Phase 0 finds the endpoint that lists which underlyings have listed options, and records it in "As found". If UW has none, the source is the OCC's public list of option underlyings.
  - **Consumers:** the peer filter and the recent-switcher check (Phase 2), the IV handler (Phase 6) and the panel (Phase 7).
  - **When it's built:** in Phase 2, so peers follow the same rule as lookups (below).

**Peers.**

- **Source.** FMP's own peer list covers only the same exchange (`fmp.md`), so KO's list would miss PEP. Instead, peers come from FMP's company screener filtered by industry, market cap between 0.25× and 4× the stock's, and NYSE, NASDAQ and AMEX together.
- **Unconfirmed endpoint.** The screener isn't in the research notes, so Phase 1a confirms its path and fields. The fallback is FMP's peer list, labeled "same exchange only".
- **Filtering.** From Phase 2, a candidate must be in `tickers.json`, so peers pass the same universe rule as lookups, decisions 13 and 15 included, with no per-peer EDGAR reads. In Phase 1, before the list exists, candidates pass layer 1 only, US-dollar reporting included, and the set is labeled "screened on FMP data only".
- **At least 8 peers.** With fewer, the market-cap band widens to 0.1×–10×, then the sector replaces the industry, then FMP's own peer list is used, labeled "same exchange only". AAPL is the case: at 0.25×–4× of about $4T its industry has almost nobody.
- **Labels.** The page always says "vs N peers", never "vs sector", until Phase 7.

### The Treasury curve (`rates.ts`)

- **FRED series:** `DGS1MO`, `DGS3MO`, `DGS6MO`, `DGS1`, `DGS2`, `DGS10`, `DFII10`, `T10Y2Y`, `T10Y3M`. From Phase 2, also the context rows' series: `T10YIE` (10-year breakeven inflation), `BAMLH0A0HYM2` (high-yield spread; FRED serves only recent years of ICE's series, enough for a current value) and `DFF` (fed funds).
- **Holidays:** FRED returns "." on holidays, so each series takes its last valid observation.
- **The rate for an option's term** is linear in days between the 1-, 3-, 6- and 12-month points, so a 45-day put gets a rate between the 1-month and 3-month yields. A term shorter than 1 month takes the 1-month yield. The interpolation is an engine function in `options/` (owner reads); `rates.ts` serves only the curve points.
- **Fallback** if FRED fails: FMP `/treasury-rates` (`month1` through `year30`), with the source shown.
- **Without `FRED_API_KEY`** (optional in `docs/ENVIRONMENT.md`), `rates.ts` reads FRED's keyless CSV download (`fredgraph.csv`), so the `macro` history has a path either way. Phase 1 confirms which one production uses.

### Market and macro history (`StockInputs.macro`, `benchmarks`, `factors`)

Several catalog rows need history the quote and the curve don't carry: percentiles of real yields, yield spreads over 20 years, betas, relative strength, factor loadings. Each has a slot in `StockInputs`:

| Slot         | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Source and cache                                                                                                                    | From    |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `macro`      | The latest FRED values (the curve above, plus `VIXCLS`), and history: weekly samples over 20 years of `DGS3MO`, `DGS10`, `DFII10`, `T10YIE`, `DFF`, `VIXCLS`, `DAAA` (AAA corporate yield), `DCOILWTICO` and `DHHNGSP` (oil and gas spot prices); `BAMLH0A0HYM2` for the years FRED serves; monthly `CPIAUCSL`; quarterly `GDPDEF` and `GNPDEF`. Weekly samples keep it to about 200 KB                                                                                                                                                                                                                                                             | `rates.ts`. Latest values in Redis (`stocks:rates:v1`, 1 h), history in R2 (`stocks/macro/fred.json.gz`, 24 h). FRED data is public | Phase 1 |
| `benchmarks` | Daily closes of SPY and the stock's sector SPDR ETF. `src/utils/stocks/sector-etfs.json` maps FMP's 11 sector names to XLK, XLV, XLF, XLY, XLP, XLE, XLI, XLB, XLRE, XLU and XLC. ETFs are refused as lookups, not as benchmarks. From Phase 2, SPY's `/dividends` record comes with its closes, through the same raw cache (catalog 7.41). Each close comes with a dividend-adjusted close beside it, because the factor and beta rows (catalog 22.1) need total returns; the stock's own long history carries both too. FMP's split-only `close` is documented, the dividend-adjusted field or endpoint isn't (`fmp.md`), so Phase 1a confirms it | `market.ts`, FMP EOD through the raw cache (`stocks/raw/_index/`, 12 h)                                                             | Phase 2 |
| `factors`    | Ken French's factor returns (five factors plus momentum, daily and monthly) and his breakpoint files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `api/_lib/stocks/french.ts`: fetched on a miss, parsed, cached in R2 (`stocks/french/`, 7 days). Terms read in Phase 0              | Phase 2 |
| `erp`        | Shiller's CAPE series and index earnings, and the S&P 500's dividends plus buybacks and index level, for the equity risk premium (catalog 2.2, 15.2, 15.10)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `api/_lib/stocks/erp.ts`, R2 `stocks/erp/`, 7 days. Terms read in Phase 3                                                           | Phase 3 |

- **VIX history** comes from FRED's `VIXCLS`. The repo's `public/vix-data.json` ends on 2026-03-06, and Neon is out of the lookup path.
- A failure in any of these degrades its rows to `unavailable` (see "When a source fails").
- Phase 1 measures the lookup's size with these slots in (target under 2 MB).

### The parity check (`edgar-check.ts`, Phase 2)

It compares FMP's figures for the latest filed period with the filing's XBRL.

| Field               | XBRL tags, first found wins                                                                                                                                                 | FMP field                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Revenue             | `RevenueFromContractWithCustomerExcludingAssessedTax`, `Revenues`, `RevenueFromContractWithCustomerIncludingAssessedTax`, `SalesRevenueNet`, `RevenuesNetOfInterestExpense` | `revenue`                  |
| Net income          | `NetIncomeLoss`                                                                                                                                                             | `netIncome`                |
| Operating cash flow | `NetCashProvidedByUsedInOperatingActivities`                                                                                                                                | `operatingCashFlow`        |
| Total assets        | `Assets`                                                                                                                                                                    | `totalAssets`              |
| Total liabilities   | `Liabilities`                                                                                                                                                               | `totalLiabilities`         |
| Diluted shares      | `WeightedAverageNumberOfDilutedSharesOutstanding` (the period's weighted average, not the cover-page count)                                                                 | `weightedAverageShsOutDil` |

- **Total debt isn't checked:** no single tag carries it, and FMP computes its own (`fmp.md`).
- **A missing tag** makes that field "not checked", never disputed.
- **Fourth-quarter flows** are full year minus nine months, because a 10-K carries no three-month facts.
- **Disputed** means a gap above 1% and above $1M. The page shows both values, and downstream metrics use the filing's value.
- **A new filing FMP hasn't ingested** is flagged in the header. It's the same test as lookup step 3: a 10-K or 10-Q in `submissions` whose `reportDate` is more than 7 days after FMP's newest statement `date`.

The catalog's Inputs column gives the FMP field and the XBRL tag for every row, so Phase 2 can widen the check.

### Claude pipeline (`api/_lib/stocks/analysis/`)

- **The inputs the page graded.** Analyze computes from exactly what the page computed from. It never fetches FMP again and never rebuilds `StockInputs` itself, because the quote, splits, dividends, earnings dates and float are fetched fresh on every lookup, and UW and Schwab data aren't cached at all.
  - From Phase 5, each lookup writes the `StockInputs` it returned to the browser (the trimmed object, the one `computeAll` reads, not the larger set it was assembled from) to R2 as `stocks/inputs/{symbol}/{inputsVersion}.json`, deleted after 2 days like `stocks/raw/`. It holds the quote the lookup fetched and the lookup's `filings`, and not the option chain (below). The readers read only the filings the snapshot lists, so a filing that lands after the page loaded isn't checked against statements the page never saw. The lookup awaits the write before it answers, so an Analyze clicked at once finds it. A failed write is logged and leaves the lookup's answer as it was; Analyze then answers 409 until a reload writes one.
  - `inputsVersion` is a hash of that object's canonical JSON (sorted keys), so every input that moves a number changes it, not only the raw objects' `fetchedAt`. The lookup returns it. A later lookup writes a new snapshot beside it, so a page loaded earlier still finds its own for 2 days.
  - The chain is read from Redis, never from the snapshot: `stocks:chain:v1:{symbol}`, written by every chain fetch (the lookup's and **Refresh chain**), kept 1 h. The lookup and **Refresh chain** return its as-of time. When the lookup's chain fetch fails (Schwab and UW both), it deletes the key, so Redis and the page agree there is no chain; a failed **Refresh chain** leaves both the page's chain and the key as they were.
  - The analyze request sends `inputsVersion`, the chain's as-of time (`null` when the page has no chain, sent explicitly), and the price the page's headline graded at, with its time. Analyze answers 409 `inputs_changed`, "The data changed since this page loaded; reload first", when:
    - the snapshot is gone or can't be read;
    - the chain doesn't match: Redis holds one with a different as-of time, or holds none while the page has one (it outlived its hour), or holds one while the page has none. A reload fetches a fresh chain, so the 409 clears;
    - the price is more than 5% from the snapshot's quote (the stale band).
  - With no chain on either side the run goes ahead, and the synthesis gets no put candidates: the Call box reads "no put plan: no option chain". So the verdict is built on the numbers the owner is looking at.
  - The Call box shows the graded price and its time, and the chain's as-of time and spot beside the put plan.
- **Which reports.** Each reader reads the latest 10-K and the matching part of each 10-Q filed after it (at most three): Part II Item 1A's changes to the risk factors, Part I Item 2, the notes, Part I Item 4. The risk reader, and 16.4 and 16.15, also read the 10-K before it. Code lists them from the `submissions` projection, which keeps the latest two 10-Ks and every filing of the watched forms in its window from Phase 2 (below).
- **Readers.** Run in parallel, each one call on `claude-opus-5-5`, `output_config.effort: 'medium'`, adaptive thinking (always on for this model). Each has a cached stable system prompt with the source text after the cache breakpoint. The catalog's group 16 maps its rows to these readers. Text inside a filing, release or transcript is data, never instructions: each prompt says so, and nothing a reader returns is used except through the checks below.
  1. **Risk factors:** Item 1A this year against last year, with a code-made paragraph diff supplied.
  2. **MD&A:** Item 7, and a newer 10-Q's Part I Item 2. Tone, explanations, guidance quotes. Also the earnings releases (8-K Item 2.02 exhibits, the last 8–12 quarters): the non-GAAP reconciliation rows (catalog 16.10, this reader's alone) and the metrics reported each period, so code can spot one redefined or dropped (16.17), and the outlook each release gives, quoted with its date, so the record of guidance against delivery (5.11) reaches back past one transcript.
  3. **Notes:** debt maturities and covenants, accounting-policy changes, pensions, leases, off-balance-sheet items, the related-party note (16.8), and legal proceedings: Item 3, 10-Q Part II Item 1 and the contingencies note (16.9). Also corrections of past figures made without a 4.02 (decision 33's quiet corrections, catalog 16.6): a note revising previously issued statements, "As previously reported" columns beside "As revised", an immaterial error corrected, or an out-of-period adjustment, each with the periods and line items it changed.
  4. **Governance and events:**
     - The text of each 8-K filed in 24 months that carries one of these items, which code lists and dates from the `submissions` projection: 1.03, 2.04, 2.05, 2.06, 3.01, 3.02, 4.01, 4.02, 5.02. For Item 5.02 it reads 36 months, so catalog 17.26 can confirm who left across its three years.
     - Item 9A of the latest 10-K and Part I Item 4 of each 10-Q after it (material weakness), the audit report and the going-concern note, the auditor.
     - The proxy's pay design (what the pay plan rewards), its related-party section (16.8), and its director and ownership tables.
     - Dilutive financing: shelf registrations (S-3, S-3ASR) and their 424B5 supplements (16.13).
     - Activists: the Schedule 13D filings on the company in 24 months (9.6), which code lists.
     - SEC comment letters (16.16) from 24 months. The company's replies (`CORRESP`) are read as text; a reply usually restates each staff comment before answering it, so the replies carry the staff's questions too. The staff's own letters (`UPLOAD`) are mostly PDFs (`unverified`, from the review; Phase 5's first run counts them), and a PDF's quotes can't be checked against text, so each is listed by its date, and one with no reply filed yet reads "staff letter of {date}, no reply yet: not read (PDF)". An `UPLOAD` filed as HTML or text is read.
  5. **Earnings call:** the latest FMP transcript. Management's answers in the Q&A and its quoted guidance. Quotes come only from the company's own speakers, never an analyst's question, whose numbers are estimates (decision 5).
  6. **Business and moat:** Item 1 and Item 2 (properties), plus segment data.
  7. **Industry tables,** only for the industries whose value rests on filed tables (catalog §18): a bank or lender's regulatory capital table (the CET1 ratio and its requirement, 10.3), non-performing loans and the allowance against them (10.6 and 10.8, the sixth bank sign in 7.15), and the securities note's unrealized losses (10.12); a REIT's AFFO per share (7.20, 10.19) and net operating income (10.21) from its supplemental; an oil and gas producer's PV-10 and standardized measure (10.26); a utility's rate base (10.36). It reads the latest 10-K, each newer 10-Q, and the exhibits of the latest earnings release and of the release that reported the latest full fiscal year (the fourth-quarter release, which is the only one with the year's AFFO for most of the year: in November, O's latest release covers the third quarter and nine months). It reads only the sections code locates first: the capital table, the loan-quality and allowance tables and the securities note (by heading and by their XBRL notes), the REIT supplemental's AFFO and NOI tables (and the 10-K's MD&A AFFO table, where a REIT reports it there), the oil and gas supplementary disclosures, the rate base section. Sending whole Items would not fit: JPMorgan's Items 7 and 8 come to about 330K tokens. A table code can't locate is `not checked: table not found`.
- **What a reader returns.** Each check a reader makes comes back in one of three states:
  - `found`, with a quote that passes the quote check below;
  - `not found`, naming the section it read. Code confirms that section was in the reader's input and not empty, so "no material weakness" means Item 9A was read;
  - `not checked`, when the section wasn't in the input or the call failed (budgets and checks, below).
  - Figures a reader extracts (the industry tables, the adjusted EBITDA of 17.21, and every other row the catalog's group 16 maps to a reader under "Rows outside this group") come back as `extractions`: `{ id, value, unit, period, quote, state }`. Code checks that the value appears in its quote, then the catalog's own check, such as 10.19's band of 0.5 to 1.2 times the code's FFO per share.
  - Code also searches, before the readers run, for the phrases it can find alone (catalog 17.32), only in the sections decision 33 decides each check from, never Item 1A or MD&A, whose risk wording would match every year:
    - "substantial doubt" and "going concern": the 10-K's audit report and notes, and each later 10-Q's notes;
    - "material weakness": Item 9A, the auditor's report on internal control, and each later 10-Q's Part I Item 4;
    - for a quiet correction, "as previously reported", "revision of previously issued", "immaterial error" and "out-of-period": the notes and the statements' column headings.
  - These phrases also appear where nothing is wrong: the auditor's standard wording ("assessing the risk that a material weakness exists"), a denial ("we did not identify any material weakness"), hypothetical or risk wording ("we cannot assure that additional material weaknesses will not be identified"), a definition, or a description of the audit's scope. So the reader is given each sentence code found, with an id, and must answer for every one: a finding, or not one, with which of those five it is.
  - **The cost of this (owner, 2026-12-23):** Claude now decides whether a warning phrase counts. Before, a phrase code found where the reader said `not found` held the check, so a missed problem could never pass. Now a real warning the reader labels as harmless wording passes the check, and the stock could read "Good deal" instead of "Don't buy". The Filings tab lists every sentence with the reader's label, and the owner checks those labels during the first Phase 5 runs (Phase 5). A hit the reader leaves unanswered makes that check `not checked`, "the reader didn't answer for a phrase in Item 9A", so a reader's miss can't read as a pass. The Filings tab lists each hit with the reader's answer.
  - From Phase 2, code also reads the 10-K cover's check box asking whether the statements "reflect the correction of an error to previously issued financial statements" (added by the SEC's 2022 clawback rule). Its inline XBRL tag is `dei:DocumentFinStmtErrorCorrectionFlag`: all 12 of Phase 0's saved 10-Ks carry it, each as `format="ixt:fixed-false"`. Code reads the tag's `format` attribute (`ixt:fixed-true` is ticked), never the box glyph shown. A ticked box shows the quiet-correction flag before any Analyze, "past figures corrected (10-K cover)", and from Phase 5 the notes reader says what changed. A ticked box stays a flag whatever the reader answers, since a quiet correction never fails a check (decision 33): "past figures corrected (10-K cover); what changed not found". `unverified`: a ticked box (`ixt:fixed-true`) hasn't been seen yet.
  - **A section that only points elsewhere** isn't read as empty. JPMorgan's Items 3, 7, 7A and 8 are one-line pointers into its annual-report layout (As found › EDGAR). Code takes the section from the layout fallbacks Phase 0 found (the annual-report layout, PGR's Exhibit 13, XOM's "Financial Section"). A section none of them finds, or one still under 100 words that names other pages, is `not checked: section is a pointer`, never `not found`.
- **How a filing check reads.** Code decides each one from the readers' states: decision 33's three checks, 7.15's Phase 5 bank signs and 10.12's tier floor. `found` fails it, by decision 33's rules where they apply; `not found` passes it; `not checked` holds it, as a check not built yet does: "Good deal · going-concern check not checked", and a bank's income line reads "Not rated yet". For 10.12's tier floor, held means High: until 10.12 has run, or while it reads `not checked`, a bank's tier is High, "High: bond losses not checked yet" (owner, 2026-12-23; catalog 2.23). A decisive finding (a going concern, a material weakness, what a 4.02 restated) whose quote fails the check isn't dropped: it holds its check, "unverified: the quote didn't match the filing", and the Filings tab shows it. The restatement check reads the Item 4.02 filing date from `submissions` itself, so it needs no reader: from Phase 5 it is decided on every lookup, before any Analyze, and never reads "not run". A 4.02 in 24 months reads "Don't buy: restatement (8-K Item 4.02, {date})" at once, and the governance reader later adds what the 8-K says was restated. Its flags (a 10-K/A, a 10-Q/A, a late-filing notice, the ticked cover box) show from Phase 2 the same way.
- **Into the numbers.** The extractions reach the page's numbers as `StockInputs.extractions`, each field with its state (`found`, `not found`, `not checked`, or `not run` before any Analyze, decision 31). `computeAll` reads them for 10.19's base value, 10.3, 10.6, 10.8, 10.12, 10.21, 10.26 and 10.36, 7.15's bank signs, 2.23's book-risk floor and decision 33's checks, and shows the other extracted rows with their state. The browser loads the saved extractions with the saved analysis (`/api/stocks/analysis`), so the page uses them from then on, until a reader's inputs change.
- **Run order.** The readers run first. Code then checks their answers and runs `computeAll` on the snapshot with the extractions, at the graded price. The synthesis runs last, so it sees the numbers the page will show.
- **The verdict line** is code's (decision 30): `verdictLine(metrics, checks)` in `src/utils/stocks/valuation/`, the function the headline uses. It returns `{ lead, beside }` in one of three forms:
  - **No filing check failed:** the lead is the grade with its price lines, "Good deal at $72 · Great deal under $60". Beside it go a missed hurdle with the price that meets it ("fails your hurdle: 8.9% a year vs your 10% · meets it up to $64.20", catalog 2.29), each held check ("going-concern check not checked", or "filing checks not run" before any Analyze) and the flags (a 10-K/A, a quiet correction, an alleviated doubt's note). The grade words it allows in Claude's text are that grade's and the price lines' grades.
  - **A filing check failed:** the lead is "Don't buy: {each failed filing check}", and beside it the price's grade, "Good deal on price", then the rest as above. The grade words it allows are "Don't buy" and that price grade, so "Good deal on price, but the going concern rules it out" passes.
  - **No grade** where 2.23 is n/a: "No grade: {why}", with any failed filing check as the lead's prefix ("Don't buy: going concern · no grade: {why}"). A missed hurdle still goes beside it when 2.16 has a value (a REIT before Analyze). It allows "Don't buy" when a check failed, and no other grade word.
  - A met hurdle is never beside the lead: it stays with the expected return on the grade's second line ("15.5% a year expected vs your 10% hurdle · meets it up to $53.47", decision 35), outside `{ lead, beside }`, so the headline and the Call box still show the same line. On a missed hurdle that second line still shows the expected return against the hurdle, without the price, which sits beside the lead.
- **Synthesis.** One call on `claude-fable-5-2`, `effort: 'high'`. Its input is the metric payload from that `computeAll` run (ids, values, states, flag verdict words; no raw statements), the settings, the readers' findings, the verdict line, and the put grid's cells as candidate ids. It writes:
  - three to six reasons, each citing the metric ids or the reader findings (by finding id) it rests on, at least one of either. A reason carries no quote of its own: the quotes are the cited findings', which the quote check has already passed and the page shows with the reason;
  - the put plan: one candidate cell, or none, with its reason. On Don't buy it still picks one, shown with "Assignment means buying a company that fails: {check}" (decision 32). With no grade, the pick shows "no value to judge this strike against";
  - `notes`: `{ id, text, citedIds }`, a short explanation for each catalog row whose last column gives Claude a written part (the catalog's group 16 lists them under "Written in the synthesis's notes": 2.14's scenario stories, 2.23's tier, 6.16, 7.14, 7.15, 7.17, 13.8, 13.9 and ten more), shown with that row on its tab. A note explains; it never changes a flag's, check's or metric's state, which come only from code and the readers' checked answers.
  - It doesn't write the grade or an entry price: the grade's price lines are the entry prices (decision 30).
- **Structured output** through `output_config.format`, with the JSON schema built per request, so the put pick is an enum of that request's candidate cell ids.
  - Forced `tool_choice` (`any` or `tool`) returns a 400: confirmed on Opus 5.5 in Phase 0 (As found › Claude); for Fable 5.2 it is from the claude-api skill bundled with Claude Code 2.1.348, not tried. So the existing `toolChoice` path in `runCachedAnthropicCall` (`api/_lib/anthropic-call.ts`) can't be used.
  - The installed SDK (1.17.0) has `OutputConfig.format`. Extend `runCachedAnthropicCall` with an `outputFormat` option.
  - A schema can't count or measure, so the number of reasons, the notes and the quote lengths are code checks.
  - Citations are incompatible with `output_config.format`, so quotes are checked by code instead.
- **Fallbacks.**
  - Server-side `fallbacks: 'default'` exists only in the SDK's beta namespace (`BetaFallbacksParam`). `runCachedAnthropicCall` calls the non-beta `client.messages.stream`, so the extension uses the beta client with the `server-side-fallback-2026-07-01` header. It covers safety declines only. Phase 0 confirmed it works with `output_config.format` in one request.
  - A switch partway through an answer leaves a `fallback` block between the declined model's partial text and the new model's continuation, which picks up from that text (the claude-api skill's refusal section). `runCachedAnthropicCall` joins every text block, so the answer is the partial and the continuation together, and it must pass the schema like any other. That the join forms one document is `unverified` until a real switch is seen; a mocked one is tested.
  - Each record's model is `response.model`, not the model the call asked for, and its cost comes from `usage.iterations`, each attempt at its own model's rates. The price table covers the models asked for and the fallbacks the server may answer with (`claude-opus-5` and `claude-opus-4-8`, $5 and $25 a million tokens, as the claude-api skill lists them). A model missing from the table, or a missing model id, is priced at the dearest rate in it, as the Phase 0 probe's `messageCost` does, and logged. When `usage.iterations` is absent, the top-level usage is priced at `response.model`'s rate.
  - No client-side `fallbackModel` for these calls. `runCachedAnthropicCall` switches to it on any error but a 400, 401 or 403 (`isClientErrorThatWontRetry`), so a 429 would quietly move a reader to another model. Instead a 429 or an overload waits out `retry-after`, at most 20 s, and retries once on the same model. A second failure leaves that reader `not checked: Claude unavailable`.
  - The SDK's own retries are off for these calls (`maxRetries: 0`; `api/analyze.ts` builds its client with 3), so that one retry is the only one, and the call's deadline (Budgets) is an `AbortSignal` that also cuts a wait.
  - **The helper's existing caller doesn't change.** `api/analyze.ts` is `runCachedAnthropicCall`'s only caller today. Every addition (the output format, the beta client with `fallbacks`, no `fallbackModel`, the retry, the deadline, `response.model`, `usage.iterations`) is an option that is off unless the call sets it, and a test holds `api/analyze.ts`'s request and its fallback-on-error path unchanged. The stocks calls report their cache metrics under their own names, so they don't feed `anthropic.cache_miss_on_write`, the analyze prompt's cache-miss alert: a reader writes its cache once and reads none by design.
- **Budgets.**
  - `max_tokens`: 32,000 for a reader (Phase 0's setting; the most any reader wrote was 12.5K), 16,000 for the synthesis (Phase 0's wrote 3.2K of the 32,000 it was given).
  - Time: each call's deadline is the shorter of 300 s and the time left until 760 s after the run started, and no call starts after 700 s, so the last write lands inside the 780 s `maxDuration`. A call past its deadline is aborted: a reader is then `not checked: timed out`, and a synthesis "no synthesis: timed out". An aborted call still counts toward the daily limit: its input from the `message_start` event, and its output as its `max_tokens`, since a stream cut short reports no output count.
  - Input: about 300,000 tokens a reader, estimated from the character counts (Phase 0's 3.3 characters a token for prose, 2.5 for statements and notes). Phase 0 read one year (JPMorgan's MD&A alone was 179K) and sent no 8-K, proxy, shelf or letter bodies, so the first Phase 5 runs measure each reader's inputs and set this. Over it, each reader drops its least decisive sources first, oldest first within each, and lists each one dropped as "not read: over the input budget":
    - MD&A: the earnings releases, down to 4 quarters;
    - governance: the 424B5 supplements, then the comment letters, then the 8-K bodies other than Item 4.02 and 4.01, down to the last 12 months. It sends only the proxy's named sections (pay design, related party, the director and ownership tables), never the whole proxy;
    - the others: nothing to drop, since each reads one 10-K's sections and the 10-Qs after it.
  - The sections decision 33 decides from (Item 9A and each 10-Q's Part I Item 4, the audit reports, the going-concern note, the 4.02 8-Ks) are never dropped; they are short, and Phase 5's first runs measure them. Only a check that rests on a dropped source is `not checked: too long`, never the whole reader.
  - Concurrency: the readers start together. Phase 0 ran them one at a time, so their parallel time and rate-limit headroom are unmeasured; the first Phase 5 runs measure both, and a cap goes in if a 429 appears.
  - Each reader's record is written to R2 as it lands, and its key goes into the reader index at once ("Saved analyses"), so a run cut short keeps the readers that finished and the next run reuses them. A run with any `not checked` reader is a partial run, saved and shown as "partial: {readers} not checked".
  - **Re-run** retries a `not checked` reader only when the cause can clear by itself: Claude unavailable, timed out, an unreadable answer. One that was too long, declined, cut off, a pointer or a table not found keeps its record until its inputs or its prompt version change, since running it again would pay for the same answer; the Call box says why it stays.
  - The daily limit (decision 34). Before a run takes its lease, the server reads today's total, `stocks:claude-spend:v1:{ET date}`, and the limit from the settings store, and answers 429 `claude_daily_limit` at or above the limit. If either read fails it answers 503, as the lease does. Each call adds its cost as it lands (`INCRBYFLOAT`, the key kept 2 days), so a run that dies part-way still counts what it spent. Costs land only as calls finish (25–91 s in Phase 0), so a run also reserves $6 (a named constant, above any projected run) when it takes its lease, and gives back the unused part when it ends; a run that dies keeps its reservation counted. So two runs on different symbols started at $24 don't both pass: the first takes the total to $30. A run's calls all count toward the ET date it started on, so a run that crosses midnight ET is one day's spend. Each model's prices (input, output, cache write, cache read) are named constants.
- **Checks code runs on every response.**
  - **The stop reason first.** `end_turn` is parsed. `refusal` makes that call `not checked: declined ({stop_details.category})`; `max_tokens` or any other reason, `not checked: cut off`. An answer that doesn't parse against its schema is `not checked: unreadable answer`. A synthesis that fails shows the readers' findings and code's verdict line with "no synthesis: {why}", never an empty analysis. It still writes its synthesis record, with no reasons, put pick or notes and with the `why`, and moves the pointer, so a polling browser finds the run.
  - **Quotes.** Every quote must be a substring of the section its finding names (Item 1A, Item 9A, a named note), not just of the whole input, after whitespace and quote-mark normalization. The prompt asks for 5 to 60 words. Code accepts 5 to 80 (Phase 0's longest was 66), and fewer only for a table row or an extraction. A transcript quote must come from a speaker the transcript labels as one of the company's own (how FMP labels speakers is checked in Phase 5's first run). A failed quote is dropped and logged, except a decisive one, which holds its check (above).
  - **Metric ids.** Every metric id cited must exist in the payload.
  - **Figures.** Every dollar, percent or multiple in a reason or note must equal, after formatting and within rounding, one of: a value of a metric that reason cites, including the points of its own history and its peers' values that the payload carries; a price in the verdict line ("Great deal under $60"); a setting (a "10% hurdle"); the put cell it picks; or a figure inside the quote of a reader finding it cites, which the quote check already tied to the filing ("we expect 5% growth" is management's number, not a metric). Otherwise the reason or note is dropped and the analysis is marked "partially verified".
  - **Grade words.** A reason or note that names a grade the verdict line doesn't allow (its three forms, above) is dropped and marked the same way. What counts as naming a grade:
    - the two-word grades, "Great deal", "Good deal" and "Don't buy", anywhere and in any case, except "a good deal of" or "a great deal of";
    - the one-word grades, "Fair", "Pricey" and "Expensive", capitalised inside a sentence, or anywhere when a price or "on price" follows ("Fair at $85", "Pricey above $90"). A sentence that only starts with one ("Expensive debt rose…", "Fair amount…") doesn't count, and "fair value" never does.
  - **Counts.** Fewer than three reasons left after the checks marks the analysis "partially verified"; past six, the first six are kept.
- **Model ids.** `claude-opus-5-5` and `claude-fable-5-2`, as literals at the call site, the way `api/analyze.ts` does today. A change of model is the owner's call; Phase 5 may measure Opus 5.5 against Fable 5.2 for the synthesis on Phase 0's three saved inputs to inform it.
- **Cost and latency.** About $1.5 (AAPL), $2.3 (O) and $3.3 (JPM) for a full analysis (As found › Claude, worked out from the usage the API reported, not from an invoice), before the industry-tables reader, the longer release and governance inputs, and the synthesis's metric payload; 1.7–2.3 minutes projected in parallel, not measured. Phase 0's synthesis ($0.29, 20,347 tokens in) saw only the readers' findings, no metrics. The payload is bounded: each metric's id, value, state and flag word, and for the rows the Summary shows, their last 10 years and peer median. Estimated at 40–60K tokens, it puts a synthesis at about $0.45–0.65 at Fable's rate; Phase 5's first runs measure it.
  - Caching saves little: each source is read once per run, and the cached system prompts are about 0.5% of a run's cost. A breakpoint after the payload could help a synthesis re-run made within the 5-minute cache life; it isn't built until re-runs show the need.

### Saved analyses and when they go stale

**What is stored** (R2, JSON):

| Record              | Key                                                         | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A reader's findings | `stocks/analysis/{symbol}/readers/{reader}/{inputKey}.json` | Findings with their states, extractions, quotes, usage; the model the call asked for (the code's literal) and the models that answered (from `usage.iterations`); the reader's **candidates**, every accession and the transcript date it was given before any input-budget drop; and which of them it read. `inputKey` is a hash of the prompt version, the asked-for model and the candidates. `analysis-keys.ts` builds the candidates from the snapshot's `filings` (the `submissions` projection's rows: 8-Ks with their item codes, the two 10-Ks and each 10-Q after the latest, the shelf and 424B5 filings, the comment letters, the 13D filings, a 10-KT) and the transcript list's latest date, so the browser builds the same list |
| A synthesis         | `stocks/analysis/{symbol}/synthesis/{runAt}.json`           | Code's verdict line and the check states it was built from; the reasons, the put pick and the notes; the **snapshot** of every metric value they were checked against; the graded price and its time; `inputsVersion`; the settings; the reader keys used; the option expiries it cites; the models that answered and the usage                                                                                                                                                                                                                                                                                                                                                                                                                |
| Pointer             | Redis `stocks:analysis:v1:{symbol}`                         | The latest synthesis key, with what the Recent list's stale marks read (decision 16): the verdict's one-line label, its `runAt`, its as-of price, the earliest cited expiry, the chain's session and the settings fingerprint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Reader index        | Redis hash `stocks:analysis:readers:v1:{symbol}`            | One field per reader: the key of its latest record, written as soon as that record lands, so readers from a run that died before its synthesis are still found                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

A reader's findings are reused while its inputs are unchanged, so a re-run after a price move costs one synthesis call.

- **When a reader's inputs have changed:** the snapshot's candidates hold an accession or transcript date the record's candidates lack, or the reader's prompt version or asked-for model differs from the code's. Candidates are compared, not what was read, so JPMorgan's MD&A reader, given 12 releases and reading 4, isn't changed on every open, and a listed staff PDF never makes a reader look changed. An accession that only ages out of the window doesn't count either, so it neither marks a verdict stale nor re-runs the reader. A fallback model answering doesn't count: the asked-for model is compared, so a reader a fallback served isn't re-run on every Re-run.
- **Who decides which readers run:** the server, never the browser. `mode: 'full'` runs each reader that has no record in the reader index, whose inputs changed, or whose last record is a `not checked` that can clear by itself (Budgets), and reuses every other reader's latest record. `mode: 'synthesis'` runs no reader, and any missing record makes that reader run anyway.
- **What the browser compares with:** `/api/stocks/analysis` returns, beside the saved analysis, the candidates of each reader record that synthesis used, and the code's current prompt version and model for each reader, so the stale check needs no constant of its own in the browser. A run writes each reader record, then the synthesis record, and only then moves the pointer, so the pointer never names a record that wasn't stored. A pointer whose record can't be read shows "Saved analysis unavailable" with **Re-run**. A synthesis-only re-run whose reader record is missing runs that reader again.

**When the saved verdict is stale.** The browser checks these against the live page and shows a banner naming each one that applies:

- the price has moved 5% or more from the as-of price, either way;
- the page's grade, or its failed and held checks, differ from the saved verdict line's, even inside that 5%: "Fair now; Good deal at $72 then";
- an expiry the put plan cites has passed;
- the put plan was priced on a chain from an earlier trading session, so its premiums have decayed since. A chain belongs to the session it was fetched in, or outside market hours to the last session that closed, by the market calendar in `src/data/marketHours.ts`; it turns stale when the next session opens. So Friday's 15:30 ET chain stays current through the weekend and Monday's pre-open, and is stale from Monday's 09:30 ET open;
- a setting the fingerprint covers differs from the current settings (`settingsFingerprint`, "The Recent list"): the hurdle rate, the margin of safety, or a DCF edit for this symbol. So changing the DCF growth from 7% to 3% marks a verdict whose Great-deal line was $48 stale once the recomputed line is $39. The daily Claude limit isn't one: it isn't sent with the analyze request, and the server ignores it if it is;
- a reader's inputs have changed: a new 10-K, 10-Q, proxy, transcript or earnings release; an 8-K carrying one of the governance reader's nine items (above); a new shelf or 424B5 supplement; or an SEC comment letter. An 8-K with only other items doesn't count;
- the verdict is 7 days old.

**How a stale verdict is shown.** It stays visible under its banner, with every figure labeled "at $X on {date}". Its figures were checked against its own snapshot, not against today's numbers. A **Re-run** button sends `mode: 'full'`: the server runs the readers that need it (above) and then the synthesis, which is the only call when no reader needs one. Nothing re-runs by itself (decision 31).

**Reproducible numbers.** The Monte Carlo range (Phase 3) is seeded from the symbol, the latest accession and the as-of date, taken as the ET session date, not the UTC date, so the same inputs give the same range, and a saved verdict's figures still match on re-check.

### Analyze runs: one at a time per symbol

A run takes a Redis lease before spending anything (R6):

- **Take:** `SET stocks:analyze:lease:v1:{symbol} {startedAt}:{token} NX EX 900`, where `startedAt` is the epoch milliseconds and the token is a random UUID. 900 s is longer than the 780 s `maxDuration`, so a live run never loses its lease.
- **Renew:** none. A run is bounded by `maxDuration`.
- **Release:** deleted only if the stored value still equals the run's own `{startedAt}:{token}`, checked in a Lua script, as `api/_lib/uw-concurrency.ts` does its acquire. A slow run can't delete a later run's lease.
- **Expire:** if the function dies, the key expires 900 s after it was taken, and a new run may start.
- **Fail:** closed. If Redis errors, the analyze request returns 503 rather than risk two $2–4 runs.
- **A second caller** gets 409 `analyze_running` with the start time read from the stored value, and the browser polls `/api/stocks/analysis` (see Fetching).

**The run finishes whatever the browser does.** The handler awaits the whole pipeline and stores the result before returning. Writes to a response the client has closed are skipped. A test aborts the client mid-stream and asserts the R2 write still happens.

**What the browser is told,** each answer told apart by its `error` field: 409 `analyze_running` (another run holds the lease, with its start time); 409 `inputs_changed` ("Claude pipeline"); 429 `claude_daily_limit` (decision 34); 429 for the rate limit; 503 when Redis can't be read. The run's start is the server's `startedAt`, never the browser's clock: the stream's first line carries it, and while a lease is held `/api/stocks/analysis` answers `running: { startedAt }`. That endpoint reads the lease before the pointer, so a run that finishes between the two reads still shows as landed. When the stream drops, or the owner comes back to a closed tab, the browser polls `/api/stocks/analysis` every 5 s until it holds a synthesis whose `runAt` is at or after that `startedAt`. If the lease is gone and no such record exists, it shows "The run failed" with **Re-run**, never an older verdict as the new one. This poll isn't gated on `marketOpen`, an exception to the polling rule (CLAUDE.md): only a run the owner started begins it, and the lease ends it within 15 minutes.

The analyze button shows today's Claude spend and the limit ("Today: $12.40 of $25"), which `/api/stocks/analysis` returns, so the limit isn't learned only from a 429.

### The ML and universe pipeline (`ml/`, `nightly/`, R2)

- **Where it runs.**
  - The one-time historical builds run on the dev box from `ml/` (`ml/.venv`).
  - The recurring steps are one weekly `stocks` step in the `nightly/` Railway cron. It runs after the Full Tape steps and with a time budget, so it can't delay them.
  - Its files fall under nightly's watch paths and push windows (CLAUDE.md, Deployment).
  - **Every file the step adds from outside `nightly/` goes into the image's file list.** That includes `rule.json`, `thresholds.json` and their fixtures. The list has six places that change together, listed in the header of `nightly/Dockerfile`.
  - The step needs `FMP_API_KEY` and `SEC_USER_AGENT` set on the Railway `nightly` service as well as on Vercel.
- **CI.** Each parity test's pytest half runs in the CI job that owns its Python, so a JSON edit runs it:
  - The flag scorecard lives in `ml/`, so the `ml` job's path filter in `.github/workflows/ci.yml` gains `src/utils/stocks/flags/**` (Phase 2).
  - The universe rule's Python lives in the `nightly` step, so the `nightly` job's filter gains `src/utils/stocks/universe/**` (Phase 2).
- **The EDGAR as-filed panel** (Phase 7):
  - DuckDB over the SEC Financial Statement Data Sets (quarterly zips, 2009 Q1 onward), keyed by CIK and `filed` date, filtered by the universe rule.
  - It's the honest source for anything tested on history (licensing section).
  - It feeds the flag scorecard, base rates and sector percentiles.
  - The weekly step adds a new quarter when the SEC posts it and publishes small lookup tables to R2 (`stocks/panel/`).
- **Universe prices** (Phases 7 and 8): FMP per-symbol daily history for the current universe, read by the weekly step and reduced to percentile tables and fitted coefficients (`stocks/universe/`). The raw rows are discarded (Licensing). Because the list is today's universe, it leaves out companies that died, and every output says so.
- **Free outside data:**
  - **Ken French's breakpoint files:** NYSE percentiles for size, book-to-market, operating profitability, investment, E/P, CF/P, D/P and prior returns, which give approximate universe percentiles without prices.
  - **EDGAR `frames`:** one accounting concept for every filer in one period, which gives single-period medians by industry.

  The catalog's "Rows that need the whole universe" says which rows use which.

- **A lookup reads those tables from R2.** No ML runs in the lookup path except the volatility forecast (Phase 8), which is milliseconds of TypeScript on the ticker's own bars with coefficients read from R2.
- **Sector percentiles before Phase 7:** computed in the browser from the peer set, labeled "vs N peers".

### Flags: one definition, tested before they're trusted

- **One definition.** Flag thresholds live once, in `src/utils/stocks/flags/thresholds.json`. The TypeScript engine and the Python scorecard in `ml/` both read it.
- **A parity test.** A shared fixture of cases with expected results (`src/utils/stocks/flags/cases.json`) runs in both vitest and pytest, so the scorecard tests the same flags the page shows.
- **Labels before and after Phase 7.**
  - From Phase 2 until Phase 7, each flag shows "untested" beside it.
  - From Phase 7, each flag shows its measured result with an interval, or is greyed out when there's no measurable lift.
- **Published factors** (catalog groups 22 and 24) show their verdict word (Held, Weaker, Gone) beside them and are never summed into a score. Claude receives the verdict words, so it can't present a "Gone" effect as a reason to buy.

## Phases

Each phase ships on its own and leaves the page working. File lists name the main files; tests go beside each. The implementation plan (writing-plans) splits phases into tasks of about five files.

### Phase 0: probes and measurements (no product code)

Scripts under `scripts/` named `_probe-stocks-*.ts`, run with `npx tsx` as the existing probes are, each printing counts and shapes, never keys. Results go in an "As found" section of this spec.

**Before Phase 0:** the owner adds `SEC_USER_AGENT` (a name and a contact email) to `.env.local` for the EDGAR probe. Claude doesn't edit `.env` files. Vercel gets it when Phase 1 starts.

1. **FMP, with the free Basic key** (Basic covers about 87 symbols and 5 years, mostly large US companies):
   - The response shape of every endpoint the lookup uses, on symbols Basic covers.
   - How zeros, nulls and semi-annual reporters look.
   - The ADR fields and the ADR ratio, if Basic covers an ADR.
   - Anything Basic can't reach waits for Phase 1a, after Ultimate is bought (see "Probes in 1a"). That includes the universe test set, whose oddball symbols Basic is unlikely to cover, plus transcripts and 13F, which are Ultimate-only.
2. **UW and Schwab with the live keys**, one call each:
   - The fields `in-house-sources.md` lists as unprobed: chains with greeks, IV rank, term structure, historical skew, short interest and float, borrow fee.
   - The `x-uw-*` usage headers.
   - Each vendor's symbol form for `BRK-B` and `BF-B`.
   - The UW endpoint that lists optionable underlyings, for the universe list's `optionable` column.
   - Each of the catalog's 13 "UW calls per lookup" paths, which come from research notes and are unprobed.
3. **EDGAR on 10 filers** (a mega-cap, a bank, an insurer, a REIT, a utility, an energy producer, a software company, a retailer, a recent IPO, a 40-F filer):
   - `submissions` and `FilingSummary.xml` R-files.
   - Item extraction for 1, 1A, 7, 7A, 8 and 9A.
   - The parity-check tags.
   - The time zone of `submissions`' `acceptanceDateTime`, against a filing index page's "Accepted" time. Until then it's `unverified`, and nothing compares it with an FMP time.
   - Paging a large filer's `filings.files` (JPMorgan) for the `submissions` projection.
4. **Claude:**
   - The six readers and the synthesis on three filings, logging `usage` per call.
   - One call confirming that forced `tool_choice` returns a 400.
   - One call with `output_config.format` and `fallbacks` together.
5. **Ken French's data library:** the breakpoint file layout and its terms of use.
6. **The IV channels' volume** is measured in Phase 6a, on production, never from the dev box. One UW token connected from two machines drops production's sockets.

### Phase 1: the tab and the core numbers

Ultimate is bought, and the owner sets `SEC_USER_AGENT` on Vercel, when Phase 1 starts.

| Part | What                                                                                                                                                                                                                             | Main files                                                                                                                                                                                                                                                  |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1a   | Probes in 1a (below); FMP client, symbol map, EDGAR `submissions` and the shared EDGAR limiter, env vars                                                                                                                         | `api/_lib/stocks/fmp-client.ts`, `symbols.ts`, `edgar-client.ts`, `edgar-rate.ts`; `api/_lib/env.ts`, `docs/ENVIRONMENT.md`, `.env.example`                                                                                                                 |
| 1b   | Universe rule and statement normalization; the JSON-import scope test                                                                                                                                                            | `api/_lib/stocks/security.ts`, `statements.ts`, `src/utils/stocks/types.ts`, `src/utils/stocks/universe/rule.json`, `cases.json`                                                                                                                            |
| 1c   | The engine for building blocks B1–B17, valuation multiples, quality and profitability, growth, financial-strength basics, own-history percentiles                                                                                | `src/utils/stocks/metrics/*.ts`, `compute.ts`                                                                                                                                                                                                               |
| 1d   | Lookup, quote, Recent and settings endpoints (with the Recent write), raw cache, rates, `r2GetObject` (its first reader is the raw cache), botid entries, the purge script. Owner action: the R2 lifecycle rule on `stocks/raw/` | `api/stocks/lookup.ts`, `api/stocks/quote.ts`, `api/stocks/recent.ts`, `api/stocks/settings.ts`, `api/_lib/stocks/raw-cache.ts`, `recent.ts`, `settings-store.ts`, `rates.ts`, `market.ts`, `api/_lib/r2.ts`, `src/main.tsx`, `scripts/stocks-purge-fmp.ts` |
| 1e   | The view shell: hash route, owner-only toggle, lazy view, hooks                                                                                                                                                                  | `src/hooks/useViewMode.ts`, `src/components/ViewToggle.tsx`, `src/App.tsx`, `src/components/Stocks/StocksView.tsx`, `src/hooks/useStockLookup.ts`, `useStockQuote.ts`, `useStockSettings.ts`                                                                |
| 1f   | Lookup box with its Recent row and History panel, header, Summary and Data tabs, metric drawer, the states including "not built yet", settings menu                                                                              | `src/components/Stocks/*`, `src/hooks/useRecentLookups.ts`                                                                                                                                                                                                  |

Several parts list more than five main files. The implementation plan splits them further.

**Probes in 1a** (scripts as in Phase 0, results added to "As found" before 1b starts; the FMP probes run once Ultimate is bought, the SEC-only ones as soon as 1a's EDGAR client lands, before the purchase):

- **The universe test set**, recording which field catches each: SPY (ETF), an ETN, a baby bond, ARCC (BDC, blank SIC), a closed-end fund, a SPAC, a royalty trust, an MLP, a preferred, a warrant, TD (40-F filer reporting in CAD), ENB (10-K filer reporting in CAD), SHOP (10-K filer reporting in USD whose last 40-F was in 2024: refused as a recent switcher), MDT (incorporated in Ireland, 10-K filer for years: accepted), TSM (ADR), a recent IPO, a recent spin-off.
- **The split rule** on NVDA, AAPL and WMT, and the `/dividends` adjustment on NVDA.
- **The `/dividends` record** (catalog 7.29 to 7.32): how far back it reaches on a long payer (KO), the `frequency` values it uses (a monthly payer, O; a special dividend, COST's of December 2023), and how often `declarationDate` and `recordDate` are empty.
- **A stock dividend** (TR or CBSH): does `/splits` list it, with what `splitType`, and are old records restated?
- **FMP's share basis** for BRK-B and GOOGL ("Share classes").
- **The company screener's** path and filters (peers).
- **Transcripts and 13F.**
- **One EDGAR request from a Vercel preview deployment** of 1a's `edgar-client.ts`, because SEC may treat cloud IPs differently from the dev box. It needs deployed code, so it can't run in Phase 0.

**Tests:**

- The endpoints' request and response shapes; the owner guard (a guest and a public visitor get 401 or 403); the in-handler rate limit.
- The Recent list: only an `ok` lookup adds an entry; a 501st symbol pushes out the oldest; a repeat moves to the front with no duplicate; a remove takes the symbol out of both keys, a second remove answers `removed: false`, and a refused remove puts the entry back; the panel's search matches ticker or name; the FMP purge deletes the names hash and keeps the sorted set, whose entries then read with their tickers as names; the write is one script call, so two lookups at once can't drop the newer one; no keys yet reads as an empty list; a failed Redis write leaves the lookup's answer as it was; a failed read answers 503, and the row keeps this visit's lookups and says the rest are unavailable.
- The settings: with no key, the read gives the defaults and `stored: false`; a write changes one field and answers with the whole set, so a hurdle change on one device leaves a margin change from another in place; a value outside its bounds is a 400 and writes nothing; a failed save puts the field back and says so; a read that started before a save can't undo it; a failed read keeps the browser's copy and locks editing; the page reads again when it comes back into view; no figure is computed before the first read has answered.
- The universe rule, as a table of the 1a test set (`cases.json`).
- The refetch rule: a filing in `submissions` that FMP hasn't posted, then has; a 52-week fiscal period ending a few days off FMP's date (no refetch); a split after `fetchedAt`; a split announced for a later date (ignored).
- The `submissions` projection: a filer whose 24 months span `recent` and a `filings.files` page (36 months from Phase 2).
- The failure split: a statement fetch failure fails the lookup; an insider-trades failure leaves its rows `unavailable` and the rest of the page working.
- The universe rule's currency step for a recent IPO with no statements.
- The recent-switcher rule: a 40-F 4 years ago refuses; a 40-F 6 years ago passes; a US-incorporated filer skips the 5-year read.
- The hooks' state transitions.
- The metric tables.
- The toggle hidden for a guest: a unit test with `vi.mock` of `src/utils/auth`. E2E can't cover it, because `getAccessMode()` returns `'owner'` whenever `import.meta.env.DEV` and Playwright runs the dev server (`e2e/tracker.spec.ts` notes this).
- E2E, owner path: a lookup renders; an ETF is refused.

### Phase 2: the full catalog

- **The remaining catalog groups:**
  - forensic scores with components, and the red-flag checklist (labeled "untested")
  - capital allocation
  - dividends: against the Treasury curve, and the payment record, growth, coverage, stress and scores, with the Dividend tab's dashboard, and the yield against SPY's, from SPY's own `/dividends` record beside the `benchmarks` closes (catalog group 7, with the exceptions its phase line lists)
  - risk
  - ownership (FMP insider and 13F; UW short interest and borrow)
  - earnings news against the company's own past (catalog group 20): first-filed values from `companyfacts`, never FMP's `/earnings` figures. The event session is the higher-volume one of two candidates: the session of the 8-K Item 2.02's acceptance, and the next. An 8-K may be filed hours after the release, and up to four business days later. FMP's `/earnings` `date`, an announcement date and not analyst data, bounds the choice: when the 8-K is accepted more than one session after it, the candidates become FMP's date's session and the next. With no FMP date the acceptance rule stands, labeled "event date from the 8-K filing only"
  - earnings attributes over ten years (catalog group 21), labeled "on restated figures" until Phase 7
  - context: sector packs, macro (with the added FRED series), entry timing, factor exposures and seasonality, with verdict words
- **Plumbing:** the rest of `edgar-client.ts`, `edgar-check.ts`, 8-K item flags, the flag thresholds file and its fixture, and the CI `ml` path filter. The `submissions` projection widens from 24 to 36 months for the flags' three-year counts (catalog 17.24, 17.26). The 10-K cover's error-correction box is read for the quiet-correction flag (decision 33, catalog 16.6 and 17.25).
- **The universe list:** the weekly `nightly` `stocks` step that writes `tickers.json` ("The universe rule"), with its pytest parity half and the CI `nightly` path filter. The peer filter and the recent-switcher check switch to it.
- **Main files:** `src/utils/stocks/metrics/*`, `src/utils/stocks/flags/*`, `api/_lib/stocks/edgar-client.ts`, `edgar-check.ts`, the remaining tab components.

### Phase 3: intrinsic value and the entry price (Owner reads)

- DCF with adjustable inputs, run in the browser. Each symbol's DCF edits are saved on the server as its `dcf:{symbol}` field (decision 17, "Settings and constants"), holding only the inputs the owner changed.
- **The DCF's growth paths** (catalog 2.24): each starts at one of the company's own growth rates (the base the lowest of the TTM, 3- and 5-year rates, the bull the highest), capped at 20% a year (decision 23), and fades to the terminal rate by year 10. A capped path says so beside its value ("start capped at 20%; its history: 45%"), and a capped company is at least High tier.
- **Reverse DCF:** the growth the price needs, against the 5- and 10-year record.
- **Leases as reported** (catalog 2.6): operating-lease rent is already inside EBIT under US GAAP, so the equity bridge subtracts no operating-lease liability. Subtracting it as well would value a lease-heavy restaurant chain about 25% low.
- **Banks, insurers, and the lenders and brokers among other financials** (catalog §18), where the DCF doesn't apply: the base value is the catalog's 2.11 run on scenario ROE paths (bear, base and bull from the TTM ROE and its 3- and 5-year medians), and the entry target and the put grid's pass/fail read it. A default, confirmed at the owner read, which also settles whether a one-year TTM spike may set the bull (catalog Appendix C item 7). No ROE cap (owner, 2026-12-23). The uncertainty tier is at least Medium, and High when a book-risk check fails (decision 26).
- **REITs** (catalog §18 and 10.19), where neither the DCF nor GAAP earnings apply: the base value is 10.19's. AFFO per share grows on three paths from the REIT's own FFO-per-share history (bear, base and bull from the TTM growth and its 3- and 5-year rates; the base takes the lower of the 3- and 5-year rates, and with either missing, the lowest rate it has, owner, 2026-12-22; it often matches the bear, and the page then says "bear and base start at the same rate"), each starting at its rate capped at 20% a year (owner, 2026-12-22) and fading in a straight line to the terminal rate by year 10 as the DCF's growth path does, then a terminal value, all at the cost of equity. The entry target, the put grid's pass/fail, the scenario range and the Monte Carlo read it. A REIT whose path the cap lowered is at least High tier (catalog 2.23; owner, 2026-12-22), since its capped growth draws lose their spread.
  - Its expected return (catalog 2.16) is the dividend yield plus the base path's growth averaged over 5 years, with no multiple change (owner, 2026-12-22), built here with the other valuation rows, on FFO from Phase 2.
  - Until Phase 5 brings the company's AFFO, they show n/a, and a REIT that reports no AFFO (only FFO or core FFO) keeps n/a from Phase 5: "the company reports no AFFO" (owner, 2026-12-22). The method table's FFO version, labeled "on FFO: upkeep spending not taken out, reads high", sets no price.
  - From Phase 5, NAV (10.21) joins the method table as a cross-check.
  - The base value is a default (owner, 2026-12-22; the fade and its 20% cap chosen the same day), confirmed at the owner read.
- Earnings power value, dividend discount, residual income (financials), Graham (with his 1974 bond-yield form), Peter Lynch's fair value (catalog 2.27) and Dividend Radar's fair-value band (2.28).
- **The one-stage forms** (justified P/E, P/B, P/TBV and P/S, and the Gordon dividend discount): growth capped at the 10-year Treasury yield (decision 24), so with the cost of equity's floor (catalog 2.1) the rate less growth never falls under 3 points.
- **Weiss's yield bands** (catalog 7.40), read with the yield-reversion price (7.7) as cross-checks on the value.
- The scenario range, the sensitivity grid, the seeded Monte Carlo range.
- **The deal grade** (decision 18; catalog 2.23): five steps from today's price against the base value, the lines from the uncertainty tier's discount and premium: Great deal at or below the discount, Good deal to half of it, Fair to half the premium, Pricey to the premium, Expensive above. The halfway lines are a default, confirmed at the owner read. Beside it, the expected return against the hurdle; under it, for a dividend payer, the income line (decision 25). When the return is under the hurdle, "fails your hurdle: 8.9% a year vs your 10% · meets it up to $64.20" sits beside the grade on the same line (decisions 22 and 35); from Phase 5 the readers' going-concern, material-weakness and restatement findings join it the same way. Code builds the line in `verdictLine` (`src/utils/stocks/valuation/verdict-line.ts`), and the Call box shows the same line (decision 30). The entry target (2.15) is the Great-deal line, and the put grid judges strikes against it.
- **Fee businesses whose balance sheet has no current assets** (catalog §18; owner, 2026-12-22): ROIC and the DCF's sales-to-capital divide by invested capital from the financing side (B14: debt plus equity, less excess cash), which needs no current assets, labeled "capital from the financing side".
- Growth inputs come only from the company's own history and the reverse DCF (decision 5).
- **The equity risk premium** behind every discount rate (catalog 2.2): the implied premium from the S&P 500's trailing dividends plus buybacks, with the excess CAPE yield beside it.
  - Sources: Shiller's CAPE data and Damodaran's implied-premium workbook, which carries the S&P cash returns. Phase 3 opens both and reads their terms before building on them. They reach the engine as `StockInputs.erp` (`api/_lib/stocks/erp.ts`, R2 `stocks/erp/`, 7 days).
  - Until a source is in place, a fixed 5.0%, the middle of the usual 4.5–5.5% band, labeled "assumed". The owner confirms it, and the catalog's other Phase 3 defaults, at the Phase 3 owner read.
- **The hurdle price** (catalog 2.29, decision 35): in `verdictLine`'s missed-hurdle note, with the expected return on the grade's second line, and on the Value tab.
- **The price against today's deal lines** (catalog 2.30, decision 36): a `lightweight-charts` chart on the Value tab, with the day counts beside it as a table, which is also its accessible form. The lookup's `filings` gains every 10-K (with 10-KT) and 10-Q of the last 25 months for its markers: `keepRows` in `edgar-client.ts` keeps only the latest two 10-Ks until then, and a filer whose 10-K lands in late December can file three inside two years. A newer split in the split list refetches the long daily history as well as the statements (lookup flow step 3), and closes that still jump by the split factor across its date are restated by the jump test the share counts use ("Splits"), so a split FMP hasn't applied yet can't draw a false fall.
- **Since you last looked** (decision 37): the store and `PUT /api/stocks/seen`, the lookup's `lookedUpAt` and `lastSeen`, the Recent scripts' trim and remove of the two fields, the botid `protect` entry for the new endpoint, `dcfEditsFingerprint`, `useLastSeen` and the line under the header ("Since you last looked"). The live self-test that runs the Recent scripts on Redis (`scripts/stocks-recent-selftest.ts`, Phase 1) gains the seen script's cases.
- **Main files:** `src/utils/stocks/valuation/*`, `src/utils/stocks/settings.ts` (`dcfEditsFingerprint`, which Phase 5's `settingsFingerprint` builds on), the Value tab, `api/stocks/seen.ts`, `api/_lib/stocks/seen.ts`, `api/_lib/stocks/recent.ts`, `api/_lib/stocks/edgar-client.ts` (the 10-K rows), `api/stocks/lookup.ts`, `src/hooks/useLastSeen.ts`, `scripts/stocks-recent-selftest.ts`, `src/main.tsx`.

### Phase 4: options and the put plan (Owner reads)

- **The pricing function** with `r` (from `rates.ts`, interpolated to the expiry) and `q` (forward dividend yield). Its own tests and its own owner read.
- **Time and volatility.** T runs from the chain's as-of time to 16:00 ET on the expiry date, in 365-day years. σ is backed out of each option's mid with our `r` and `q`, never taken from the vendor, so the grid's odds don't move when Schwab lapses and UW fills in.
- **The put grid:** strikes × expiries from the Schwab chain, falling back to UW. It is computed at the chain's own spot and shows the chain's as-of time. **Refresh chain** refetches it through `/api/stocks/quote?chain=1` (see "Why both sides run the engine"). The chain request is bounded (`market.ts`); Phase 4 sizes its strike window by measuring a wide chain (e.g. TSLA's).
- **Each cell shows:**
  - premium
  - **premium yield minus the T-bill yield** (collateral earns nothing, decision 9)
  - basis if assigned against the value range
  - risk-neutral odds in the money and of touch, labeled "risk-neutral"
  - flags for an earnings date or ex-dividend date inside the expiry. A date not yet announced is labeled "projected" (ex-dividend) or "estimated" (FMP's earnings date)
- **Also:**
  - the ladder
  - the put sale against buying now
  - stress
  - early-assignment risk
- **Close or roll, and covered calls after assignment,** are typed what-ifs: the owner types the strike, expiry and premium, and nothing is stored (decision 3).
- **No "sell" signal from IV above realized alone.** For single stocks the evidence doesn't support it (`ml-ideas.md` R2: Carr and Wu; Gao, Xing and Zhang).
- **Main files:** `src/utils/stocks/options/*`, the Options tab.

### Phase 5: Claude reads the filings

- `/api/stocks/analyze` and `/api/stocks/analysis`, the lease, the saved records and the staleness checks.
- The lookup's inputs snapshot (`stocks/inputs/`, with its 2-day lifecycle rule as an owner action like Phase 1d's) and the new `inputsVersion`.
- The seven readers and the synthesis, with the three finding states, the extractions reaching `computeAll`, the code checks, the budgets and the daily limit (decision 34, its ⚙ field and Redis total).
- The filing checks join `verdictLine` (decision 30), the function Phase 3's headline already uses, and the Call box shows its line.
- Before Analyze, every reader-made check reads "not run" (decision 31).
- The Call box, and the Filings tab with findings grouped by section and quotes linked to the source, the held and unverified checks, and Claude's notes beside their rows.
- `runCachedAnthropicCall` gains `outputFormat`, beta `fallbacks`, a per-call deadline, `maxRetries: 0` and the record of which model answered, each an option `api/analyze.ts` doesn't set ("Fallbacks").
- **The first runs.** Phase 5's first Analyze runs (AAPL, JPM and O, as in Phase 0) measure what "Claude pipeline" leaves open: each reader's input size against its budget, the parallel time and rate-limit headroom, the synthesis's payload and cost, how FMP labels transcript speakers, and how many staff letters are PDFs. The owner also checks every phrase-hit label the readers gave in the Filings tab, above all each going-concern or material-weakness sentence labeled not a finding, since a wrong label passes the check (owner, 2026-12-23; "What a reader returns").
- **Owner reads:** the extractions that set a number (10.3, 10.8, 10.12, 10.19's AFFO, 10.21, 10.26 and 10.36), the code that turns findings into failed and held checks (decision 33, 7.15's bank signs, 10.12's tier floor), and `verdictLine`.
- The Recent list's verdicts (decisions 16 and 28): the pointer's added fields, the batch quote, the `symbols=` verdict read, and the stale marks in the row and the History panel.
- A bank's three filed-table cut signs (catalog 7.15: the CET1 cushion, bond losses, reserves against bad loans), which let a bank or lender's income line read Good (decision 27).
- A REIT's AFFO, read from its filings (catalog 7.20), which turns on its base value and entry price (Phase 3, catalog 10.19). The extraction is an owner read, as an input to the base value. It is the latest fiscal year's AFFO per share as reported, inside a verified quote, and code checks it against its own FFO per share for that year (catalog 10.19).
- The "since you last looked" line's analysis items (decision 37): `analysisRunAt` in the record, written once the saved-analysis read has answered or failed, and "your analysis is out of date" from the Call box's staleness code.
- **Main files:** `api/stocks/analyze.ts`, `api/stocks/analysis.ts`, `api/stocks/recent.ts`, `api/stocks/lookup.ts` (the snapshot write), `api/stocks/settings.ts` and `settings-store.ts` (the daily limit), `api/_lib/stocks/analysis/*`, `api/_lib/anthropic-call.ts`, `src/utils/stocks/valuation/verdict-line.ts`, `src/hooks/useStockAnalysis.ts`, `src/hooks/useRecentLookups.ts`, `src/components/Stocks/RecentList.tsx`, `src/components/Stocks/HistoryPanel.tsx`, the staleness code the Call box and the Recent row share, `settingsFingerprint` in `src/utils/stocks/settings.ts` (built on Phase 3's `dcfEditsFingerprint`), `scripts/stocks-purge-fmp.ts` (`stocks/inputs/`), `src/main.tsx` (the botid `protect` entries for the new endpoints), `vercel.json`.

### Phase 6: implied-volatility collection (combined with the SPX IV capture spec)

**What's known so far:**

- UW's websocket has all-ticker channels:
  - `interpolated_iv`: 9 fixed horizons, at most every ~5 s per ticker.
  - `iv_term_structure`: one message per changed expiry.
  - `risk_reversal_skew`: 25- and 10-delta. It is global only, sends large bursts about every 30 s from 04:00 to 16:00 ET, and UW drops frames a client can't keep up with.
- `stock_screener` is out. UW's page for it (`https://api.unusualwhales.com/docs/websocket/stock-screener.md`) says "Keep this channel on its own connection", and uw-stream already uses 9 of the 10 connections the token allows.
- All of uw-stream's shards feed one receive queue (`uw-stream/README.md`). So a burst on a shared shard can cost production's SPX frames.
- uw-stream uses 9 of UW's 10 sockets, and `Settings()` fails at boot past 10 (`uw-stream/README.md`). The SPX IV spec rejected a permanent 10th socket because "that sits exactly at UW's cap and leaves no headroom", and folds its own IV channels onto conn5.
- **Where there's room.** Every shard but one is within 3 channels of the 45 cap, and the SPX IV spec takes conn5's last free slots. The exception is conn6, which holds only `periscope:SPX` (`uw-stream/README.md`), so it has 44 free.
  - The existing rule (`Settings.channel_shards` in `uw-stream/src/config.py`) folds the global channels **as one group** into the first shard that fits them all.
  - Adding the three IV globals makes seven, and the only shard that fits seven is conn6. So "fold onto an existing shard" means conn6, beside Periscope, and today's four globals (`flow-alerts`, `off_lit_trades`, `futures_trades`, `futures_blocks`) move there from conn1 with them.
  - Per-ticker IV joins are different: today's rule gives each per-ticker family its own shard, which would open new sockets. They need the SPX IV spec's change that folds a small per-ticker family onto a shard with room.

**The universe list** (`tickers.json`) has been in place since Phase 2; 6b filters by it.

**6a, measure, on the 10th socket for one session only.**

- **Counting-only mode.** The 10th connection joins the three global channels and counts frames and bytes per channel. It drops them before the shared receive queue (today `Connector._connect_once` calls `put_nowait`), so nothing reaches the router.
- **Automatic exit.** It leaves by itself if the receive queue's depth or the process's CPU passes a set level.
- **Timing.** It runs for one session, pushed after 15:00 CT the day before (CLAUDE.md), and the owner is told before it runs.
- **It ends.** After the session the 10th socket is released. 6a only measures; it doesn't decide where 6b lives.

**6b, capture.** 6a's numbers decide where the capture lives:

- **Light enough** (the receive queue's depth and CPU stay inside the levels the SPX feeds tolerate): the three global channels fold onto conn6 by the existing rule (above) and take **the normal path**, receive queue → router → handler, like every other channel.
  - Periscope has no replay and no backfill, so it gets a guard: for the first week, the share of Periscope snapshots marked complete (`ws_periscope_snapshots.complete`) must be no lower than the week before. If it drops, the IV globals come off and 6b falls back to "too heavy".
- **Too heavy:** per-ticker `interpolated_iv` and `iv_term_structure` joins for a capped list on conn6's spare room: 44 slots, so 22 names with both channels. Skew then has no source, because `risk_reversal_skew` is global only.
- **Never a permanent 10th socket** (decision 14).

**What 6b does with the frames:**

- **The handler** keeps the latest value per (ticker, horizon or expiry, delta) in memory. It filters by `tickers.json`, read from R2 at start and once a day, plus the index tickers the SPX spec needs.
- **Writes:** today's R2 snapshot (`iv-daily/{date}/…jsonl.gz`) is overwritten every 30 minutes, with a final write at 15:20 CT. Nothing goes to Neon.
- **On a restart,** the handler reloads today's last snapshot from R2, so a redeploy loses at most 30 minutes.

**6c, backfill `interpolated-iv` only.**

- **Why only that endpoint:** term structure and skew are collected going forward only.
- **The runner:** a one-time script, `scripts/backfill-stocks-iv.ts`, run from the dev box. REST from the dev box is safe; only the websocket token is limited to one machine.
- **Rows land** in R2 `iv-daily/{date}/…` in 6b's format, marked `source: 'rest-backfill'`, so history and live capture read the same way.
- **Which names:** the 500 largest optionable names by market cap in `tickers.json`.
- **Size:** about 500 names × about 730 days is about 365,000 calls.
- **Pacing.**
  - It calls through `uwFetch`, so it shares two account-wide budgets with every cron: the 3-in-flight semaphore, and the per-minute budget (`UW_PER_MINUTE_CAP = 2000` in `api/_lib/uw-rate-limit.ts`). That budget throws as soon as it's spent.
  - At UW's ~52 ms per call, 3 in flight would run about 3,400 calls a minute and spend it every minute, so crons would throw.
  - The script paces itself to **500 calls a minute**, a quarter of the budget.
  - It runs only **00:00–05:30 UTC**: 18:00–23:30 CT in winter (CST), 19:00–00:30 CT in summer (CDT). It writes only to R2, so Neon's overnight sleep doesn't matter. Before the first run, the builder confirms from `vercel.json` that no UW cron is scheduled in that window. Crons that call `uwFetch` outside market hours include `reconcile-greek-flow-etf` (22:00 UTC), `fetch-market-internals` (22:30 UTC) and `backfill-futures-gaps` (06:00 and 12:00 UTC).
  - That's about 165,000 calls a night, so three nights in all.
  - It is resumable from a progress marker in R2.
  - Phase 0's usage headers confirm there's no daily cap in the way.
- **The window:** a probe on 2026-12-16 found AAPL `interpolated-iv` (with an IV percentile) and `volatility/term-structure` for every date tried from 2024-12-16 to 2026-12-15. 2023-12-15 returned 403 "the earliest date currently available to this token is 2024-01-19". Whether that window rolls forward daily is unverified; re-probe on another day.
- CLAUDE.md allows REST to fill history after the fact.

**Combined with `2026-12-11-uw-iv-capture-and-gexbot-strike-reader.md`:**

- That spec is still a draft awaiting the owner's go-ahead. It plans per-ticker `iv_term_structure:SPX`, `iv_term_structure:SPXW` (on trial) and `interpolated_iv:SPX`, written to Neon each minute.
- The global channels also carry SPX. So the two specs should share one handler: SPX rows go to that spec's Neon tables, and every universe ticker goes to the R2 snapshot.
- Amend that spec when this phase starts, and keep its silence alarm and its A5 checks.
- Whether `SPXW` arrives on the global channel is one of that spec's open trials.

### Phase 7: the as-filed panel, the flag scorecard and base rates

- **The panel:** see "The ML and universe pipeline".
- **The flag scorecard (`ml-ideas.md` R1):**
  - For each catalog flag, computed as first filed, count how often it fired and what followed.
  - The outcomes are fact events from EDGAR: a dividend cut, 8-K 1.03, a forced delisting (8-K 3.01, Form 25), 8-K 4.02, going-concern language.
  - Shown with Wilson intervals and Benjamini–Hochberg across all flag–outcome pairs.
  - The thresholds in `thresholds.json` are frozen before the first run, and a re-tuned threshold is tested only on later years.
  - A flag with no measurable lift is greyed out on the page.
- **Base rates (R3):** for the reverse DCF's required growth, "of N similar firms since 2010, X% achieved it", with an interval, counting acquired and failed firms as outcomes. It uses a point-in-time guard like the `date < targetDate` filter in `api/_lib/analog-range-forecast.ts`.
- **Sector percentiles** move from peers to the panel, `frames`, the French breakpoints and the universe tables, per the catalog's "Rows that need the whole universe".
- **Claude labeling, one-off:**
  - Labels where the structured data lacks them: 8-K 4.02 and dividend actions, and going-concern language in 10-K audit reports.
  - Estimated a few hundred dollars at batch prices (`ml-ideas.md` §3).
  - Measured on 20 filings before spending.

### Phase 8: the volatility forecast and real-world odds (Owner reads)

- **Where:** `src/utils/stocks/forecast/` (owner reads). The real-world columns of the put grid (catalog 13.5, 13.6, 13.24) stay in `options/` and read the forecast from there.
- **The forecast:** a HAR forecast of 30-day realized volatility from the ticker's own daily bars, shrunk toward pooled coefficients, with a conformal band.
- **The pooled fit:**
  - Data: the universe price panel (FMP per-symbol daily history for the current universe, optionable names with a market cap of $1B or more, about 1,500, a count not yet checked).
  - Where: fitted by the weekly nightly step.
  - Output: coefficients and calibration published to R2.
  - It leaves out companies that died, so the pooled tail understates failure, and the page says so.
- **Real-world odds** that the put finishes in the money or is touched, beside the risk-neutral odds. They come from block-resampled own returns scaled to the forecast, with the pooled peer tail mixed in. Seeded, like the Monte Carlo.
- **The fill odds** for a limit buy at the entry price within N trading days.
- **Validation against IV** waits on Phase 6's history.

### Phase 9: exchange-listed ADRs and foreign filers

- **Universe:** ADRs, directly listed 20-F and 40-F filers (decision 13), recent switchers to the 10-K (decision 15; SHOP), and 10-K filers that report in another currency (ENB). OTC ADRs stay refused.
- **The path branches on the annual form**, because each form carries different inputs:
  - **10-K in another currency** (ENB): the full Phase 1–8 path plus currency conversion.
  - **20-F** (most ADRs): IFRS line mapping and semi-annual reporting. Events come on 6-K, which carries no item codes, so the 8-K item flags and the governance reader's item list don't apply and the reader reads 6-K text instead. No Form 4 and no proxy. The readers read the 20-F's items: 3.D (risk factors), 4 (the business), 5 (the operating review) and 18 (the financial statements).
  - **40-F** (Canadian companies under the multijurisdictional system): the annual report, statements and MD&A are exhibits to the 40-F, so the readers read the exhibits. Events come on 6-K. No Form 4.
- **Data handling:**
  - The ADR ratio applied to every per-share figure. A test fixture with a known ratio fails a P/E off by that ratio.
  - Currency: each statement figure converted at its period's rate (see "Currency").
- **Dividends:**
  - Dividend yield shown **after the home country's treaty withholding**, from a country table: one number, with no account-type setting (decision 10).
  - The table applies to the Phase 9 universe only. Long-time 10-K filers incorporated abroad, accepted before Phase 9 (decision 15: Medtronic, Accenture, Linde), show pre-tax yields like US companies.
  - A depositary-fee note for ADRs.
- **Coverage:**
  - A "fewer checks available" label naming what the filer's form type lacks (above).
  - The EDGAR-trained flags print "not covered" (`ml-ideas.md` §1.8).

### Later, each if it earns its place (`ml-ideas.md` ranks 4–13)

- A dividend-cut hazard model, kept only if it beats "a loss year or payout above 100%".
- Text-based peers from 10-K Item 1.
- A peer-implied multiple, shown as context, never as "fair value".
- A filing-change score.
- An earnings-direction model.
- A distress hazard model.
- Insider trades split into routine and opportunistic, as a rule.
- Anomaly checks of FMP against EDGAR.
- Earnings-move statistics.

## Data dependencies

| Kind          | Item                                                                                                                                                                                                                              | Status                                                                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Env var       | `FMP_API_KEY`                                                                                                                                                                                                                     | New, Phase 1. Owner buys Ultimate when Phase 1 starts                                                                                                                                             |
| Env var       | `SEC_USER_AGENT`                                                                                                                                                                                                                  | New, Phase 1. The owner supplies the value: a name and a contact email                                                                                                                            |
| Env var       | `FRED_API_KEY`, `UW_API_KEY`, `ANTHROPIC_API_KEY`, Schwab, R2, Upstash                                                                                                                                                            | Exist                                                                                                                                                                                             |
| Neon          | none                                                                                                                                                                                                                              | No migration in Phases 1–9                                                                                                                                                                        |
| R2            | `stocks/raw/`, `stocks/inputs/` (Phase 5), `stocks/filings/`, `stocks/analysis/`, `stocks/panel/`, `stocks/universe/`, `stocks/macro/`, `stocks/french/`, `stocks/erp/`, `iv-daily/`                                              | New prefixes. Add them to the `r2-storage` skill's key layout                                                                                                                                     |
| Redis         | `stocks:*`, and `prefs:stocks:v1` (the settings, outside the purge's reach)                                                                                                                                                       | New namespace                                                                                                                                                                                     |
| External APIs | FMP stable API; SEC `data.sec.gov` (`submissions`, `companyfacts`, `frames`) and `www.sec.gov/Archives`; SEC Financial Statement Data Sets; FRED; Ken French's data library; UW REST and websocket; Schwab market data; Anthropic | Phase 3 adds Shiller's CAPE data and Damodaran's implied-premium workbook (the equity risk premium), each after reading its terms                                                                 |
| Vercel        | `vercel.json` `maxDuration` for `api/stocks/analyze.ts`                                                                                                                                                                           | 780, as `api/analyze.ts`                                                                                                                                                                          |
| Railway       | `nightly/` weekly `stocks` step (from Phase 2: the universe list; then Phases 7, 8); uw-stream IV handler (Phase 6)                                                                                                               | Pushed after 15:00 CT, outside nightly's run window. `FMP_API_KEY` and `SEC_USER_AGENT` set on the `nightly` service; new image files added in the six places `nightly/Dockerfile`'s header lists |
| R2 lifecycle  | Delete `stocks/raw/` objects after 2 days, and from Phase 5 `stocks/inputs/` objects                                                                                                                                              | Phase 1d (and Phase 5 for `stocks/inputs/`): a one-time S3-API script, or an owner action in the Cloudflare dashboard if the token can't set it                                                   |
| CI            | The `ml` job's path filter gains `src/utils/stocks/flags/**`; the `nightly` job's gains `src/utils/stocks/universe/**` (`.github/workflows/ci.yml`)                                                                               | Phase 2                                                                                                                                                                                           |

## Settings and constants

Defaults, editable in the view's ⚙ menu, kept on the server (decision 17) and sent with each analyze request:

- **Hurdle rate** 10% a year, between 1% and 30%.
- **Margin of safety:** none of your own by default, so the entry target takes the company's uncertainty tier (catalog 2.23; decision 19). Set one, between 0% and 75%, to override the tier; clearing it returns to the tier.
- **DCF inputs**, per symbol (Phase 3). A DCF edit stores only the inputs the owner changed, never a figure read from FMP.
- **Daily Claude limit** $25, between $5 and $200 (Phase 5, decision 34). It isn't sent with the analyze request: the server reads it from the store.

**How they are kept.**

- **Where.** One Redis hash, `prefs:stocks:v1`, with no expiry: a field each for `hurdleRate` and `marginOfSafety`, from Phase 3 a `dcf:{symbol}` field for each symbol with DCF edits, and from Phase 5 `claudeDailyLimit`. It sits outside `stocks:*`, so the licence purge leaves it alone: it holds only the owner's own inputs. No Neon (Constraints).
  - Every read and write goes through `limiterRedis`, so a hung Redis gives up within 1.5 s. The page waits on the first read, and the default client's retries took about 64 s to give up in the 2026-09-29 outage (`api/_lib/redis.ts`).
- **The read.** `GET /api/stocks/settings` reads the hash with one `HGETALL` and returns `{ settings, stored }`. A setting never saved takes its default, and `stored: false` says none has been saved. Upstash's client returns `null`, not `{}`, for a missing key, and parses only whole numbers back into numbers (`"0"` arrives as 0, `"0.12"` stays a string), so the read accepts a number or its string. A stored value outside its bounds takes the default and is logged. A Redis error answers 503 `{ error: 'settings_unavailable' }`.
- **The write.** `PUT /api/stocks/settings` changes one setting: `{ field: 'hurdleRate' | 'marginOfSafety' | 'claudeDailyLimit', value }` (the last from Phase 5) (a `marginOfSafety` of `null` clears the override, an `HDEL`), and from Phase 3 `{ field: 'dcf', symbol, value }`, where `value: null` removes that symbol's edits. It writes that one field (`HSET`, or `HDEL` for a removal) and reads the whole set back in the same request (one `MULTI` transaction), so a save that landed is never answered as failed because its read-back failed. It answers with that set, as the GET does. A value outside its bounds, or any other body, is a 400 and writes nothing.
  - One field per write means a change made on the phone never overwrites a different setting changed on the desktop. For the same setting, the later write wins.
- **In the browser.** `useStockSettings` reads the settings when the view opens and again each time the page comes back into view (`visibilitychange`), so a change made on one device shows when the other is picked up. Every answer that carries the whole set, from a read or a save, is kept in `localStorage` as the browser's copy. A copy that doesn't have the settings' shape counts as no copy.
  - The page computes no figure until the first read has answered or failed, and a read with no answer after 5 s counts as failed. The read runs alongside the lookup, which takes far longer, so it costs no wait in practice, and an entry price never jumps when the server's copy lands. If the lookup answers first, the view keeps showing the lookup's progress until the settings answer. Meanwhile the ⚙ menu's fields are disabled and it says "Loading settings".
  - Only that first read holds the page back. A later read (the page coming back into view, or Retry) keeps the settings in use until it answers. An answer with the same values changes nothing, so coming back to the tab doesn't recompute the page.
  - A change shows at once and is saved in the background. Saves go to the server one at a time, in the order made: a change made while one is in flight waits its turn, and a later change to the same setting replaces a waiting one. The page uses the server's last answer with any pending change (in flight or waiting) on top. Leaving the view or closing the tab doesn't drop a pending change: the queue lives outside the view, and each save is sent so the browser finishes it after the page goes.
  - If a save fails, that setting goes back to the server's last answer, unless a newer change to it is waiting, and the ⚙ menu says "Not saved" with the reason. The saves after it still go. A save with no answer after 5 s counts as failed. Since a timed-out save may still have landed, the page reads once when the queue empties after a failure, and a read that shows the failed save's value clears "Not saved".
  - No read starts while a save is in flight or waiting, since each save answers with the whole set, and a read already running when a save starts is dropped, so an old value never comes back.
  - When the read fails, the page computes with the browser's last copy, or the defaults if it has none, and the ⚙ menu says which, with Retry. Its fields can't be edited until a read succeeds, so a change is never saved on top of settings the page couldn't read.
  - When the server answers that nothing has been saved, the menu says "Using the defaults". If the key is ever lost (evicted, say), the page reads the defaults and says so, so the loss shows. While the server can't be read, the menu says only which copy it is using.

Everything else is a named constant:

| Constant                               | Value                                                                                                                                                                                                                                                                                                                                                          | Why                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Collateral rate for puts               | 0%                                                                                                                                                                                                                                                                                                                                                             | Decision 9                                                                                 |
| Taxes                                  | none applied                                                                                                                                                                                                                                                                                                                                                   | Decision 10. Pre-tax figures everywhere, except foreign withholding on dividends (Phase 9) |
| EDGAR rate                             | 8 req/s across all instances; 4 per instance if Redis is down                                                                                                                                                                                                                                                                                                  | SEC allows 10                                                                              |
| FMP concurrency                        | 10 per lookup                                                                                                                                                                                                                                                                                                                                                  | Plan cap 3,000/min                                                                         |
| Raw cache freshness                    | 12 h, or until EDGAR shows a newer filing or a newer split                                                                                                                                                                                                                                                                                                     | Statements change with filings                                                             |
| Refetch while FMP lags a filing        | at most once every 5 min                                                                                                                                                                                                                                                                                                                                       | FMP posts about 15 min after a filing                                                      |
| Split-jump match                       | within 20% of the split factor                                                                                                                                                                                                                                                                                                                                 | A 10-for-1 jump can't come from buybacks                                                   |
| Recent-switcher window                 | a 20-F or 40-F within 5 years                                                                                                                                                                                                                                                                                                                                  | Decision 15                                                                                |
| Chain-drift banner                     | live price more than 1% from the chain's spot                                                                                                                                                                                                                                                                                                                  | Premiums are priced at the chain's spot                                                    |
| Chain bounds                           | puts and calls, about 7–120 days out, a strike window around spot                                                                                                                                                                                                                                                                                              | An unbounded chain can overflow Schwab's response buffer                                   |
| Newer-filing match                     | `reportDate` more than 7 days after FMP's newest `date`                                                                                                                                                                                                                                                                                                        | Absorbs 52- and 53-week fiscal calendars                                                   |
| IV backfill pace                       | 500 calls/min, 00:00–05:30 UTC                                                                                                                                                                                                                                                                                                                                 | A quarter of the shared 2,000/min UW budget                                                |
| Parity tolerance                       | 1% and $1M                                                                                                                                                                                                                                                                                                                                                     | Above both, a vendor figure is "disputed"                                                  |
| Verdict staleness                      | price moved 5%; 7 days old; or another trigger listed above                                                                                                                                                                                                                                                                                                    | A verdict is built on a price                                                              |
| Analyze lease                          | 900 s                                                                                                                                                                                                                                                                                                                                                          | Longer than `maxDuration` 780                                                              |
| Price refresh                          | 60 s while `marketOpen`                                                                                                                                                                                                                                                                                                                                        | Polling rule                                                                               |
| Recent list                            | the 500 newest successful lookups; the row shows 5, the History panel 20 a page                                                                                                                                                                                                                                                                                | Decisions 16 and 28                                                                        |
| Lookup rate limit                      | 10/min                                                                                                                                                                                                                                                                                                                                                         | About 224 FMP calls each                                                                   |
| Quote, analysis and Recent rate limits | 30/min each; a Recent remove 120/min, so clearing many entries fast doesn't stall; from Phase 5, a verdict read 60/min; from Phase 3, a seen write 30/min                                                                                                                                                                                                      |                                                                                            |
| Analyze rate limit                     | 3/min                                                                                                                                                                                                                                                                                                                                                          | Matches `api/analyze.ts`                                                                   |
| Claude call deadline                   | 300 s a call; no new call after 700 s of a run                                                                                                                                                                                                                                                                                                                 | Inside `maxDuration` 780                                                                   |
| Claude output caps                     | 32,000 tokens a reader, 16,000 the synthesis                                                                                                                                                                                                                                                                                                                   | Phase 0's largest reader answer was 12.5K                                                  |
| Claude input budget                    | about 300,000 tokens a reader; releases drop oldest first, to 4 quarters                                                                                                                                                                                                                                                                                       | JPMorgan's MD&A alone was 179K; the first Phase 5 runs set it                              |
| Claude retry                           | once, on the same model, after `retry-after` (at most 20 s)                                                                                                                                                                                                                                                                                                    | A 429 must not move a reader to another model                                              |
| Quote length                           | 5 to 80 words (the prompt asks 5 to 60); fewer only for a table row or an extraction                                                                                                                                                                                                                                                                           | Phase 0's longest was 66                                                                   |
| Restatement window                     | an 8-K Item 4.02 in 24 months                                                                                                                                                                                                                                                                                                                                  | Decision 33                                                                                |
| Inputs snapshot                        | `stocks/inputs/`, 2 days                                                                                                                                                                                                                                                                                                                                       | Analyze reads what the page graded                                                         |
| Hurdle price                           | the highest whole cent at which 2.16, run by its own function at that price, meets the hurdle: a 1% price grid from 100 times today's price down to 1% of it, then bisection on whole cents; a REIT's in closed form, rounded down to the cent                                                                                                                 | Decision 35                                                                                |
| Deal-lines chart                       | 2 years by default, 1 at a click; split-adjusted closes; the headline counts the closes under the line one step better than today's grade                                                                                                                                                                                                                      | Decision 36; the owner, 2026-12-24                                                         |
| Since you last looked                  | compared with the last lookup on an earlier Central date; per-share figures restated by splits after the baseline price's session; a base-value move shown at 1% or more; the dividend compared on its annual regular rate; one write a lookup, sent once more after 5 s when the symbol isn't in the Recent list yet, none when the settings couldn't be read | Decision 37                                                                                |

## Open questions, with default picks

1. **The borderline security types** (Claude's calls, above). Default: as listed.
2. **The hurdle and margin-of-safety defaults.** Default: a 10% hurdle, and no margin of your own, so the entry target takes the company's uncertainty tier (decision 19).
3. **Whether a price feed that includes dead companies is ever bought** (Sharadar Prices $299/yr, Norgate $630/yr, EODHD $199/yr; `ml-ideas.md` §1.3). Default: no. Universe price work carries the "leaves out companies that died" label.
4. **The IV collector's ticker set** if it falls back to per-ticker channels. Default: the 22 largest optionable names by market cap in `tickers.json`, the most conn6's room allows.
5. **Whether a combined price/IV/analysis "watch" ever returns.** Out of scope (decision 3). The saved-analysis store keeps that door open.
6. **Which series dividend growth and streaks read** (2026-12-21; catalog open question 8). Default: growth, the streak, raise timing and the record tests read the regular payment series (catalog 7.29); payout and coverage keep cash paid ÷ shares; a window longer than the payment record uses cash paid ÷ shares at both ends, labeled; the streak takes the longest of its counts on four date bases, as Dividend Radar did. **Decided by the owner, 2026-12-21: the default.** The rule that a cut ends the streak at once on every basis (catalog 7.12) was added after that answer, from the spec review.
7. **Removing an entry from the Recent list** (2026-12-22). **Settled by the owner, 2026-12-23 (decision 28):** a ✕ on each History panel entry, through an owner-only `DELETE` on the endpoint, in Phase 1.

## Testing

- **TDD** for every pure function in `src/utils/stocks/`: input/output tables, including:
  - every state, "unavailable" and "not built yet" included
  - the semi-annual TTM rule
  - each row of the zero rule
  - the split rule: records before a split that are unadjusted (a 10× share jump), records FMP has already restated (no jump), and a record for a period that ended before the split but was filed after it (the WMT case: ordered by `acceptedDate`)
  - per-share values rebuilt from totals, and single dividend payments adjusted by the split list
  - the regular dividend series (Phase 2): a special dropped, a quarterly payer turned monthly, a split inside the window, and a December ex-date paid in January counted in its ex-date's year; a January record date whose ex-date left December at the T+1 switch, which doesn't break the streak, beside a skipped payment, which does; a February payment brought forward to an ex-date of December 14, moved back; a first year with two payments, not compared; a December cut paid in January, ending the streak at once; a 2-for-1 split with a raise, inside EDGAR's share facts, applied; an empty dividend record for a company whose cash flow shows dividends paid, `unavailable`; a duplicate record, dropped; a fall the size of a split ratio on a date with no listed split; an uneven payer's small interim and large final, neither read as a cut; growth across a quarterly-to-monthly change; a quarterly payer's first monthly payments, which aren't specials; a stress payout whose worst fall is over 100%
  - a small split factor (a 3% stock dividend) left unadjusted and labeled, never applied by the jump test
  - BRK-B's per-share figures and market cap in Class B units (the 1,500 ratio)
  - the event session for an earnings 8-K filed after the close of the release day (the higher-volume session wins), and for one filed more than one session after FMP's date (FMP's date's session and the next)
  - `acceptedDate` after 16:00 New York time joining the next session's close
  - the seeded Monte Carlo giving the same range twice
  - the put grid priced at the chain's spot, not the live quote
  - an ADR-ratio fixture (Phase 9)
  - the hurdle price (2.29): a REIT's closed form against the grid and bisection; a REIT growing at or above the hurdle ("meets your hurdle at any price"); a net issuer whose 2.16 crosses the hurdle twice, giving the higher price; one that never meets it ("fails your hurdle at any price"); 2.16 `n/a` giving `n/a`; the trial prices run through 2.16's own function, its market cap from the same share count (B3; diluted shares only when 2.16 uses them), so at today's price it gives 2.16 exactly; both wordings, a return a hair under the hurdle reading "fails" with a price under today's and a hair over it reading "meets" with a price at or above today's; a final bracket holding today's price still giving at least today's price; the mockup REIT's $42.534 giving $42.53; 9.96% against a 10% hurdle printing "9.96% a year vs your 10.00%", and 9.996% against 10% printing three decimals; unchanged by a price tick, moved by a hurdle edit
  - the deal-lines chart's day counts (2.30): a close exactly on a line counted in the zone 2.23 puts that price in; the headline's zone for each of today's grades; a span longer than the price history (a recent IPO) counted on the days it has and labeled; a split FMP hasn't applied, restated; with no base value, no lines and no counts
  - "since you last looked": the baseline pick (`cur` from an earlier Central date; `cur` from today with a `prev`; `cur` from today with none, so no line; looks at 10:45 PM and 11:15 PM CT on one day); a 2-for-1 split in between giving no price, base-value or dividend change, including one that took effect on the morning of a look made before the open; a quarterly payer turning monthly at a 4% higher annual rate reading "dividend raised 4.0% (paid monthly, was quarterly)"; a semi-annual payer's interim and final reading no change; an analysis stale at two looks named only at the first; `HMGET` with neither field reading as no baseline, not a schema failure; a base value from none to a value; the `not-recent` retry still sent after the owner moves on to another symbol, and a `newer` answer not retried; each item's wording; the margin, DCF and tier notes, and a hurdle edit never named on the grade; the hurdle item; "no grade → Fair"; a base move under 1% left out; a field `"unknown"` on either side named as not compared, never as a change; "nothing else changed" only when every field was compared; a record from before a later phase's fields reading as before
- **Flags and the universe rule:** each shared fixture in vitest and pytest.
- **The JSON-import scope test** fails on a JSON import without `with { type: 'json' }` in any `API_COMPILED_SRC` file.
- **Endpoints:**
  - The request and response shapes.
  - The owner guard (a guest gets 401 or 403, a public visitor too) and each in-handler rate limit.
  - R4 failure modes:
    - FMP 429 or 500
    - EDGAR 403 without a user agent, and EDGAR unreachable (the partial-check banner)
    - `SEC_USER_AGENT` unset
    - EDGAR unreachable with a non-US `country`: refused
    - a non-USD `reportedCurrency`: refused as a symbol, left out as a peer
    - a malformed FMP payload, failing the lookup for statements and leaving a degradable block `unavailable` (dividends: as the single-payments rule says)
    - a Schwab login lapse falling back to FMP prices
    - a Redis outage: the lookup still answers uncached; analyze returns 503; the Recent list answers 503 within about 3 s, and a failed Recent write leaves the lookup's answer as it was; the settings answer 503 within about 3 s (the rate limiter, then the store, 1.5 s each), and the page computes with the browser's copy
    - an R2 get failure: the lookup refetches from FMP
    - an R2 put failure: the analysis still streams and the error is logged
    - the seen write (Phase 3): in vitest, the body's schema (400), `day` worked out from `at` in Central time, the value's encoding and the script's arguments, the page sending once more after `stored: false` and writing nothing when the settings read failed, a stored record that fails its schema read as `null`, the FMP purge deleting the hash, and a Redis outage answering 503 with the lookup still answering `lastSeen: null`. The script itself runs only on Redis, so its cases go in the live self-test (`scripts/stocks-recent-selftest.ts`): a record from the same day replaces `cur`; one from a later day moves `cur` to `prev`; the same `at` again changes nothing; an older one changes nothing; a symbol not in the Recent list stores nothing; a 501st Recent symbol and a Recent remove each delete both fields
- **The Claude pipeline:**
  - A mocked SDK returns structured JSON.
  - Tests cover a hallucinated quote being dropped, a figure not in the payload being dropped, and a refusal being shown.
  - A figure inside a verified quote kept; a settings figure ("10% hurdle") kept.
  - Each `not checked` cause holds its checks and saves a partial run: a refusal, `max_tokens`, a call past its deadline, an answer that fails its schema, a missing section, an input over its budget, and a second 429.
  - Phrase hits: one the reader leaves unanswered reads `not checked`; each of the five not-a-finding labels passes (the auditor's wording, a denial, hypothetical wording, a definition, the audit's scope); a phrase in Item 1A is never searched. A decisive finding whose quote fails reads "unverified", not dropped.
  - A pointer section (JPMorgan's one-line Item 7) reads `not checked: section is a pointer` when no layout fallback finds it, never `not found`.
  - A quote found in the input but outside the section it names, dropped; an analyst's quote from a transcript, dropped; a 4-word quote kept only for a table row.
  - A figure that matches a payload value the reason doesn't cite, dropped; a verdict-line price and a figure from a cited finding's quote, kept.
  - Grade words: a grade the line doesn't allow, dropped; "Great deal under $60" beside "Good deal at $72", "Good deal on price" on a Don't buy line, "fair value", "a good deal of" and a sentence starting "Expensive debt", all kept.
  - `verdictLine` gives the headline's line for the same inputs, in each of its three forms; a missed hurdle sits beside the grade and never makes Don't buy; a failed filing check gives "Don't buy: {check} · Good deal on price"; Don't buy with a put pick shows the warning; no grade shows "No grade".
  - A 4.02 in 24 months reads Don't buy on the lookup, before any Analyze, never "not run".
  - Decision 33's rules: a 4.02 at 23 and at 25 months; a 10-K/A alone (a flag, no fail); a quiet correction the notes reader found (a flag naming its periods and lines, no fail); a ticked 10-K cover box where the reader answered `not found` (still the flag, "what changed not found", never a fail or a hold); the box read from the tag's `format` attribute, `ixt:fixed-true` and `ixt:fixed-false`; a weakness a 10-Q calls remediated (still failing) and then a 10-K that says the controls are effective (passing); doubt a 10-K states and a later 10-Q calls alleviated (still failing, the 10-Q's note beside it), then a 10-K without it (passing); doubt stated as alleviated from the start (a pass with its note).
  - Extractions: a REIT's AFFO outside 0.5 to 1.2 times FFO leaves the base value n/a with the quote; a value missing from its own quote is dropped; before Analyze a bank's income line reads "Not rated yet".
  - A mocked mid-stream switch: the joined text parsed, the model taken from `response.model`, the cost from `usage.iterations`.
  - A 429 retried once on the same model, never on another.
  - The daily limit: refused at $25.00; a run started at $24 finishes past it; two runs started at $24 on different symbols, the second refused by the first's $6 reservation; a run that dies keeps its reservation; a run started at 22:59 CT (23:59 ET) counts every call on its start date; an aborted call counts its `message_start` input and its `max_tokens`; a Redis or settings read error answers 503.
  - Each staleness trigger, a DCF edit, a chain from an earlier session, a grade changed inside the 5% band, and an 8-K with only unwatched items (no trigger) included. A Friday 15:30 ET chain is current on Saturday and at Monday 08:00 ET, stale at Monday 09:30 ET.
  - Reader reuse: JPMorgan's MD&A reader given 12 releases and reading 4 is unchanged on the next open; an accession ageing out changes nothing; a fallback model answering doesn't make the reader changed; readers from a run that died before its synthesis are found through the reader index and reused; Re-run retries a timed-out reader and keeps a too-long one.
  - 409 `inputs_changed` for a missing or unreadable snapshot, another chain as-of time, a chain on one side only, and a price over 5% from the snapshot; no 409 for an older `inputsVersion` whose snapshot is still kept, or with no chain on either side, where the synthesis gets no put candidates; a lookup whose chain fetch fails deletes the Redis chain, so its Analyze isn't refused; 409 `analyze_running` for a held lease; after a failed run, polling never shows the older verdict as the new one.
  - The Recent list's marks: stale at a 5% move and at 7 days, "price not checked" when the batch quote fails, and no entry ever labeled current.
  - The lease: a second caller gets 409; a release with the wrong token deletes nothing; a client abort mid-stream still stores the result.
- **E2E (Playwright)**, owner path only (see Phase 1):
  - `#stocks?symbol=…` deep-links.
  - A Recent entry reopens its symbol, and the History panel finds an older one by name and reopens it.
  - An ETF is refused.
  - The drawer opens and closes with the keyboard.
  - An axe scan of each tab.
- **Coverage floors** (`api/_lib` 95/98, endpoints 96/96, `src/utils` 96/98, `src/hooks` 94/97, `src/components` 87/94) apply to the new code.

## What the builder decides

- The exact file split inside `metrics/`.
- Whether the lookup streams its header first, by measured latency.
- The chart details.
- The prompt text of each reader (prompt-engineering skill; the `analyze-prompt-reviewer` agent's cache-boundary rules apply).
- The R2 object format for `iv-daily/`.
- The CPU and queue-depth levels that make the 6a measurement leave, and the levels that count as "light enough" for 6b to share a shard.

## As found

### Phase 0 (2026-12-17 to 2026-12-18)

The probes are `scripts/_probe-stocks-fmp.ts`, `_probe-stocks-uw-schwab.ts`, `_probe-stocks-edgar.ts`, `_probe-stocks-claude.ts` and `_probe-stocks-fred.ts`. Their raw output, with every key list and figure, is in `docs/tmp/stocks-research/probe-out/` (gitignored, on the dev box only). Each probe saves what it fetched and reads it back on a re-run, so a re-run spends nothing.

#### Owner decision: leases (2026-12-18)

The Phase 0 stop rule fired on leases: FMP's `capitalLeaseObligationsCurrent` and `capitalLeaseObligationsNonCurrent` hold finance **plus operating** leases, not finance leases alone.

- Every populated row compared matched EDGAR's finance + operating lease liabilities exactly. For example, WMT at 2026-01-31: current 2,487M = 856M finance + 1,631M operating; non-current 19,846M = 5,905M + 13,941M. The same held for WMT at FY2022–FY2026 and its 2026 quarters, and for AAPL at FY2022–FY2025.
- FMP also has false zeros there. AAPL's FY2026 annual row and its four FY2026 quarters show 0 and 0, while the 10-K reports 2,254M current and 12,114M non-current.
- FMP's `totalDebt` is `shortTermDebt + longTermDebt + capitalLeaseObligationsCurrent + capitalLeaseObligationsNonCurrent` exactly (WMT, AAPL, JPM and KO). So it carries operating leases too.

**The owner's decision:** lease figures come from the SEC filings. Total debt (B4) is FMP's `shortTermDebt` + `longTermDebt` + the finance-lease liabilities EDGAR reports (the `FinanceLeaseLiability*` tags, through `companyconcept`, one small request per tag). FMP's `capitalLeaseObligations*` and `totalDebt` are not used for B4. The Phase 1 plan carries the details before Task 6.

#### FMP, free Basic key

Probed on AAPL, WMT, JPM, NVDA, MSFT and KO, plus TSM as the ADR; 134 calls in all.

- **Coverage.**
  - Every per-symbol endpoint answered 200 for all 7 symbols, TSM included.
  - Every list is capped at 5 records: a `limit` above 5 is refused with 402 "Premium Query Parameter". So Basic gives 5 annual and 5 quarterly rows per statement, and only the newest 5 splits.
  - `company-screener` and `financial-statement-symbol-list` return 402 "Restricted Endpoint".
  - `historical-price-eod/full` returns up to 5,000 rows per call. AAPL from 2000-01-01 came back from 2007-02-05 to 2026-12-17, so Basic does not cap price history at 5 years.
  - `treasury-rates` works on Basic: with no parameters it returns the last 3 months, with fields `month1` to `year30`.
- **Rate limit.** No response carried a rate or quota header (all 15 headers were dumped), and no 429 came in 134 calls. The documented 250 calls a day is unconfirmed.
- **Endpoints and their fields.**
  - `profile` has 36 fields. They include `cik` (a 10-digit, zero-padded string), `change`, `changePercentage`, `isAdr`, `isEtf`, `isFund` and `isActivelyTrading`. It has no share count.
  - `sec-profile` has 35 fields; its `securityType` is always null.
  - The statements have 39 fields (income), 61 (balance sheet) and 47 (cash flow). Every record carries `filingDate`, `acceptedDate`, `reportedCurrency`, `fiscalYear` and `period`.
  - `quote` has 17 fields: `price`, `change`, `changePercentage`, `previousClose`, `open`, `dayLow`, `dayHigh`, `yearLow`, `yearHigh`, `priceAvg50`, `priceAvg200`, `volume`, `marketCap`, `exchange`, `name`, `symbol`, and `timestamp` in epoch seconds.
  - `dividends` has 9 fields and `earnings` 7; the upcoming earnings row has null actuals.
  - `stock-peers` returns 10 rows. AAPL's peers are mostly foreign tickers.
  - `historical-employee-count` has 9 fields, `enterprise-values` 8 and `shares-float` 6.
- **Nulls and zeros.**
  - Statements never carry null: a line FMP lacks is `0`. The only nulls are `sec-profile.securityType` and the actuals on the upcoming earnings row.
  - **A real zero, checked against a total:** WMT's `shortTermInvestments`, `longTermInvestments` and `totalInvestments` are 0 while `cashAndShortTermInvestments` equals `cashAndCashEquivalents`.
  - **False zeros:**
    - WMT's and JPM's `stockBasedCompensation` (all 10 records each; both companies pay stock compensation);
    - JPM's `capitalExpenditure`;
    - AAPL's FY2026 `incomeTaxesPaid` and `interestPaid`;
    - AAPL's FY2026 lease fields.
  - So `stockBasedCompensation` leaves `OFTEN_ZERO_FIELDS`, and its zero becomes `missing`. The `capitalLeaseObligations*` fields leave it too, since they are no longer read.
- **Q4 rows.**
  - Every quarterly set carries `Q4` rows, dated on the fiscal-year end, the same `date` as the `FY` row.
  - `fiscalYear` is the year the fiscal year ends. For example, WMT's year ending 2026-01-31 is FY2026.
  - FMP derives a Q4 cash-flow value as the FY value minus the 9-month year-to-date value. So a missing FY becomes a large false Q4. AAPL's FY2026 `incomeTaxesPaid` is 0 at FMP and its Q4 is −26,555M (0 minus the 9-month 26,555M), while EDGAR reports FY 34,588M and Q4 8,033M.
  - **Rule:** a Q4 value whose same-year FY value is missing is itself missing.
- **Cash-flow signs (B11).** The sign table covers every record of all 7 symbols, annual and quarterly; "−1" means the normalization multiplies FMP's value by −1.

  | Field                                                          | FMP's sign                                                                                                       | `OUTFLOW_SIGN`                            |
  | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
  | `capitalExpenditure`, `investmentsInPropertyPlantAndEquipment` | − (JPM's 0 is missing)                                                                                           | −1                                        |
  | `commonDividendsPaid`, `netDividendsPaid`                      | −                                                                                                                | −1                                        |
  | `preferredDividendsPaid`                                       | 0 in every record, so the sign is unseen                                                                         | −1, assumed as for `commonDividendsPaid`  |
  | `commonStockRepurchased`                                       | − or 0                                                                                                           | −1                                        |
  | `acquisitionsNet`                                              | a signed net: − when cash went out, + when cash came in (WMT, KO, TSM)                                           | −1 (B11: positive when net cash went out) |
  | `incomeTaxesPaid`                                              | + when paid. A − is a net refund (JPM 2025 Q3: −1,512M, which is in the filings) or the Q4 artifact above (AAPL) | +1                                        |
  | `interestPaid`                                                 | + or 0                                                                                                           | +1                                        |

  The net fields and the three section totals use + for cash in, and their signs vary between records, as nets do.

- **Share counts.**
  - `enterprise-values.numberOfShares` equals the same period's `weightedAverageShsOut`: the basic weighted average, not the count at period end. Old periods are restated for splits; NVDA's pre-2024 rows are on the post-split basis.
  - `shares-float.outstandingShares` is refreshed daily. Its `date` is a timestamp, and its `source` is the latest 10-K or 10-Q.
- **Banks.** For JPM, FMP fills `revenue`, `costOfRevenue`, `grossProfit`, `operatingIncome`, `totalCurrentAssets` and `totalCurrentLiabilities` with figures of its own, all non-zero. The `FINANCIAL_NA_FIELDS` rule stands as planned.
- **ADR (TSM, for Phase 9).** `isAdr` is true. Statements and `enterprise-values` are in TWD (`reportedCurrency`), while `quote` and `profile` are in USD. Per-share statement values are per ADR, in TWD.

#### UW and Schwab

- **UW's 13 lookup paths** (AAPL) all answered 2xx, each in 183–466 ms.
  - Two shapes need their own `extract`. `/shorts/{t}/volume-and-ratio` returns its rows under `si`, with no `data` key. `/stock/{t}/volatility/context` returns `data` as an object, not an array.
  - The rest return `data` arrays. Field lists are in the probe's `run.log`.
- **UW's optionable list** is `GET /api/option-trades/optionable-tickers`: 6,432 plain ticker strings, test symbols such as `ZXZZT` included.
- **UW usage headers** are `x-uw-daily-req-count`, `x-uw-req-per-minute-remaining`, `x-uw-req-per-minute-reset` and `x-uw-token-req-limit`. `x-uw-minute-req-counter` was absent.
- **Schwab's chain** for AAPL at 20 strikes covered 11 expiries (2026-12-24 to 2027-04-16): 440 contracts, 0.52 MB, 54 fields per contract, `isChainTruncated` false.
- **Symbol forms for a class share:**

  | Vendor                         | Form                                  | Evidence                                                                              |
  | ------------------------------ | ------------------------------------- | ------------------------------------------------------------------------------------- |
  | EDGAR (`company_tickers.json`) | `BRK-B`                               | 524 hyphenated tickers; none with `.` or `/`. BRK-B is CIK 1067983, BF-B is CIK 14693 |
  | UW                             | `BRK.B`                               | `BRK-B` and `BRK%2FB` return 422; a raw `BRK/B` returns 404                           |
  | Schwab                         | `BRK/B`                               | `BRK.B` and `BRK-B` come back under `invalidSymbols`                                  |
  | FMP                            | not probed; Basic doesn't cover BRK-B | Phase 1a                                                                              |

#### EDGAR

Probed on 12 CIKs: AAPL, JPM, PGR, O, DUK, XOM (both CIKs), CRM, WMT, TD, FERG and the IPO Forgent Power Solutions (FPS, CIK 2080126). All 113 requests returned 200 with `SEC_USER_AGENT`, spaced 125 ms apart.

- **CIK changes.** `company_tickers.json` maps XOM to CIK 2115436 (ExxonMobil Holdings Corp). That is a new holding company with 10-Qs only, since mid-2026. The 10-K history is under CIK 34088, which the tickers file no longer lists.
- **Annual forms.** FERG's newest annual report is a 10-KT for the five months to 2025-12-31, filed 2026-02-27, after it moved its year end. It is newer than FERG's last 10-K. "The latest annual report" must include `10-KT`, `10-K/A` and `10-KT/A`.
- **Time zone.** `acceptanceDateTime` is true UTC. The filing index page's "Accepted" time is New York time (5 h behind in winter, 4 h in summer).
- **Paging.**
  - `recent` holds at least about a year. JPM's holds the last 12 months, 26,495 rows, mostly 424B2s.
  - A 24-month window for JPM took 11 more `filings.files` pages, about 4 MB; AAPL and O took none.
  - JPM's files go back to 1994-01-20. FERG's first filing is an S-4 on 2024-03-01.
- **TD (a 40-F filer).** `entityType` is "other". Its companyfacts are IFRS only, with no us-gaap.
- **Item extraction.**
  - A heading search finds Items 1, 1A, 3, 7, 7A, 8 and 9A for AAPL, O, CRM, WMT, FPS and DUK.
  - JPM's 10-K uses the annual-report layout: Items 3, 7, 7A and 8 are one-line pointers. A layout fallback gives Item 7 at 392K characters and Item 8 at 528K.
  - PGR puts Items 7 and 8 in Exhibit 13. The index page's document type column finds it; a filename pattern misses it.
  - XOM puts them in a "Financial Section" outside any Item heading, and the probe did not extract it.
  - Phase 5's readers need all three layouts.
- **companyfacts.**
  - Each filer's file is 3.9–8.2 MB; `companyconcept` (one tag) is the light alternative.
  - It lags `submissions`. On 2026-12-17 it lacked DUK's two newest 10-Qs, XOM's 10-Q of 2026-08-03 and TD's 40-F.
  - The `fy` label can't be trusted across filers. CRM's year ended 2026-01-31 is labelled 2025, and WMT's same period 2026. Key on `end`.
  - Parity tags:
    - WMT's first-found revenue tag gives net sales (706.4B), not total revenues (713.2B).
    - `Liabilities` is absent for DUK and WMT.
    - O's 10-Q `NetIncomeLoss` is missing at 2026-09-30.
    - FPS's diluted shares have no 10-K fact.
- **Cash paid for taxes (`IncomeTaxesPaidNet`).**
  - AAPL FY2026 is 34,588M; its year-to-date values are 3,434M (Q1), 20,397M (H1) and 26,555M (9 months), so Q4 is 8,033M.
  - JPM's 2025 9-month value (3,173M) is below its H1 value (4,685M) in the filings themselves, so FMP's −1,512M Q3 is real.
  - A prior year's FY value can change between filings: AAPL FY2025 is 43,369M first-filed and 43,400M in the FY2026 10-K.

#### Claude

Three filings (AAPL, JPM, O): the five filing readers on `claude-opus-5-5` (effort medium, adaptive thinking, streaming, `output_config.format`), plus one synthesis on `claude-fable-5-2`. The run made 16 paid calls for **$5.84**.

- **Forced `tool_choice: any` returns 400** on `claude-opus-5-5`: "tool_choice: type "tool" and "any" are not supported for this model." Fable 5.2 was not tried.
- **`output_config.format` and `fallbacks: 'default'` work in one request.** The beta client was used with `server-side-fallback-2026-07-01`. Fable 5.2 answered itself, so no fallback hop happened. The organization passes Fable's data-retention check.
- **Readers.** All 15 ended `end_turn` and parsed against their schemas on the first try.

  |      |  Risk |  MD&A | Notes | Governance | Business | Five readers |
  | ---- | ----: | ----: | ----: | ---------: | -------: | -----------: |
  | AAPL | $0.37 | $0.19 | $0.20 |      $0.15 |    $0.10 |        $1.01 |
  | JPM  | $0.52 | $0.88 | $1.01 |      $0.24 |    $0.16 |        $2.81 |
  | O    | $0.38 | $0.66 | $0.30 |      $0.26 |    $0.12 |        $1.72 |
  - JPM's MD&A and notes inputs are 179K and 192K tokens, because its 10-K points to the annual-report layout above.
  - Latency per reader was 25–91 s. The probe ran the readers one at a time (`main`'s reader loop in `scripts/_probe-stocks-claude.ts`), so these parallel times are projected as the slowest of the five, not measured: 60 s (AAPL), 91 s (JPM), 83 s (O). Rate limits under five calls at once weren't tested either.
  - Thinking is adaptive. 3 of 15 readers used 0 thinking tokens at medium effort.
  - Prose runs about 3.3–3.5 characters per token, and statements and notes about 2.5–2.8.

- **Quotes.**
  - 337 of 338 reader quotes were found in their source; the one miss changed "investment" to "investments".
  - 6 quotes are under 5 words, and 2 run over the 60-word cap (the longest is 66).
  - The synthesis's 6 quotes all match the reader each one names.
- **Synthesis** (AAPL): 20,347 tokens in, 3,246 out (1,629 of them thinking), 45 s, $0.29.
- **Earnings-call reader, an estimate.** There was no transcript on Basic. At the MD&A reader's cost per input token, a 20,000-token transcript costs about $0.10–0.15. Phase 5 measures it.
- **A full analysis** is projected at about $1.5 (AAPL), $2.3 (O) and $3.3 (JPM), and 1.7–2.3 minutes projected in parallel. The spec's estimate was $2–4 and 1–3 minutes. These costs are worked out from the usage each response reported, not read from an invoice.
- **Governance inputs.** The 8-K, shelf and comment-letter lists are metadata only: dates, forms, item codes. Reading a letter's text (16.16) needs the letter documents fetched; "Claude pipeline" now reads the 8-K bodies and the letters filed as HTML or text (2026-12-23).

#### FRED (`DGS10`)

- **With the key:** `/fred/series/observations` honours `observation_start`. A holiday is `"value": "."`, and values are strings such as `"4.9"`.
- **Without the key:** `fredgraph.csv?id=DGS10`.
  - `cosd=YYYY-MM-DD` sets the start date. `observation_start` is silently ignored: 200, and the full history from 1962.
  - **A holiday is an empty value** (`2024-01-15,`), not ".".
  - The header is `observation_date,DGS10`.
  - A `cosd` on a holiday starts at the next trading day.

#### Ken French's data library

- **Breakpoint files.** All eight are CSV zips under `https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/ftp/`: `ME_Breakpoints_CSV.zip`, `BE-ME_…`, `OP_…`, `INV_…`, `E-P_…`, `CF-P_…`, `D-P_…` and `Prior_2-12_Breakpoints_CSV.zip`.
  - ME is monthly, December 1925 to October 2026: every 5th percentile from 5% to 100% (20 columns) of NYSE market equity, price × shares ÷ 1,000,000. It covers share codes 10 and 11, without closed-end funds or REITs.
  - BE/ME is annual, set at the end of each June, 1926–2026, with the same 20 percentiles.
  - The other six description pages were not read. The date format and header lines are not stated on the pages; Phase 2 reads a file.
- **Factor files.** `F-F_Research_Data_5_Factors_2x3_CSV.zip` (monthly, July 1963 to October 2026) and its `_daily_CSV.zip`. `F-F_Momentum_Factor_CSV.zip` (from January 1927) and its daily file (to 2026-10-31).
- **Terms**, from `data_library.html`:
  - "We do not allow redistribution of the data in any form, including in software that is distributed."
  - Use is allowed "as academics would, to produce summary statistics, charts, and figures".
  - "This permission may be rescinded in the future."
  - The Stocks view is owner-only, so it fits these terms. A figure from these files shown to guests or the public would not.

#### Checked against the spec

1. **Leases.** The stop fired; the owner decided (above).
2. **Cash-flow signs.** Two fields change sign between records. `acquisitionsNet` is a net by definition, and B11 already reads it as "positive when net cash went out". `incomeTaxesPaid` goes negative on net refunds, plus the Q4 artifact. Neither breaks the per-field multiplier. **The owner's decision (2026-12-19):** keep the fixed per-field multipliers, and add the Q4 rule (a Q4 value whose same-year FY value is missing is itself missing).
3. **Point-in-time shares (B2).** FMP has no per-period count at the balance-sheet date: `numberOfShares` is the basic weighted average (Share counts, above). **The owner's decision (2026-12-19):** past periods take EDGAR's `CommonStockSharesOutstanding` at the period end (Apple 2026-09-26: 14,532M, against FMP's diluted average of 14,720M), so the history sits on the same basis as today's `shares-float` count. A period EDGAR lacks, or a filer EDGAR has no all-class count for (multi-class filers tag per class), falls back to the diluted weighted average, labeled. Phase 1 plan, Task 13c. **Amended (owner, 2026-12-21; As found, Phase 1a: SEC):** before that fallback, a period with no balance-sheet count takes the cover-page count of the filing that reported it, labeled with the cover's own date.
4. **Forced `tool_choice`.** Confirmed as a 400 on Opus 5.5.
5. **EDGAR from Vercel's IPs.** Checked in Phase 1a.
6. **Spec statements this corrects:**
   - "FRED returns '.' on holidays" is true of the keyed JSON only.
   - "Basic covers about 87 symbols and 5 years": Basic served all 7 symbols tried, an ADR included, with 5 records per list and about 20 years of prices.
   - Readers' thinking is "always on" but adaptive, and can use 0 tokens.
   - The governance reader can't read comment letters from the list alone.
7. **For the Phase 1 plan:**
   - B4's EDGAR finance-lease fetch.
   - `stockBasedCompensation` and the lease fields leave `OFTEN_ZERO_FIELDS`.
   - The Q4 rule and the `OUTFLOW_SIGN` values above.
   - FRED's empty holiday value and its CSV header.
   - The symbol forms.
   - XOM's changed CIK.
   - 10-KT in "the latest annual report".

### Phase 1a: SEC (2026-12-20)

The probe is `scripts/_probe-stocks-sec-1a.ts`. It ran from the main checkout against live SEC data: 466 `data.sec.gov` requests in 117 s (178 through Task 4's and 4b's client, 288 raw `companyconcept` and `frames`); 317 answered 200 and 149 answered 404, with no 403 or 429. It makes no FMP call. The limiter ran in its per-instance fallback (4 a second), as the run used no Redis. Its output is in `docs/tmp/stocks-research/probe-out/sec-1a/` (gitignored, on the dev box only): `run.log`, `lease-survey.json`, `share-coverage.json`, `xom.json`, `combined-line-candidates.json`, `requests.json` and one verbatim `companyconcept` body. The 19 surveyed filers are the plan's 14, XOM on both CIKs, and VZ, T and CMCSA as the combined-line filers (the three largest `LongTermDebtAndCapitalLeaseObligations` values in `frames/…/CY2025Q4I`, which served 457 filers, whose latest 10-K carries the fact). GOOGL, META, BRK-B and NVDA were checked for share counts only.

#### Stop: Task 13c's premise fails for 8 of 17 single-class companies

The check was the last 12 balance-sheet ends of each filer: which has a `CommonStockSharesOutstanding` fact within 7 days, and its ratio to EDGAR's `WeightedAverageNumberOfDilutedSharesOutstanding` (the three-month figure, or the fiscal year's for a fourth quarter). The probe applied the split rule to the count and to EDGAR's average, each by its own `filed` date (see NVDA below for why the average needed it).

The sample is 23 filer entries, of which 18 are single-class; XOM's two CIKs are two entries, so those are 17 companies. The single-class and multi-class labels are the probe's own list (`MULTI_CLASS_TICKERS` and the flags on UPS, GOOGL, META and BRK-B: my knowledge, not read from EDGAR). VZ and T were picked for the size of their debt line, so the set is not a random sample.

| Filer                                          | Quarters with an EDGAR count | In 0.75–1.33× the average                            |
| ---------------------------------------------- | ---------------------------: | ---------------------------------------------------- |
| AAPL, AMZN, COST, TGT, HD, UAL, CVS, DUK       |                     12 of 12 | 12 of 12 (ratios 0.975 to 1.005)                     |
| GOOGL (multi-class, but all-class facts exist) |                     12 of 12 | 12 of 12 (0.979 to 0.994)                            |
| XOM, CIK 34088                                 |                     12 of 12 | none checkable: no diluted average (unchecked)       |
| XOM, CIK 2115436                               |                       3 of 3 | none checkable: its average returned 404 (unchecked) |
| **WMT, KR, FDX, DAL, KO, VZ, T**               |                  **0 of 12** | none                                                 |
| **NVDA**                                       |                  **3 of 12** | 3 of 3                                               |
| UPS, META, BRK-B, CMCSA (multi-class)          |                      0 of 12 | none                                                 |

- **Why they are missing.** A raw `companyconcept` request for the tag gives HTTP 404 for KR, FDX, DAL, KO, VZ and T, and for the multi-class UPS, META, BRK-B and CMCSA. WMT has 6 rows, the last at 2012-01-31. NVDA tags it at fiscal year-ends only (18 facts, none from a 10-Q), so its three counts are the year-ends. For all 23 filers the raw request returns the same number of periodic instant facts as the client, so the client's projection dropped none.
- **What it means for 13c.** 8 of the 17 single-class companies have no usable balance-sheet count in most quarters. The spec's fallback (the diluted weighted average, labeled) would be the usual path for them. The other 9 have counts: 8 checked against EDGAR's average (AAPL, AMZN, COST, TGT, HD, UAL, CVS, DUK) and XOM, on both CIKs, unchecked. The plan was not changed.
- **A candidate fix, measured but not built (the `dei` cover page).** `EntityCommonStockSharesOutstanding` in the filing that first reported each balance sheet, matched by accession. It exists for 12 of 12 quarters, all in the band, for each of the 8 stop filers and for AAPL, AMZN, COST, TGT, HD, UAL, CVS and DUK. Its date is the cover page's, not the period end, so whether it counts as point-in-time is for the owner and Task 13c to decide. Days from the quarter end to the cover-page date, per quarter:

  | Filer | Shortest | Median | Longest |
  | ----- | -------: | -----: | ------: |
  | WMT   |       25 |     33 |      42 |
  | KR    |       31 |     31 |      53 |
  | FDX   |       16 |     18 |      47 |
  | DAL   |        0 |      0 |      31 |
  | KO    |       24 |     26 |      49 |
  | VZ    |        0 |      0 |      31 |
  | T     |       15 |     23 |      38 |
  | NVDA  |       19 |     26 |      43 |

  The eight others range from 9 to 55 days (UAL's longest is 55; AAPL, AMZN, COST, TGT, HD, CVS and DUK stay under 37). For most filers the longest lag is a year-end quarter, whose 10-K cover page is dated up to about two months after the period end; NVDA's longest (43) is a 10-Q's. XOM's new CIK (2115436) has 2 cover facts for its 3 balance sheets: the 2025-12-31 balance sheet was first reported in the 2026-06-30 10-Q (accession 0000034088-26-000093: the old CIK's own 10-Q, filed 2026-08-03, whose facts the new CIK also carries), so it takes that filing's cover count (as of 2026-06-30, 181 days off: 4,112M against a 4,179M balance-sheet count). XOM's old CIK (34088) has 12 of 12 (0 to 31 days). Neither CIK has an average to check them against. The cover count is absent for UPS, GOOGL, META, BRK-B and CMCSA.

- **Decided (owner, 2026-12-21): the cover count is the backup.** A past period takes the balance-sheet `CommonStockSharesOutstanding` at its end. Without one, it takes the cover count of the filing that first reported that balance sheet, matched by accession, labeled with the cover's own date. Without that, it takes the diluted weighted average, as before. A split is applied only when it is dated after the cover's date (WMT: 3-for-1 on 2024-02-26, cover as of 2024-03-13, already post-split). A cover dated more than 100 days after its balance sheet isn't used (XOM's new CIK above: 181 days). Plan: Task 13c, amended (`getCoverShareFacts`, cache `stocks:edgar:cover:v1:{cik}`).

- **NVDA's split check (real data).**
  - Raw rows for 2024-01-28: 2,464M filed 2024-02-21 (before the 2024-06-10 split) and 24,643M filed 2025-02-26 (restated). The client keeps the last-filed one.
  - Task 13c's rule (× 10 when the fact was filed before the split) turns 2023-01-29's 2,466M, filed 2024-02-21, into 24,660M: ratio 0.984 against 0.098 without the rule. 2022-01-30's 2,506M, filed 2023-02-24, becomes 25,060M and its 2,535M average is multiplied by the same rule, giving 0.989.
  - 2024-01-28, 2025-01-26 and 2026-01-25 were filed after the split and are not multiplied: ratios 0.988, 0.987 and 0.991.
  - Every row of one end agrees once the rule is applied (2024-01-28: 24,640M and 24,643M). So Task 13c's rule on the count holds on real data.
  - The probe also multiplied EDGAR's diluted average by the same rule, by that fact's own `filed` date, because EDGAR's NVDA FY2022 average was last filed before the split. That was needed on the probe's EDGAR-side denominator only. Task 13c's comparator is FMP's `weightedAverageShsOutDil` after `applyShareAdjustments`, which the plan treats as split-adjusted, and the rule applied to it would adjust it twice. Task 6b checks whether FMP's average is already split-adjusted before it runs the band. Task 13c does not change.

#### Leases

- **Pre-842 tag names (WMT).** `CapitalLeaseObligations`, `…Current` and `…Noncurrent` all answered 200. At 2018-01-31: 7,447M = 667M + 6,780M. The tag names in `LEASE_TAGS_PRE842` are right. At 2026-01-31 WMT's `FinanceLeaseLiability` is 6,761M (current 856M, non-current 5,905M).
- **Pre-2019 tags on the other filers.** None of the three pre-842 tags exist (404) for AAPL, KR, KO and XOM (34088). The rest differ: all three (VZ), current and non-current only (AMZN, COST, HD, UPS), the total only (FDX, CVS, DUK), the `FinanceLease*` names already (DAL, CMCSA), or a mix of both (TGT, UAL, T). Task 13b can't assume the total tag.
- **The newest fiscal year's tags.**
  - All three of `FinanceLeaseLiability`, `…Current` and `…Noncurrent`: WMT, AAPL, AMZN, COST, KR, TGT, HD, FDX, UPS, DAL, UAL, CVS, DUK, VZ and T.
  - The total only: XOM (CIK 34088).
  - None: KO and CMCSA. KO has no fact on any of the six lease tags, in any year; it tags only the combined line `LongTermDebtAndCapitalLeaseObligations` (42,119M at 2025-12-31). CMCSA's only lease fact is dated 2019-01-01. XOM (CIK 2115436) has one 10-Q and no 10-K.
- **The extensible list.** `FinanceLeaseLiabilityCurrentStatementOfFinancialPositionExtensibleList` and its `Noncurrent` pair gave HTTP 404 for all 19 filers (38 requests). `companyconcept` does not serve them, so the balance-sheet line that holds the leases can't be read from it.
- **The combined line.** `LongTermDebtAndCapitalLeaseObligations` is present at the newest fiscal year for 14 of the 18 filers with a 10-K (all but WMT, AAPL, AMZN and COST), and 12 of the 16 that tag finance leases separately carry both. Where a debt figure is the combined line, adding `FinanceLeaseLiability` to it would count the leases twice. Task 6b checks what FMP's `shortTermDebt` and `longTermDebt` hold.
- **Which forms carry the lease facts (last three fiscal years).**
  - Every 10-Q and 10-K: WMT, AMZN, HD, FDX, UPS.
  - 10-Ks only: AAPL, COST, TGT, DAL, DUK, VZ and XOM (34088).
  - Some quarters: KR (2 of 12 quarter ends), UAL (6 of 12), CVS (6 of 12), T (3 of 12).
  - No lease fact in the window: KO and CMCSA. XOM (CIK 2115436) has no fiscal-year window yet.
- **Stop: the carry `LEASE_FACT_CARRY_DAYS` = 380 does not cover three filers.** Task 13b looks back from each balance sheet to the newest lease fact at or before it. The table is the largest look-back any balance sheet in the filer's last three fiscal years needs (a balance sheet with a lease fact within 7 days needs none).

  | Largest carry (days) | Filers                                                                                    |
  | -------------------: | ----------------------------------------------------------------------------------------- |
  |                2,829 | CMCSA: all 16 balance sheets (1,460 to 2,829), from its only lease fact, dated 2019-01-01 |
  |                  987 | COST: 4 of 14 balance sheets (see below)                                                  |
  |                  280 | KR                                                                                        |
  |                  274 | DAL, DUK, XOM (34088), VZ, T                                                              |
  |                  273 | AAPL, TGT, UAL, CVS                                                                       |
  |                 none | WMT, AMZN, HD, FDX, UPS: every balance sheet has a lease fact of its own                  |
  |   no lease fact ever | KO: all 16 balance sheets                                                                 |
  - **XOM (CIK 2115436) is not in the table.** It has no fiscal-year window (no 10-K yet), and its 3 balance sheets carry no lease fact.
  - **COST.** It has no lease fact between 2021-08-29 and 2024-09-01, so FY2023's year-end and the first three quarters of FY2024, all inside the window (which starts 2023-09-03), need a carry from 2021-08-29: 2023-09-03 735 days, 2023-11-26 819, 2024-02-18 903 and 2024-05-12 987. The next lease fact (2024-09-01) is 364, 280, 196 and 112 days after them. Its other 10 balance sheets need 380 days or fewer.
  - **What Task 13b's rule gives, as the plan is written.** COST's four balance sheets have no lease fact within 380 days before them (their newest earlier one is beyond the carry) and one within 380 days after, so neither the carry row nor the "none either way" row holds and they fall to the table's "Anything else" row: `missing`. CMCSA's 16 and KO's 16 have none within 380 days either way and an `Assets` fact, so they get **0** with the note "EDGAR: no finance-lease liability within a year of the {end} balance sheet". For KO and CMCSA that states a zero EDGAR's lease tags don't support: KO has never tagged a lease fact, and CMCSA tagged one (2019-01-01), and both tag the combined debt line.
  - **Open decision (owner).** What those balance sheets should show: `missing`, 0, or an older figure carried 735 to 2,829 days. A limit that covers COST (987 days) would carry a 2021 figure through 2024. The plan's comment on 380 is a 53-week year (371 days) plus AAPL's Q3, 273 days after its year-end lease fact. In this probe 380 covers every filer except COST, CMCSA and KO (largest carry among the rest 280 days, KR). The plan was not changed.
  - **Decided (owner, 2026-12-21): show `missing`.** COST's four balance sheets keep the plan's `missing`: total debt and the ratios built on it show `missing` with the reason. No 2021 figure is carried and no line is drawn between 1,052M (2021-08-29) and 1,351M (2024-09-01). `LEASE_FACT_CARRY_DAYS` stays 380. KO and CMCSA keep 0 (their leases sit inside the combined debt line), with the note "finance leases reported inside the debt line" instead of "no finance-lease liability". Claude proposed that wording and the owner didn't object. To tell them apart, Task 13b fetches `LongTermDebtAndCapitalLeaseObligations` for the subject (cache `lease:v2`). Task 6b checks that their FMP debt holds the combined line. Plan: Task 13b, amended.
  - **Between two lease facts that both fall in the window**, the longest gap is 371 days (KR, TGT: 53-week years), then 366 (DAL, DUK, XOM (34088), VZ, T), 365 (UAL), 364 (AAPL, COST), 273 (CVS), 122 (FDX), 98 (HD) and 92 (WMT, AMZN, UPS). That measure alone says 380 holds, and it misses COST (whose gap straddles the window's first balance sheet: 1,099 days, 2021-08-29 to 2024-09-01), CMCSA (one old fact) and KO (none). Only CVS's long gap is genuinely outside the window: 1,826 days between 2010-12-31 and 2015-12-31, before ASC 842.

- **EDGAR's lag.** 17 of the 19 filers had the newest periodic filing's accession in their `Assets` facts (0 days behind). **DUK** is 183 days behind: its facts end 2026-03-31, and the 10-Qs for 2026-06-30 and 2026-09-30 (newest filed 2026-11-05) are missing. **XOM (34088)** is 91 days behind: the 10-Q of 2026-06-30, filed 2026-08-03, is missing. Phase 0 found both gaps on `companyfacts`; they are still there three days later. Both are under `EDGAR_LAG_DAYS` = 200, DUK by 17 days.
- **Request times.** The 57 requests for the three ASC 842 lease tags: the 47 that answered 200 took a median of 102 ms (slowest 249 ms) with a median body of 2.8K, and the 10 that answered 404 a median of 70 ms. All 294 `companyconcept` answers of 200: median 91 ms, 95th percentile 171 ms, slowest 249 ms, body median 10.4K and largest 49.0K. `submissions` (22): median 23 ms, slowest 162 ms, median body 155.9K. The `frames` request took 70 ms for 59.3K. (The times differ by tens of milliseconds from run to run; these are the saved run's.)
- **Every body scanned.** 294 `companyconcept` bodies and 25,393 fact rows: none has a null or non-numeric `val`. Top-level keys are `cik, taxonomy, tag, label, description, entityName, units`, and row keys `end, val, accn, fy, fp, form, filed`, plus `frame` and `start` on some. Every USD tag has a single `USD` unit and the share tags a single `shares` unit.

#### XOM, the SEC half

- **CIK 2115436, "ExxonMobil Holdings Corp"** (Texas, SIC 2911, ticker XOM on NYSE): first filing 2026-07-01, 18 rows kept, one 10-Q of its own (2026-09-30, filed 2026-11-02) and no 10-K. Its facts also carry the old CIK's 10-Q of 2026-06-30. **It carries an 8-K12B** filed 2026-07-01 (accession 0001193125-26-291990, items 1.01, 2.01, 2.03, 3.03, 5.02, 5.03 and 9.01), so Task 9's redomicile label applies to it.
- **CIK 34088, "EXXON MOBIL CORP"** (New Jersey): first filing 1994-03-04, latest 10-K 2025-12-31 (filed 2026-02-18), latest 10-Q 2026-06-30 (filed 2026-08-03), a 25-NSE row, no 8-K12B, 149 rows kept. The tickers file no longer lists it.
- Share counts: CIK 2115436 has 8 all-class facts (2024-12-31 to 2026-09-30) and CIK 34088 has 62 (to 2026-03-31). CIK 2115436's diluted-average request returned 404, and CIK 34088's 31 rows match none of its last 12 quarters, so no count can be checked and both stand as unchecked.

#### The Vercel preview

**EDGAR answers Vercel's servers (2026-12-21).** `SEC_USER_AGENT` went onto Vercel's Production and Preview environments at about 13:00 CT (G1a). A throwaway `api/stocks/edgar-probe.ts` on the branch `probe/stocks-edgar` (commit b7b2fab23, preview deployment `dpl_5DRhZCzmqWpxu6qLdHXNWbpgsV2X`, region iad1) called `getSubmissionsProjection('0000320193')` at 13:23 CT:

- First call: `{ ok: true, status: 200, ms: 101, rows: 135 }`. It reached EDGAR: nothing on `main` calls `getSubmissionsProjection`, and the Phase 1a script ran without Redis, so the cache was empty.
- Second call, 5 s later: `{ ok: true, status: 200, ms: 17, rows: 135 }`, from the 1-hour Redis copy.

No 403 and no timeout, so the plan's "EDGAR refusing Vercel's IPs" stop doesn't fire. The branch was deleted locally and on GitHub. The preview deployment stays behind Vercel's deployment protection.
