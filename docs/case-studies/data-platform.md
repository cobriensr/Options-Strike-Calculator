# A licensed market feed: drops, repeats and who may see it

A Railway service holds websocket connections to Unusual Whales, an options-market data provider, and writes what arrives into Postgres. The feed drops connections and doesn't replay what it missed, every path into the database can deliver a row twice, the database costs money for every hour it is awake, and the license says who may see the data. This page covers what I put in place for each, and what still has no answer.

## The problem

This is a single-owner tool for trading same-day S&P 500 index options, and I trade with it. Its alerts and charts read options trades, net flow and dealer positioning from the stream within seconds to minutes, and its research needs a complete history of the same data. Three parts do the work: `uw-stream`, which holds the sockets and writes to Neon Postgres; a nightly job, which lands each day's full trade tape in R2 storage and corrects the database from it; and the Vercel functions that serve the app. Licensed data may reach only a visitor with a login.

## What made it hard

**The provider's limits are easy to miss.** When I hit the limits in June 2026, the provider capped a connection at 50 channels; it also allows an API token 10 connections. Past a cap, it answers a join with an error frame that names no channel. In June one socket asked for all of about 260 channels and got 50 of them: no net flow, no dealer positioning and only part of the option trades, for about 20 hours. The service logged the error frame as a malformed frame, so nothing alerted.

**The feed drops and doesn't replay.** From October 29 to November 13, 2026, the sockets disconnected 1,072 times, about 70 to 120 times a weekday across the six sockets of the time. Nearly all were resets on the network path or closes from the provider's side. On the one day measured, a drop cost about 1.8 seconds on one socket, and trades sent in that time were gone.

**Every path can deliver a row twice.** A reconnect, a second socket, a repair job run again, or the nightly tape landing the same day twice all write rows the database may already hold.

**The license follows the data, not the endpoint.** Values computed from licensed data are licensed too, and nothing in the code records where an endpoint's numbers came from.

## What I put in place, and why

Claude Code agent sessions made 396 of the 402 commits to `uw-stream/` and all 178 to `nightly/`.

**Channels split across sockets under the caps** ([config.py](../../uw-stream/src/config.py), [router.py](../../uw-stream/src/router.py)). The service joins 267 channels on 9 sockets, at most 45 a socket, leaving margin under 50. The split is computed from the channel list, a layout that would need more than 10 connections stops the boot, and the router now reports the provider's error frames. The cost is the connection cap: 9 of the 10 connections are in use.

**Two sockets for every option-trade channel** ([option_trades.py](../../uw-stream/src/handlers/option_trades.py)). Each of the 86 per-ticker option-trade channels is joined on two sockets. The second copy of a trade is dropped by its id in memory, before the write queue, because the live alerts sum premium there; `ON CONFLICT (ws_trade_id) DO NOTHING` catches it again in the database. The memory check keeps two maps that rotate every 60 seconds, so its size is bounded by time. The reason: 60–65% of the drops on the two trade sockets came with no other socket dropping within 2–3 seconds, gaps a mirror should cover. The cost is every option trade sent twice. Some failures remain: a join lost on one socket is hidden by the other's acknowledgement, and a full queue can drop the first copy so that the second is thrown away as a duplicate. Nothing else is mirrored.

**Sockets that stay connected and go quiet** ([stuck_sockets.py](../../uw-stream/src/stuck_sockets.py)). A socket that drops reconnects by itself; one that stays connected and stops sending passes every connection check. A watchdog looks every 5 seconds. A trade socket with no trade for 60 seconds, while its twin received at least 100 trade messages, is reported to Sentry and forced to reconnect; the twin carries the trades for the 2 seconds or so that takes. If both copies of a trade feed go 60 seconds without a trade during the regular session, both are reported and reconnected. A change on December 30 extends the watch to the sockets that carry net flow and dealer positioning, from 15 minutes after the open to the close: 6 minutes with no data brings one reconnect and an alert, and 2 minutes disconnected brings an alert. It went live after that day's close. Its first session, on December 31, gave it nothing to do: those sockets stayed connected and kept sending data, so it raised no alert and forced no reconnect. A socket is forced to reconnect at most once every 5 minutes, and alerts are held to one every 5 minutes for each socket, and separately for each twin pair. The checks judge whole sockets, so they miss one channel going quiet while the rest of its socket keeps sending.

**Writes that are safe to repeat** ([db.py](../../uw-stream/src/db.py)). Every table the service writes has a conflict key built from the data: the provider's trade and alert ids, its timestamps (cut to the minute where rows are per minute), the trade date, or a fixed grid of session times. Two tables are the exceptions: a settings row keyed on the process's start time, and a list replaced inside its parent row's transaction. Writes normally go in batches of 500 rows or every 2 seconds, and each queue is bounded and drops the oldest when full. The cost of "insert or ignore": a futures bar written from a partial minute stays partial until a repair rebuilds it, and two identical dark-pool prints, which carry no id, merge into one.

**Repairs after the fact.** With no replay, the only repair is a later fetch from the provider's REST API or from the nightly tape. Twice a day, Monday to Saturday, a job fills missing futures minutes and rebuilds short ones; futures block trades are refetched each weekday after the close. The running net-flow totals for SPY and QQQ, kept every five minutes, are checked after each weekday close: if one is missing, or off by at least 1% of the day's largest, every total that differs that day is rewritten. SPX is still checked in shadow only. The nightly job corrects the live ask-side alerts from the full tape.

**Letting the database sleep** ([night_hold.py](../../uw-stream/src/handlers/night_hold.py)). Neon bills compute while the database is awake, and futures trade through the night. A stream writing about every 20 seconds, and a job querying every 5 minutes, never left it quiet long enough to suspend. From 18:00 to 05:00 CT the service holds futures bars and blocks in memory and writes them at minute 3 of each hour, on shutdown and at 05:00, and the Vercel job now reaches the database once an hour. On the two nights measured, night-time compute fell 60% and 63% against one night before the change ([design and as-built notes](../superpowers/specs/2026-12-07-neon-overnight-sleep-design.md)). The database still wakes for those writes and a few night jobs. The cost is that a crash loses up to an hour of held rows. The bars and blocks come back from their repairs; a per-contract volume tally doesn't.

**The nightly tape** ([nightly/README.md](../../nightly/README.md)). A Railway job, Tuesday to Saturday, lands each day's full trade tape in R2 as one Parquet file. It catches up as many as 30 missed days and lands again any of the newest five that the provider changed. A tape upload is kept only if R2 reports the same byte count; otherwise it is deleted and the day fails. From the tape the job settles the outcomes of past alerts and corrects the live ask-side alerts. Then it refits the Lottery Finder's scoring weights in shadow and publishes research reports. Its 15 steps run in a fixed order; a step that fails doesn't stop the rest, reaches Sentry with its name, and makes the run exit non-zero. A refit that passes is stored and changes no live score, because promotion is a constant set to false in the code ([constants.py](../../nightly/src/constants.py)). Turning it on takes a reviewed commit.

**Who may see the data.** The rule: Schwab data may be shown to anyone; data from Unusual Whales or GEXBot, including values computed from it, needs an owner or guest login. One exception is mine: I keep the research charts public.

- On the server, the 19 read endpoints built on `withDbReader` state their audience in its signature ([request-scope.ts](../../api/_lib/request-scope.ts)): 2 owner, 16 owner-or-guest, and 1 public, the research charts' listing. Another 60 endpoints call a login check themselves: 41 for owner or guest, 19 owner-only. Refusals are sent with `no-store`.
- In the browser, a visitor with no login doesn't fetch those endpoints, and the app deletes licensed data left in local storage by an earlier session ([licensed-client-caches.ts](../../src/lib/licensed-client-caches.ts)). A test pins the list of storage keys, so renaming one fails the test instead of leaving the old key in every browser.

The rule is applied by hand. On October 25, 2026, an audit found an endpoint serving licensed values with no login, and two login-gated responses that a CDN could have cached and handed to a visitor without one. All three were fixed the next day.

## Evidence

As of December 30, 2026:

- 267 channels on 9 sockets, 353 joins with the mirrors.
- 1,072 drops from October 29 to November 13, 2026, before the mirrors.
- Night-time compute (18:00–05:00 CT): 90,206 CU-seconds on December 3, then 36,280 and 33,102 on December 9 and 10.
- Tests: `uw-stream` has 55 test files and 2,743 test functions; `nightly` has 28 files and 1,095.

## What's still open

- No test checks the licensing rule as a whole. Nothing in the code records which endpoints serve licensed data, so there is nothing to check a guard against; it rests on review and on audits by hand.
- Several stream tables have no scheduled repair. Raw option trades and dark-pool prints can be reloaded by hand, and dealer positioning by strike only as an end-of-day snapshot. Flow alerts and per-ticker net-flow ticks lost in a drop have no way back.
- The `uw-stream` tests mock the database, so no test runs an `ON CONFLICT` against a real Postgres.
- The nightly tape upload is checked by size only. Its SHA-256 is stored but never compared, and the research JSON isn't checked at all.
- Nothing stops a new scheduled job from waking the database at night.
- A nightly check that compares what was stored for each table and column with that series' own history is designed and being built. None of it runs yet.

## Where to look

- [uw-stream/README.md](../../uw-stream/README.md): channels, sockets, the mirror and the night hold.
- [config.py](../../uw-stream/src/config.py) (`channel_shards`) and [option_trades.py](../../uw-stream/src/handlers/option_trades.py): the split and the duplicate check.
- [nightly/README.md](../../nightly/README.md) and [pipeline.py](../../nightly/src/pipeline.py): the tape and the steps.
- [request-scope.ts](../../api/_lib/request-scope.ts) and [guest-auth.ts](../../api/_lib/guest-auth.ts): who may read what.
