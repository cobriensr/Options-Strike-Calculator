---
status: Approved (owner, 2026-12-12); Phase 1a built 2026-12-13 (@vercel/functions 3.13.0; the cli-config zod override and Dependabot ignore removed with it); Phase 1b built 2026-12-13 (rule 3176627 filtered first, owner OK); Phase 1c built 2026-12-13 (pushed eeec86899; a preview showed vercel.json loads in a deployed cron; first production runs of both wrappers checked in ok, with cron.state_failed at 0); 1d spec settled 2026-12-14 (open questions 5 and 6, Owner decision 7, two spec reviews); Phase 1d built 2026-12-14 (three reviewed tasks plus a final review on Opus; pushed fa2d8cefc; the cron-watchdog monitor checked in ok, its first two production runs returned success with no new incidents and malformed 0, and cron.state_failed stayed at 0); Phase 1 gate (5 trading days) next; its job counts were taken on 2026-12-12, before the retire-ws-crons removals (fetch-strike-trade-volume on 2026-12-16 and fetch-gex-strike-expiry-etfs), so the present counts are lower
date: 2026-12-12
supersedes-in-part: docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md (owner decision 1 and the "entry or exemption" coverage rule)
---

# Cron monitor trim: the cron wrappers report their own failures, a watchdog catches jobs that never ran, and Sentry keeps 11 monitors

## Goal

Cut the Sentry cron-monitor bill from 83 monitors to 11 (10 billed). First, the cron wrappers report every failure that only the monitors catch today as a `cron_health` event, and a watchdog cron reports any job that never ran. Then the per-job monitors are deleted, except for a short list of safety nets and the watchdog's own.

The owner settled all six decisions the three spec reviews raised on 2026-12-12, and a seventh, from the Phase 1d review, on 2026-12-14. They are under Owner decisions, at the end.

## Why (evidence, 2026-12-11)

**Cost.** Sentry bills each active cron monitor per billing period (`docs.sentry.io/pricing/quotas/manage-cron-monitors`). Every plan includes one. Muting a monitor does not stop the charge; deactivating or deleting it does. A monitor that was active at any point in the current period still counts for that period. The project has 83 active monitors: 82 come from `SCHEDULE_MAP` (`api/_lib/cron-schedules.ts`) and one is `nightly-tape` (Railway, `nightly/src/main.py`). At $0.78 per extra monitor, that is about $64 a month. The price comes from the December Sentry audit and has not yet been checked on the Subscription page.

**What the monitors actually caught.** In the last 90 days, 17 of the 83 monitors raised a cron-failure issue (`issue.type:monitor_check_in_failure`), 1,929 events in all. A read-only classification of every issue found:

- **About 1,700 events were noise from one bug** (issues E9, B3, 9B, 96 and part of 8S). A check-in sent after the response was flushed was lost, so Sentry reported the run as missed. It was fixed on 2026-10-22/23 (6878c4b9b), and none has occurred since.
- **Many duplicated an ordinary issue that fired in the same second**: MW/MV, KX/KW, MT/JJ, MC/MB, J3/J4, KZ/KY (11-12), MG/KT (11-23), and 8S/JE (10-27 to 11-13).
- **A monitor was the only signal in two kinds of case:**
  - **A run killed at its `maxDuration`.** On 10-16 and 10-20 to 10-23, evaluate-round-trip runs were killed at the 60 s limit with no exception. 16,239 lottery fires and 167 silent-boom alerts aged out unevaluated (b7911860f). detect-periscope-put-lottery had daytime timeouts from 10-19 to 10-28. nightly-tape timed out on 11-26, cause unknown.
  - **A run that failed without raising an exception.** fetch-spx-candles-1m answered 500 on 11-18 and 12-09; `withCronCheckin` maps `res.statusCode >= 400` to an `error` check-in and captures nothing. fetch-market-internals failed the same way on 11-18.
- **"Never ran" (a missed check-in with no run behind it):** none in the 90-day window was real. The only one was a single self-healing miss on schwab-reauth-reminder (KF, 11-05). **But the failure has happened, just before the window:** archive-gexbot crashed at module load from 2026-09-08 to 10-02 "with no Sentry event because nothing ran". A dependency bump caused it: uuid 12 is ESM-only, and thrift `require()`s it (8c5101796; the comment on `SCHEDULE_MAP['archive-gexbot']`). archive-gexbot had no monitor until 10-02, so the classification can't see it.
- **The monitor is also the only email for failures that do reach Sentry** (spec review, 2026-12-12):
  - A run that throws `TransientDbError` captures nothing by design. `docs/superpowers/specs/sentry-noise-fixes-2026-11-13.md` allowed that because the monitor still emails. The "Cron DB timeouts: 3+ in 1 hour" metric alert misses an isolated daily failure.
  - A run whose exception joins an issue that is already open usually emails nobody. Rule 3176627 fires on a new high-priority issue, or on an open issue that escalates to high priority; a plain repeat does neither. Today the error check-in opens a monitor incident, and rule 6262822 emails it.

So the per-job monitor covers four failure modes, not one:

- a run killed at its time limit;
- a run that failed without raising an exception;
- a failed run whose only email is the monitor's;
- a job that never ran.

The wrapper can detect the first three itself (Phase 1b). The fourth needs something outside the job: a watchdog that checks each job's heartbeat (Phases 1c and 1d, Owner decision 2).

The third spec review found a fifth: a run that dies before its time limit without an exception, such as one out of memory. Today the monitor's `maxRuntime` timeout catches it. After the trim, a marker that each run sets at its start and clears at its end does instead (Phases 1c and 1d, Owner decision 6).

## How it works today (read 2026-12-12)

- **`withCronInstrumentation`** (`api/_lib/cron-instrumentation.ts`):
  - It sends check-ins only when `SCHEDULE_MAP[jobName]` exists.
  - A thrown error is `Sentry.captureException`'d. The exception is a `TransientDbError`, which logs a warning and counts `cron.db_timeout` instead.
  - A returned `status: 'error'` only sets the completion check-in to `error`. There is no capture.
  - A run killed at `maxDuration` sends nothing. Sentry sees an `in_progress` with no completion and opens a timeout after `maxRuntime`.
  - It ends with `flushSentry()` (`waitUntil(Sentry.flush(2000))`).
- **`withCronCheckin`** (same file) is used by 17 crons, including the `audit-*` jobs, `backup-tables` and `fetch-spx-candles-1m`:
  - With no `SCHEDULE_MAP` entry, or an unauthenticated request, it runs `inner` with no observability at all.
  - Otherwise a response with `res.statusCode >= 400` becomes an `error` check-in.
  - A throw becomes an `error` check-in and is rethrown. The wrapper captures nothing.
  - It never calls `flushSentry`, and it never calls `reportCronRun`. Each handler reports to Axiom itself; the wrapper's doc comment says it "does NOT touch reportCronRun".
  - 15 of its 17 handlers capture their own failure before answering 500 (spec review count).
- **`cronGuard`** (`api/_lib/cron-helpers.ts`) handles a config failure, such as `UW_API_KEY` unset, by logging an error and answering 500 with no Sentry capture. Under `withCronInstrumentation` (`if (!guard) return;`) the only signal today is the missed check-in.
- **`sentryCheckInDirect`** sets `environment: process.env.VERCEL_ENV ?? 'production'`, with no production gate. A process with `SENTRY_DSN` and a valid cron bearer but no `VERCEL_ENV` posts check-ins labelled `production`. The SDK in `api/_lib/sentry.ts` is disabled in the same state (`enabled: process.env.VERCEL_ENV === 'production'`). The verifier found no local workflow that triggers this today. `vercel dev` sets `VERCEL_ENV=development`, and vitest blocks outbound network since aa8794edf. It is hardening, not a live bug.
- **`api/__tests__/cron-schedules.test.ts`** requires every `vercel.json` cron to have a `SCHEDULE_MAP` entry or an `UNMONITORED_CRONS` exemption (today only `/api/health`). It also requires each mapped job's file to register a wrapper under that name (`wrappedJobNames`).
- **Alert routing** (memory `sentry-cron-alert-routing`):
  - Rule 6262822 emails monitor failures. It is connected per monitor, and Sentry doesn't attach new monitors to it automatically.
  - Issue-stream rule 3176627 has two triggers: `new_high_priority_issue` and `existing_high_priority_issue` (an open issue escalating), with a 30-minute frequency (read from the workflow API, 2026-12-12). A plain repeat on an open issue emails nobody.
  - Alerts that must email every time use an `every_event` rule filtered on a `component` tag. Examples: 6345235 (`stuck_sockets`) and 6474579 (`index_candles`).
- **Time limits.** 28 `vercel.json` `functions` entries set `maxDuration`. Some cron files repeat theirs in a file-level `export const config`. Every other cron runs on the platform default.
- **A returned `'partial'` or `'skipped'`** sends an `ok` check-in (`withCronInstrumentation`), so neither is a failure today.
- **Schedules** (counted 2026-12-12):
  - `vercel.json` has 90 cron entries: 82 `/api/cron/<job>` paths plus `/api/health`.
  - Four jobs have more than one crontab. `fetch-gexbot-fast`, `fetch-gexbot-strikes` and `populate-periscope-from-gexbot` have three each; `fetch-futures-session-stats` has two.
  - Every crontab uses `*` for day-of-month and month.
  - `SCHEDULE_MAP` is not a copy of `vercel.json`. Eight entries are ET-local crontabs (`timezone: MARKET_HOURS_TZ`, see `DST_TAIL_NOTE`), and an entry holds one crontab even when the job has several.
  - The job name is the path's last segment, and `cron-schedules.test.ts` already derives it that way.
  - That test also carries a test-only crontab parser (`expandField`, `parseCron`).
- **Upstash.** `api/_lib/redis.ts` exports the shared `redis` client and `limiterRedis`, a fail-fast client that makes one attempt and gives up after 1.5 s.
- **JSON at runtime.** `api/_lib/flow-regime.ts` imports a repo JSON file with `with { type: 'json' }`, so a function can read `vercel.json` the same way.

## The runtime deadline API

`@vercel/functions` exports `getDeadline()`. It returns the current invocation's termination time as a `Date`: "the time when Vercel will terminate the invocation if it has not completed, based on the function's configured `maxDuration`", including `waitUntil` work. It returns `undefined` outside the Vercel runtime (Vercel docs, "Vercel Functions package: getDeadline"). It reads the per-request context (`getContext().deadline`, `deadline.js` in the package), so it is per invocation and safe under Fluid Compute concurrency. It also already accounts for cold-start time, so the wrapper never needs to know a job's `maxDuration`.

The installed version is 3.6.2, which **does not** have it. 3.12.3 and 3.13.0 do (checked in the npm tarballs). `package.json` allows `^3.4.4`, so 3.13.0 is a minor upgrade. 4.0.0 shipped 2026-12-11 and is a major. Whether production populates `deadline` for cron invocations is **unverified**. Phase 1 measures it before anything depends on it.

## Phases

### Phase 1: new signals, while all monitors stay

Ship the new signals while all 83 monitors still run, so each one can be checked against the monitor it replaces. Phase 1 ships as four commits, each pushed on its own:

- **1a** changes no production behavior. It moves the test suite onto the new ground.
- **1b** adds the wrappers' `cron_health` events.
- **1c** adds the per-run state in Upstash: the heartbeat, the "still running" marker and the failure streak. It also adds the crontab evaluator and the `vercel.json` job table the streak thresholds come from.
- **1d** adds the watchdog.

The shadow window (the gate below) starts once 1d is live.

Phases 1a and 1b each touch about 13 to 16 files, and 1c about 20, most of them test mock updates. The five-file phase rule is soft for a mechanical test sweep like these, as it is for Phase 2. The code under test changes in two to five files per phase, except 1d, which changes seven; it is built as two tasks, the start-history writes and then the watchdog.

#### Phase 1a: production gate, dependency upgrade, test ground

1. **Production gate on check-ins.** `sentryCheckInDirect` returns without sending unless `process.env.VERCEL_ENV === 'production'`, which matches the SDK's own gate. Production already sets it, so nothing changes there.
2. **Tests that assert a check-in** stub the environment with `vi.stubEnv('VERCEL_ENV', 'production')` and `vi.unstubAllEnvs()` in teardown, so the real SDK is never enabled at import. To find them, grep `api/__tests__` for `SENTRY_DSN`: 13 files on 2026-12-12, and only `sentry-envelope.test.ts` sets `VERCEL_ENV` today. The spec review named these as asserting check-ins: `cron-instrumentation`, `backup-tables`, `cleanup-ws-gex-strike-expiry`, `cron-compute-cone`, `enrich-vega-spike-returns`, `fetch-market-internals`, `fetch-spx-candles-1m` and `settle-index-candles` (`.test.ts`). New test: a DSN with `VERCEL_ENV` unset sends nothing.
3. **Upgrade** `@vercel/functions` to `^3.13.0`. Every `vi.mock('@vercel/functions', …)` factory that lists only `waitUntil` also exports `getDeadline: vi.fn(() => undefined)`. A Vitest factory mock throws when code reads an export it doesn't define, so without this 1b would fail those suites. Today that is `backup-tables.test.ts`, `secret-compare.test.ts` and `cron-instrumentation.test.ts` (grep `vi.mock('@vercel/functions'` in `api/__tests__`).

#### Phase 1b: the wrappers report their own failures

**Guarded captures.** Every new Sentry call in this phase goes through one helper in `cron-instrumentation.ts` that catches and logs (`logger.warn`) anything the call throws, so observability can never change a cron's response, status or Axiom report. Two reasons:

- The deadline alarm runs in a timer callback. A throw there is an uncaught exception, which under Fluid Compute takes down every request on the instance.
- About 250 files in `api/__tests__` mock `../_lib/sentry.js`, and many factories omit `captureMessage` (the spec review found about 10 cron tests on the returned-`error` path, among them `fetch-oi-change`, `reconcile-greek-flow-etf`, `fetch-greek-exposure-strike` and `auto-prefill-premarket`). Unguarded, the new call would turn those runs into a 500. Where a test exercises a path that now captures, it asserts the capture by name (R4).

**One `cron_health` event per failed run (Owner decision 1).** Every failure path files exactly one event:

- a `Sentry.captureMessage` with fingerprint `['cron-health', job]`, so each job has one issue whatever went wrong, as it has one monitor;
- tags `component: 'cron_health'`, `'cron.job': job` and `'cron.failure': <kind>` (the table below), plus `'cron.alert'` from 1c on (Owner decision 5);
- the error's name and message, or the run's `message` and `metadata`, in `extra`.

The watchdog's events (1d) are the exception: they have fingerprints of their own.

Existing captures stay as they are, so exception grouping and issue history don't change. The `cron_health` event is the alert signal. In the steps below, the name in brackets after each message is its `cron.failure` kind.

| Kind (tag `cron.failure`) | When | Level |
| --- | --- | --- |
| `cron-exception` | the handler throws anything but a `TransientDbError` (either wrapper) | error |
| `cron-db-timeout` | the handler throws a `TransientDbError` (either wrapper) | warning |
| `cron-status-error` | `withCronInstrumentation`: the handler returns `status: 'error'`. `withCronCheckin`: the response is `>= 400` | error |
| `cron-guard-failed` | `cronGuard` returns `null` with a status `>= 500` | error |
| `cron-deadline` | the deadline alarm fires (step 1) | error |
| `cron-missed`, `cron-watchdog-mass`, `cron-unfinished` | the watchdog (Phase 1d) | error |

- A returned `'partial'` or `'skipped'` is not a failure and files nothing.
- **Why a separate event, not a tag on the existing exception.**
  - An exception can join an issue that is already open: another caller's issue, or the single `uw-api-5xx` issue that `beforeSend` in `api/_lib/sentry.ts` pins every UW 5xx to. Its grouping and tags belong to that issue.
  - A separate event carries the tags the Phase 2 rule reads (`component`, and from 1c `cron.alert`) on every failed run, whatever else captured it.
  - A per-job fingerprint gives each job one issue, as it has one monitor, so a job's failures read as one history whatever their kind.
  - The cost is one extra event per failed run.
- **`cron-db-timeout`** reverses `docs/superpowers/specs/sentry-noise-fixes-2026-11-13.md` for crons only. Each failed run files one warning, after `withDbRetry`'s retries are spent, grouped per job. API endpoints don't change, and the `cron.db_timeout` metric and its "3+ in 1 hour" alert stay.

**The failure paths, by step:**

1. **Deadline alarm, in both wrappers, for every authenticated run.**
   - At run start, read `getDeadline()`. If it returns a date more than `ALARM_LEAD_MS` away, arm one `setTimeout` for `ALARM_LEAD_MS` before it. Call `unref()` on the timer, and clear it in a `finally` when the run settles.
   - A date `ALARM_LEAD_MS` away or less arms nothing, because the timer would fire at once as a false `cron-deadline`. The budget metric still records it, so the gate sees it.
   - When it fires: file `'Cron <job> was still running <lead> s before its time limit'` (`cron-deadline`), then hand `Sentry.flush(ALARM_FLUSH_MS)` to `keepAlive`.
   - If `getDeadline()` is `undefined` (local runs, tests), arm nothing.
   - Record the budget in Sentry metrics from both wrappers, with attribute `job`: a distribution `cron.deadline_budget_ms` (deadline minus run start) when a deadline is available, else a count `cron.deadline_missing`. New helpers in `api/_lib/sentry.ts`, shaped like `cronDbTimeout`. Not Axiom: `withCronCheckin` never calls `reportCronRun`, so an Axiom field would miss its 17 jobs.
   - **Production only** (`VERCEL_ENV === 'production'`), like check-ins and heartbeats. In tests `getDeadline()` is `undefined`, and most cron tests mock `../_lib/sentry.js` without the new helpers. Ungated, every wrapper run would throw inside the guard and log a warning. At least 11 test files assert `logger.warn` was not called after a real wrapper run, among them `evaluate-round-trip`, `detect-silent-boom`, `futures-snapshot` and `build-features-monitor`. A test that stubs production must mock the new helpers.
   - **Flush on every authenticated run.** Metrics buffer in the SDK and flush on a 5 s timer or on `Sentry.flush` (`DEFAULT_FLUSH_INTERVAL` in `@sentry/core`). So both wrappers call `flushSentry()` at the end of every authenticated run: the skip paths, and `withCronCheckin`'s successful path, included. Otherwise a frozen instance drops them, and the gate's "zero missing" would pass with no data behind it.
   - The alarm fires only while the run is still going, so it means "about to be killed" or "finished within `ALARM_LEAD_MS` of being killed". Both are worth knowing.
2. **Returned `status: 'error'` (`withCronInstrumentation`):** file `'Cron <job> returned status error'` (`cron-status-error`). This runs for every job, monitored or not. The kept monitors will duplicate it, which is accepted, because one uniform rule beats a capture that depends on whether a monitor exists. `flushSentry()` already follows.
3. **`cronGuard` could not start the run (`withCronInstrumentation`).** When `cronGuard` returns `null` and `res.statusCode >= 500`, file `'Cron <job> could not start: responded <status>'` (`cron-guard-failed`), then `flushSentry()`. Today this happens when `UW_API_KEY` is unset (`cronGuard` in `api/_lib/cron-helpers.ts`). A 405, a 401 and an out-of-window skip all answer below 500, so they stay silent.
4. **A thrown error (`withCronInstrumentation`).** Today's handling stays: `captureException`, or for a `TransientDbError` a warning log plus `metrics.cronDbTimeout`. It also files `'Cron <job> threw <error name>'` (`cron-exception`) or `'Cron <job> hit a database timeout'` (`cron-db-timeout`).
5. **`withCronCheckin`, for every authenticated request, whether or not the job has a `SCHEDULE_MAP` entry:**
   - (a) If `inner` throws, handle it as step 4 does: the same capture or warning, plus the same `cron_health` event. Then rethrow as today.
   - (b) If `inner` responds with `res.statusCode >= 400`, file `'Cron <job> responded <status>'` (`cron-status-error`).
   - (c) Hand `Sentry.flush` to `keepAlive` at the end of every authenticated run (see step 1), which also covers every capture.
   - (d) Run the deadline alarm from step 1.
   - Check-ins still go out only for jobs with a `SCHEDULE_MAP` entry.
   - The bearer check (`isCronAuthenticated`) now runs before the `SCHEDULE_MAP` lookup, so unauthenticated traffic still gets nothing.
   - **Accepted duplicate:** 15 of the 17 handlers already capture their own failure before answering 500, so (b) adds a second event for the same run. Both land in Sentry, but only (b) is tagged `cron_health`. Removing the handlers' own captures is out of scope.
6. **Rule 3176627 skips `cron_health` (owner step, done before the 1b push: editing an alert rule needs the owner's OK).**
   - **Read the rule first.** In Sentry's workflow model each action filter group carries its own actions, so a new group would filter nothing: the condition has to go in the group that holds the email action.
   - **If that group has no conditions:** set its logic to `none`, with one condition, tag `component` equals `cron_health`. Sentry's tag condition is false when the event lacks the key, so an untagged event passes `none`. That is from Sentry's `TaggedEventFilter` (`if not values: return False`), as the third spec review recalled it, not read from source.
   - **Never use a lone "not equal".** In an `all` group, `component` ≠ `cron_health` would be false for every event with no `component` tag, which is nearly all of them, and 3176627 would stop emailing.
   - **If the group already has conditions,** stop and settle the shape with the owner, since changing its logic would change theirs.
   - Without it, every new error-level `cron_health` issue would email during the shadow window while its monitor emails too, and after Phase 2 it would email again beside the new rule.
   - It goes in before the push, so the first `cron_health` issues never reach 3176627.
   - Read the rule back. Confirm that its triggers and frequency are unchanged, and that a high-priority issue with no `component` tag still passes its filters.

The `cron_health` alert rule itself is created in Phase 2 (step 2), not here. During the shadow window the monitors still email, so a second email path would double every alert while the signals are being checked.

**Tests (R4):** cover each wrapper and each failure:

- An alarm that fires: assert the capture, its fingerprint and tag, and the flush.
- An alarm cleared on success, including a test with fake timers that it never fires after settling.
- An alarm whose capture throws: the run's response and status are unchanged, and a warning is logged.
- No alarm when `getDeadline` returns `undefined`, and `cron.deadline_missing` is counted.
- No alarm when the deadline is `ALARM_LEAD_MS` away or less, with the budget still recorded.
- `cron.deadline_budget_ms` recorded with the job attribute when a deadline exists.
- The returned-`error` capture; nothing filed for `'partial'` or `'skipped'`.
- The `cronGuard` 500 capture; no capture on 401, 405 or an out-of-window skip.
- A thrown error under each wrapper: today's `captureException` and the `cron-exception` event. A `TransientDbError` under each wrapper: the warning log, `cron.db_timeout`, and a warning-level `cron-db-timeout` event, with no `captureException`.
- `withCronCheckin` with a throw, a 5xx, a 4xx, a `TransientDbError` and an unauthenticated request (no capture).
- An unmapped job, under each wrapper: captured and alarmed, no check-in. This inverts today's "skips Sentry calls entirely when no SCHEDULE_MAP entry exists" in `cron-instrumentation.test.ts`.
- Each event's fingerprint (`['cron-health', job]`), level and three tags, asserted by name.

Mock `@vercel/functions` at the module boundary (R3).

**Push:** after the 15:00 CT close, or on a non-trading day. This changes every cron's wrapper. Step 6 (rule 3176627) must be done first.

#### Phase 1c: per-run state, failure streaks and their thresholds

1. **Crontab evaluator, `api/_lib/crontab.ts` (new, TDD).**
   - `expandField` and `parseCron` move here from `cron-schedules.test.ts`, which then imports them.
   - The minute, hour and day-of-week fields accept `*`, `N`, `a-b`, `*/N`, `a-b/N` and comma lists. Day-of-week runs 0–6, with Sunday as 0.
   - Day-of-month and month must be `*`, or it throws. Every `vercel.json` crontab meets that today, and a test runs the evaluator over all 90, so a future crontab that doesn't meet it fails the build.
   - New: `previousTick(crontabs: readonly string[], at: Date): Date | null` returns the latest UTC minute at or before `at` on which any of the crontabs fires. It searches back 8 days and returns `null` past that. The watchdog uses it (1d).
   - New: `tightestSpan(crontabs: readonly string[], n: number): number | null` returns the shortest time, in ms, that `n` consecutive ticks span over one week, wrapping from Saturday into Sunday. It returns `null` when the week has fewer than `n` ticks. The thresholds use it (item 2).
   - Input/output tables, at least:

     | Crontabs | `at` (UTC) | `previousTick` |
     | --- | --- | --- |
     | `*/5 13-21 * * 1-5` | Mon 13:07 | Mon 13:05 |
     | `*/5 13-21 * * 1-5` | Mon 12:00 | Fri 21:55 |
     | `30 13,14 * * 1-5` | Tue 14:00 | Tue 13:30 |
     | the three `fetch-gexbot-fast` crontabs | Mon 21:30 | Mon 21:01 |
     | `0 5 * * 0` | Sat 12:00 | the previous Sun 05:00 |
     | `0 5 * * 0` | Sun 05:00 | that minute (inclusive) |
     | `0 0 1 * *` | any | throws |

     | Crontabs | `tightestSpan(…, 3)` |
     | --- | --- |
     | `* 13-21 * * 1-5` | 2 minutes |
     | `*/5 13-21 * * 1-5` | 10 minutes |
     | `*/10 14-22 * * 1-5` | 20 minutes |
     | the three `populate-periscope-from-gexbot` crontabs | 20 minutes |
     | `30 13,14 * * 1-5` | 24 hours |
     | `0 5 * * 0` | `null` |

2. **Job table, `api/_lib/cron-jobs.ts` (new).**
   - It imports `vercel.json` with `with { type: 'json' }`, as `flow-regime.ts` imports its baseline JSON. `.vercelignore` doesn't exclude `vercel.json`.
   - It groups the `/api/cron/<job>` crontabs by job and exports `cronCrontabs(job)`, `cronJobNames()` and `cronAlertThreshold(job)`.
   - `cronAlertThreshold(job)` is the number of failed runs in a row that opens an incident (Owner decision 5):

     | Threshold | When | Jobs (2026-12-12) |
     | --- | --- | --- |
     | 3 | 3 consecutive ticks span at most `STREAK_SPAN_LIMIT_MS` (20 minutes), so the job runs every 10 minutes or more often | 37 |
     | 2 | named in `ALERT_THRESHOLD_OVERRIDES`, with its reason | `cleanup-ws-option-trades` and `check-live-snapshots` |
     | 1 | every other job, including one missing from `vercel.json` (the loud side) | 43 |

   - **Same thresholds as today.** A test checks that `cronAlertThreshold(job)` equals each `SCHEDULE_MAP` entry's `failureIssueThreshold` (1 when unset) for all 82 jobs. It exempts `cron-watchdog` (1d), whose computed threshold is 3 while its own monitor uses 2. Phase 2 removes that test with the entries.
   - The two overrides keep the reasons in today's `SCHEDULE_MAP` comments: a failed `cleanup-ws-option-trades` run self-heals on the next hourly run, and `check-live-snapshots` pages on two failures in a row, within 30 minutes.
   - It computes a job's threshold on first use and keeps it in a map bounded by the jobs in `vercel.json` (R1).
   - The watchdog (1d) reads its schedules from this module too.

3. **State store, `api/_lib/cron-state.ts` (new; Owner decisions 5 and 6).** This module owns every key in this feature.
   - Everything runs on `limiterRedis`, the fail-fast client, and only in production (`VERCEL_ENV === 'production'`), like check-ins. On Upstash's defaults a stalled Upstash would hold every cron instance open for about a minute (the 2026-09-29 outage, in `limiterRedis`'s doc comment).
   - `startCronRun(job): Promise<void>` sends one pipeline:
     - `SET cron:hb:<job> <now ms> EX HEARTBEAT_TTL_S`: the heartbeat;
     - `SET cron:running:<job> <now ms> NX EX HEARTBEAT_TTL_S`: the "still running" marker. `NX` keeps the earliest unfinished start, so if a job's runs all die, the marker keeps the first one's time.

     It makes up to `STATE_ATTEMPTS` (3) attempts, `STATE_RETRY_MS` (250 ms) apart; both commands are safe to repeat. One lost write on a daily job's only run would otherwise become a false "did not run".
   - `endCronRun(job, failed: boolean): Promise<number | null>` sends one pipeline:
     - `DEL cron:running:<job>`;
     - for a failed run, `INCR cron:streak:<job>` and `EXPIRE cron:streak:<job> HEARTBEAT_TTL_S`, and it returns the new streak;
     - for any other end, `DEL cron:streak:<job>`, and it returns `null`.

     A failed run's pipeline gets a single attempt, because `INCR` is not safe to repeat: a retry after a lost reply could count one run twice and jump past the threshold. If that attempt errors, it returns `null`, and the caller treats the streak as unknown. Every other end gets the `STATE_ATTEMPTS` retries.
   - Neither function ever rejects. A final failure logs a warning, counts `cron.state_failed` (attributes `job` and `op`, a new helper in `api/_lib/sentry.ts`) and flushes, all inside the same `waitUntil` promise, so the count isn't lost with the instance.
   - It also holds the read and dedup helpers the watchdog uses (1d).
   - **Accepted:**
     - An Upstash outage longer than the retries can leave false signals. If it lands on a job's only start, the watchdog reports a false miss. If it lands on a run's end, the marker is left behind and the watchdog reports a false "never finished". Each watchdog event names the key it read, so the reader checks `cron.state_failed` first.
     - A streak whose `DEL` failed stays until the next good run's `DEL`. A failure in between counts on from the stale streak, and if that streak had already passed the threshold, the failure is not marked to email.
4. **Both wrappers use it.**
   - **Start.** On every request that passes `isCronAuthenticated`, the wrapper hands `startCronRun(job)` to `keepAlive` before anything else runs:
     - in `withCronInstrumentation`, before `cronGuard`, so a skip, a config failure and a full run each write one;
     - in `withCronCheckin`, before `inner`.

     A heartbeat means "Vercel invoked the job and its module loaded", which is exactly what the watchdog checks. A crash at module load writes none, because the wrapper never runs. That was the archive-gexbot case.
   - **End.** When the run settles, in the `finally`, the wrapper hands one task to `keepAlive`. The task runs `endCronRun(job, failed)`, then files the run's `cron_health` event if it failed, then calls `flushSentry()`. The response doesn't wait for it.
     - A run has failed when it took one of the failure paths in 1b steps 2 to 5.
     - From 1c on, those paths record the failure, and this task files the event, so the event knows the streak.
   - **The alert tag.** Every `cron_health` event from the wrappers carries `cron.alert`:
     - `open` when the new streak equals `cronAlertThreshold(job)`: this failure opens an incident, as a monitor's would;
     - `open` also when the streak is unknown (`null` for a failed run), the loud side;
     - `none` otherwise: a failure below the threshold, or one inside an incident that is already open.

     The next good run resets the streak, so the next incident opens again.
   - **Example.** A per-minute job (threshold 3) fails at 10:00, 10:01 and 10:02.
     - The 10:02 event is `open` and emails once. The failures from 10:03 to 10:40 are `none`.
     - A good run at 10:41 resets the streak, and a failure at 14:00 starts again from 1.
     - A single failure at 11:00 between good runs never reaches 3 and emails nothing, as the monitor's threshold does today.
   - **The deadline alarm counts too.** When it fires, it runs `INCR` on the streak (a single attempt, as above) and tags its `cron-deadline` event with the result.
     - It then marks the run, so that the run's own end, if it comes, still clears the marker but neither counts the run again nor files a second event. If the run then ends well, its end resets the streak as usual.
     - The alarm's work fits its lead: at most 1.5 s for the `INCR` and `ALARM_FLUSH_MS` (2 s) for the flush, inside `ALARM_LEAD_MS` (5 s).
   - **A skip counts as a good end.** An intentional or out-of-window skip resets the streak, as its `ok` check-in resets a monitor today.

**Tests:**

- The `previousTick` and `tightestSpan` tables, and the evaluator run over every `vercel.json` crontab.
- `cronAlertThreshold` for a per-minute job, an every-10-minute job, each override, a daily job and a job missing from `vercel.json`. The equality test against `SCHEDULE_MAP`, in `cron-schedules.test.ts`.
- The state module:
  - the production gate, each key and its TTL, and `NX` on the marker;
  - a start that succeeds on its second attempt, and one that fails all three and then logs, counts, flushes and resolves;
  - a failed end that makes exactly one attempt and returns `null` on an error;
  - a good end's two `DEL`s, with retries.
- Each wrapper:
  - start on an authenticated request, including a skip and a `cronGuard` 500, and nothing on an unauthenticated one;
  - the end task after a success, a failure and a throw;
  - `cron.alert`: `open` exactly at the threshold, `none` below and past it, `open` on an unknown streak, and a reset after a good run;
  - the alarm counting once, with the run's own end neither counting nor filing again.
- Every test that stubs `VERCEL_ENV=production` (from 1a) also mocks `../_lib/cron-state.js`, because the real write would reach Upstash.

**Before 1c, check the Upstash plan** against the added commands.

**Cost:**

- About 58,000 runs a week, computed from `vercel.json`'s 90 crontabs: about 8,300 a day on average, and 11,600 on a weekday.
- Each run makes about 4 commands: 2 at the start, and 2 or 3 at the end. That is about 1,000,000 commands a month.
- At Upstash's pay-as-you-go list price ($0.20 per 100,000 commands), that comes to about $2 a month. The account's plan was not checked.

**Push:** after the close, or on a non-trading day.

- This makes every cron function import `vercel.json` through `cron-jobs.ts`. If that import failed at module load, every cron would crash.
- While all monitors still run, that would show within minutes as missed check-ins across every job, and the deploy would be rolled back. So watch the first runs after the push.

#### Phase 1d: the watchdog

1. **The cron.** It lives in `api/cron/cron-watchdog.ts` and runs on `*/10 * * * *` in `vercel.json`, which takes the file from 90 to 91 cron entries. Checked 2026-12-13: Vercel's Pro plan allows 100 cron jobs per project and a once-a-minute minimum interval (the Cron Jobs usage-and-pricing page).
   - It is wrapped in `withCronInstrumentation('cron-watchdog', …, { marketHours: false, requireApiKey: false })`.
   - Its `SCHEDULE_MAP` entry sets `failureIssueThreshold: 2`. That monitor is the check on the watchdog itself, and the round-the-clock canary for Vercel's cron scheduler.
   - `ALERT_THRESHOLD_OVERRIDES` (1c) gets `cron-watchdog` at 2, so its streak alerts at the same count as its monitor. The computed threshold for `*/10` is 3 (three ticks span 20 minutes, which equals `STREAK_SPAN_LIMIT_MS`); without the override, the monitor would email at 20 minutes and the Phase 2 rule again at 30. It also keeps the threshold-equality test in `cron-schedules.test.ts` free of an exemption.
   - It doesn't touch Neon, so it keeps running through Neon's overnight sleep.
   - **Production only.** Unless `VERCEL_ENV === 'production'`, it returns `status: 'skipped'` before any read or write, like the rest of 1c's state. Why: a preview may carry the production Upstash variables (unchecked). A preview run would then set incident keys whose events the SDK drops, since the SDK is off outside production, and rewrite `cron:sched` and the job list from the branch's `vercel.json`.
   - Its read and write helpers in `cron-state.ts` throw on an Upstash error (item 6), unlike the module's other functions, whose header says none rejects or throws. The header is updated to name them.
2. **Where the schedules come from.** The watchdog reads each job's crontabs from `cron-jobs.ts` (1c), which reads `vercel.json`. It doesn't use `SCHEDULE_MAP`, for three reasons:
   - eight entries there are ET-local;
   - four jobs have several crontabs;
   - after Phase 2, `SCHEDULE_MAP` holds only the billed monitors.
3. **Each run, for every job except itself.** A job counts as failing the way its monitor counts today: `k` failures in a row, where `k = cronAlertThreshold(job)` (1c; Owner decision 7).
   - **Accepted:** misses are counted here and failed runs in 1c's streak, apart. A monitor counts missed, failed and timed-out check-ins together, so a per-minute job that errors, is skipped, then errors again opens a monitor incident and nothing here. It is rare, and the gate lists any it finds.
   1. **The run history.** From 1d, a run's start pushes its `startedAtMs` onto `cron:runs:<job>`, a list kept newest first. This replaces 1c's `cron:hb:<job>`, which nothing reads; its keys age out.
      - The start pipeline (1c's `startCronRun`) becomes `LPUSH`, `LTRIM` to `RUNS_KEPT`, `EXPIRE HEARTBEAT_TTL_S`, and the marker's `SET NX`, still one pipeline.
      - A start write that is retried after its first attempt landed pushes the same value twice, and concurrent or retried starts can land out of order. So the watchdog sorts the history and drops duplicate values before it measures gaps.
      - **Malformed state.** Upstash's client parses JSON on read (its default), so a stored number may come back as a number or a string; both are accepted. A value of the wrong shape is treated as absent and logged at `warn` with its key (R4): a `cron:runs` entry or a marker that isn't a finite number is skipped, and a `cron:sched` entry that isn't `{ crontabs: string, since: number }`, or whose `since` is later than now, gets a new entry, `since = now` (the entry never expires, so a future `since` would hide the job's misses until it passed; a `since` equal to now is kept).
      - **Which tick a start belongs to:** `previousTick(crontabs, start + TICK_SLOP_MS)`, the latest tick at or before it. The 5 s allows for a function clock slightly behind the scheduler's. A start is always after its tick otherwise, since `startedAtMs` is read after any cold start.
   2. **Gaps and misses.** A gap is a stretch of the job's ticks with no start credited.
      - A **closed gap** lies between two consecutive starts in the history: the ticks strictly between their two ticks.
      - The **open gap** follows the newest start: the ticks after its tick, up to `now − MISS_MARGIN_MS`. A run due in the last 5 minutes may still be starting, so those ticks aren't counted yet. That is the monitors' margin (`DEFAULT_MARGIN`).
      - With no start in the history, the open gap runs from the job's `since`.
      - Ticks earlier than `since` (item 4) never count.
      - **A miss is a gap of `k` or more ticks.** Because a gap is measured from run to run, not inside a fixed time window, two skips in a row count whether they fall 15 minutes apart or across a night: `check-live-snapshots`'s last run of the day and the next morning's first.
      - Each run checks the open gap, and every closed gap whose later start is newer than `now − GAP_LOOKBACK_MS` (30 minutes). So a closed gap is checked by at least two watchdog runs, and one skipped watchdog run doesn't lose it.
      - Ticks are counted with `countTicks(crontabs, after, upTo)` (new in `crontab.ts`): the number of ticks `t` with `after < t ≤ upTo`. It counts whole weeks as ticks per week, then the two partial weeks, so a gap of days costs no more than one of minutes.
   3. **Examples** (crontabs are UTC; times here are CT).
      - `fetch-spx-candles-1m` (every minute, `k` = 3) has no run from 08:00 to 08:06 and is back at 08:07. The 08:10 watchdog run finds a closed gap of 7 ticks after the 07:59 run, and reports it.
      - The same outage still going at 08:10: the open gap from 08:00 to 08:05 is 6 ticks, reported at 08:10. Later runs find the same incident (item 3.4), so it files once.
      - A job that runs every 5 minutes (`k` = 3) skips only 15:55, its last run of the day. That is a gap of 1 tick, so it is not reported; its monitor needs 3.
      - `check-live-snapshots` (every 15 minutes, `k` = 2) skips 14:45, its last run of the day, and then 08:00 the next morning. The 08:10 run finds 2 ticks and reports it. (Its monitor's schedule is ET-local, `*/15 10-15` ET, so in winter it doesn't expect 08:00 CT and would count one miss. The watchdog holds a job to every `vercel.json` tick.) Had it skipped only 14:15, the gap would be 1 tick, whichever of the job and the watchdog started first at 14:30.
      - A daily job (`k` = 1) with no run at its 15:10 tick is reported by the 15:20 watchdog run.
   4. **Report a miss once per incident** (Owner decision 5), as a monitor opens one incident for a run of misses.
      - An incident is named by the start just before its gap, `a`, or `none` when the history is empty: `SET cron:missed:<job>:<a> 1 NX EX HEARTBEAT_TTL_S`, and report only where the `SET` succeeded.
      - An open gap keeps its `a` while it grows and after it closes, so one outage files once however many watchdog runs see it. The next outage follows a later start, so it gets a new key. No key is ever deleted; each ends with its TTL.
      - A schedule change during an outage keeps the same `a`, so it doesn't re-file.
      - A run that races another run of the watchdog still files each incident once (R6).
   5. **Report a run that never finished** (Owner decision 6). A job's `cron:running:<job>` marker (1c), holding `m`, is stale when both hold:
      - it is older than `UNFINISHED_AFTER_MS` (15 minutes); no run that is still going is that old, since the longest `maxDuration` in `vercel.json` is 800 s;
      - when `k` is 2 or more, at least `k − 1` of the job's ticks fall after `m`'s tick and at or before `now − UNFINISHED_AFTER_MS`.

      While the marker still holds `m`, no run of the job has ended since `m`. So each of those later ticks either had no start or had a start that is now past every `maxDuration`: with `m`'s run, that is `k` failures in a row. For example, `check-live-snapshots` (`k` = 2) dies at 09:15. It is reported only if the 09:30 run doesn't finish either, by the 09:50 watchdog run; if the 09:30 run ends, its end clears the marker.
      - For each stale marker, `SET cron:unfinished:<job>:<m> 1 NX EX HEARTBEAT_TTL_S`, and report only where the `SET` succeeded.
      - The marker keeps the earliest unfinished start until a run ends, so this is one event per incident.
      - Markers are checked whatever the job's `since`: a dead run is real across a schedule change.
      - **Accepted, once:** on 1d's first runs, a marker left by a run that 1c's alarm already reported is reported again as `cron-unfinished`, because 1c wrote no `cron:alarmed` key. That is at most one per job killed at its deadline with no good end since, and the gate lists them.
      - **Caught:** a daily or hourly job whose run dies, about 15 minutes after it started; and a job whose last `k` runs all die.
      - **Not caught:** fewer than `k` dead runs in a row, and a burst of dead runs that a good run ends before the first is 15 minutes old and the other conditions hold. The monitors' `maxRuntime` timeouts catch that burst today. It needs a run to start and then die silently (out of memory, or a platform kill), which is rare, and it stays accepted.
      - **Accepted:** a run that dies and is followed by runs that never start is reported twice, as `cron-unfinished` and as `cron-missed`, two issues with different fingerprints. A monitor would open one incident.
      - **A marker the deadline alarm already reported is skipped** (open question 5, settled 2026-12-13). The alarm files `cron-deadline` for a run killed at its deadline, and the run leaves its marker behind. Without this skip, the watchdog would report the same run a second time 15 minutes later. How it works:
        - The wrapper reads `Date.now()` once when the run starts (`startRunHealth`) and passes it to `startCronRun(job, startedAtMs)` (the value it pushes onto the history, and the marker's) and to `countCronFailure(job, startedAtMs)`.
        - The alarm's single-attempt pipeline adds `SET cron:alarmed:<job>:<startedAtMs> 1 EX HEARTBEAT_TTL_S` to its `INCR` and `EXPIRE`.
        - The watchdog files `cron-unfinished` for a stale marker `m` only when `cron:alarmed:<job>:<m>` is absent. It reads those keys in a second batched `MGET`, sent only when some marker is stale.
        - **Why a key per run:** the marker holds the earliest start since a run of the job last ended. If a later run's alarm overwrote a single `cron:alarmed:<job>` key, a job killed two days running would have day 1's run reported again on day 2. A key per run also adds nothing to a run's end: a key left by a run that then finished ends with its TTL, and no later marker can match it.
        - **Overlap:** if this run's `NX` lost, the marker belongs to an older run, the keys don't match, and that older run is reported, correctly. The exception is an older run the alarm also reported: its own key matches, so it is skipped, also correctly.
        - **Accepted:**
          - If the alarm's pipeline fails, the run is reported twice: `cron-deadline`, then `cron-unfinished`. That is the loud side, and `cron.state_failed` names the cause.
          - A run that dies silently (no alarm) after an alarmed run of the same job, with no good end between them, is not reported: the marker still holds the alarmed run's start. This is like the "Not caught" case above.
   6. Because a miss needs `k` ticks in a row, a single skipped invocation of a frequent job is never reported, as its monitor ignores one today. Vercel did skip single minutes in October 2026 (the `fetch-gexbot-fast` comment in `SCHEDULE_MAP`).
   7. **Order: all reads, then one write pipeline, then the events.**
      - A run reads in at most two pipelines.
        - The first holds one `LRANGE cron:runs:<job> 0 RUNS_KEPT−1` per job, and one `MGET` of the markers, the stored `cron:sched` entries and the job list.
        - The second, sent only when the first finds a miss or a stale marker, is one `MGET` of the `cron:missed:<job>:<a>` keys of the misses found, and the `cron:alarmed:<job>:<m>` and `cron:unfinished:<job>:<m>` keys of the stale markers (item 5).
      - Every write of the run goes in one pipeline, sent after both reads: the `since` entries and the job list (item 4), and the `cron:missed` and `cron:unfinished` `NX` sets. Never a per-key `await` (R5).
      - The events are filed after the pipeline, from its `NX` replies.
      - **If the write pipeline fails,** the run files every candidate event anyway, then rethrows. A candidate is a miss whose `cron:missed` key was absent when read, or a stale, unalarmed marker whose `cron:unfinished` key was absent when read. Why: an `NX` can land on Upstash while its reply is lost to `limiterRedis`'s 1.5 s abort. Without this, every later run's `NX` would fail, and that incident would never be reported. A duplicate event is the loud side, as 1c's unknown streak is.
   8. It uses `limiterRedis`, the fail-fast client. On the default client a stalled Upstash held each call for about 64 s in the 2026-09-29 outage.
4. **Each job's `since`: the first tick the watchdog holds it to.**
   - `cron:sched:<job>` holds `{ crontabs, since }`, where `crontabs` is the job's crontabs, sorted and joined with `|`. That is a few dozen bytes, so it needs no hash (R2). `cron:watchdog:jobs` holds the job list from the last run's `vercel.json`. Neither has a TTL.
   - **Each run, before the checks,** a job gets a new entry `{ crontabs: <current>, since: now }` when any of these holds:
     - it has no entry;
     - its stored `crontabs` differs from the current one (a schedule change);
     - it is missing from the stored job list (a new job, or one brought back by a rollback or a re-add).

     The checks use the new `since` at once. The new entries and the current job list are written in the run's one write pipeline (item 3.7).
   - **`since` changes only on those events**, so a job stays exempt from its earlier ticks on every later run, not just the first one. The watchdog never checks a tick from before the job's current schedule existed.
   - **Every other job keeps its old `since`**, so every tick is checked, deploys included. So a job that a deploy breaks at module load is reported at its first tick after the deploy goes live, 5 to 14 minutes later for a daily job. That was the archive-gexbot failure.
   - **Example, a known job.** The deploy goes live Wednesday at 21:05 UTC (15:05 CT). `settle-index-candles` (`10 21 * * 1-5`) has an unchanged crontab and is in the stored list, so its `since` stays weeks old. Its 21:10 tick is counted by the 21:20 run (21:20 minus the 5-minute margin is 21:15).
   - **Example, a schedule change.** A daily job moves from `30 22 * * 1-5` to `30 23 * * 1-5`, and the change goes live Wednesday at 23:35 UTC. The 23:40 run sees the new crontab and sets `since` to 23:40. The 23:50 run's tick (Wed 23:30) is earlier than `since`, so it is skipped, as it is on every later run. Thursday's 23:30 tick is the first one checked.
   - **No deployment id.** The job list does the work a deployment id would, so the watchdog reads neither `VERCEL_DEPLOYMENT_ID` nor `VERCEL_GIT_COMMIT_SHA`.
   - **Accepted:** a rollback to a deploy from before 1d, then forward again. The older code pushes no history, so on the way back every job that ran meanwhile shows an open gap. That files one `cron-watchdog-mass` event (it is far over `MASS_EVENT_THRESHOLD`) and sets each job's incident key. The deploy history explains it, and the gate lists it. Resetting `since` when no job has a recent start was rejected: it would also hide a real stop of Vercel's scheduler, which is what the mass event is for.
   - **Accepted:** two deploys inside one 10-minute watchdog interval, the first removing a job and the second restoring it, leave the stored list unchanged. A tick that fell between them can then be reported as missed. The event names the start before the gap as its evidence, and the deploy history explains it.
5. **What it files.**
   - **For each miss:** `'Cron <job> did not run: <n> scheduled runs missed after its run at <a, ISO>'`, or `'… missed; it has no run on record'` when `a` is `none` (`cron-missed`), with fingerprint `['cron-missed', <job>]`.
     - It is tagged `cron.job` = the missed job, overriding the scope's `cron-watchdog`, and `cron.alert` = `open`, since each event is already one per incident.
     - `extra` holds the first and last missed ticks, the start after the gap (or "none yet" for an open gap), `k`, and the key it read (`cron:runs:<job>`), so a reader checks `cron.state_failed` first (1c's "Accepted" list).
   - **For each unfinished run:** `'Cron <job> started at <marker, ISO> and never finished'` (`cron-unfinished`), with fingerprint `['cron-unfinished', <job>]`, the same tags, and the marker's time and key (`cron:running:<job>`) in `extra`.
   - **Separate fingerprints.** A job's misses and unfinished runs get issues of their own, apart from its failed runs (`['cron-health', <job>]`), so the three read as different problems.
   - **The mass event.** When `MASS_EVENT_THRESHOLD` or more new incidents, misses and unfinished runs counted together, turn up in one run, the watchdog files one event instead of one per job: `'Cron watchdog: <n> incidents across <j> jobs (missed runs or runs that never finished)'` (`cron-watchdog-mass`), with the missed jobs and the unfinished runs listed apart in `extra`. `<n>` is the misses plus the unfinished runs and `<j>` the distinct jobs among them, since one job can bring two incidents (a closed and an open miss, or a miss and an unfinished run).
     - Fingerprint `['cron-watchdog-mass']`; tags `cron.job` = `cron-watchdog` and `cron.alert` = `open`.
     - That many at once points to Vercel's scheduler, the state store or a shared module, not to separate faults. Unfinished runs count too: an Upstash brownout during the 21:00–23:59 UTC block, where most daily jobs run, can leave many markers whose `DEL`s failed (1c's "Accepted" list).
     - The per-job `cron:missed` and `cron:unfinished` keys are still set, so the next run doesn't re-file those incidents one by one.
6. **The watchdog's own status.** A run that finds misses or unfinished runs still returns `status: 'success'`, with those jobs in `metadata`. Its findings are reported through the events above, so its monitor and `cron-status-error` stay reserved for the watchdog's own failure. Any Upstash read or write error throws: the wrapper files `cron-exception`, and the watchdog's monitor goes red.
7. **Cost (estimated).** 144 watchdog runs a day, each about 86 Upstash commands (83 `LRANGE`s, one or two `MGET`s, one write pipeline): about 370,000 commands a month. The history adds 2 commands to each cron start (`LPUSH`, `LTRIM`, `EXPIRE` and the marker's `SET NX`, against 1c's two `SET`s), about 500,000 a month at about 240,000 runs. At Upstash's pay-as-you-go rate that is about $1–2 a month. Phase 1 gate step: read the real count off the Upstash console.

**Tests (TDD: auth guard and happy path first, then R4):**

- `countTicks` (TDD, input/output table): ticks inside one hour, across a night and a weekend, across whole weeks, at both bounds (`after` excluded, `upTo` included), and for a job with several crontabs (their union).
- A job with no gap of `k` ticks is not missed: a closed gap of `k − 1`, and an open gap whose last `k`-th tick is inside the 5-minute margin.
- A closed gap of `k` ticks is reported; so is an open gap of `k`; so is a gap of `k` across a night (`check-live-snapshots`'s 14:45 CT and 08:00 CT).
- Once per incident: an open gap reported on one run files nothing on later runs, while it grows and after it closes. The next outage, after a later start, files again. An empty history files under `none`, once.
- A closed gap whose later start is older than `GAP_LOOKBACK_MS` is not checked.
- A start 4 s before its tick is credited to that tick; a duplicate start value counts once; a history out of order is sorted first.
- Malformed state (R4): a non-numeric `cron:runs` entry or marker is skipped with a `warn`; a `cron:sched` entry of the wrong shape, or with a `since` later than now, gets `since = now`; a number stored as a string and one parsed back as a number read the same.
- Outside production the watchdog returns `skipped` and sends no Upstash command.
- Ticks before `since` don't count, and a schedule change during an outage doesn't re-file it.
- The unfinished rule for `k` = 2: a stale marker with no later tick past 15 minutes files nothing; with one, it files.
- An unfinished run: a marker older than 15 minutes files `cron-unfinished` once. A later run with the same marker files nothing, a new marker files again, and a marker 14 minutes old files nothing.
- A stale marker whose `cron:alarmed:<job>:<marker ms>` key exists files nothing. One whose key holds a different run's start files `cron-unfinished`. No stale marker means no second `MGET`.
- **The write pipeline fails** (R4): every candidate event is still filed, then the run throws, and the wrapper files `cron-exception`. A job whose `cron:missed` key was already present when read, and a marker whose `cron:unfinished` key was, are not candidates. No write is sent before both reads finish.
- In 1c's modules:
  - `startCronRun` pushes the `startedAtMs` it is given onto `cron:runs:<job>`, trims the list to `RUNS_KEPT` and sets its TTL, in the same pipeline as the marker, and no longer writes `cron:hb:<job>`;
  - `countCronFailure`'s pipeline sets `cron:alarmed:<job>:<startedAtMs>`, still in one attempt;
  - the wrappers pass one start time to both.
- A job with no `cron:sched` entry, one with a changed crontab list, and one missing from the stored job list: each gets `since = now`, and its earlier tick is skipped on that run **and on the next run** (the schedule-change example in item 4).
- A known job whose tick falls just after a deploy: still checked and reported.
- The job list rewritten on every run, and an unchanged job's `since` never moved.
- A run that finds misses returns `success` with the missed jobs in `metadata`.
- The first read pipeline: one `LRANGE` per job and one `MGET`, never a per-key `await`.
- A `cron-missed` event carries all four tags (`component: 'cron_health'`, `cron.job` = the missed job, `cron.failure: 'cron-missed'`, `cron.alert: 'open'`) and the fingerprint `['cron-missed', <job>]`. So does `cron-unfinished`, with its own kind and fingerprint, and `cron-watchdog-mass`, with its own fingerprint and `cron.job` = `cron-watchdog`.
- The mass threshold: one event, with no per-job events.
- An Upstash read failure, which throws.
- The watchdog skipping itself.
- Every `vercel.json` `/api/cron/` path mapped to a job.

**Push:** after the close, or on a non-trading day. Then:

- confirm the `cron-watchdog` monitor appears;
- connect it to rule 6262822 (owner step, since it edits an alert rule).

**Gate to Phase 2.** The criteria are measured over at least 5 trading days after the 1d deploy, with the evidence written into this doc:

- **The deadline is present.** Every job that ran in the window has at least one `cron.deadline_budget_ms` sample, and `cron.deadline_missing` is zero for every job. A job with neither has lost its metrics, which also blocks Phase 2. If any job counts a miss, stop: the alarm is inert for it. Fall back to a `maxDuration` lookup (`vercel.json` `functions`, then the file's `export const config`, then the 300 s default), checked against `vercel.json` by a test, and re-run the gate.
- **The deadline is right, per job.** For each job, every `cron.deadline_budget_ms` value is at most its `maxDuration` (same lookup), and the largest is within 2 s of it. The budget is measured from the wrapper's start, which comes after any cold start, so values just under `maxDuration` are expected and values above it are wrong. The test uses the largest value, not the median, because a daily job has only about 5 samples in the window, mostly cold starts, and a warm start is what comes close to `maxDuration`. A job outside these bounds is explained in this doc before Phase 2.
- **No false alarms.** Every `cron-deadline` event in the window is matched, within a day, to its invocation in the Vercel runtime logs. It either timed out or finished within `ALARM_LEAD_MS` of its deadline. Any other is a false alarm and blocks Phase 2. (Comparing the run's own duration with `maxDuration − ALARM_LEAD_MS` would not work: the wrapper's clock starts after the cold start, the deadline's does not.)
- **Coverage, incident for incident.** All monitors still run in the window, so the new signal can be matched against them one to one.
  - Every non-noise monitor incident has a matching `cron.alert: open` event for that job: from the same run for an error or a timeout, and from the watchdog for a miss (`k` scheduled runs in a row with no invocation that reached the wrapper) or a run that never finished.
  - Every `open` event has a matching monitor incident, or is explained in this doc. Expect some: the watchdog holds each job to every `vercel.json` UTC tick, more than the 8 ET-local monitors expect (their `SCHEDULE_MAP` entries).
  - Fewer than `k` misses in a row are not reported, by design, as the monitors' `failureIssueThreshold` ignores them today.
  - A burst of fewer than about 15 minutes of silent deaths (item 3.5, "Not caught") is the one kind of monitor incident the new signal is expected to miss. Each one found is listed in this doc, with its cause.
- **No false "did not run" or "never finished".** Match each event against the Vercel runtime logs within a day, because Vercel's runtime-log retention is unchecked.
  - For every `cron-missed` event, and every missed job a `cron-watchdog-mass` event lists: no invocation of that job reached the wrapper at any of the ticks the event counts as missed, from its first missed tick to its last. An invocation that failed at module load (an import or init error, as archive-gexbot's was) or answered 401 never reached the wrapper, so it writes no start and the event is true.
  - For every `cron-unfinished` event, and every unfinished run a `cron-watchdog-mass` event lists: the invocation that started at the marker's time ended without completing.
  - Any other event is a false alarm and blocks Phase 2, with one exception: a false event explained by a `cron.state_failed` count on that job (a start or end write that gave up) is listed in this doc and does not block.
- **Events arrive, matched by run (open question 6).**
  - For every job, both `withCronInstrumentation` and `withCronCheckin` (whose handlers write their own Axiom `cron-runs` records, through `reportCronRun`), each Axiom `cron-runs` event with `status: 'error'` in the window has a `cron_health` event from the same run, matched by job and time.
  - Any failure kind counts as the match, `cron-deadline` included: when the alarm fires before a run fails, the alarm files that run's one event.
  - An Axiom error with no matching event is a lost alarm.
  - Listed apart in this doc, and not counted as lost: `cron_health` events with no Axiom record, namely escaped throws (`cron-exception` with no Axiom write) and the `cron-deadline` events of runs that then ended well.
  - **The watchdog's own events.** Each finding the watchdog returns in `metadata`, which reaches Axiom in its `cron-runs` record (one per watchdog run), has its `cron-missed`, `cron-unfinished` or `cron-watchdog-mass` event in Sentry. This matters more than for the wrappers: a watchdog event goes out once per incident, through the same SDK path, and its key is already set, so a lost one is never filed again.
  - The SDK path these events take (`waitUntil(Sentry.flush())`) once delivered only about 70% of check-ins (the `cron-instrumentation.ts` header). Below 99%, deliver `cron_health` events over direct HTTP, as check-ins already are, and re-run the gate.
- **State writes land.** `cron.state_failed` stays at zero, or each count is explained in this doc.
- **Watchdog input is clean.** The watchdog's `metadata.malformed` stays at zero, or each count is explained in this doc.
- **Volume and simulated email.**
  - Record the `cron_health` events per day and the issues they formed, per job, which sizes the error-quota cost.
  - Count the `cron.alert: open` events per day, after the Phase 2 rule's per-issue limit (step 2). That is how many emails the rule would have sent.
  - Set beside it how many emails the monitors actually sent. The owner sees both numbers before Phase 2.

### Phase 2: trim the monitors

1. **`SCHEDULE_MAP` keeps 10 entries.** With the watchdog live, a job that never runs is reported whether or not it has a monitor, so each of the first nine rows below is now a second, independent check rather than the only one. Open question 4 asks whether to keep them.

   | Job | Why it keeps a monitor |
   | --- | --- |
   | `cron-watchdog` | The check on the watchdog itself, and the round-the-clock canary for Vercel's cron scheduler (Phase 1d). |
   | `audit-takeit-calibration`, `audit-takeit-health`, `audit-migration-drift`, `audit-gexbot-health`, `audit-gexbot-eod` | Safety nets. If one silently stops, nothing else checks it (10-29 spec, owner decision 3). |
   | `check-live-snapshots` | Safety net. It is the only alarm that the trading browser stopped saving. |
   | `schwab-reauth-reminder` | Safety net. If it stops, the Schwab refresh token lapses without a reminder. |
   | `backup-tables` | Weekly. A miss loses a backup generation, and nothing reads the backups until they are needed. |
   | `fetch-spx-candles-1m` | Was the market-hours canary for the Vercel scheduler. The watchdog's monitor now covers that, so this is a second check. |

   `nightly-tape` (Railway) keeps its monitor, which is outside `SCHEDULE_MAP`. That makes 11 monitors, 10 of them billed: about $7.80 a month instead of $64.

2. **Alert rule (owner step: it needs the owner's OK before it is created, and it comes before any monitor goes).** Create one issue alert rule (Owner decisions 3 and 5):
   - **When:** every event (`every_event`, as rules 6345235 and 6474579 already use).
   - **If:** tag `component` equals `cron_health`, and tag `cron.alert` equals `open`.
   - **Then:** email user 4340311, at most once every 30 minutes per issue.
   - **Why it works.** Each `open` event is the start of an incident: the failure that brought the job's streak to its threshold (1c), or a watchdog finding (1d). So the rule emails once per incident. The next good run closes the incident, and the incident after it emails again, as a monitor's does.
   - It doesn't depend on whether a Sentry issue is open or resolved, so the 12-hour auto-resolve plays no part.
   - **The 30-minute limit** bounds the loud fallback, which tags every failure `open` while the streak is unknown during an Upstash outage. It also means a second incident on the same job within 30 minutes sends nothing. That job is flapping, and its first email has already gone out.
   - Read the rule back before step 6.4.
3. **Tests.** About 16 files, with the gate and CI files. The implementer may commit code and tests (3–4) apart from the docs (5); the five-file phase rule is soft for a mechanical sweep like this one.
   - **Coverage rule, inverted** (`cron-schedules.test.ts`). Every `vercel.json` `/api/cron/*` path must register a `withCronInstrumentation` or `withCronCheckin` wrapper under its job name (reuse `wrappedJobNames`). The wrapper now carries the failure signals, and it writes the heartbeat the watchdog reads: a cron with no wrapper would be reported as never run. So this is the rule that matters.
   - **And the reverse.** Every `api/cron/*.ts` file must have a `/api/cron/<job>` crontab in `vercel.json`, or an exemption with a written reason.
     - Today a crontab deleted by mistake fails "UTC schedule for %s matches vercel.json verbatim", and its orphaned monitor goes "missed". That is how `fetch-vol-0dte` was found (memory `sentry-cron-alert-routing`).
     - After the trim, 72 jobs lose both checks, and the watchdog builds its list from `vercel.json`, so it wouldn't expect the job either.
     - All 82 files are scheduled today (third spec review's probe), so the test passes at once.
   - `UNMONITORED_CRONS` is replaced by `MONITORED_CRONS: Record<string, string>`: job to reason, each reason citing this spec. The `SCHEDULE_MAP` keys must equal its keys, so adding a billed monitor takes a written reason. `/api/health` registers no wrapper and keeps an exemption with its existing reason.
   - **Register this spec with the gate and CI**, as the 10-29 spec is registered, because the test reads the specs its reasons cite (`existsSync`, as the exemption test does today). Without it, a doc-only edit or rename of this spec skips `cron-schedules.test.ts`, and the break shows up later on some unrelated change. The places:
     - `scripts/_lib/gate-plan.mjs`: its `guarded` list and a `RULES` row;
     - `scripts/_lib/gate-plan.test.mjs` and `scripts/_lib/review-gate.test.mjs`, which pin those entries;
     - the app job's `paths` filter in `.github/workflows/ci.yml`.

     The 10-29 spec stays registered as long as an exemption cites it.
   - **Tests in `cron-schedules.test.ts` that read a dropped job's entry.** The spec reviews found: the hard-coded list of 8 ET-anchored jobs, the GEXBot ET tests, the `it.each(['enrich-lottery-outcomes', 'enrich-silent-boom-outcomes'])` max-runtime test, "fetch-market-internals … its monitor expects exactly that tick" and "backfill-futures-gaps: the monitor max runtime covers the function maxDuration". Each is rewritten to read `vercel.json` and the cron source when it guards the schedule, or removed when it only guards the monitor. The DST and gating tests that already read `vercel.json` stay. The 1c test that keeps `cronAlertThreshold` equal to the entries' `failureIssueThreshold` is removed. `cron-jobs.test.ts` keeps its own table of jobs and thresholds, and `crontab.test.ts` keeps the evaluator's tables.
   - **Handler tests that assert a dropped job's check-ins** switch to asserting that no check-in is sent and that a failure still captures: `cleanup-ws-gex-strike-expiry`, `cron-compute-cone`, `enrich-vega-spike-returns`, `fetch-market-internals` and `settle-index-candles` (`.test.ts`). Two only read the job's `SCHEDULE_MAP` entry and are rewritten not to: `cleanup-ws-option-trades.test.ts` (it mocks `withCronCheckin`) and `rollup-ws-gex-strike-expiry.test.ts` (it reads `maxRuntime`). To catch any the reviews missed, grep `api/__tests__` for `SCHEDULE_MAP`, `SENTRY_DSN` and `check_ins`.
   - Tests in `cron-instrumentation.test.ts` that use a dropped job's entry switch to a kept job.
4. **Code comments** that name `UNMONITORED_CRONS` or the coverage rule, or rely on a dropped job's monitor:
   - `api/_lib/cron-schedules.ts` and `api/_lib/cron-instrumentation.ts`;
   - `api/_lib/gexbot-client.ts` ("the monitor catches a killed run");
   - `api/cron/fetch-futures-snapshot.ts`;
   - `api/cron/fetch-spx-candles-1m.ts` ("its red monitor is the signal");
   - `api/cron/cleanup-ws-gex-strike-expiry.ts`.

   To catch the rest, grep `api/` for comments that say "monitor".
5. **Docs.**
   - `CLAUDE.md`: the "Cron jobs" bullet no longer requires a `SCHEDULE_MAP` entry. It requires the wrapper, and says the watchdog reports a job that never runs.
   - The 10-29 spec gets a "Superseded in part" note pointing here.
   - Local-only, in the main checkout's `.claude/` (not committed): `skills/monitoring-expert/SKILL.md`, `skills/backend-development/SKILL.md`, `agents/cron-job-auditor.md` (it says "76 entries") and `agents/spec-reviewer.md`. Each names `SCHEDULE_MAP` or the coverage rule.
6. **Sentry (owner go-ahead at this step, since it is destructive).** In this order:
   1. **Back up.** Save the 73 dropped monitors' slugs and full configs to `docs/tmp/sentry-monitors-backup-<date>.json`, not the session scratchpad, which a reboot can clear.
   2. **Mute** the 73 (`MSYS_NO_PATHCONV=1 sentry api /api/0/projects/no-org-jc/sentry-emerald-desert/monitors/<slug>/ --method PUT` with `{"isMuted": true}`). About 25 of them tick after 15:00 CT, so between the deploy and the delete they would alert "missed". Muting doesn't stop the charge; it only stops those alerts.
   3. **Push** after the close, and wait for the deploy to go live.
   4. **Delete** the 73 (`--method DELETE`, same path). The Sentry MCP can't delete monitors. Deleting before the deploy would let the next check-in recreate a monitor, because the wrapper upserts `monitor_config`. Once the entries are gone, the code sends no check-ins.
   5. **Read back:** 11 monitors (the 9 kept jobs, `cron-watchdog` and `nightly-tape`), all connected to 6262822. Update memory `sentry-cron-alert-routing`.
7. **Billing.** Deleted monitors still count for the billing period they were active in. The saving shows from the next period.

## Files

| Phase | File | Change |
| --- | --- | --- |
| 1a | `api/_lib/cron-instrumentation.ts` | production gate in `sentryCheckInDirect` |
| 1a | `package.json`, `package-lock.json` | `@vercel/functions` `^3.13.0` |
| 1a | `api/__tests__/` files that assert check-ins or mock `@vercel/functions` | `vi.stubEnv('VERCEL_ENV', 'production')`; `getDeadline` in the mock factory |
| 1b | `api/_lib/cron-instrumentation.ts` | guarded-capture helper, the `cron_health` events, deadline alarm (both wrappers), `withCronCheckin` captures and flush |
| 1b | `api/_lib/sentry.ts` | `cron.deadline_budget_ms` and `cron.deadline_missing` helpers |
| 1b | `api/__tests__/cron-instrumentation.test.ts` | the tests above |
| 1b | `api/__tests__/` cron tests on a newly captured path | add `captureMessage` to the sentry mock where the test asserts it |
| 1b | Sentry rule 3176627 (owner step) | filter out `cron_health` |
| 1c | `api/_lib/crontab.ts`, `api/__tests__/crontab.test.ts` (new) | evaluator, promoted from the test, plus `previousTick` and `tightestSpan` |
| 1c | `api/_lib/cron-jobs.ts`, `api/__tests__/cron-jobs.test.ts` (new) | `vercel.json` job table and `cronAlertThreshold` |
| 1c | `api/_lib/cron-state.ts`, `api/__tests__/cron-state.test.ts` (new) | heartbeat, "still running" marker, failure streak, watchdog read helpers |
| 1c | `api/_lib/sentry.ts` | `cron.state_failed` helper |
| 1c | `api/_lib/cron-instrumentation.ts`, `api/__tests__/cron-instrumentation.test.ts` | start and end state writes in both wrappers, `cron.alert`, the alarm's count |
| 1c | `api/__tests__/cron-schedules.test.ts` | import the promoted parser; the threshold-equality test |
| 1c | `api/__tests__/` tests that stub `VERCEL_ENV=production` | mock `cron-state.js` |
| 1d | `api/_lib/crontab.ts`, `api/__tests__/crontab.test.ts` | `countTicks` and `nextTick` (TDD) |
| 1d | `api/_lib/cron-state.ts`, `api/__tests__/cron-state.test.ts` | `startedAtMs` on `startCronRun` and `countCronFailure`; the run history `cron:runs:<job>` in place of `cron:hb:<job>`; the `cron:alarmed` key; the watchdog's read and dedup helpers |
| 1d | `api/_lib/cron-instrumentation.ts`, `api/__tests__/cron-instrumentation.test.ts` | one start time passed to both |
| 1d | `api/_lib/cron-jobs.ts`, `api/__tests__/cron-jobs.test.ts`, `api/__tests__/crontab.test.ts` | `cron-watchdog` in `ALERT_THRESHOLD_OVERRIDES` at 2, and the test that names the overridden jobs exactly; the pinned counts: crontabs 90 → 91 (`crontab.test.ts`), jobs 82 → 83 and thresholds `{ 3: 37, 2: 2, 1: 43 }` → `{ 3: 37, 2: 3, 1: 43 }` (`cron-jobs.test.ts`). These are the counts on 2026-12-13; another session's plan retires 4 crons, and whichever lands second fixes the pins on rebase |
| 1d | `api/__tests__/cron-schedules.test.ts` | the threshold-equality block's comment, which says 1d exempts `cron-watchdog`; with the override it needs no exemption |
| 1d | `api/cron/cron-watchdog.ts`, `api/__tests__/cron-watchdog.test.ts` (new) | the watchdog |
| 1d | `api/_lib/cron-watchdog-rules.ts`, `api/__tests__/cron-watchdog-rules.test.ts` (new) | the watchdog's pure rules (gaps, misses, stale markers, `since`, parsing), split from the handler |
| 1d | `api/_lib/sentry.ts`, `api/__tests__/sentry.test.ts` | comment-only (name the start history) |
| 1d | `docs/ARCHITECTURE.md` | `cron-watchdog` in the cron table |
| 1d | `vercel.json` | the `*/10 * * * *` entry |
| 1d | `api/_lib/cron-schedules.ts` | the `cron-watchdog` monitor entry |
| 2 | `api/_lib/cron-schedules.ts` | trim to 10 entries |
| 2 | `api/__tests__/cron-schedules.test.ts` | wrapper-coverage rule and its reverse, `MONITORED_CRONS`, rewrite or drop tests that read removed entries, drop the threshold-equality test |
| 2 | `scripts/_lib/gate-plan.mjs`, `scripts/_lib/gate-plan.test.mjs`, `scripts/_lib/review-gate.test.mjs`, `.github/workflows/ci.yml` | register this spec, which `cron-schedules.test.ts` now reads |
| 2 | Sentry alert rule (owner step) | the `cron_health` / `cron.alert: open` rule |
| 2 | the 7 handler tests in Phase 2 step 3 | assert no check-in |
| 2 | `CLAUDE.md`, `docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md` | rule text, superseded note |
| 2 | local-only `.claude/` skills and agents (Phase 2 step 5) | rule text |

## Data dependencies

- **APIs:**
  - `@vercel/functions` `getDeadline`, which reads the runtime context's `deadline`.
  - Sentry ingest, unchanged.
  - The Sentry REST monitors API, through the `sentry` CLI (Phase 2).
  - The Sentry alert-rule API, for rule 3176627 (1b) and the new rule (Phase 2).
- **Upstash keys (1c, 1d), all owned by `cron-state.ts`:**
  - `cron:running:<job>`, `cron:streak:<job>`, `cron:missed:<job>:<start ms | none>`, `cron:unfinished:<job>:<marker ms>` and `cron:alarmed:<job>:<start ms>`, with `HEARTBEAT_TTL_S`.
  - `cron:runs:<job>` (1d), a list of start times newest first, trimmed to `RUNS_KEPT`, with `HEARTBEAT_TTL_S`. It replaces 1c's `cron:hb:<job>`, whose keys age out.
  - `cron:sched:<job>` (`{ crontabs, since }`) and `cron:watchdog:jobs` (the job list), with no TTL. An expired entry would make a job look new. A retired job's entry stays behind: one small key per retired job, accepted.
- **Runtime inputs:**
  - `vercel.json`, imported by `cron-jobs.ts`, so by every cron function from 1c on.
- **Data:** the Sentry metrics `cron.deadline_budget_ms`, `cron.deadline_missing` and `cron.state_failed`, and the Vercel runtime logs (Phase 1 gate).
- **Limits to check:**
  - the Upstash plan before 1c, which adds about 1,000,000 commands a month;
  - the Vercel plan's per-project cron limit before 1d, which takes 90 entries to 91.
- **No** migrations, tables or env vars of our own. The new constants are module constants (R7).

## Thresholds and constants

- `ALARM_LEAD_MS = 5_000`.
  - It must exceed the alarm's own work: at most 1.5 s for the streak's `INCR` (1c), plus `ALARM_FLUSH_MS`, plus the flush's network time.
  - It also keeps false alarms rare: a run has to finish in its last 5 s to trigger one.
- `ALARM_FLUSH_MS = 2_000`, the same as `flushSentry()`.
- `MISS_MARGIN_MS = 5 * 60_000`. The open gap counts ticks up to 5 minutes ago, the monitors' `checkinMargin` (`DEFAULT_MARGIN`). A daily job is reported 5 to 14 minutes after its tick. An outage of an every-minute job that is still going is reported 5 to 14 minutes after its third missed tick; one that has ended, by the first watchdog run after the job is back.
- `GAP_LOOKBACK_MS = 30 * 60_000`. A closed gap is checked while its later start is newer than this: by at least two watchdog runs, so one skipped watchdog run doesn't lose it.
- `RUNS_KEPT = 64`. Twice the starts an every-minute job makes in `GAP_LOOKBACK_MS`, plus the start before the oldest checked gap, so a doubled delivery doesn't push that start off the list.
- `TICK_SLOP_MS = 5_000`. A start up to 5 s before a tick is credited to it, for a function clock slightly behind the scheduler's. It must stay well under one minute, the shortest gap between ticks, or a normal start would be credited to the next tick.
- `UNFINISHED_AFTER_MS = 15 * 60_000`. It is longer than the longest `maxDuration` in `vercel.json` (800 s), so a run that is still going is never reported.
- `HEARTBEAT_TTL_S = 15 * 86_400`. That is twice the longest gap between ticks (the weekly jobs) plus a day, so a key never expires between two normal runs, and a retired job's key ages out.
- `STATE_ATTEMPTS = 3` and `STATE_RETRY_MS = 250`, for every state write except a failed run's `INCR`, which gets one attempt. With `limiterRedis`'s 1.5 s per attempt, a write gives up within about 5 s.
- `STREAK_SPAN_LIMIT_MS = 20 * 60_000`. A job whose 3 consecutive ticks span at most this, so one that runs every 10 minutes or more often, gets threshold 3.
- `ALERT_THRESHOLD_OVERRIDES`: `cleanup-ws-option-trades` and `check-live-snapshots`, at 2; from 1d, `cron-watchdog`, also at 2.
- `MASS_EVENT_THRESHOLD = 10` new incidents (misses and unfinished runs together) in one watchdog run.
- The Phase 2 rule emails at most once every 30 minutes per issue.
- Watchdog: `*/10 * * * *`. Its monitor uses `failureIssueThreshold: 2`, so one late run doesn't email and two in a row (20 minutes) do.
- Kept monitors keep their current `SCHEDULE_MAP` settings.
- Error-quota impact: not estimated here; the Phase 1 gate measures it. An earlier draft said "fewer than 500 events in 90 days", which was wrong. One day of a lapsed Schwab login alone is about 540 events: `fetch-spx-candles-1m` answers 500 on every run while the login is lapsed (its header comment, "Status"), and it runs every minute 13–21 UTC. Those events form one issue per job, so the issue count stays small; the event count is what the quota bills.

## Owner decisions (2026-12-12)

The three spec reviews left six decisions to the owner, who took every recommendation. The Phase 1d review left a seventh, settled 2026-12-14.

1. **Every wrapper failure files a `cron_health` event, `TransientDbError` included, at level `warning` (Phase 1b).** Without it, after the trim, two kinds of failed run would email nobody: one that throws `TransientDbError`, and one whose exception joins an issue that is already open. Today the monitor emails both.
2. **A heartbeat watchdog reports a job that never ran (Phases 1c and 1d).** The alternatives were keeping about 20 monitors (about $15 a month) or accepting the gap.
   - **Why:** archive-gexbot crashed at module load from 09-08 to 10-02 after a dependency bump, with no Sentry event, and this spec is itself a dependency bump. The earlier draft rested on two wrong claims: that "never ran" had produced nothing real, and that the `.js`-extension lint covers crashes at import.
   - **This decision also settles** the earlier open question about monitors on the trading-alert producers: the watchdog covers them.
   - **One change from the recommendation:** it proposed keeping `SCHEDULE_MAP` as the full registry, with a flag for the billed subset. The watchdog reads `vercel.json` instead (Phase 1d, item 2, says why), so `SCHEDULE_MAP` shrinks to the billed monitors as before, and Phase 2's test changes stay as listed.
   - **Not Axiom-based:** the `cronGuard` skip path never calls `reportCronRun`.
3. **Email once per incident, not on every repeat (Phase 2, step 2).**
   - As first approved, an incident was a Sentry issue that is new, or regressed after 12 quiet hours. Decision 5 replaced that with a monitor-style incident, which opens on the failure that reaches the job's threshold and closes on the next good run.
   - Example: a lapsed Schwab login sends one email for the lapse. A rule that emailed on every failure, at most once every 30 minutes, would send about 13 a session.
4. **Frequent jobs wait for 3 failures before they email, as their monitors do today (second spec review).** 37 `SCHEDULE_MAP` entries set `failureIssueThreshold: HIGH_FREQ_FAILURE_THRESHOLD`, so one failed run of those jobs emails nobody today.
   - **Example.** UW answers 503 for one minute at 10:00 CT, and 15 per-minute UW crons each fail once. Today that sends 0 emails. Without the wait it would send about 15; with it, 0 again. A failure that lasts 3 minutes or more sends one email per job, as now.
   - **Rejected:**
     - Grouping UW and Neon failures by cause across jobs, which would send one email per outage. While that shared issue stays open, and sporadic UW 5xx can keep it open for days, a new, longer outage would send nothing.
     - Accepting the extra email.
   - **Superseded mechanism.** The first mechanism, a `cron.debounce` tag with Sentry event-frequency rules, was replaced by decision 5's failure streaks. What remains of it is one issue per job (`['cron-health', job]`), with misses and unfinished runs in issues of their own.
5. **Count failures in a row, as a monitor does (third spec review; Phases 1c and 2).**
   - **What it fixes.** As drafted, the email rules differed from the monitors in four ways:
     - they counted any 3 failures in 15 minutes, not 3 in a row;
     - they sent one email a day per job;
     - a repeat within 12 hours was silent;
     - the two jobs that wait for 2 failures today would have emailed on the first.
   - **How.** Each run's end updates a per-job streak in Upstash. The failure that reaches the job's threshold is tagged `cron.alert: open`, and one rule emails those. The thresholds match today's for all 82 jobs.
   - **Example.** Three separate one-minute UW blips within 15 minutes send nothing, as today. The drafted rules would have sent about 15.
   - **Rejected:** accepting the four differences.
   - **Cost:** about $0.50 a month in Upstash.
6. **A marker catches a run that dies before its time limit (third spec review; Phases 1c and 1d).** That covers running out of memory, a platform kill, or an instance taken down by another request.
   - **How.** Each run sets a marker at its start and clears it at its end, and the watchdog reports a marker older than 15 minutes. Today the monitor's `maxRuntime` timeout catches this case.
   - **Example.** A daily job that starts at 21:30 and runs out of memory at 21:31 is reported by the 21:50 watchdog run.
   - **Rejected:** accepting the gap.
   - **Cost:** about $1 a month in Upstash.
7. **Misses count like a monitor: `k` scheduled runs in a row with no start, from a short history of each job's starts (Phase 1d spec review, 2026-12-14).**
   - **Why.** The draft kept only each job's latest start and checked the one tick 15 minutes back. A latest start can show a job is down now, never that it was: a job back by the next watchdog run leaves nothing to see. So an every-minute job down from 08:00 to 08:07 CT, which its monitor reports today, would never have been reported. The draft also reported a lone skip of a job's last run of the day, which its monitor ignores.
   - **How.** Item 3, steps 1 to 5: each start is pushed onto a short list, and the watchdog measures each gap between two starts in ticks against `k = cronAlertThreshold(job)`.
   - **Rejected:** checking `k` ticks back from the latest start only (it can't see an outage that ended), and keeping the 15-minute single-tick rule.
   - **Cost:** about $1–2 a month more in Upstash (item 7, estimated).

## Open questions (default picks)

1. **`@vercel/functions` 3.13.0 or 4.0.0?** **Default: 3.13.0.** 4.0.0 shipped 2026-12-11 and is a major.
2. **Length of the shadow window?** **Default: 5 trading days after the 1d deploy.**
3. **Capture a returned `error` for the kept-monitor jobs too (duplicate signal)?** **Default: yes.** One rule for every job.
4. **Keep the 9 second-check monitors once the watchdog is live?** **Default: yes.** The watchdog is new, these are the jobs whose silent stop costs the most, and they cost about $7 a month. Revisit after a month of watchdog history. Dropping them would leave `cron-watchdog` and `nightly-tape`: 2 monitors, 1 billed, about $0.78 a month.
5. **Settled 2026-12-13, in Phase 1d item 3.5, with one key per alarmed run instead of the single key below.** A run killed at its deadline gets two `open` events (raised by the 1c code review, 2026-12-13; settle in 1d). 1c's deadline alarm counts the run and files `cron-deadline` (`open` when the count reaches the threshold). It leaves `cron:running:<job>` in place, since the run may still finish. If Vercel then kills the run, the marker never clears, so 15 minutes later the watchdog's "never finished" check (1d, item 3.5) files `cron-unfinished` for the same run. **Default: the watchdog skips a marker the alarm has already reported.** For example, the alarm's pipeline also sets `cron:alarmed:<job> <marker ms>`, and the watchdog files `cron-unfinished` only when that key doesn't match the marker. Check this against overlapping runs, because the marker holds the earliest unfinished start, which may belong to another run. Rejected: having the alarm delete the marker, because that would drop an earlier, overlapping unfinished start.
   - **What 1d has to add (1c final review).** In 1c, `startCronRun` throws away its start time and whether its `NX` won, so the alarm can't name the marker. 1d passes the run's start ms through to the alarm. When the alarm's value differs from the marker, the marker is an older unfinished run, which is still reported.
6. **Settled 2026-12-13: the default below applies. It changes only how the gate is measured, not any code.** The gate's "Events arrive" check has to match by run, not by count (raised by the 1c code review, 2026-12-13). In 1c as built, two cases break a count match:
   - When the alarm fires before a run fails, the alarm files that run's one event as `cron-deadline`, unless the failure was already recorded (then the alarm files that failure). The run's Axiom `error` therefore matches a `cron-deadline` event.
   - A throw that escapes the wrapper (a throwing option callback, or a response write that throws) files `cron-exception` but writes no Axiom record.
   - **Default:** match each Axiom `error` to the same run's event by job and time, accepting `cron-deadline` as a match. List the events that have no Axiom record, the escaped throws and the `cron-deadline`s of runs that ended well, separately in this doc.
