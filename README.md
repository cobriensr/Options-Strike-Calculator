# 0DTE Options Strike Calculator

A single-owner tool for trading same-day-expiry (0DTE) S&P 500 index options, live at [theta-options.com](https://theta-options.com). It streams per-trade options data for 86 tickers over a websocket, scores intraday alerts with gradient-boosted models, and asks Claude for a trading plan built from chart screenshots and market data. It is built with Claude Code: about 90% of its 8,100 commits (December 2026) carry a Claude co-author line, and hooks and gates check the agents' work.

```mermaid
flowchart TD
    subgraph sources["Market data"]
        direction LR
        UW["Unusual Whales<br/>websocket, REST, daily Full Tape"]
        GEX["GEXBot<br/>dealer exposure"]
        SCH["Schwab API<br/>quotes, chains, positions"]
    end
    subgraph ingest["Ingest services on Railway (Python)"]
        direction LR
        STR["uw-stream<br/>websocket consumer,<br/>Interval B/A alerts"]
        NGT["nightly<br/>tape, outcomes, shadow refits"]
    end
    subgraph stores["Storage"]
        direction LR
        NEON[("Neon Postgres<br/>with pgvector")]
        R2[("Cloudflare R2<br/>tape, snapshots, reports")]
        BLOB[("Vercel Blob<br/>model bundles, plots")]
    end
    API["Vercel Functions<br/>readers, analyze, crons:<br/>REST polls, alert detection, Take-It scoring"]
    subgraph called["Called by the Functions"]
        direction LR
        LLM["Claude Opus and Sonnet<br/>OpenAI embeddings"]
        SDC["sidecar on Railway<br/>SHAP, frozen archive"]
    end
    SPA["React 19 PWA"]

    UW --> STR
    UW --> NGT
    STR --> NEON
    STR --> R2
    NGT --> NEON
    NGT --> R2
    UW --> API
    GEX --> API
    SCH --> API
    STR -->|alert pushes| API
    NEON <--> API
    BLOB <--> API
    API <--> LLM
    API <--> SDC
    API <--> SPA
```

Simplified: the Functions also store GEXBot's end-of-day files in R2, and the sidecar loads its model bundles from Blob.

## Four hard problems

- **An LLM that must not see the future.** `POST /api/analyze` sends Claude up to two chart screenshots and more than thirty blocks of market data, and gets back a structured trading plan. The same endpoint replays past days, so most database reads stop at the entry time. The stable prompt sits behind one cache breakpoint, and a test keeps that block byte-identical across data sources. Every answer is checked with Zod, and a hash of the cached block is saved with it. What isn't covered yet is listed, most serious first. [docs/AI_SYSTEMS.md](docs/AI_SYSTEMS.md)
- **A websocket that drops connections and never replays.** The connections to Unusual Whales dropped 70–120 times a weekday when last counted (late October to mid-November), and nothing is replayed after a drop. `uw-stream` now runs 267 channels on 9 sockets: two mirror sockets join every per-ticker trade channel a second time, and the handler drops the second copy of each trade by its id, so a drop on one socket loses no option trades while its twin is up. Overnight it holds futures bars and writes them hourly. With a cron changed to match, that lets the database sleep: night-time compute fell 60–63% on the first two nights measured. [uw-stream/README.md](uw-stream/README.md)
- **Live model scores that match the training library.** Each Lottery Finder and Silent Boom alert carries a Take-It probability from XGBoost models trained in Python but scored live in TypeScript from the exported trees. The scorer does its arithmetic in float32, in the same order XGBoost and scikit-learn do. A NumPy copy of that arithmetic matched XGBoost's tree sum bit for bit on 200,082 generated rows per model, and the TypeScript itself is tested on a fixture of those rows, in CI against a small model kept in the repo. [Design and as-built notes](docs/superpowers/specs/2026-12-26-takeit-float32-scoring-design.md)
- **Agents that write the code, checked rather than trusted.** Twelve subagents split the work: an implementer writes one task test-first in a worktree and never pushes, and seven read-only agents review the work. Hooks enforce part of the workflow. The implementer's edit tools stay blocked until it has listed the facts its task rests on and what it opened to check each one. A new design doc holds up the end of the turn until it has had an adversarial review (twice, then the owner is warned), and an agent can't commit one without that review or the owner's waiver. An agent's commit is refused unless the last passing run of the check script (`npm run review`) covered its files; commits of only docs or Python are exempt. [.claude/README.md](.claude/README.md)

## What's where

| Topic                                                        | Doc                                                                                                                                                                                      |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **First read** — what's in here, accounts you'll need, costs | [docs/ONBOARDING.md](docs/ONBOARDING.md)                                                                                                                                                 |
| Run it locally                                               | [docs/LOCAL_DEV.md](docs/LOCAL_DEV.md)                                                                                                                                                   |
| Features (chart analysis, regime intelligence, positions, …) | [docs/FEATURES.md](docs/FEATURES.md)                                                                                                                                                     |
| Architecture, project structure, data flow, security, math   | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)                                                                                                                                             |
| AI systems: the Claude pipeline, retrieval, evals, agents    | [docs/AI_SYSTEMS.md](docs/AI_SYSTEMS.md)                                                                                                                                                 |
| Deployment + testing                                         | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)                                                                                                                                                 |
| Trading workflow + position sizing rules                     | [docs/TRADING_WORKFLOW.md](docs/TRADING_WORKFLOW.md)                                                                                                                                     |
| Design specs and runbooks                                    | [docs/INDEX.md](docs/INDEX.md)                                                                                                                                                           |
| Subprojects                                                  | [sidecar/README.md](sidecar/README.md), [ml/README.md](ml/README.md), [uw-stream/README.md](uw-stream/README.md), [scripts/README.md](scripts/README.md), [e2e/README.md](e2e/README.md) |
| Conventions for AI coding agents                             | [CLAUDE.md](CLAUDE.md), [AGENTS.md](AGENTS.md)                                                                                                                                           |

## Quick start

```bash
git clone https://github.com/cobriensr/Options-Strike-Calculator.git
cd Options-Strike-Calculator
cp .env.example .env.local      # see docs/LOCAL_DEV.md for which vars to fill
npm install
npm run dev                      # frontend only,  http://localhost:5173
npm run dev:full                 # full stack via vercel dev,  http://localhost:3000
```

[.env.example](.env.example) is the starting template for `.env.local`. [api/\_lib/env.ts](api/_lib/env.ts) validates the core server vars (database, Redis, auth, API keys, observability); some optional integrations read `process.env` directly. Two setup paths (frontend only, or full stack against live data) are documented in [docs/LOCAL_DEV.md](docs/LOCAL_DEV.md).

## Stack

- **Frontend** — React 19 (strict mode), Vite, Tailwind CSS 4, installable PWA
- **Backend** — Vercel Serverless Functions on Node 24 (Fluid Compute)
- **Data** — Neon Postgres (`@neondatabase/serverless`), Upstash Redis, Vercel Blob
- **AI** — Anthropic Claude Opus 4.7 (chart analysis, weekly lesson curation) with Sonnet 4.6 as its fallback and for the pre-check, Periscope lesson curation and plot analysis; OpenAI text-embedding-3-large (lesson dedup, analog-day retrieval)
- **Market data** — Schwab Trader/Market Data API, Unusual Whales (REST + websocket, including per-trade option prints and CME futures bars), GEXBot (dealer gamma/charm/vanna state), FRED + Finnhub (economic and earnings calendar)
- **Python services** — `uw-stream/` (UW websocket on Railway), `sidecar/` (Take-It SHAP, frozen archive on Railway), `ml/` (research pipeline)
- **Observability** — Sentry, pino structured logs, Axiom (cron-run events), Vercel Analytics + Speed Insights

Multi-leg trades are flagged from the exchange's own trade code on the anchor print (`api/_lib/anchor-legs.ts`); the former Railway classifier is retired ([design](docs/superpowers/specs/2026-10-28-classifier-replacement-design.md)).

## What this app does

Given a SPY/SPX price, VIX, and time, the calculator produces delta-targeted strike tables, full iron condor / BWB P&L with skew-adjusted fat-tail PoP, and a delta ceiling recommendation backed by 9,102 days of historical VIX-to-SPX range data. A Market Regime section adds VIX regime and term structure, opening range, volatility clustering, pre-trade signals and event-day warnings.

Owner and guest sessions add live dashboards: dealer gamma and exposure (0DTE gamma regime, GEX Target, GEX Landscape, zero gamma, Strike Battle Map, 0DTE Greek heatmap, GEXBot dealer state, a rule-based Periscope exposure map), flow (Greek flow, dark pool levels, directional vega spikes, Interval B/A history), setup detectors (Periscope Lottery, gamma-node detector), futures, a position monitor and a contract tracker. A separate **Options Alerts** view runs two intraday unusual-options feeds, **Lottery Finder** and **Silent Boom**, over the per-trade tape that `uw-stream` ingests. Each alert carries a **Take-It** probability from calibrated gradient-boosted models scored in TypeScript, with SHAP flags from the sidecar.

An owner-only AI analyze endpoint reads up to 2 Periscope screenshots (gamma and charm) plus structured flow, GEX, futures and positions data, and returns a structure / delta / entry plan / management rules / hedge recommendation, with active "lessons learned" injected from a self-improving weekly curation pipeline. Live data ingestion (Vercel crons plus the `uw-stream` websocket service) and ML feature building run on schedule; the GitHub Actions ML pipeline behind the research plots is paused. See [docs/FEATURES.md](docs/FEATURES.md) for the full surface.

## Tests

```bash
npm run review        # the checks for the areas a change touches: type-check, eslint, prettier --write, tooling syntax, build, vitest, coverage floors, scripts tests
npm run review -- --full  # every check over the whole repo
npm run test:run      # vitest unit tests for src/ and api/ (no env vars required)
npm run test:scripts  # vitest unit tests for scripts/_lib (vitest.scripts.config.ts)
npm run test:e2e      # Playwright e2e + a11y across chromium/firefox/webkit
```

As of 2026-12-05: about 25,600 Vitest tests in 848 files for the app (`src/` and `api/`) and about 7,100 more in 123 files under `scripts/_lib/`, which run on their own; 43 Playwright specs (chromium on every CI run, all three browsers nightly); 170 CI-run pytest files (counted on disk from each tree's pytest config): `ml/` 61, the root `scripts/` tests 31, `sidecar/` 12, `uw-stream/` 41 and `nightly/` 25. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the full breakdown.

## License

[GNU Affero General Public License v3.0](LICENSE.md).
