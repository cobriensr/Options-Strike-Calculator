# Upgrade @anthropic-ai/sdk from 0.102.0 to 1.12.0

**Status:** Proposed 2026-12-02. Applies Dependabot PR #286. The owner left the
upgrade order to the author ("whichever you prefer") and approved a few live
API calls with the owner's key before the push (13:30 CT). Analyze runs on
this SDK, so nothing pushes before 15:00 CT. One spec review (2026-12-02);
its findings are settled in this doc and did not change the design.

## Goal

Move every Anthropic call in `api/` to SDK 1.12.0 without changing what the
calls do, and add the test coverage that would catch a wire-level regression
the current mocked tests cannot see.

## Background

Research on 2026-12-02 compared the 1.12.0 tarball source with the installed
0.102.0 and read the CHANGELOG and the official migration guide
(platform.claude.com/docs/en/api/migration-2026-10-21).

- **The compile is clean.** PR #286 changes only `package.json` and
  `package-lock.json`, and its App Quality Gate and E2E jobs passed.
- **Every Anthropic test mocks the SDK** or passes a stub client
  (`analyze.test.ts`, `anthropic-call.test.ts`, `analyze-precheck.test.ts`,
  `periscope-extract.test.ts`, `curate-lessons.test.ts`,
  `lessons-integration.test.ts`, `periscope-lessons.test.ts`,
  `analyze-plots.test.ts`). Nothing checks what goes on the wire, how real
  error classes are built from an HTTP response, or real SSE accumulation.
- **What changes on the wire:**
  - **API version.** 0.102.0 sends `anthropic-version: 2023-06-01`
    (`client.js:799`); 1.12.0 sends `2026-10-21`. Under the new version the
    API returns 400 for `temperature`, `top_p` or `top_k` (even at default
    values), for a `document` block in an `assistant` message, and for a user
    `text` block with non-empty `citations`. None of our call sites sends any
    of these (grepped `api/`, `src/`, `scripts/`). Whether the server accepts
    the rest of what we send under the new version
    (`thinking: {type: 'adaptive'}`, `output_config.effort`, `cache_control`
    with `ttl: '1h'`, `max_tokens` 128000 and 64000, `tool_choice: 'auto'`,
    image blocks) only a live call can show.
  - **Auth header.** 0.102.0 sends `X-Api-Key` (`client.js:357`); 1.12.0 sends
    `Authorization: Bearer <key>` (`src/client.ts:1421`). The migration guide
    says the API accepts either. No proxy or gateway in this repo reads
    `X-Api-Key`.
  - **OpenTelemetry on by default.** `src/internal/tracing.ts` defaults
    `propagation` and `traces.enabled` to true, with
    `contentMode: 'metadata_only'` (no prompt text). Our functions have a global tracer
    provider from `Sentry.init` (`api/_lib/sentry.ts`, `tracesSampleRate`
    0.25 in production, `@sentry/node` 10.56.0), so each sampled Anthropic call
    becomes an `anthropic.messages.*` span. The SDK also injects trace headers
    through the app's global propagator, which here is Sentry's, so in practice
    it writes the same `sentry-trace` and `baggage` headers that Sentry's fetch
    instrumentation would (that instrumentation skips an existing
    `sentry-trace` and merges `baggage`). Injection on or off sends the same
    headers.
- **Behavior that stays the same:** the `instanceof` classes our fallback
  logic checks (`RateLimitError`, `AuthenticationError`, `APIError` in
  `analyze.ts`; `BadRequestError`, `AuthenticationError`,
  `PermissionDeniedError` in `anthropic-call.ts`) still exist, and the ~100
  new error-code subclasses all descend from the class of their HTTP status;
  default timeout (10 min) and `maxRetries` (2);
  `messages.stream(...).finalMessage()`; the `terminated` socket error our
  retry matches; usage and cache-token accounting.
- **Smaller changes:**
  - SDK error `.name` is now the class name (`RateLimitError`, not `Error`), so
    Sentry titles change. Checked 2026-12-02: none of the 12 Sentry issue alert
    rules keys on Anthropic errors, and no Sentry issue in 90 days mentions
    Anthropic, so no alert or grouping breaks.
  - The package's ESM source is about 3× larger, which adds module load time
    on cold start for the four functions that import it. Not measured.
  - The four clients: `api/analyze.ts:96` (module level),
    `api/cron/curate-lessons.ts:207`, `api/ml/analyze-plots.ts:33` (module
    level), `api/_lib/periscope-lessons.ts:232`. `periscope-extract.ts` and
    `anthropic-call.ts` take an injected client.

## Design

1. **Bump** with `npm install @anthropic-ai/sdk@1.12.0`, as #286 does
   (`package.json` and `package-lock.json`).
2. **Tracing: keep the spans, turn off the SDK's own header injection.** Add
   `openTelemetry: { propagation: false }` to all four clients, from one
   exported constant (`ANTHROPIC_CLIENT_DEFAULTS` in
   `api/_lib/anthropic-call.ts`), so the setting lives in one place. Today only
   `api/analyze.ts` imports that module; `curate-lessons.ts`,
   `analyze-plots.ts` and `periscope-lessons.ts` will import it for the first
   time, which is fine, since they already load the same `sentry.js` and
   `logger.js` it does. The spans carry metadata only and put Claude latency
   inside the analyze transaction. `propagation: false` is the SDK's documented
   setting for apps whose HTTP instrumentation already sends trace headers, as
   Sentry's fetch instrumentation does here. No env var (R7). The builder
   confirms the option's exact name and shape in 1.12.0's `ClientOptions`
   type before using it.
3. **Contract test** `api/__tests__/anthropic-sdk-contract.test.ts`, node
   environment. It runs the real SDK against a loopback `http.createServer`,
   which `src/__tests__/setup.ts` allows (it blocks only non-loopback
   connections), using
   `new Anthropic({ apiKey: 'k', baseURL: 'http://127.0.0.1:<port>', maxRetries: 0, ...ANTHROPIC_CLIENT_DEFAULTS })`.
   - **Wire:** the request carries `authorization: Bearer k`, no `x-api-key`,
     and `anthropic-version: 2026-10-21`; the body has no `temperature`,
     `top_p` or `top_k`; through `runCachedAnthropicCall`, the system block's
     `cache_control` is `{type: 'ephemeral', ttl: '1h'}`, `thinking` is
     `{type: 'adaptive'}`, `output_config.effort` is forwarded, and `stream` is
     true.
   - **Tracing setting:** a client built with `ANTHROPIC_CLIENT_DEFAULTS` has
     `client.openTelemetry.propagation === false` (1.12.0 exposes the settled
     option on the client, `client.ts` around line 986). A header check can't
     test this: with no registered propagator, as in tests that mock
     `sentry.js`, the SDK injects nothing either way. The existing tests that
     mock the SDK for `analyze`, `curate-lessons`, `analyze-plots` and
     `periscope-lessons` each also assert that their client's constructor
     options include `ANTHROPIC_CLIENT_DEFAULTS`.
   - **Stream:** a recorded SSE sequence (`message_start` with cache usage, a
     thinking block with `signature_delta`, `text_delta`s, `message_delta`
     with `stop_reason`, `message_stop`) gives the right `text`, `usage`,
     `cacheHit` and `stopReason` from `runCachedAnthropicCall`; with tools,
     `input_json_delta` fragments give the right `toolUseBlocks[0].input`.
   - **Errors:** real error bodies with a `request-id` for 400, 401, 403, 429,
     500 and 529 map to the expected classes and `.status`, and
     `runCachedAnthropicCall` rethrows 400/401/403 and falls back to the
     second model on 429/5xx/529, as it does today (`anthropic-call.ts`
     around lines 155–157). For 529, assert `instanceof InternalServerError`
     and `.status === 529`: 0.102.0 builds an `InternalServerError` and 1.12.0
     an `OverloadedError` (`core/error.ts` around line 271), a subclass of it.
     Write the test first, with 0.102.0 still installed: everything except the
     header and tracing-setting checks must pass there, which shows it pins
     today's behavior. Then bump, and the whole test must pass on 1.12.0.
4. **Live check** (approved by the owner), run once from the worktree with
   1.12.0 installed, as an uncommitted scratch script under `docs/tmp/`. It
   reads `ANTHROPIC_API_KEY` from the main checkout's `.env` (the key is there,
   not in `.env.local`) without editing it, and never prints it. It sends the
   shapes production sends, with the production `max_tokens`, and asks for a
   one-word reply so output stays small:
   - `claude-opus-4-7`, streamed, adaptive thinking, an `output_config.effort`,
     `max_tokens: 128000`, a tiny image, and a system block of at least 2,500
     tokens marked `cache_control` with `ttl: '1h'` (Opus 4.7 caches nothing
     under 2,048 tokens, and says so with no error), sent twice: both return
     200, and the second shows `cache_read_input_tokens > 0`. This is the
     analyze primary shape.
   - `claude-sonnet-4-6`, streamed, adaptive thinking, `effort: 'high'`,
     `max_tokens: 64000`, a tiny image: 200. This is analyze's fallback
     (`analyze.ts` around lines 260–264) and `analyze-plots.ts`'s only shape.
   - `claude-sonnet-4-6` `messages.create` with one tool and
     `tool_choice: 'auto'` (the precheck shape): 200, a `tool_use` block or
     text.
   - One deliberately invalid request (an unknown model name): a 4xx that the
     SDK maps to the expected error class.

   The script prints status, model, `stop_reason` and usage only.
   (`periscope-extract.ts`'s shape is left out: nothing in production calls
   it.)
5. **Docs.** Update the local-only `.claude/skills/claude-api/SKILL.md`, which
   still says 0.102.

## Phases

One worktree off `origin/main`. One `npm run review` seals the tree, then one
commit per phase by path. Push after 15:00 CT, and only after the live check
passes.

Each phase carries its own tests, as CLAUDE.md requires.

1. **Bump and contract test** (3 files): `package.json`, `package-lock.json`,
   `api/__tests__/anthropic-sdk-contract.test.ts`, without the
   tracing-setting check, which arrives with the constant in Phase 2.
2. **The constant and analyze** (4 files): `api/_lib/anthropic-call.ts`
   (exports `ANTHROPIC_CLIENT_DEFAULTS`), `api/analyze.ts`,
   `api/__tests__/anthropic-call.test.ts` or the contract test (the
   tracing-setting check), `api/__tests__/analyze.test.ts` (constructor
   options).
3. **curate-lessons** (2 files): `api/cron/curate-lessons.ts` and its test.
4. **analyze-plots and periscope-lessons** (4 files): `api/ml/analyze-plots.ts`,
   `api/_lib/periscope-lessons.ts` and their tests.
5. **This spec** (1 file), untracked in the main folder until committed; delete
   the main folder's copy before pushing.
6. **After push (no files):** the Vercel production deployment reaches READY;
   close #286 with a comment naming the commits; watch Sentry for new
   Anthropic error titles over the next session's first analyze calls.

## Verification

- The contract test passes on 1.12.0, and (header lines aside) on 0.102.0.
- The live check's five calls behave as listed in Design 4.
- `npm run review` green;
  `node node_modules/audit-ci/dist/bin.js --config audit-ci.jsonc` passes (the
  PR's lockfile changes license and adds no package, per the research;
  confirm).
- After push: the first production analyze call succeeds, and the first
  sampled analyze transaction in Sentry shows an `anthropic.messages.*` span.
  At `tracesSampleRate` 0.25, an unsampled call has no transaction at all, so
  one missing span is not a failure.

Rollback: revert the commits (the SDK pin returns to 0.102.0) and push;
Vercel redeploys within minutes.

## Data dependencies

None: no tables, migrations, env vars or external APIs beyond the existing
Anthropic API.

## Open questions, with default picks

- **Q1.** Tracing spans on or off? With spans on (default), each sampled
  Anthropic call shows as an `anthropic.messages.*` span with metadata only,
  putting Claude latency in the analyze timeline, at the cost of span quota at
  the 0.25 sample rate. With `openTelemetry: false` the behavior matches
  0.102.0 exactly. Header injection makes no practical difference either way
  (Background), so `propagation: false` is set only because it is the SDK's
  documented setting for an app whose HTTP instrumentation already sends
  trace headers.
- **Q2.** Measure the cold-start cost of the 3× larger package before pushing?
  Default: no; watch the four functions' durations in the first day's traces
  instead.
