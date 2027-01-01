# AI systems in this repo

This is a single-owner tool for trading same-day-expiry (0DTE) S&P 500 index options, but much of its engineering is about LLMs. It has four parts:

- a production Claude pipeline that reads chart screenshots and market data and returns a structured trading plan (148 live analyses from March to July 2026, plus 103 backtest replays of earlier days);
- a retrieval and memory loop that feeds the model its own past reviews;
- a code-only grader, run by hand, that scored an earlier LLM playbook writer (now retired) against what the market did;
- the Claude Code agents and hooks the repo itself is built with.

Four places worth opening first: the entry-time cutoff on context reads (`parseEntryTimeAsUtc`), the test that the cached prompt block is byte-identical across data-source variants, the grader's version-1 bug kept on record, and the claim gate that makes an implementer agent cite its evidence before it edits.

This page maps each part to the code and ends with the known gaps, most serious first. The rest of the repo is described in [ARCHITECTURE.md](ARCHITECTURE.md).

## At a glance

| Skill                         | Where to look                                                                                                | What it shows                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Production LLM call           | [api/analyze.ts](../api/analyze.ts), [api/\_lib/anthropic-call.ts](../api/_lib/anthropic-call.ts)            | Multimodal input, adaptive thinking, streaming with keepalive, model fallback, retries                                            |
| Prompt caching and versioning | `system[0]` in `api/analyze.ts`; `prompt_hash` in `api/_lib/db-analyses.ts`                                  | One 1-hour cache breakpoint on the stable prompt; dynamic blocks kept outside it; a hash of the cached block saved with each call |
| Context engineering           | `api/_lib/analyze-context.ts`, `analyze-context-fetchers.ts`, `parseEntryTimeAsUtc`                          | More than thirty data blocks, most database reads cut off at the entry time, and a list of failed sources                         |
| Tool use                      | `api/_lib/analyze-precheck.ts`, `claude-tools.ts`, `db-claude-tools.ts`                                      | A bounded Sonnet tool loop that fetches data before the main call                                                                 |
| Output validation             | `analysisResponseSchema` in `api/_lib/validation/snapshot.ts`                                                | JSON parsed and checked with Zod; empty, corrupt or refused output returns an error                                               |
| Retrieval                     | `api/_lib/embeddings.ts`, `api/_lib/day-embeddings.ts`, pgvector HNSW indexes in `api/_lib/db-migrations.ts` | Similar past analyses and analog days by cosine distance                                                                          |
| Memory                        | `api/cron/curate-lessons.ts`, `api/_lib/lessons.ts`                                                          | Claude curates its own lessons weekly: add, supersede or skip, never edit                                                         |
| Evaluation                    | `api/_lib/periscope-grader.ts`, `periscope-grades-types.ts`, `scripts/grade-periscope-day.mjs`               | A deterministic, versioned grader, run by hand on archived playbooks from a retired writer                                        |
| Observability                 | `onUsage` in `api/analyze.ts`; `api/_lib/sentry.ts` metrics                                                  | Tokens, cache reads and writes, latency, fallbacks and parse failures per call                                                    |
| Testing LLM code              | `api/__tests__/analyze.test.ts`, `anthropic-call.test.ts`, `anthropic-sdk-contract.test.ts`                  | Failure modes, cache placement and the SDK's wire format                                                                          |
| Building with agents          | [.claude/](../.claude/README.md), [CLAUDE.md](../CLAUDE.md), `.githooks/`                                    | Twelve subagents, hooks that enforce part of the workflow, and commit and push gates                                              |

## The analyze pipeline

`POST /api/analyze` turns up to two chart screenshots and the calculator's state into a trading plan. The screenshots are usually Periscope charts, Unusual Whales' view of options dealers' positions by strike. It runs in three modes: `entry` (morning), `midday`, and `review` (after the close).

<!-- Diagram source: docs/images/analyze-pipeline.mmd, which gives the commands that re-render both images. -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/analyze-pipeline-dark.svg">
  <img alt="Analyze pipeline diagram. The browser sends up to 2 chart images, calculator context and a mode to POST /api/analyze, which checks the owner, rate-limits and checks the body with Zod. Context assembly gathers market data, most of it cut off at the entry time, plus analog days and a range forecast from the sidecar archive, frozen at 2026-04-17. A Sonnet 4.6 pre-check with 4 read-only data tools runs before the main call on Opus 4.7, which also gets the context and the memory blocks: active lessons, 3 similar past analyses and a win-rate hint from self-grades. The answer is parsed, checked with Zod and saved to the analyses table with its prompt hash and embedding. After the close, review mode grades the day and writes lessons, and a weekly curate-lessons cron adds, supersedes or skips each one against the 5 nearest in the pgvector lessons table. The lessons table and the analyses table feed the memory blocks." src="images/analyze-pipeline-light.svg">
</picture>

1. **Input.** The endpoint is owner-only and allows 3 calls a minute. A Zod schema caps the body: two images of at most 5 MB of base64 each, at most 200 context keys and 8,000 characters per top-level string value.
2. **Context.** The server assembles more than thirty blocks from Postgres and market-data APIs: options flow, dealer exposure, futures, the expected-move cone, dark pool, IV term structure and more. The same endpoint also replays past dates (backtest mode), so `parseEntryTimeAsUtc` turns the entry time ("9:35 AM CT") into a cutoff: a replay of 9:35 AM should see only what was known at 9:35. The flow, dealer-exposure, cone, futures and Periscope reads take it as `asOf` and return no later rows. Some blocks don't take it yet (see Known gaps). When a market-data fetch fails, a "Data Sources Unavailable" list names it, and the prompt lowers the model's confidence cap as primary sources go missing.
3. **Tool use.** Before the main call, `runAnalysisPreCheck` gives Sonnet four read-only tools: `get_spot_exposures`, `get_strike_exposures`, `get_net_gex_heatmap` and `get_spx_candles`. It allows up to 3 turns within a 90-second budget. When an entry time is given, the tools read nothing later. Their findings are appended to the user message. If the pre-check fails, the analysis goes ahead without it.
4. **Main call.** `runCachedAnthropicCall` streams from Opus 4.7 with adaptive thinking. The browser gets a keepalive line every 30 seconds, so a long call survives proxies. On any error except 400, 401 and 403 it falls back to Sonnet 4.6. A fallback is captured in Sentry and counted.
5. **Prompt caching.** The prompt has one cache breakpoint, with a 1-hour TTL, on the stable system block: the rules, the market-mechanics reference and one worked example per mode. Lessons and similar analyses go in later system blocks with no breakpoint, so they never invalidate the cache. A test checks that the cached block is byte-identical across data-source variants. `prompt_hash` (the first 12 hex characters of a SHA-256 of that block) has been saved with every analysis since April 6, 2026, so each later result records which version of the cached block produced it. The user-message template and the pre-check prompt aren't hashed (see Known gaps).
6. **Output.** The model returns JSON, which is parsed and checked against `analysisResponseSchema`. An empty response, corrupt JSON or a refusal goes back to the browser as an error. The browser then offers a retry, up to 3 attempts in all, each confirmed by the user. A schema mismatch is counted and logged, and the analysis is still saved: a long answer with one malformed field is worth more than a forced retry in the middle of the trading day.
7. **Storage.** Each analysis is saved in full with its `prompt_hash`. It is also embedded with OpenAI `text-embedding-3-large` at 2,000 dimensions, the most pgvector's HNSW index takes on a `vector` column. After the close, the `fetch-outcomes` cron re-embeds the day's analyses with the settlement price added.

## Retrieval and memory

- **Similar analyses.** In entry mode, the three nearest entry analyses from other days, by cosine distance (`findSimilarAnalyses`), go into the prompt.
- **Lessons.** The end-of-day review returns `lessonsLearned`. Once a week (Saturday 03:00 UTC), `curate-lessons` embeds each new lesson, finds its five nearest active lessons, and asks Opus to ADD, SUPERSEDE or SKIP it. The rules forbid editing or merging a lesson, and say to add when in doubt. Each review's decisions are written in one transaction. Up to 20 recent active lessons, 500 characters each, go into every prompt.
- **Analog days.** `day_embeddings` holds one embedding per trading day, and `findSimilarDays` searches only earlier dates. The search starts from a day summary that the sidecar (a Python service) serves from a frozen archive ending at 2026-04-17. The range-forecast block uses the same summary (see Known gaps).
- **Win-rate hint.** `getHistoricalWinRate` counts how often lessons from similar conditions were marked correct by the review, and the hint tells the model whether to raise or lower its confidence by one level (see Known gaps).

## Evaluation

Today the analyze pipeline is graded only by Claude itself. The code-only grader below was built for an earlier playbook writer, now retired.

- **Self-review.** Review mode has Claude grade its own day. `wasCorrect` grades the day as a whole. `recommendationChain` gives each stage a verdict: `CORRECT`, `WRONG_RESCUED` (the midday update fixed a wrong morning call) or `WRONG_UNRESCUED`. So a midday rescue shows up in the chain, even when `wasCorrect` is true.
- **A code-only grader.** `gradePlaybook` is a pure function with no LLM call. It scores a playbook against 1-minute candles for the S&P 500 index and the S&P and Nasdaq futures (SPX, ES, NQ) on about a dozen checks: whether the predicted range held, whether the direction call was right, whether the levels it named held, how its simulated trades would have done, and more. An input it can't evaluate is graded `null`, not wrong.
- **A versioned rubric.** Each grade stores `GRADER_VERSION`, and the table's unique key is (playbook, grader version), so rubric versions can score the same playbooks side by side. The version history records a version-1 bug: it looked for bias labels no stored playbook used, so every directional playbook graded wrong. Version 2 fixed it, and both versions' grades are still in the table. The current rubric is version 3.

## Observability

- **Per call.** Input and output tokens, cache reads and writes, model and mode are logged by pino (`analyze usage`).
- **Sentry metrics.** Duration, image count, cache hit or miss, fallbacks, schema mismatches and JSON parse failures.
- **Traces.** The Anthropic SDK's OpenTelemetry spans are on, with message content left out.

## Testing LLM code

No test calls a real model. In the app's test suites, a guard fails a test that opens a connection to an outside host.

- **`analyze.test.ts`** covers auth and limits, the model parameters, fallback (including a 529 overload), refusal, empty and corrupt output, code-fence stripping, where the cache breakpoint sits, keepalive and the pre-check timeout.
- **`anthropic-call.test.ts`** covers cache metrics, fallback rules, a retry of a stream cut mid-way, and `onUsage`.
- **`anthropic-sdk-contract.test.ts`** checks the SDK's request and its streamed-response handling over HTTP against a local server.
- **`analyze-context.test.ts`** pins the entry-time parser and the cutoff on the cone and futures reads.
- **`lessons-integration.test.ts`** runs the lessons path from the cron to the prompt, with the database and model clients mocked.

## Built with agents

The repo is built with Claude Code. Hooks enforce some of its rules; the rest, such as review depth and owner reads, are written rules in CLAUDE.md.

- **Subagents** ([.claude/agents/](../.claude/agents/)). There are twelve:
  - an `implementer` writes one scoped task test-first in a git worktree, and never pushes;
  - four specialists for build errors, migrations, the ML pipeline and session review can also edit;
  - seven read-only agents review the work: `code-reviewer`, `spec-reviewer`, `verifier`, `security-reviewer`, `silent-failure-hunter`, `cron-job-auditor` and `analyze-prompt-reviewer`.
- **Hooks** ([.claude/settings.json](../.claude/settings.json), [.claude/hooks/](../.claude/hooks/)):
  - a **claim gate** blocks an implementer's edits until it has listed the facts its task rests on, each with what it opened to check it;
  - a **read-only guard** stops review agents from writing through the shell;
  - a **spec-review gate** blocks the end of a turn until a new design doc has had an adversarial review;
  - an **agent watch** blocks the end of a turn while a background agent runs with no watcher;
  - **guards** catch `--no-verify`, hook-path overrides, writes to `.env` files, and a piped git or gate step whose failure the pipe would hide.
- **Git gates** ([.githooks/](../.githooks/)). A commit Claude Code makes needs a passing `npm run review` that covered its files, unless it changes only docs or Python. The review runs only the checks for the areas a change touches. Commits and pushes are scanned for private paths and session ids.
- **The loop** ([CLAUDE.md](../CLAUDE.md), "Development Workflow"):
  1. Implement, test first.
  2. Run `npm run review` (the commit gate enforces this).
  3. Get a `code-reviewer` verdict, at a depth set by the change's risk.
  4. Fix what it found and commit.

  Changes to trade math, login, database migrations or the research ledger wait for the owner to read them.

- **Tests.** The hooks have their own tests in [.claude/hooks/tests/](../.claude/hooks/tests/). CI runs them on Linux in their own Hook Tests job, which doesn't hold back a deploy. Three cases test Windows path rules: two run only on Windows, and the third checks the Linux answer on Linux. [.claude/README.md](../.claude/README.md) lists how to run them.

## Known gaps

What a reviewer should discount, most serious first.

### Affects live answers

- Analyze verdicts are graded only by Claude itself. No code grader compares the calls with outcomes yet. The stored entry time, `prompt_hash` and the calculator's strikes would make one possible.
- The model's confidence is tuned by its own grades. Review mode marks each day correct or wrong, that mark is copied onto every lesson the review writes, and the win-rate hint counts lessons, not days. At a 75% hit rate the hint tells the model to raise its confidence one level. Claude has graded 56 of its 59 reviews correct, and nothing independent checks whether that rate is real. Replayed over the stored lessons at the conditions of 42 past reviews, with the live code's filters (VIX within 5 points, same VIX zone, same weekday), the hint appears in 40 cases: 36 say raise, 4 are neutral and none says lower. Leaving out each review's own lessons, it appears in 36 and says raise in 30. The prompt asks for 10 samples first, and 35 of the 42 cases have 10 or more lessons, but none draws on more than 6 reviews.
- A stored analysis doesn't record which model answered, so a Sonnet fallback looks the same as an Opus answer. `prompt_hash` covers only the cached system block, not the user-message template or the pre-check prompt.
- When the server's read of the previous recommendation fails on a live call, the browser's last analysis is used instead. That copy has no time bound: it can come from later the same day or from another day, such as yesterday's review in a tab left open overnight. A backtest never uses it.
- A live retry can be shown its own first attempt as the previous recommendation. The first attempt is saved before its answer is sent, and during a session the entry time follows the clock, so a retry after a dropped stream can go out with a later time than the attempt it repeats.

### Affects backtests and calls set to an earlier time

- Chart screenshots aren't cut off at the entry time. A Market Tide or Net Flow chart opened for a past date shows that whole session. When the 103 replays ran (March 15–22, 2026), options flow reached the model only as screenshots, and by the model's own report all 35 entry-mode replays read at least one such chart, so none is clean enough to grade. A code grader has to rest on calls run at their own entry time.
- Not every block is cut off at the entry time. A call run at its own entry time is unaffected; a backtest, or a live call set to an earlier time, is not:
  - dark pool, OI change, max pain, IV term structure, NYSE internals, and realized vol with IV rank read the whole day;
  - the cross-asset regime, VIX divergence and UW-deltas blocks read today's date, whatever day is being analyzed;
  - the analog-day and range-forecast blocks search with the day's full summary, its close included, so a backtest on or before 2026-04-17 sees the day's outcome;
  - SPX candles are skipped in backtests, but a live call set to an earlier time reads past it.
- The lessons, similar-analyses and win-rate blocks have no date bound, so a backtest can see later days' lessons and grades.

### Limits and missing pieces

- The analog-day and range-forecast blocks need the sidecar's archive, which ends at 2026-04-17. For any later date they are empty and listed as unavailable.
- Token counts are logged for the main call (the pre-check logs none), but nothing turns them into cost.
- The pre-check's four tools are defined in-process; they aren't exposed as an MCP server.
- The Periscope grader scores archived playbooks only, and is run by hand.
