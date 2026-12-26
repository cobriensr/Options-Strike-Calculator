# AI systems in this repo

This is a single-owner 0DTE options tool, but much of its engineering is about LLMs. It has four parts:

- a production Claude pipeline that reads chart screenshots and market data and returns a structured trading plan;
- a retrieval and memory loop that feeds the model its own past reviews;
- a code-only grader that scores LLM playbooks against what the market did;
- the Claude Code agents and hooks the repo itself is built with.

This page maps each part to the code. The rest of the repo is described in [ARCHITECTURE.md](ARCHITECTURE.md).

## At a glance

| Skill                         | Where to look                                                                                                | What it shows                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Production LLM call           | [api/analyze.ts](../api/analyze.ts), [api/\_lib/anthropic-call.ts](../api/_lib/anthropic-call.ts)            | Multimodal input, adaptive thinking, streaming with keepalive, model fallback, retries                    |
| Prompt caching and versioning | `system[0]` in `api/analyze.ts`; `prompt_hash` in `api/_lib/db-analyses.ts`                                  | One 1-hour cache breakpoint on the stable prompt; dynamic blocks kept outside it; prompt version per call |
| Context engineering           | `api/_lib/analyze-context.ts`, `analyze-context-fetchers.ts`, `parseEntryTimeAsUtc`                          | Nearly thirty data blocks, most database reads cut off at the entry time, and a list of failed sources    |
| Tool use                      | `api/_lib/analyze-precheck.ts`, `claude-tools.ts`, `db-claude-tools.ts`                                      | A bounded Sonnet tool loop that fetches data before the main call                                         |
| Output validation             | `analysisResponseSchema` in `api/_lib/validation/snapshot.ts`                                                | JSON parsed and checked with Zod; failures counted and surfaced                                           |
| Retrieval                     | `api/_lib/embeddings.ts`, `api/_lib/day-embeddings.ts`, pgvector HNSW indexes in `api/_lib/db-migrations.ts` | Similar past analyses and analog days by cosine distance                                                  |
| Memory                        | `api/cron/curate-lessons.ts`, `api/_lib/lessons.ts`                                                          | Claude curates its own lessons weekly: add, supersede or skip, never edit                                 |
| Evaluation                    | `api/_lib/periscope-grader.ts`, `periscope-grades-types.ts`, `scripts/grade-periscope-day.mjs`               | A deterministic, versioned grader for LLM playbooks                                                       |
| Observability                 | `onUsage` in `api/analyze.ts`; `api/_lib/sentry.ts` metrics                                                  | Tokens, cache reads and writes, latency, fallbacks and parse failures per call                            |
| Testing LLM code              | `api/__tests__/analyze.test.ts`, `anthropic-call.test.ts`, `anthropic-sdk-contract.test.ts`                  | Failure modes, cache placement and the SDK's wire format                                                  |
| Building with agents          | [.claude/](../.claude/README.md), [CLAUDE.md](../CLAUDE.md), `.githooks/`                                    | Twelve subagents, hooks that enforce the workflow, and commit and push gates                              |

## The analyze pipeline

`POST /api/analyze` turns up to two chart screenshots and the calculator's state into a trading plan. It runs in three modes: `entry` (morning), `midday`, and `review` (after the close).

```mermaid
flowchart TD
    U["Browser<br/>up to 2 chart images, calculator context, mode"] --> G["POST /api/analyze<br/>owner check, rate limit, Zod body schema"]
    G --> C["Context assembly<br/>market data, most of it cut off at the entry time"]
    G --> M["Memory blocks<br/>active lessons, 3 similar past analyses"]
    C --> P["Pre-check: Sonnet 4.6<br/>4 read-only data tools, up to 3 turns"]
    P --> A["Main call: Opus 4.7, adaptive thinking<br/>cached system prompt, Sonnet 4.6 fallback"]
    C --> A
    M --> A
    A --> V["Parse JSON, check with Zod"]
    V --> S[("analyses table<br/>full response, prompt_hash, embedding")]
    S -->|"after the close"| R["Review mode<br/>Claude grades its own day and writes lessons"]
    R --> L["curate-lessons cron, weekly<br/>Opus: add, supersede or skip<br/>against the 5 nearest lessons"]
    L --> LT[("lessons table<br/>pgvector HNSW")]
    LT --> M
    S --> M
```

1. **Input.** The endpoint is owner-only and allows 3 calls a minute. A Zod schema caps the body: two images of at most 5 MB of base64 each, at most 200 context keys and 8,000 characters per string.
2. **Context.** The server assembles nearly thirty blocks from Postgres and market-data APIs: options flow, dealer exposure, futures, the expected-move cone, dark pool, IV term structure and more. `parseEntryTimeAsUtc` turns the entry time ("9:35 AM CT") into a cutoff. The flow, dealer-exposure, cone, futures and Periscope reads take it as `asOf` and return no later rows. Some blocks don't take it yet (see Known gaps). A "Data Sources Unavailable" list tells the model which market-data fetches failed.
3. **Tool use.** Before the main call, `runAnalysisPreCheck` gives Sonnet four read-only tools: `get_spot_exposures`, `get_strike_exposures`, `get_net_gex_heatmap` and `get_spx_candles`. It allows up to 3 turns within a 90-second budget. When an entry time is given, the tools read nothing later. Their findings are appended to the user message. If the pre-check fails, the analysis goes ahead without it.
4. **Main call.** `runCachedAnthropicCall` streams from Opus 4.7 with adaptive thinking. The browser gets a keepalive line every 30 seconds, so a long call survives proxies. On any error except 400, 401 and 403 it falls back to Sonnet 4.6. A fallback is captured in Sentry and counted.
5. **Prompt caching.** The prompt has one cache breakpoint, with a 1-hour TTL, on the stable system block: the rules, the market-mechanics reference and one worked example per mode. Lessons and similar analyses go in later system blocks with no breakpoint, so they never invalidate the cache. A test checks that the cached block is byte-identical across data-source variants. `prompt_hash` (the first 12 hex characters of a SHA-256 of that block) is saved with every analysis, so each result records the prompt version that produced it.
6. **Output.** The model returns JSON, which is parsed and checked against `analysisResponseSchema`. An empty response, corrupt JSON or a refusal goes back to the browser as an error. The browser then offers a retry, up to 3 attempts in all, each confirmed by the user. A schema mismatch is counted and logged, and the analysis is still saved.
7. **Storage.** Each analysis is saved in full with its `prompt_hash`. It is also embedded with OpenAI `text-embedding-3-large` at 2,000 dimensions, the most Neon's HNSW index takes. After the close, the `fetch-outcomes` cron re-embeds the day's analyses with the settlement price added.

## Retrieval and memory

- **Similar analyses.** In entry mode, the three nearest past entry analyses by cosine distance (`findSimilarAnalyses`) go into the prompt.
- **Lessons.** The end-of-day review returns `lessonsLearned`. Once a week (Saturday 03:00 UTC), `curate-lessons` embeds each new lesson, finds its five nearest active lessons, and asks Opus to ADD, SUPERSEDE or SKIP it. The rules forbid editing or merging a lesson, and say to add when in doubt. Each review's decisions are written in one transaction. Up to 20 recent active lessons, 500 characters each, go into every prompt.
- **Analog days.** `day_embeddings` holds one embedding per trading day, and `findSimilarDays` searches only earlier dates. The analog-day and range-forecast blocks both start from a day summary served by the sidecar's archive, which ends at 2026-04-17 (see Known gaps).
- **Win-rate hint.** `getHistoricalWinRate` counts how often lessons from similar conditions were marked correct by the review, and tells the model to raise or lower its confidence (see Known gaps).

## Evaluation

- **Self-review.** Review mode has Claude grade its own day: `wasCorrect`, plus a verdict for each stage (`CORRECT`, `WRONG_RESCUED` or `WRONG_UNRESCUED`). The prompt grades the morning call on its own, so a midday rescue can't make a wrong morning call look right.
- **A code-only grader.** `gradePlaybook` is a pure function with no LLM call. It scores a playbook against SPX, ES and NQ 1-minute candles on about a dozen dimensions: regime, bias, whether the expected-move cone held, gamma floor and ceiling, charm drift, trigger fires, simulated trades, iron-condor breach, and the recommended and avoided structures. An input it can't evaluate is graded `null`, not wrong.
- **A versioned rubric.** Each grade stores `GRADER_VERSION`, and the table's unique key is (playbook, grader version), so two rubric versions can score the same playbooks side by side. The version history records a version-1 bug: it looked for bias labels no stored playbook used, so every directional playbook graded wrong. Version 2 fixed it, and both versions' grades are kept.

## Observability

- **Per call.** Input and output tokens, cache reads and writes, model and mode are logged by pino (`analyze usage`).
- **Sentry metrics.** Duration, image count, cache hit or miss, fallbacks, schema mismatches and JSON parse failures.
- **Traces.** The Anthropic SDK's OpenTelemetry spans are on, with message content left out.

## Testing LLM code

No test calls a real model or host. A guard in the test setup fails any run that tries.

- **`analyze.test.ts`** covers auth and limits, the model parameters, fallback (including a 529 overload), refusal, empty and corrupt output, code-fence stripping, where the cache breakpoint sits, keepalive and the pre-check timeout.
- **`anthropic-call.test.ts`** covers cache metrics, fallback rules, a retry of a stream cut mid-way, and `onUsage`.
- **`anthropic-sdk-contract.test.ts`** checks the SDK's request and its streamed-response handling over HTTP against a local server.
- **`analyze-context.test.ts`** pins the entry-time parser and the cutoff on the cone and futures reads.
- **`lessons-integration.test.ts`** runs the lessons path from the cron to the prompt, with the database and model clients mocked.

## Built with agents

The repo is built with Claude Code, under rules that are enforced by hooks rather than stated as advice.

- **Subagents** ([.claude/agents/](../.claude/agents/)). There are twelve:
  - an `implementer` writes one scoped task test-first in a git worktree, and never pushes;
  - four specialists for build errors, migrations, the ML pipeline and session review can also edit;
  - seven read-only agents review the work: `code-reviewer`, `spec-reviewer`, `verifier`, `security-reviewer`, `silent-failure-hunter`, `cron-job-auditor` and `analyze-prompt-reviewer`.
- **Hooks** ([.claude/settings.json](../.claude/settings.json), [.claude/hooks/](../.claude/hooks/)):
  - a **claim gate** blocks an implementer's edits until it has listed the facts its task rests on, each with what it opened to check it;
  - a **read-only guard** stops review agents from writing through the shell;
  - a **spec-review gate** blocks the end of a turn until a new design doc has had an adversarial review;
  - an **agent watch** blocks it while a background agent runs with no watcher;
  - **guards** catch `--no-verify`, hook-path overrides, writes to `.env` files, and pipes that hide a failing exit code.
- **Git gates** ([.githooks/](../.githooks/)). A commit Claude Code makes that touches code needs a passing `npm run review` that covered its files; the review runs only the checks for the areas a change touches. Commits and pushes are scanned for private paths and session ids.
- **The loop** ([CLAUDE.md](../CLAUDE.md), "Development Workflow"):
  1. Implement, test first.
  2. Run `npm run review`.
  3. Get a `code-reviewer` verdict, at a depth set by the change's risk.
  4. Fix what it found and commit.

  Changes to trade math, login or migrations wait for the owner to read them.

- **Tests.** The hooks have their own tests in [.claude/hooks/tests/](../.claude/hooks/tests/). [.claude/README.md](../.claude/README.md) lists how to run them.

## Known gaps

- Analyze verdicts are graded only by Claude itself. No code grader compares the calls with outcomes yet. The stored entry time, `prompt_hash` and the calculator's strikes would make one possible.
- Those self-grades feed the model's confidence. Each review's `wasCorrect` is copied onto every lesson saved from it, and the win-rate hint counts those lessons, not days. It appears once 5 lessons match and, at 75% or more, says to raise confidence by one level. With 56 of 59 reviews graded correct, "raise" is close to the default. The system prompt asks for 10 or more samples first, but a sample is a lesson row, so two reviews can be enough.
- Not every block is cut off at the entry time. Dark pool, OI change, max pain and IV term structure read the whole day, and the cross-asset regime, VIX divergence and UW-deltas blocks read today's date, whatever day is being analyzed. Live calls are unaffected, but a backtest can see later data, or another day's.
- The lessons, similar-analyses and win-rate blocks have no date bound either, so a backtest can see later days' outcomes.
- The analog-day and range-forecast blocks need a day summary from the sidecar's archive, which ends at 2026-04-17. For any later date they are empty and listed as unavailable.
- The response schema check is soft: a mismatch is counted and logged, and the analysis is still saved.
- Token counts are logged per call, but nothing turns them into cost.
- The pre-check's four tools are in-process tool definitions, not an MCP server.
- The Periscope grader scores archived playbooks only: the writers that produced them are retired, and it is run by hand.
- The hook tests don't run in CI yet.
