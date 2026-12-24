# tastytrade market-data probe

**Goal.** A one-off, read-only local script that measures whether tastytrade's API can supply the market data the backend now gets from Schwab. A tastytrade personal grant's refresh token never expires, so if the data is there, the backend feeds could stop depending on the 7-day Schwab login.

**Status.** Design, 2026-12-23.

- Scoped in conversation with the owner the same day.
- Revised after the adversarial review.
- The owner chose to run the probe at full scope after reading the API Terms (see "API Terms and the owner's decision").

## Why

Schwab's refresh token lasts 7 days and can only be renewed by an interactive browser login. When it lapses, the Schwab crons stop, and the data gaps need a `?backfill=true` run.

tastytrade's OAuth docs say a personal grant's refresh tokens "are long-lived and do not expire", and that refreshing "does **not** rotate your refresh token" (<https://developer.tastytrade.com/docs/authentication/oauth2/>).

"Never expires" still allows a manual re-grant now and then. On 2026-12-23 tastytrade rotated every client secret and revoked every grant as a precaution. Any migration would therefore need an alert when the refresh fails.

The docs leave open whether tastytrade carries the data the backend reads from Schwab today. This probe answers that with a live run.

## API Terms and the owner's decision

The API Terms of Service, last updated 2023-05-17, are linked from every developer page's footer. Read on 2026-12-23, they say:

- **No showing data to anyone else.**
  - §8(4) says you will not "copy, distribute, show, make available or publish any Data … to any third party for whatever reason".
  - §8(6) and §8(11) bar "making public all or any portion of Data in any way, including via … any website".
- **Derived values count as data.** Under §8(10), output you produce by processing their data "remains Data" if it "may be used as a substitute for Data".
- **Use is limited to trading.**
  - §8(3) says "your use of Data is limited to trading", and that the Agreement "does not permit for subscribing to large cross-sections of the market for data collection purposes".
  - The §13 "Permitted Purpose" is "to facilitate your entry into Transactions with us … and such use so you can build out your own value-add front end platform or algorithmic trading systems".
- **Storage rules and audits.**
  - Under §8(13), tastytrade may impose storage rules, and you must then delete any data that doesn't comply.
  - Under §9, you must keep records of your use for two years for audit.

**Owner decision, 2026-12-23.** The owner was shown these clauses, including that the 400-day history pull below looks like the "data collection" §8(3) excludes. They chose to run the probe as designed. Both rules below still hold:

- Nothing the probe receives is shown to anyone else, committed or written to a shared store. It stays on the owner's machine under `docs/tmp/`.
- Whether any later use fits the Terms is a separate decision, made before anything is built on tastytrade data.

## What the backend reads from Schwab today

Found by grepping for `schwabapi.com` and the Schwab paths in `api/` and `scripts/`, then reading the call sites named below.

- **`/chains`**
  - The 0DTE SPX chain, read by `api/chain.ts` and `api/cron/compute-cone.ts`.
  - Today plus three Fridays for 17 tickers, including `$NDX` and `$RUT`, read by `api/cron/fetch-strike-iv.ts`.
  - A 12–16 DTE SPX window, read by `api/_lib/analyze-context-fetchers.ts`.
  - Consumers read Greeks, IV and OI, plus `bid`, `ask`, `mark`, `last` and `totalVolume`.
- **`/quotes`**
  - `SPY`, `$SPX`, `$VIX`, `$VIX1D`, `$VIX9D` and `$VVIX`, read by `api/quotes.ts` (`SYMBOLS`).
  - `$SPX`, `SPY`, `$NDX` and `QQQ`, read by `api/cron/fetch-spx-candles-1m.ts`.
  - `$VIX` and `$VIX3M`, read by `api/_lib/vix-term-structure.ts`.
  - `$VIX`, `$VIX1D` and `$VIX3M`, read by `api/cron/fetch-outcomes.ts`.
- **`/pricehistory`**
  - 1-minute bars, read by `api/_lib/schwab-minute-bars.ts`.
  - 1-minute bars for any stock ticker (the Lottery Finder overlay), read by `api/ticker-candles.ts`.
  - 5-minute bars for SPX, VIX, VIX1D, VIX9D and VVIX, read by `api/history.ts` (`SYMBOL_FIELDS`).
  - `$SPX` 5-minute bars, read by `api/intraday.ts` and `api/cron/fetch-outcomes.ts`.
  - Daily bars, read by `api/yesterday.ts` and `api/cron/fetch-outcomes.ts`.
  - `$NDX` 1-minute bars feed `index_candles_1m`, written by `api/cron/fetch-spx-candles-1m.ts` and `api/cron/settle-index-candles.ts`.
- **Market internals**: `$TICK`, `$ADD`, `$VOLD` and `$TRIN` 1-minute bars, settled after the close by `api/cron/fetch-market-internals.ts`.
- **Out of scope:**
  - `/movers/$SPX`, read by `api/movers.ts`: the docs show no equivalent, and the probe doesn't look.
  - Account positions, read by `api/positions.ts`: the probe can't stand in for a Schwab account.

## What the probe must answer

1. **Chain feed, for the nearest live SPXW expiration** (today's 0DTE during market hours). For each metric, the share of contracts that have received a qualifying event at 5, 10, 30, 60 and 120 s, overall and within ±50 and ±100 points of spot. The metrics:
   - Greeks with a numeric `volatility` and `delta`
   - `Summary` with a numeric `openInterest`
   - `Quote` with a numeric bid and ask
   - `Trade` with a numeric price

   Also: the median number of Greeks updates a minute on near-the-money contracts, and which source gave spot.

2. **Live or delayed.**
   - The quote token's `level`.
   - Whether `dxlink-url` ends in `/delayed`.
   - The median lag between receipt time and event time for each event type that carries a time field.
3. **Index and internals symbols.** Which names, if any, deliver data for SPX, NDX, RUT, VIX, VIX1D, VIX9D, VIX3M, VVIX, TICK, ADD, VOLD and TRIN. It also checks the components ADD and VOLD could be built from. Each name is tried through REST discovery and over DXLink.
   - Delivering isn't enough. Schwab's internals failed by sending _wrong_ values, not nothing (`api/cron/fetch-market-internals.ts` and `api/_lib/market-internals-settle.ts`):
     - zeroed placeholders for `$ADD` and `$VOLD`
     - `$TICK`'s negative values clamped to 0
     - `$TRIN` at the wrong scale
   - So for every TICK, ADD, VOLD and TRIN form that delivers, the report gives `valueStats`: min, max, median, the count of negative values and the count of zero values. It gives these for the bars and for the live prices.
4. **Candle history depth** for each symbol and period in the candle list below. For each it reports:
   - the earliest and latest bar received
   - whether the history arrived complete, which means SNAPSHOT_END seen and no SNIP
   - whether the earliest bar sits at the requested start
   - which period syntax worked

   If the earliest bar sits at the requested start, the depth reads "at least N days": the request, not the server, set the limit. The control row below shows whether the server honoured `fromTime` at all.

5. **Extras:**
   - which `/market-metrics` IV fields come back filled for SPX and SPY
   - which fields `/market-data/by-type` returns for one SPXW option, which confirms or refutes "no Greeks over REST"

The probe reports numbers. It sets no pass/fail thresholds; the owner judges.

## Facts from the docs that the build relies on

The web-fetch agent and the spec reviewer read these on 2026-12-23. Each item is marked as one of:

- **docs**: verbatim from tastytrade's docs
- **dxFeed convention**: unverified for tastytrade
- **unknown**: the probe finds out

**OAuth** (docs, <https://developer.tastytrade.com/docs/authentication/oauth2/>)

- The request: `POST https://api.tastyworks.com/oauth/token`.
  - Headers: `Content-Type: application/json` and a `User-Agent`.
  - Body: `{"grant_type":"refresh_token","refresh_token":…,"client_secret":…}`.
  - `client_id` is optional, but "if you send it, it must match".
  - An optional space-separated `scope` requests a subset of the grant's scopes. The probe sends `"scope":"read"`.
- The response holds `access_token`, which lasts 15 minutes. Whether it also carries `expires_in` is unknown.
- REST calls send `Authorization: Bearer <access_token>`, a `User-Agent` and `Accept: application/json`.
- The base URL is `https://api.tastyworks.com`.

**Quote token** (docs)

- `GET /api-quote-tokens` returns `{"data":{"token","dxlink-url","level","expires-at","issued-at",…}}`.
- Never hardcode the host: use `dxlink-url` from the response.
- The token lasts 24 hours. The sandbox's `level` is `demo`, with a URL ending in `/delayed`.

**DXLink handshake** (docs, <https://developer.tastytrade.com/docs/guides/stream-market-data/> and `/asyncapi/tastytrade-streaming.asyncapi.yaml`)

1. The client sends `{"type":"SETUP","channel":0,"version":"0.1-DXF-JS/0.3.0","keepaliveTimeout":60,"acceptKeepaliveTimeout":60}`.
2. The server replies with SETUP, then `AUTH_STATE` `UNAUTHORIZED`.
3. The client sends `{"type":"AUTH","channel":0,"token":<quote token>}`.
4. The server replies `AUTH_STATE` `AUTHORIZED`. That reply carries a `userId`, which the probe must redact.
5. The client sends `{"type":"CHANNEL_REQUEST","channel":N,"service":"FEED","parameters":{"contract":"AUTO"}}`, where N is any non-zero number. The server replies `CHANNEL_OPENED`.
6. The client sends `FEED_SETUP`, with `"acceptAggregationPeriod":0.1`, `"acceptDataFormat":"COMPACT"` and `acceptEventFields`, one field list per event type. The server replies `FEED_CONFIG`.
7. The client sends `FEED_SUBSCRIPTION`: `{"type":"FEED_SUBSCRIPTION","channel":N,"reset":true,"add":[{"type","symbol"}…]}`.
   - **`reset: true` clears every earlier subscription on the channel before applying `add`** (docs, schema `DxlinkFeedSubscription.reset`).
   - A frame can also carry a `remove` array.
   - A Candle entry adds `"fromTime"`, in Unix epoch **seconds** (docs). dxFeed's own convention is milliseconds, so the probe checks it: see the candle step.
8. The client sends `{"type":"KEEPALIVE","channel":0}` about every 30 s. The server closes the connection after 60 s without one.

The docs define no ERROR message and no channel-cancel message. The probe logs any frame type it doesn't expect, verbatim and redacted.

**Field lists the probe requests**

From the docs' examples:

- `Quote`: `eventType, eventSymbol, bidPrice, askPrice, bidSize, askSize`
- `Trade`: `eventType, eventSymbol, price, dayVolume, size`
- `Greeks`: `eventType, eventSymbol, volatility, delta, gamma, theta, rho, vega`
- `Summary`: `eventType, eventSymbol, openInterest, dayOpenPrice, dayHighPrice, dayLowPrice, prevDayClosePrice`

Added on top of those, by dxFeed convention:

- time fields: `bidTime` and `askTime` on Quote, and `time` on Trade and Greeks
- for `Candle`, a field list that is entirely dxFeed convention: `eventType, eventSymbol, eventFlags, time, open, high, low, close, volume`

**FEED_CONFIG.** tastytrade's example FEED_CONFIG carries only `dataFormat` and `aggregationPeriod`.

dxFeed's spec (`dxlink-specification/asyncapi.yml`) shows a later FEED_CONFIG that carries `eventFields`, sent after FEED_SUBSCRIPTION and possibly in a different order from the one requested (`eventSymbol` before `eventType`). dxFeed's client (`dxlink-feed/src/feed.ts`, `processConfig`) merges `eventFields` from every FEED_CONFIG and parses COMPACT data only by them.

So the runner:

- **Merges every FEED_CONFIG** it receives, per channel and per event type.
- **Parses each type by its merged fields** once any FEED_CONFIG has named them. Until then, it parses by the requested fields.
- **Checks every parsed event's `eventType` value against the type label**, and counts an anomaly when they differ. A mismatch means the field order is wrong.
- **Reports every difference** between the requested and the configured fields.

**Rejected setup.** The setup counts as rejected when any of these happens:

- an `ERROR` frame arrives (dxFeed spec: `{"type":"ERROR","channel":…,"error":…,"message":…}`, with codes such as `INVALID_MESSAGE` and `BAD_ACTION`)
- the socket closes
- no FEED_CONFIG arrives within 10 s

On a rejection, the runner retries once with the docs' field lists only, on a new channel. If the socket closed, it opens a new socket and repeats the full handshake for the retry. It then reports that no event time is available.

**Missing values.**

- Event time 0 means unknown, by dxFeed convention, so lag maths treats it as missing.
- dxFeed's JSON doubles may also be the strings `"Infinity"` and `"-Infinity"`; the parser treats those as missing too.

**FEED_DATA, COMPACT** (docs)

- `data` alternates an event-type label and a flat values array. Each event is a run of N values, where N is that type's field count, with no wrapper around each run.
- Example: `["Trade",["Trade","SPY",559.36,13743299,100,"Trade","BTC/USD:CXTALP",58356.71,"NaN","NaN"]]`.
- A numeric field "may carry the string "NaN" when unavailable". The parser treats the strings `"NaN"`, `"Infinity"` and `"-Infinity"`, a JS `NaN`, `null` and a missing value as missing.

**Frame size and change rate**

- dxFeed's client caps a subscription frame at 8,192 bytes (`maxSendSubscriptionChunkSize: 4096 * 2` in `feed.ts`). 500 option entries would be about 22 KB, so the probe chunks frames by serialized size, at 8,192 bytes or less.
- The 10,000-changes-a-minute limit (docs) counts adds and removes. The runner tracks the entries it has sent in the last 60 s and waits before any frame that would take the total past 9,000.

**Candles**

- The period goes in the symbol, as in `AAPL{=5m}` (docs).
- Which forms work is unknown. The probe tries `{=1m}`, `{=5m}`, and both `{=d}` and `{=1d}` for daily bars.
- Limit: 100 concurrent Candle subscriptions (docs).
- **`fromTime` units are in dispute.** tastytrade's AsyncAPI says seconds. dxFeed's spec (`FeedTimeSeriesSubscription`, example `1610000000000`) says milliseconds.
  - Read as milliseconds, a seconds value points to January 1970, so the server sends all the history it has. The first bar then lands wherever that history starts, not near 1970, so the first bar's date can't tell the two readings apart.
  - So Pass B includes a **control row**: `SPY{=d}` from 10 days back.
  - About 7 bars means seconds were honoured. Dozens or more means the value was read as milliseconds, or ignored.
  - `fromTimeVerdict` makes that call, and the report says which reading applied to every depth.
- `eventFlags` bits, by dxFeed convention: TX_PENDING 0x01, REMOVE_EVENT 0x02, SNAPSHOT_BEGIN 0x04, SNAPSHOT_END 0x08 and SNAPSHOT_SNIP 0x10.
  - An empty snapshot arrives as one event with BEGIN, END and REMOVE all set.
  - A SNIP means the server cut the history short.

**Option chain** (docs, with gaps)

- `GET /option-chains/{symbol}/nested` returns `{"data":{"items":[chain…]}}`. Each chain carries `root-symbol` and `expirations[]`.
- Each expiration has `expiration-date`, `expiration-type`, `days-to-expiration`, `settlement-type` and `strikes[]`.
- Each strike has `strike-price` (a decimal string), `call`, `call-streamer-symbol`, `put` and `put-streamer-symbol`.
- The probe takes each contract's root from its OCC `call` symbol: the text before the padding.
- Whether `SPX`'s nested chain includes SPXW expirations is unknown.
  - The probe asks `/option-chains/SPX/nested` first.
  - If no usable SPXW expiration comes back, it asks `/option-chains/SPXW/nested`.
  - It records which request worked.

**Symbol discovery** (docs, `/openapi/instruments.yaml` and `/openapi/symbol-search.yaml`)

- `GET /instruments/search?instrument-sub-type=Index&query=<name>&limit=25` lists index instruments.
- `GET /symbols/search/{symbol}` returns symbol data. Whether that is one object or an array is unclear, so the probe accepts both.
- `GET /instruments/equities/{symbol}` returns `streamer-symbol` and `is-index`.
- How indexes are named on DXLink is unknown.

**REST quotes** (docs)

- `GET /market-data/by-type` takes comma-separated lists (`style: form, explode: false`): `index=SPX,VIX`, `equity=SPY` and `equity-option=<OCC>`.
- At most 100 symbols per request.
- Available "to funded account holders only".

**Limits that bound the run** (docs)

- DXLink allows 5 sessions, 25,000 subscriptions per session and 10,000 subscription changes a minute.
- REST has no published quota. The Terms (§2(9)–(10)) bar requests that strain tastytrade's systems.
- The probe makes up to about 150 REST calls, one at a time, 250 ms apart, so roughly 40 s.
  - Discovery alone is 16 names × 2 forms × 3 endpoints, or 96 calls.
  - By-type retries are capped at 40 single-symbol calls.
- A `$` in a path parameter is URL-encoded (`%24`).
- The `User-Agent` must be in `product/version` form (docs), for example `strike-calculator-probe/1.0`.
- **A 401 from `/oauth/token` is never retried.** The rate-limits page warns that repeated failed logins block the IP for about 8 hours.

## Design

### Files (one phase, one implementer)

| File                                    | Role                                                                                                                                                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/_lib/tastytrade-probe.ts`      | New. Pure helpers, with no I/O and no import from `api/` or `src/`.                                                                                                                                                                                       |
| `scripts/_lib/tastytrade-probe.test.ts` | New. Vitest table tests for every helper, collected by `SCRIPTS_TEST_INCLUDE` in `vitest.scripts.config.ts`.                                                                                                                                              |
| `scripts/_probe-tastytrade.ts`          | New. The runner: network I/O, the report and the output files. Shaped like `scripts/_probe-stocks-uw-schwab.ts`: `dotenv` loads `.env.local`, every printed line passes through redaction, and output goes under `docs/tmp/`, which `.gitignore` ignores. |
| `tsconfig.scripts.json`                 | Adds all three new files to `include`. Probe scripts are type-checked only when listed (see the file's header comment). Listing the runner also keeps `scripts/_lib/unchecked-writers.test.mjs` passing, since the runner value-imports `src/`.           |
| `docs/ENVIRONMENT.md`                   | One row for the three probe variables, marked "local probe script only".                                                                                                                                                                                  |
| `.env.example`                          | The three variables, left empty, under a comment. This follows `PERISCOPE_URL`, a script-only variable that has a row in `.env.example` and none in `api/_lib/env.ts`.                                                                                    |

`api/_lib/env.ts` is not touched: nothing in `api/` reads these variables.

Six files breaks the 5-file phase rule by one. The rule is soft (owner note), and two of the six are a one-line documentation row each.

### Helpers in `scripts/_lib/tastytrade-probe.ts`

- **`parseCompactFeedData(data, fieldsByType)`**
  - Turns one FEED_DATA `data` array into typed event records, keyed by field name.
  - The strings `"NaN"`, `"Infinity"` and `"-Infinity"`, a JS `NaN`, `null` and a missing value all become `null`.
  - A values array whose length isn't a multiple of its type's field count returns the whole events it could parse, plus an anomaly the runner counts and logs. The parser never throws on feed data.
  - An event whose `eventType` value differs from its label is also an anomaly.
  - An unknown event type is counted, not silently dropped.
- **`mergeFeedConfig(current, feedConfigFrame)`**: merges one FEED_CONFIG's `eventFields` into the per-channel map of field lists, and returns the new map. A FEED_CONFIG without `eventFields` leaves the map unchanged.
- **`occRoot(occSymbol)`**: the root of an OCC option symbol, or `null` when the symbol is malformed.
- **`pickExpiration(chainItems, todayCt, includeToday)`**
  - Picks today's date if `includeToday` is set and today is present; otherwise the nearest later date.
  - Prefers the `SPXW` root, then `SPX`.
  - Returns the expiration and its contracts, each as `{ strike, side, occSymbol, streamerSymbol }`. Strikes that fail to parse are skipped and counted.
  - Returns `null` when nothing qualifies.
- **`subscriptionFrames(channel, entries, maxBytes, withReset)`**
  - Splits entries into `FEED_SUBSCRIPTION` frames whose serialized JSON is at most `maxBytes`. The runner passes 8,192.
  - **Only the first frame carries `reset: true`, and only when `withReset` is set; every other frame omits `reset`.**
  - Empty `entries` with `withReset` set returns one clear frame, `{reset:true, add:[]}`. The runner uses it to end Pass A.
  - Empty `entries` without `withReset` returns no frames.
  - A single entry larger than `maxBytes` gets a frame of its own, and the helper notes the overflow.
- **`changeBudgetWaitMs(sentLog, nowMs, nextCount, limit)`**: how long to wait before sending `nextCount` more changes so the last 60 s stay at or under `limit`. The runner passes 9,000. `sentLog` holds `{ atMs, count }` entries.
- **`FirstQualifying`**: a small class. `note(metric, symbol, receivedMs, event)` records the first receipt time per (metric, symbol) only when that metric's predicate accepts the event. The metrics and predicates are listed under "What the probe must answer".
- **`coverageAt({ firstMs, subscribedAtMs, contracts, checkpointsS, spot, maxDistance })`**
  - The share of contracts whose first qualifying event arrived within each checkpoint, measured from that contract's own subscribe time (`subscribedAtMs`, the time its frame was sent).
  - `maxDistance: null` means all strikes.
  - `spot: null` with a numeric `maxDistance` returns "no spot", not a number.
- **`pickSpot(sources)`**: returns spot and its source, from the first usable source in this order:
  1. a numeric Trade price, or Quote mid, on the first DXLink SPX name that delivered
  2. the REST index quote's `last`, or else its `mark`
  3. the strike whose call `delta` is closest to 0.5
- **`medianUpdatesPerMinute(counts, windowS)`** and **`medianLagMs(lags)`**.
  - `medianLagMs` drops non-finite lags, and lags from an event time of 0.
  - Both return `null` for empty input.
  - As built: `medianLagMs` became `lagStats(samples)`, which returns the median and the number of usable samples (an event time of 0 or a non-finite lag leaves both). The runner leaves each symbol's first event of a type out of the lag samples and out of the Greeks update count: dxFeed sends the last known value first, and its event time can be hours old on a far-out-of-the-money contract. Coverage still counts it. Those first events get a median of their own, the snapshot age.
- **`valueStats(values)`**: min, max, median, the count of negative values, the count of zero values, and the count of non-null values, or `null` for no values. The report uses it for the internals instead of a single sample value.
- **`candleDepth(events)`**
  - Reads `eventFlags` from every event first, so snapshot begin, end and snip are recorded even from a removed event.
  - Then drops REMOVE_EVENT events and events without a numeric `close`, and de-duplicates by `time`, keeping the last.
  - Returns the earliest and latest time, the bar count, the flags seen, and `complete`: SNAPSHOT_END seen and no SNIP.
  - As built: there is no `candleDepth` export. The runner folds events with `CandleAccumulator`, and the tests use a local helper over it. `CandleAccumulator` also takes a shared `BarTimeBudget` (5,000,000 stored bar times across all series, so 100 series that each dump all history cannot exhaust the heap before a report is written). Once any cap is hit, `bars` is an upper bound, because a repeat of an unstored time counts again, and the report prints it as `~N`.
- **`fromTimeVerdict(controlDepth, requestedFromS, nowS)`** works from the control row (`SPY{=d}`, 10 days back):
  - `"seconds"`: at most 12 bars, all at or after the requested start less one day.
  - `"milliseconds-or-ignored"`: more than 12 bars, or the earliest bar more than 3 days before the requested start.
  - `"unknown"`: no bars, or an incomplete control.
  - As built, the order is: no bars is unknown; then more bars than the window has days (plus 2), or an earliest bar over 3 days early, is milliseconds-or-ignored whether or not the control is complete; only then is an incomplete control unknown, and only a complete one can say seconds. A dump of all history ends in SNIP or outlasts the window, and the evidence only grows as bars arrive, so the many-bars test holds on partial data too.
- **`atRequestedStart(depth, requestedFromS, periodS)`**: true when the earliest bar is within one period, or within 4 calendar days for daily bars, of the requested start. The report then says "at least N days".
  - As built: the tolerance is 4 calendar days for every period, and the function takes no period. A request that starts on a weekend or outside a session gets its first 1-minute bar days later, and a one-period margin would read that as "the server set the limit". The wide tolerance can in turn hide a cap near the request, so each candle result also carries `startGapDays` (the first bar's distance from the requested start, one decimal, from `startGapDays(depth, requestedFromS)`) and the printed line shows it: a weekend is a day or two, a server cap is not.
- **`redactSecrets(text, secretValues)`**
  - Masks each secret value of 8 or more characters.
  - Masks `Bearer …` and the JSON values of `token`, `access_token`, `refresh_token`, `client_secret` and `userId`.
  - Never truncates, so it is safe on whole saved responses.

### Runner flow (`scripts/_probe-tastytrade.ts`)

Flags: `--seconds` (chain window, default 120) and `--candle-seconds` (candle window, default 300).

1. **Setup.**
   - Load `.env.local`.
   - Exit, naming the missing variable, if `TASTYTRADE_CLIENT_SECRET` or `TASTYTRADE_REFRESH_TOKEN` is absent. `TASTYTRADE_CLIENT_ID` is optional.
   - Take today's date in ET, then decide `includeToday`. It is true when that date is a trading day (`isTradingDay` in `src/data/marketHours.ts`) and the ET time is before that date's close (`getMarketCloseHourET`, the same date). That covers the 12-24 early close and pre-market runs.
2. **Refresh** the access token with the `read` scope only. Print the HTTP status, never a token. On any failure, write the partial report and stop. A 401 is never retried.
3. **REST, one call at a time, 250 ms apart, each with a 15 s timeout.**
   - A failed call (non-2xx, timeout or bad JSON) is recorded with its status and redacted body, and the run carries on.
   - A pass is skipped only when its input is missing:
     - no quote token: no Pass A or B, so only the REST results are reported
     - no usable expiration: Pass A runs for the indexes only
   - `/api-quote-tokens`: print `level`, `expires-at`, and whether the URL ends in `/delayed`.
   - Chain lookup: SPX, then SPXW if needed.
   - Symbol discovery for every name in `CANDIDATE_INDEX_SYMBOLS`:
     - the twelve names in question 3, plus the components `ADVN`, `DECN`, `UVOL` and `DVOL`
     - each bare and with a `$` prefix
   - `/market-data/by-type`, in two kinds of call, so that one rejected symbol can't hide the answers that matter:
     - **The core call:** `index=SPX`, `equity=SPY,QQQ`, and one near-the-money SPXW option as `equity-option=…`.
     - **The candidate calls:** the remaining index candidates, in batches.
     - If a call fails, its symbols are retried one at a time, up to 40 single calls in total.
   - `/market-metrics?symbols=SPX,SPY`.
   - Save each response, redacted, under `raw/`. Only shapes go to the printed report and `run.log`: statuses, field names and counts (owner decision 3).
   - As built, the stop rules:
     - The first 401 from a call that carries the access token stops every later REST call. Each is recorded as skipped, with the reason, and the run moves on to the feed. A 401 from a call without that token (the refresh) does not count.
     - Five calls in a row that time out stop the REST step the same way. Any other answer resets the count.
     - A batch that returns 401 or 403 gets no single retries: a rejected symbol is not the cause. Single retries also run only for a batch of two or more symbols, and a retry label is built from fixed text and the symbol's position (`<label>-single-<n>`), so a picked option's name never reaches `report.json`.
     - Printed text, `run.log` and `report.json` go through `redact` and then `maskOptionSymbols`, which turns any OCC or streamer-style option name into `[option]`. Server error text may echo a symbol we sent.
4. **Pass A, chain and indexes: DXLink channel 3, with Node 24's global `WebSocket`.**
   - Run the handshake, then `FEED_SETUP` for Quote, Trade, Greeks and Summary.
     - As built: the session keeps the last `AUTH_STATE` it saw. If UNAUTHORIZED arrived before the first wait existed, the handshake sends SETUP without waiting for it and goes on to AUTH.
   - Subscribe all four types for every contract of the picked expiration, and Quote, Trade and Summary for every index candidate: the streamer symbols discovery returned, plus every candidate name.
     - As built: discovery takes `streamer-symbol` and `underlying-streamer-symbol` only from results whose `symbol` equals the queried name once a leading `$` and case are ignored (`findSymbolMatches`), so a look-alike such as SPXL is never filed under SPX while `$VIX` still yields `VIX`'s streamer symbol.
     - As built: `is-index` is stricter. Each form reads it only from results whose `symbol` is exactly that form (case ignored, `$` significant), so the bare TRIN is read from the equities endpoint's stock and not from the `$TRIN` index that the index search also lists. A form's reading is `index`, `not-index` or `conflict` (two exact sources disagree). The report marks every name read `not-index` or `conflict` ("discovery: not an index", or "discovery sources conflict"; the `not-index` reading can come from any exact match, so the marker names discovery, not the equities endpoint). A streamer symbol takes the reading of the item that listed it (that item's own `is-index`, or unknown), never the reading of the form's row, unless it is a form with a reading of its own. Without that, the bare TRIN row would hand the stock's reading to the `$TRIN` index item's streamer symbols.
   - Send the frames from `subscriptionFrames` (8,192 bytes at most, `reset: true` on the first frame only).
     - Before each frame, wait as long as `changeBudgetWaitMs` says.
     - Record each contract's subscribe time.
   - Merge every FEED_CONFIG (`mergeFeedConfig`) and parse by the merged fields.
   - Send a keepalive every 30 s.
   - Record first-qualifying arrivals, per-symbol event counts, and the event-time lags.
   - Listen for `--seconds`. Then send the clear frame on channel 3 (`subscriptionFrames(3, [], 8192, true)`), which ends Pass A's subscriptions. It goes through the change budget too.
5. **Pass B, candles: DXLink channel 5, after Pass A, so the history bulk can't distort the chain timing.**
   - Send `FEED_SETUP` for Candle only.
   - Subscribe the candle list below, under 100 entries, with `reset: true` on the first frame only.
   - Listen until every candle subscription reports SNAPSHOT_END or SNAPSHOT_SNIP, or until `--candle-seconds` runs out.
   - Mark any subscription without SNAPSHOT_END "incomplete", not "complete at its earliest bar".
   - Keep at most 1,000,000 bars per subscription and count the rest without storing them. If the server reads `fromTime` as milliseconds it sends all the history it has, and that needs a bound.
6. **Deadlines.**
   - The process deadline starts when the socket opens: both windows plus 60 s.
     - As built: it starts just before Pass A opens its socket (REST calls before it are not counted), and the slack is 480 s, not 60 s. One pass can spend 55 s opening the socket, 30 s on setup, 55 s on a reopen and 30 s on the retry setup (170 s), two passes 340 s, and the two 60 s change-budget waits bring it to 460 s. A 60 s slack would cut a run that was only slow to set up.
     - As built: a partial exit keeps what each pass had by then. A pass registers its own result function before it subscribes, and the exit path runs it (marked `partial`) before the report is written. The fix saves each pass's own data: Pass A's on a socket close during its window, Pass B's on the deadline or Ctrl-C. (Once a pass has its results it deletes the function, so Pass A's data was never at risk from a later deadline.) `report.dxlink.frameCounts` is filled the same way.
     - As built: a pass that has taken its results stops the session counting as "streaming" before it sends its clear frame (`endChannel`). A close during that frame, or between the passes, no longer ends the run as partial: Pass B finds the closed session and reopens it.
   - On that deadline, an unexpected socket close or any uncaught error, the runner writes a partial `report.json` and `run.log` (marked `"partial": true`, with the reason) before it exits nonzero.
   - Nothing outlives the run.
7. **Report.** Print and save:
   - chain coverage per metric and checkpoint, overall and near the money
   - spot and its source
     - As built: the printed report and `report.json` carry only whether a spot was available and its source (`dxlink-trade`, `dxlink-quote-mid`, `rest-last`, `rest-mark`, `call-delta-nearest-half` or none), never the number (owner decision 3). The value is saved under `raw/` only.
   - the median Greeks update rate
     - As built: the update count leaves out each symbol's first Greeks event (the snapshot), and the Quote lag line carries a note that bid and ask times may be whole seconds, which adds up to about 500 ms to its median.
   - index names and candle rows that discovery reads as not an index (the equities endpoint's stock TRIN, say) carry "(discovery: not an index)", so an equity price is never read as an index delivery.
   - live versus delayed (level, URL and lags)
   - per index name, whether it delivered, and for the internals their `valueStats`
   - candle depth per symbol and period, marked "at least" where the request set the limit
   - the `fromTimeVerdict`
   - the market-metrics fields present
   - the REST option-quote fields
   - parser anomalies, unexpected frames, and FEED_CONFIG differences

   Write everything to `docs/tmp/tastytrade-probe/<run stamp>/`. The stamp is `new Date().toISOString().replace(/[:.]/g, '-')`, as in `scripts/_lib/futures-contract-repair.ts`, because Windows folder names can't contain `:`.

### Candle list (Pass B)

For each "index" entry, the probe uses the names that delivered in Pass A. If none did, it uses every candidate form, bare and `$`.

| Symbols                                                       | Period             | From          |
| ------------------------------------------------------------- | ------------------ | ------------- |
| SPY (**control row**, for `fromTimeVerdict`)                  | `{=d}`             | 10 days back  |
| SPX index, SPY                                                | `{=1m}`            | 400 days back |
| SPX index                                                     | `{=5m}`            | 400 days back |
| NDX index                                                     | `{=1m}`            | 400 days back |
| AAPL (stands in for `api/ticker-candles.ts`'s any-stock bars) | `{=1m}`            | 30 days back  |
| SPX index, VIX index                                          | `{=d}` and `{=1d}` | 20 years back |
| VIX3M index                                                   | `{=d}`             | 20 years back |
| VIX, VIX1D, VIX9D and VVIX indexes                            | `{=5m}`            | 400 days back |
| TICK, ADD, VOLD, TRIN, ADVN, DECN, UVOL and DVOL, every form  | `{=1m}`            | 30 days back  |

Every row gets probed, whether or not it delivered in Pass A. After hours an index may send no quotes but still have bar history.

### Safety

- **Read only.** The calls are the token refresh, GETs and the DXLink socket. No order, account or `/accounts/{n}` endpoint is called. The refresh asks for the `read` scope only.
- **No secret leaves the process.** The refresh token, client secret, access token, quote token and `userId` are never printed or saved: every printed line and every saved file passes through `redactSecrets`.
- **Data stays on the owner's machine.** It lands only in `docs/tmp/`, which is gitignored. It is never committed, served, written to Neon or shown to anyone (Terms §8(4)). The owner may delete the run folder once the numbers are read.
- **Nothing else is touched.** No database, Redis or Schwab call, so the probe can run during market hours without racing the Schwab crons.
- **Load.** One process and one socket. It is network-bound.

### Deploy impact

- One no-op Vercel build. `tsconfig.scripts.json` sits at the repo root, and `vercel.json`'s `ignoreCommand` skips only `scripts/`, `docs/` and the other listed paths.
- No Railway service redeploys. The nightly service's `scripts/` watch paths are named Python files, listed under "Watch paths" in `nightly/README.md`, and the probe touches none of them.

## Tests (TDD for the helpers)

`scripts/_lib/tastytrade-probe.test.ts`. All symbols and values are made up.

- **`parseCompactFeedData`:**
  - a single event
  - two events packed into one values array (the docs' Trade example)
  - two event types in one `data` array
  - `"NaN"`, `NaN` and `null` becoming `null`
  - a values array of the wrong length, which returns the whole events plus an anomaly
  - an unknown event type, which is counted
  - an empty `data` array
  - `"Infinity"` and `"-Infinity"` becoming `null`
  - parsing by a configured field order that differs from the requested one
  - an `eventType` value that differs from its label, which is an anomaly
- **`mergeFeedConfig`:** two FEED_CONFIGs with different types merge; a later one for the same type replaces the earlier one; one without `eventFields` changes nothing.
- **`occRoot`:** SPXW and SPX symbols, a symbol without padding, an empty string.
- **`pickExpiration`:**
  - today present with `includeToday` true
  - today present with `includeToday` false, which picks the next date
  - today absent
  - SPXW preferred over SPX on the same date
  - nothing qualifying, which returns `null`
  - malformed strike prices, which are skipped and counted
- **`subscriptionFrames`:**
  - many entries split into frames that are each at most `maxBytes` once serialized, and only the first has `reset: true`
  - `withReset` false puts no `reset` on any frame
  - empty entries with `withReset` give exactly one clear frame
  - empty entries without `withReset` give no frames
  - an oversized single entry gets its own frame and is noted
- **`changeBudgetWaitMs`:** under the limit gives 0; over the limit waits until the oldest entry that has to age out is 60 s old; entries older than 60 s are ignored.
- **`FirstQualifying`:** a NaN-volatility Greeks event followed by a numeric one records the second event's time. A later qualifying event doesn't overwrite the first.
- **`coverageAt`:**
  - checkpoints before any arrival, then after all arrivals
  - per-contract subscribe times, so a later batch isn't penalized
  - the ±distance filter
  - `spot: null` with a distance
- **`pickSpot`:** each source in order, and no usable source.
- **`candleDepth`:**
  - duplicate times de-duplicated
  - a REMOVE_EVENT bar dropped
  - the empty snapshot (BEGIN, END and REMOVE in one event) recorded as complete with zero bars
  - a SNIP making the depth incomplete
  - no SNAPSHOT_END making it incomplete
- **`fromTimeVerdict`:** 7 bars inside the window reads as seconds; 300 bars reads as milliseconds-or-ignored; an earliest bar a month early reads as milliseconds-or-ignored; no bars, or an incomplete control, reads as unknown.
- **`atRequestedStart`:** the earliest bar at the requested start, within one period, is true; well after it is false; a daily bar 3 days after the start, which covers a weekend plus a holiday, is true.
- **`medianUpdatesPerMinute`, `medianLagMs`:** odd and even counts; empty input gives `null`; a zero event time and non-finite lags are dropped.
- **`valueStats`:** mixed signs; all zeros; empty input gives `null`.
- **`redactSecrets`:**
  - each pattern masked
  - a value shorter than 8 characters left alone
  - no truncation of a long input

The runner gets no unit test, like every other `scripts/_probe-*.ts`. Its logic lives in the tested helpers, and listing it in `tsconfig.scripts.json` puts it under `npm run lint`'s type-check.

## Data dependencies

- **Environment variables.** Local only; the owner adds them to `.env.local` by hand.
  - `TASTYTRADE_CLIENT_SECRET` and `TASTYTRADE_REFRESH_TOKEN`
  - optionally `TASTYTRADE_CLIENT_ID`
- **Owner steps at my.tastytrade.com** (Manage → My Profile → API):
  1. Regenerate the client secret **first**. Regenerating invalidates every active grant, so a grant made before it would die.
  2. Then create the personal grant.
     - Scopes are set on the OAuth _application_ (`read`, `trade`, `openid`); "Create Grant" offers no scope choice. The probe needs `read` only, so leave `trade` off the application if you can edit its scopes.
     - Either way, the refresh asks for `read` only.
     - The OAuth docs require 2FA only when a third-party app asks a customer for access; they say nothing about 2FA for a personal grant.
  3. The client secret is shown once. Keep a copy in a password manager: a later `vercel env pull .env.local` likely rewrites `.env.local` and drops hand-added keys (unverified).
- **A funded, fully onboarded account.** REST market data is "available to funded account holders only" (`openapi/market-data.yaml`). A customer who isn't fully onboarded gets `quote_streamer.customer_not_found_error` from the quote-token call (streaming guide). If the run shows a 403, that error, or a `demo` or `/delayed` level, the cause may be the account, not the API, and the report says so next to the result.
- No tables, migrations or deployed configuration.

## Owner decisions

1. **Run the probe at full scope despite the Terms concerns** (owner, 2026-12-23). See "API Terms and the owner's decision".
2. **Chain scope: the nearest live SPXW expiration only** (owner chose "as designed", 2026-12-23).
   - Not covered: the 12–16 DTE window `analyze-context-fetchers.ts` reads, and the multi-ticker chains `fetch-strike-iv.ts` reads (`$NDX`, `$RUT`, ETFs).
   - A follow-up run can widen it.
3. **Claude reads only the aggregate summary** (owner, 2026-12-23). If Claude runs the probe or reads its output, the data passes to Anthropic, arguably a third party under §8(4).
   - The printed report, `run.log` and `report.json` hold aggregates only: shares, counts, dates, field names, `valueStats` and verdicts.
   - Prices, IVs, bars, REST bodies and every FEED_DATA sample go only under `raw/`, which Claude never opens.
   - Every printed line passes through redaction and contains no market value.
4. **Account status is "not funded / not sure"** (owner, 2026-12-23). The report names an account cause next to any 403, `customer_not_found_error`, or `demo` or `/delayed` level (see "Data dependencies"). Every REST result and pass still gets reported, whatever fails.

## Open questions (default picks)

1. **Side-by-side comparison with Schwab's chain** (IV and delta for the same strikes at the same moment).
   - Default: **out**. Do it as a follow-up if the chain coverage is good.
   - Why: it would need no Schwab token. `api/cron/fetch-strike-iv.ts` already writes SPXW `iv_mid`, `mid_price`, `oi` and `volume` to `strike_iv_snapshots` every minute, so a later script can compare the probe's same-minute numbers against Neon. Keeping that out keeps this probe free of any database read.
2. **Windows.** Default 120 s for the chain and 300 s for the candles, overridden by `--seconds` and `--candle-seconds`.

## When to run it

- The script works at any hour, but the chain coverage, update-rate and lag numbers mean something only during regular trading hours.
- The next sessions:
  - 2026-12-24, a half day closing at 12:00 CT
  - 2026-12-28 (Monday), a full day
- 2026-12-25 is a holiday, and 12-26 and 12-27 are a weekend.
- An after-hours run still answers the symbol, candle and REST questions.
