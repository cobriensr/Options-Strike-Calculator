# Schwab tokens in error logs (2026-12-31)

**Goal:** no Schwab access or refresh token reaches a log line, a Sentry event, an HTTP response or a local script's console when an Upstash Redis call fails.

**Status:** owner decision 2026-12-31 ("Here, after 6b"): built in this session after the stocks Task 6b fix rounds, ahead of stocks Task 6c. Two phases. Phase A touches no owner-read file, gets a Full review and ships once reviewed. Phase B touches `api/_lib/schwab.ts` (an owner read, CLAUDE.md "Login and tokens"), gets a Strict review and waits on a worktree branch for the owner's yes. The repository is public, so this doc is committed with Phase A, the phase that closes the log and Sentry paths, never before it. Spec review: two rounds (spec-reviewer, opus), every finding settled in this doc; the second round's design changes (the error copy that keeps class and fields, the stream hook, the whole-event Sentry walk, explicit stacks) had no third review, by the two-round cap.

**As built (2026-12-31):** Phase A is in commits 3d56e6a05 and 354fd280c on `fix/schwab-token-log-leak`. Its Full review returned `continue` with three minor issues, all fixed in 354fd280c. "What happens today" below still describes the code before the fix. Second reader (Astra run 20261231-041734-dd3e): 12 claims. A `verifier` labelled 4 real, 5 minor, 1 wrong and 2 duplicates. The 4 real ones are fixed in this doc: the read path's string in cron metadata ("Not in scope"), the read-path log lines ("What happens today", "Has it happened?"), `cause` enumerability (item 1) and the local script's import (item 5).

## What happens today

Found by a code review of the stocks probe, confirmed by a `verifier`, and probed again by the spec review. Both probes were offline: a stubbed `fetch`, made-up tokens, and the installed `@upstash/redis` 1.41.1 and pino 10.4.0.

- **`@upstash/redis` puts the request body in its error message.** On a non-2xx response with a JSON body, `HttpClient.request` throws `UpstashError` whose message is `<error>, command was: <JSON.stringify of the request body>`. A non-2xx with a non-JSON body, or a 2xx body that won't parse, throws `UpstashJSONParseError` with the response's first 200 characters, and a `SyntaxError` cause. A network error (`TypeError: fetch failed`), the abort (`signal`, 2 s on `lockPathRedis`), and a per-command error inside a 200 (`Command failed: <error>`) carry no body.
- **The token text is escaped inside that message.** The token record is already a JSON string when the body is stringified, so the message holds `\"accessToken\":\"…\"`, quotes escaped (spec review probe). A pattern for `"accessToken":"…"` never matches it.
- **Auto-pipelining spreads it to other callers.** `enableAutoPipelining ?? true`, and `createRedis` in `api/_lib/redis.ts` doesn't set it, so commands sent on one client in one tick go as one batch. When the batch fails, every caller in it gets the same error object, whose message carries the whole batch, token write included (spec review probe: two `set`s in one tick, `e1 === e2`). Reads go in a separate read pipeline, so a `get`'s error carries no token unless it is the parse case above.
- **The token writes send the tokens.** `storeTokens` (`redis.set(KV_KEY, tokens, …)`, at login) and `storeRefreshedTokens` (`lockPathRedis.eval(STORE_REFRESHED_LUA, …)` with `refreshTokenNeedle(refreshedWith)` and `JSON.stringify(tokens)`, at every refresh) put both tokens in the request body.
- **`retryTokenWrite` logs the raw error.** It calls `logger.error({ err, attempt }, 'storeTokens: Redis write failed')`, once per attempt, up to 3. `api/_lib/logger.ts` sets no `redact`, `serializers` or `hooks`, and pino's default `err` serializer writes `message` and `stack`, whose first line repeats the message. So one HTTP error from Upstash on a token write writes up to three log lines with both tokens.
- **The read path logs the raw error too.** `getStoredTokens` logs `logger.warn({ err }, 'Redis getStoredTokens failed')`, and `resolveAccessToken` logs `logger.error({ err: read.error }, 'getAccessToken: token store read failed')` when no in-memory token is left to fall back on. In the parse case, the `err` serializer writes up to 200 characters of the stored record into the line.
- **Sentry, partly.**
  - `storeRefreshedTokens` captures a new `Error(STORE_EXHAUSTED_MESSAGE)` with no cause, so a failed refresh write sends no token.
  - Two paths capture the raw error. `clearDeadTokens` calls `Sentry.captureException(err)` after its compare-and-delete fails, and that token is already rejected or past its 7 days. The read path in `getAccessToken` calls `Sentry.captureException(read.error)`, and an `UpstashJSONParseError` there carries up to 200 characters of the stored record.
  - `scrubEvent` in `api/_lib/sentry.ts`, run from `beforeSend` and `beforeSendTransaction`, filters `request`, `extra` and `tags` by key name. It never touches `exception.values[].value`.
- **An HTTP response and Axiom, in theory.** The read path returns `Token store read failed: ${reason}` with the raw message. `schwab-fetch.ts` hands it to the routes that echo it to the client, and to crons that put it in `metadata`: `compute-cone.ts` returns `metadata: { …, error: result.error }`, and `reportCronRun` in `axiom.ts` sends that to Axiom through `client.ingest`, past both the logger and `scrubEvent`. Only the parse case carries token text, and no way to get one is known.
- **The local script.** `scripts/_lib/schwab-local.mjs` runs the same refresh `EVAL` from the dev box. A failed write throws the `UpstashError` up to the script that called it, and Node prints its message and stack to the terminal, and so into any Claude session that ran the script.
- **Every log line is copied out of Vercel.** Two log drains are on for the project: Axiom (`us-east-1.aws.edge.axiom.co`) and Sentry Logs, through an integration (`vercel api /v1/drains`, names and hosts read only, 2026-12-31). The Sentry SDK has no `enableLogs`, so the pino lines in Sentry Logs come from the drain. Drained lines never pass through `scrubEvent`, so the only guard for them is redaction in the logger, before the line is written.
- **Not affected:** `api/` has no `console.*` calls, so there are no console breadcrumbs. Sentry's local-variables capture is off (`includeLocalVariables` unset). And no `logger.x({ err })` or `logger.x(err)` call without a message string exists in `api/`; that matters because pino copies `err.message` into `msg` before any serializer runs (spec review grep).

**Has it happened?** No sign of it in the logs that are kept. Every check below printed counts only, never a log line (2026-12-31, ~01:40 CT).

- **Sentry issues:** no "tokens NOT persisted" event in 90 days. On its own that is weak evidence: SDK captures are fire-and-forget and can be lost when an instance freezes (the comment above `flushQuietly` in `cron-instrumentation.ts`). The log counts below carry the weight, since every failed attempt and the exhausted case also log a `storeTokens: …` line. A login-path failure is captured under a different message (`Schwab token exchange failed: … could not be stored`, `api/auth/callback.ts`).
- **Sentry Logs (the drain), `count()` only, 90 days:**
  - none of the markers appears: `storeTokens` 0, `Redis write failed` 0, `command was` 0, `could not be stored` 0, `Token store read failed` 0;
  - controls: `Schwab` 12,928, and `Redis` 32, none of them a marker above;
  - the read path, counted later (~04:25 CT): `getStoredTokens` 0 (so none of the 32 `Redis` lines), `token store read failed` in either case 0, `Unable to parse response body` 0, `JSONParse` 0, `accessToken` 0.
- **Vercel runtime logs (`vercel logs --json` piped to a count-only script):**
  - kept for about 24 hours;
  - in that window, 0 lines hold any of those markers, `accessToken`, `refreshToken` or `UpstashError`, and 0 hold `getStoredTokens` (counted ~04:25 CT);
  - a control query showed the search reads the log text.
- **Axiom:** not counted directly. It receives the same drained lines as Sentry Logs.
- What a leaked token is worth:
  - A refresh token works only with the app's client secret: `refreshAccessToken` sends `basicAuthHeader(clientId, clientSecret)`.
  - An access token works alone, for about 30 minutes (Schwab's documented life, `unverified`).

## The fix

### Phase A: logs and Sentry (no owner-read file; Full review; ships once reviewed)

Files: `api/_lib/redact-error.ts` (new), `api/_lib/logger.ts`, `api/_lib/sentry.ts`, and their tests (below). That is 6 files, one over CLAUDE.md's 5-file phase rule, which the owner treats as soft. Both hooks call the one helper, and shipping the logger half or the Sentry half alone would leave the other sink open.

1. **`api/_lib/redact-error.ts`**, pure, no imports beyond types:
   - `TOKEN_VALUE`: one pattern for the value after `accessToken` or `refreshToken` at any depth of escaping. The quote before the key is preceded by zero or more backslashes; the same run comes before the closing quote and before the value. That covers the plain form (`"accessToken":"…"`), the escaped form inside Upstash's message (`\"accessToken\":\"…\"`) and the twice-escaped form inside a finished JSON log line. The value is the run of characters that are neither a quote nor a backslash. So it ends at the next quote or backslash, or at the end of the text when the text was cut off (the parse case's 200 characters). Replacing only that run leaves the surrounding JSON valid.
   - `redactErrorText(text: string): string`, in two layers:
     - It cuts from `, command was:` to the end of that line, keeping later lines such as stack frames. JSON escapes newlines, so the batch is always one line.
     - It replaces each `TOKEN_VALUE` match with `[Filtered]`.

     The second layer holds if a later version of the package rewords the marker. `package.json` allows `^1.41.1`. The refresh needle has the same key shape (`refreshTokenNeedle` returns `"refreshToken":<JSON string>`).
   - `redactError(value: unknown): unknown`:
     - **Unchanged input comes back as is.** If neither layer changes an `Error`'s `message`, its `stack`, any own string field or any error in its `cause` chain, the same object is returned. pino's serializer reads `type` from `err.constructor.name` and copies every enumerable field (`pino-std-serializers/lib/err.js`). So a copy made when nothing needed redacting would turn every logged error's `type` into `Error` and drop fields such as `GexbotHttpError`'s `status`, `path` and `retryAfterMs`, `SchwabRefreshRejectedError`'s `status` and `EdgarError`'s `path` (spec review probe).
     - **Otherwise it returns a copy that keeps the error's class and fields.** The copy is made with `Object.create(Object.getPrototypeOf(err))`, so `constructor.name` survives. Every enumerable field is copied, read with `for…in` as pino's serializer reads them (so inherited enumerable fields too): a string field through `redactErrorText`, an `Error` field and each entry of an `errors` array through `redactError`. `message` is set as a non-enumerable own property, as on a real error. `cause` is redacted the same way, the whole chain, as pino's `messageWithCauses` and `stackWithCauses` walk every level. It keeps the original's enumerability: a cause assigned as a field, such as `TransientDbError`'s `this.cause = cause`, stays a logged field (pinned in `logger.test.ts`). `stack` is set explicitly to `redactErrorText(stack)`, never left to V8, which builds the stack's first line once from the original message.
     - **An `UpstashJSONParseError`** becomes a copy with the fixed message `Upstash response was not valid JSON (body withheld)`. Its stack is set to `UpstashJSONParseError: <fixed message>` followed by the original stack's frame lines only (the lines that start with whitespace and then `at`), taken after the original message, because the body can span lines and could hold a line shaped like a frame. When the message isn't found in the stack, frame-shaped lines are taken from the whole stack. Its cause is dropped. Every such body is withheld, even the common harmless case of an HTML outage page; that is the safe default.
     - A redacted error is never wrapped with the original as `cause`: `util.inspect`, and so Node's uncaught-error print, shows the cause in full.
     - A string becomes `redactErrorText(string)`. Anything else comes back as is.
2. **`api/_lib/logger.ts`**, two pino hooks:
   - `hooks.logMethod` rewrites the arguments before pino sees them:
     - an `Error` first argument becomes `redactError(arg)`;
     - in an object first argument, each top-level value goes through `redactError`. That covers `err`, `error`, `detail` and string errors such as `api/auth/callback.ts`'s `{ err: result.error.message }`, with no call site changed;
     - every later argument goes through `redactError` too. That covers a message string built from `.message`, and an `Error` passed as a format argument (`logger.error('x %s', err)` formats `String(err)`, which holds the message).

     Because it runs first, the case where pino copies `err.message` into `msg` is covered. The default `err` serializer stays.
   - `hooks.streamWrite` (pino 10.4.0, `write()` in `lib/proto.js`) runs `TOKEN_VALUE` over each finished line. This is the last guard, for shapes the argument hook doesn't reach, such as a string nested inside the logged object (`{ result: { error: msg } }`). It cuts no marker, because cutting to the end of a line would break the JSON.
   - Neither hook may throw. If redacting a value fails, the hook logs the fixed placeholder `[redaction failed]` in its place, never the raw value.
   - `api/` has one pino instance and no `logger.child` calls. A child logger keeps the hooks (spec review probe), and a test pins it.
3. **`api/_lib/sentry.ts` `scrubEvent`**:
   - It walks every string in the event (exception values, `message`, `extra`, `contexts`, breadcrumbs, `tags`), depth-bounded, and passes each through `redactErrorText`. That covers `reportThrownError`'s raw `message` in `extra` (`api/_lib/cron-instrumentation.ts`), and an `Error` placed in `extra`, which Sentry turns into `{ message, stack }` before `beforeSend` runs.
   - In an event with an `UpstashJSONParseError` exception value, that value and every `SyntaxError` value get the fixed message. A `JSON.parse` error message can quote the text it failed on.

### Phase B: the read path and the local script (owner read; Strict review; held until the owner's yes)

Files: `api/_lib/schwab.ts`, `scripts/_lib/schwab-local.mjs`, a comment in `api/_lib/redact-error.ts` (item 5), and their tests.

4. **`api/_lib/schwab.ts`:** the read path builds the `reason` in `Token store read failed: ${reason}` from `redactError(read.error)`, so the parse case's fixed message reaches the client, and any cron's `metadata` (so Axiom), in place of the stored record. No other change there; Phase A covers the log and capture calls.
5. **`scripts/_lib/schwab-local.mjs`:**
   - It wraps the refresh `EVAL` and both `get` calls (the first read, and the re-read after a failed compare-and-set). A failure rethrows `redactError(err)`, imported from `api/_lib/redact-error.ts`. An error with nothing to redact comes back as itself, class and `cause` included. A redacted one is a copy of the same class, with message and stack set explicitly and never the original as `cause` (item 1). So `classifyFailure` in `backfill-cli.mjs` sorts a failure the same way as before.
   - For a `get`, only the parse case carries token text, and `redactError` gives it the fixed message and a frame-lines-only stack.
   - The redaction is at the source because most callers don't only print the error: they keep `err.message` as a failed day's `detail` in a run report (`failureOf` in `candles-backfill.mjs`, `runBackfill` in `backfill-market-internals.ts`).
   - It imports the one helper, not a copy. Node 24 strips the types, and `scripts/_lib` already imports `api/_lib` TypeScript this way (`flow-data-backfill.mjs`, `greek-nope-backfill.mjs`). `redact-error.ts` has no runtime imports, and gets a comment saying it must keep none, so the import stays cheap and safe from a script.

## Tests

Every fixture token is made up (CLAUDE.md, Testing). No test reaches a network host. Where a test drives the real Upstash client, it opts its file out of the suite-wide `@upstash/redis` mock in `src/__tests__/setup.ts` with `vi.mock('@upstash/redis', (importOriginal) => importOriginal())`, as the comment on `blockRedisRequests` in `src/__tests__/db-guard.ts` says. It then stubs `fetch` (`vi.stubGlobal`). Without the opt-out, the guard replaces the client's `request` method, the package's own `command was:` code never runs, and `assertNoDbAttempts` fails the test.

- **`api/__tests__/redact-error.test.ts`** (Phase A):
  - an input table for `redactErrorText` and `TOKEN_VALUE`:
    - the batch text alone, with no marker, in the plain, escaped and twice-escaped forms;
    - the refresh needle's shape;
    - a value cut off with no closing quote;
    - the marker cut leaving the next stack line;
    - text with neither, which comes back unchanged.
  - `redactError` on an `UpstashError` and an `UpstashJSONParseError` produced by the real client against a stubbed `fetch`, so the message comes from the package's own code: a non-2xx JSON reply to a `set` of a token record, and a 2xx body cut off mid-record to a `get`. For each, the message, the explicitly set stack and `util.inspect(result)` hold no token.
  - Also: a string, a two-level `cause` chain, a non-error value, and an error of a custom class with own fields (`status`, `path`) and no marker, which comes back as the same object.
- **`api/__tests__/logger.test.ts`** (new, Phase A): spy on `process.stdout.write`, then import the logger fresh (`vi.resetModules` and a dynamic import), because pino writes through `process.stdout` only when it was tampered with before the logger loaded (`hasBeenTampered` in `pino/lib/tools.js`). `setup.ts` doesn't mock the logger. No test-only stream parameter (R3). Cases:
  - `logger.error({ err, attempt }, 'storeTokens: Redis write failed')` with a token-bearing `UpstashError`: the line holds the error's `type`, the text before the marker and the stack frames, and neither made-up token;
  - the same with `{ error: … }` and `{ err: '<message string>' }`;
  - a message built from `.message`, and an `Error` passed as a `%s` format argument;
  - a string nested in the logged object (`{ result: { error: msg } }`), which the stream hook catches;
  - an error of a custom class with own fields and no marker: the line is byte-for-byte what it is today, `type` and fields included;
  - a child logger.
- **`api/__tests__/sentry.test.ts`** (Phase A): `beforeSend` on:
  - an event whose exception value carries an escaped made-up token;
  - an event with an `UpstashJSONParseError` value and its `SyntaxError`;
  - an event with a token in an `extra` string, in a nested `extra` object and in a breadcrumb message.

  Each comes back filtered, and an event with no token comes back unchanged.
- **`api/__tests__/schwab.test.ts`** (Phase B): the read path rejects with a token-bearing error (and with the string `'upstash down'` the suite already uses). The returned message holds no token, and the result is still `token_error`. The suite mocks the logger, so log lines are checked in `logger.test.ts`, not here.
- **`schwab-local.mjs`** (Phase B): a test of the wrapper in `scripts/_lib`'s suite, with a stubbed client that throws a token-bearing error and a token-bearing parse error. It asserts on the thrown error itself: its message, its stack, its `cause` and `util.inspect` output hold no token.

## Not in scope

- **Turning auto-pipelining off for the token clients.** With it on, a command-level error comes back inside a 200 as `Command failed: …` with no body (`withAutoPipeline`). With it off, each command goes alone through `Command.exec`. If Upstash answers a single-command `ERR` with a non-2xx JSON body (`unverified`: server behavior), that error would carry `command was:` and the tokens. So turning it off may add exposure, not remove it. Leave it on.
- **`reportCronRun`'s text to Axiom.** A token-bearing batch reaches a cron only if a cron shares a client and a tick with a token write. `lockPathRedis` is private to `schwab.ts`, `storeTokens` runs only in the OAuth callback, and `retryTokenWrite` swallows its own errors, so no cron receives a token-bearing batch error (spec review). Whether Vercel ever runs two routes in one instance is `unverified`. Left out as theoretical. The read path's string is not this case: it does reach cron `metadata` and so Axiom ("An HTTP response and Axiom" above), and Phase B item 4 closes it at the source. Until Phase B ships it stays open, like the HTTP response.
- **Reading production log lines.** Only counts were taken ("Has it happened?").
- **An OpenTelemetry span's status message carrying error text** (`unverified`). `beforeSendTransaction` already calls `scrubEvent`, so Phase A's whole-event walk covers a transaction event's strings. A span sent alone through `beforeSendSpan` is not checked separately.

## Open questions, with default picks

1. **Rotating the tokens after the fix ships.** The owner's call, asked with Phase B's diff.
   - The counts are done: zero token-failure lines in Sentry Logs over 90 days, and in Vercel's last 24 hours ("Has it happened?").
   - What a re-login does to the old refresh token is `unverified` (Schwab behavior).
   - Default: no forced rotation. Nothing shows a token was logged, and a leaked refresh token needs the app's client secret.
