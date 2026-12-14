/**
 * POST /api/analyze
 *
 * Chart analysis powered by Claude Opus 4.7 with adaptive thinking.
 * Accepts Market Tide, Net Flow, and Periscope screenshots plus
 * calculator context. Returns a comprehensive trading plan.
 *
 * Supports three modes (passed via context.mode):
 *   - "entry"   (default): Pre-trade analysis with structure, delta, strikes, hedge, entries
 *   - "midday":  Mid-day re-analysis comparing current flow to earlier recommendation
 *   - "review":  End-of-day review of what happened vs what was recommended
 *
 * Environment: ANTHROPIC_API_KEY
 */

import { createHash } from 'node:crypto';
import { Sentry, metrics } from './_lib/sentry.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import Anthropic from '@anthropic-ai/sdk';
import type { MessageParam } from '@anthropic-ai/sdk/resources/messages/messages.js';
import {
  rejectIfRateLimited,
  guardOwnerEndpoint,
  respondIfInvalid,
} from './_lib/api-helpers.js';
import {
  saveAnalysis,
  saveDarkPoolSnapshot,
  getDb,
  withDbRetry,
} from './_lib/db.js';
import {
  analyzeBodySchema,
  analysisResponseSchema,
  type AnalysisResponse,
} from './_lib/validation.js';
import logger from './_lib/logger.js';
import { requireEnv } from './_lib/env.js';
import {
  SYSTEM_PROMPT_PART1,
  SYSTEM_PROMPT_PART2,
} from './_lib/analyze-prompts.js';
import { MARKET_MECHANICS_CONTEXT } from './_lib/market-mechanics.js';
import { SPOTGAMMA_MECHANICS_CONTEXT } from './_lib/spotgamma-mechanics.js';
import { getCalibrationExample } from './_lib/analyze-calibration.js';
import {
  buildAnalysisContext,
  parseEntryTimeAsUtc,
} from './_lib/analyze-context.js';
import {
  buildAnalysisSummary,
  generateEmbedding,
  saveAnalysisEmbedding,
} from './_lib/embeddings.js';
import { runAnalysisPreCheck } from './_lib/analyze-precheck.js';
import { getETDateStr } from '../src/utils/timezone.js';
import {
  ANTHROPIC_CLIENT_DEFAULTS,
  runCachedAnthropicCall,
} from './_lib/anthropic-call.js';

// Allow up to 13 minutes for Opus with adaptive thinking
export const config = { maxDuration: 780 };

// Independent timeout for the Sonnet pre-check (≤3 tool-use round-trips).
// The Anthropic client's 720s per-request timeout is far too generous here —
// a hung pre-check would eat the function's 780s budget before the main Opus
// call even starts. 90s is ample for ≤3 fast Sonnet calls; on timeout we fall
// back to the same no-op value (`null`) that runAnalysisPreCheck returns on
// error, so the main call is completely unaffected.
const PRECHECK_TIMEOUT_MS = 90_000;

/**
 * Race a promise against a timeout. On timeout, resolves to `fallback`
 * (never rejects) and runs the supplied `onTimeout` side effect. The
 * internal timer is always cleared once the race settles to avoid a
 * dangling handle keeping the runtime alive.
 */
function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
  onTimeout: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      onTimeout();
      resolve(fallback);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

// Module-level singleton — the constructor reads ANTHROPIC_API_KEY from env
// when this module loads. Reused across requests for connection pooling.
const anthropic = new Anthropic({
  ...ANTHROPIC_CLIENT_DEFAULTS,
  timeout: 720_000, // 12 minutes — Opus with adaptive thinking can take 5+ min
  maxRetries: 3, // SDK retries with exponential backoff (0.5s → 1s → 2s)
});

// ============================================================
// HANDLER
// ============================================================
export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Once-latch the request metric: after the NDJSON stream starts, a throw in
  // any post-header path (refusal/empty/success write) lands in the outer catch
  // which also calls done({ status: 500 }) — without the latch the request is
  // recorded twice (e.g. 422 then 500). First call wins (AUD-H4).
  const recordRequest = metrics.request('/api/analyze');
  let requestRecorded = false;
  const done = (opts?: { status?: number; error?: string }): void => {
    if (requestRecorded) return;
    requestRecorded = true;
    recordRequest(opts);
  };
  if (req.method !== 'POST') {
    done({ status: 405 });
    return res.status(405).json({ error: 'POST only' });
  }
  const rejected = await guardOwnerEndpoint(req, res, done);
  if (rejected) return;
  // Rate limit: max 3 analyses per minute (each call hits Claude Opus with images)
  const rateLimited = await rejectIfRateLimited(req, res, 'analyze', 3);
  if (rateLimited) {
    done({ status: 429 });
    return;
  }
  try {
    requireEnv('ANTHROPIC_API_KEY');
  } catch {
    done({ status: 500, error: 'missing_api_key' });
    return res.status(500).json({ error: 'Server configuration error' });
  }
  const parsed = analyzeBodySchema.safeParse(req.body);
  if (respondIfInvalid(parsed, res, done)) return;
  const { images, context } = parsed.data;

  // Build analysis context (fetches flow, GEX, candles, dark pool, etc.)
  const {
    content,
    mode,
    lessonsBlock,
    similarAnalysesBlock,
    darkPoolClusters,
  } = await buildAnalysisContext(images, context);

  // Derive analysisDate and asOf for the pre-check (same logic as analyze-context.ts)
  const analysisDate =
    (context.selectedDate as string | undefined) ?? getETDateStr(new Date());
  const asOf = parseEntryTimeAsUtc(
    (context.entryTime as string | undefined) ?? null,
    analysisDate,
  );

  // Run lightweight pre-check with Sonnet to fetch any additional data Claude
  // needs. Uses ~500 tokens of input (vs 75K for the main call). Falls back to
  // null on any error — the main call is completely unaffected. Wrapped in an
  // independent timeout so a hung pre-check can never eat the main analysis's
  // time budget (see PRECHECK_TIMEOUT_MS). On timeout we also abort the
  // in-flight Anthropic request so it doesn't keep burning tokens / holding a
  // connection until the client's 720s timeout. The resulting AbortError is
  // caught inside runAnalysisPreCheck and coalesced to null.
  const precheckAbort = new AbortController();
  const extraContext = await withTimeout(
    runAnalysisPreCheck(
      anthropic,
      context,
      analysisDate,
      asOf,
      precheckAbort.signal,
    ),
    PRECHECK_TIMEOUT_MS,
    null,
    () => {
      precheckAbort.abort();
      metrics.increment('analyze.precheck_timeout');
      logger.warn(
        { timeoutMs: PRECHECK_TIMEOUT_MS },
        'analyze pre-check timed out — continuing without it',
      );
      Sentry.captureMessage('analyze pre-check timed out', {
        level: 'warning',
        tags: { context: 'analyze_precheck_timeout' },
        extra: { timeoutMs: PRECHECK_TIMEOUT_MS },
      });
    },
  );

  // Stable system prompt (cached 1h) — lessons appended outside cache boundary
  // Calibration example is mode-specific (entry/midday/review) so each mode
  // gets its own cache entry. Placed between rules and output format so the
  // model reads rules → sees what correct output looks like → sees output schema.
  const calibration = getCalibrationExample(mode);
  const stableSystemText =
    SYSTEM_PROMPT_PART1 +
    '\n' +
    MARKET_MECHANICS_CONTEXT +
    '\n' +
    SPOTGAMMA_MECHANICS_CONTEXT +
    '\n' +
    calibration +
    '\n' +
    SYSTEM_PROMPT_PART2;
  const promptHash = createHash('sha256')
    .update(stableSystemText)
    .digest('hex')
    .slice(0, 12);
  const analyzeStart = Date.now();

  // Send keepalive pings every 30s to prevent proxy/browser idle disconnects.
  // Vercel's edge proxy and browsers kill idle connections after ~5-10 minutes.
  // Opus with adaptive thinking can take 5-10 minutes of silence before any
  // response data arrives, so we write periodic newlines to keep the pipe open.
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering if present
  const keepalive = setInterval(() => {
    try {
      res.write(JSON.stringify({ ping: true }) + '\n');
    } catch {
      // Response already closed — clear interval in finally block
    }
  }, 30_000);

  try {
    // Build shared system parts (used by both tool-loop and final stream)
    const systemParts = [
      {
        type: 'text' as const,
        text: stableSystemText,
        cache_control: { type: 'ephemeral', ttl: '1h' } as const,
      },
      // Lessons and similar analyses change frequently — kept outside cache boundary
      ...(lessonsBlock ? [{ type: 'text' as const, text: lessonsBlock }] : []),
      ...(similarAnalysesBlock
        ? [{ type: 'text' as const, text: similarAnalysesBlock }]
        : []),
    ];

    const toolMessages: MessageParam[] = [
      {
        role: 'user' as const,
        content: extraContext
          ? [...content, { type: 'text' as const, text: extraContext }]
          : content,
      },
    ];

    // ── Final streaming call ───────────────────────────────────
    // Stream the response — Anthropic sends headers immediately with streaming,
    // which avoids Node's undici headersTimeout (300s) killing long Opus requests.
    // The SDK handles transient retries (429, 5xx, connection errors) internally.
    // The shared helper handles the Opus → Sonnet model fallback + usage logging
    // + cache-miss warning.
    const callResult = await runCachedAnthropicCall({
      client: anthropic,
      systemBlocks: systemParts,
      messages: toolMessages,
      primaryModel: 'claude-opus-4-7',
      fallbackModel: 'claude-sonnet-4-6',
      maxTokens: 128000,
      fallbackMaxTokens: 64000,
      effort: 'medium',
      fallbackEffort: 'high',
      fallbackMetric: 'analyze.opus_fallback',
      onUsage: (usage, modelUsed) => {
        logger.info(
          {
            model: modelUsed,
            mode: String(mode),
            input: usage.input,
            output: usage.output,
            cache_write: usage.cacheWrite,
            cache_read: usage.cacheRead,
          },
          'analyze usage',
        );
      },
    });
    const usedModel = callResult.modelUsed;
    // Check stop reason before parsing
    if (callResult.stopReason === 'refusal') {
      logger.warn({ model: usedModel }, 'Claude refused analysis request');
      // Headers already flushed by the first keepalive ping, so res.status().json()
      // would throw ERR_HTTP_HEADERS_SENT into the outer catch (client gets the
      // raw error, done double-records, spurious Sentry). Mirror the
      // empty/corruption path: write the error as NDJSON and end (AUD-H4).
      done({ status: 422 });
      res.write(
        JSON.stringify({
          error: 'Analysis request was refused by the model.',
        }) + '\n',
      );
      return res.end();
    }
    if (callResult.stopReason === 'max_tokens') {
      logger.warn({ model: usedModel }, 'Response truncated at max_tokens');
    }
    const text = callResult.text;
    let analysis: AnalysisResponse | null = null;
    try {
      // Strip markdown code fences if Claude wraps output despite instructions
      const jsonStr = text.trim().startsWith('```')
        ? text
            .trim()
            .replace(/^```(?:json)?\s*\n?/, '')
            .replace(/\n?```\s*$/, '')
        : text.trim();
      const parsed = JSON.parse(jsonStr);
      const validated = analysisResponseSchema.safeParse(parsed);
      if (validated.success) {
        analysis = validated.data;
      } else {
        // Schema mismatch: persist the parsed response anyway (better
        // than forcing a 502 retry mid-market) but emit a metric so
        // dashboards can alert if Claude regresses against the schema.
        // If `analyze.schema_mismatch` starts climbing, tighten the
        // prompt or update the schema — silent acceptance was the gap.
        metrics.increment('analyze.schema_mismatch');
        logger.warn(
          {
            issues: validated.error.issues.slice(0, 5),
            stopReason: callResult.stopReason,
          },
          'Analysis response schema mismatch — persisting raw parsed output',
        );
        analysis = parsed as AnalysisResponse;
      }
    } catch (parseErr) {
      metrics.increment('analyze.json_parse_failed');
      Sentry.captureException(parseErr, {
        tags: { context: 'analyze_json_parse' },
        extra: {
          rawSnippet: text.slice(0, 500),
          stopReason: callResult.stopReason,
        },
      });
      logger.error(
        {
          err: parseErr,
          raw: text.slice(0, 500),
          stopReason: callResult.stopReason,
        },
        'Analysis response JSON parse failed',
      );
    }
    // No usable analysis. Two distinct failure modes, both returning 502 so the
    // frontend retry loop fires automatically instead of showing broken output:
    //
    //   1. Empty response (text.length === 0): Claude returned no text content
    //      (empty content array, or all-thinking-no-text). Previously this fell
    //      through to the success path and returned 200 with `analysis: null`,
    //      so the user saw a blank result with no error and no Sentry signal.
    //   2. Stream corruption (text.length > 0): text is present but unparseable.
    //      Happens when SSE content chunks are lost over long-running streams
    //      (10+ min with adaptive thinking).
    if (!analysis) {
      const isEmpty = text.length === 0;
      const metric = isEmpty
        ? 'analyze.empty_response'
        : 'analyze.stream_corruption';
      const errorMessage = isEmpty
        ? 'Analysis returned an empty response. Retrying…'
        : 'Analysis completed but the response was corrupted in transit. Retrying…';
      metrics.increment(metric);
      logger.error(
        { stopReason: callResult.stopReason, textLen: text.length },
        isEmpty
          ? 'Returning 502 — Claude returned an empty response'
          : 'Returning 502 — response text present but unparseable',
      );
      Sentry.captureMessage(
        isEmpty ? 'analyze empty response' : 'analyze stream corruption',
        {
          level: 'error',
          tags: { context: isEmpty ? 'analyze_empty' : 'analyze_corruption' },
          extra: { stopReason: callResult.stopReason, textLen: text.length },
        },
      );
      metrics.analyzeCall({
        model: usedModel,
        mode: String(mode),
        durationMs: Date.now() - analyzeStart,
        imageCount: images.length,
      });
      done({ status: 502 });
      res.write(JSON.stringify({ error: errorMessage }) + '\n');
      return res.end();
    }
    // Save to Postgres before responding (Vercel kills the function after res.json).
    // Retry the save up to 2 extra times — after a long Anthropic retry the first
    // Neon call can fail due to connection pressure / cold-start latency.
    const DB_SAVE_ATTEMPTS = 3;
    let saved = false;
    for (let dbAttempt = 1; dbAttempt <= DB_SAVE_ATTEMPTS; dbAttempt++) {
      try {
        const db = getDb();
        const date =
          (context.selectedDate as string | undefined) ??
          getETDateStr(new Date());
        const entryTime =
          (context.entryTime as string | undefined) ?? 'unknown';
        const rows = await withDbRetry(
          () => db`
          SELECT id FROM market_snapshots WHERE date = ${date} AND entry_time = ${entryTime}
        `,
          2,
          10_000,
        );
        const snapshotId = rows.length > 0 ? (rows[0]!.id as number) : null;
        await saveAnalysis(
          context,
          analysis as Parameters<typeof saveAnalysis>[1],
          snapshotId,
          promptHash,
        );
        metrics.dbSave('analyses', true);
        saved = true;
        // Persist dark pool clusters alongside the analysis
        if (darkPoolClusters && darkPoolClusters.length > 0) {
          try {
            await saveDarkPoolSnapshot({
              date,
              timestamp: new Date().toISOString(),
              snapshotId,
              spxPrice: (context.spx as number) ?? null,
              clusters: darkPoolClusters,
            });
          } catch (error_) {
            Sentry.captureException(error_, {
              tags: { context: 'dark_pool_save' },
            });
            logger.error({ err: error_ }, 'dark pool snapshot save failed');
          }
        }
        // Embed the analysis for historical retrieval (~500ms).
        // Awaited to ensure completion before Vercel kills the runtime.
        // Failures are logged but don't affect the response.
        try {
          const summary = buildAnalysisSummary({
            date,
            mode,
            vix: context.vix != null ? Number(context.vix) : null,
            vix1d: context.vix1d != null ? Number(context.vix1d) : null,
            spx: context.spx != null ? Number(context.spx) : null,
            structure: analysis.structure,
            confidence: analysis.confidence,
            suggestedDelta: analysis.suggestedDelta ?? null,
            hedge: analysis.hedge?.recommendation ?? null,
            vixTermShape: (context.vixTermSignal as string) ?? null,
            gexRegime: (context.regimeZone as string) ?? null,
            dayOfWeek: (context.dowLabel as string) ?? null,
          });
          const embedding = await generateEmbedding(summary);
          if (embedding) {
            await saveAnalysisEmbedding(date, entryTime, mode, embedding);
          }
        } catch (error_) {
          Sentry.captureException(error_, {
            tags: { context: 'analysis_embedding' },
          });
          logger.error({ err: error_ }, 'analysis embedding generation failed');
        }
        break;
      } catch (error_) {
        logger.error(
          { err: error_, attempt: dbAttempt },
          'analyze DB save failed',
        );
        if (dbAttempt < DB_SAVE_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 500 * dbAttempt));
        }
      }
    }
    if (!saved) {
      metrics.dbSave('analyses', false);
      logger.error('analyze DB save exhausted all retries');
    }
    metrics.analyzeCall({
      model: usedModel,
      mode: String(mode),
      durationMs: Date.now() - analyzeStart,
      imageCount: images.length,
    });
    done({ status: 200 });
    res.write(JSON.stringify({ analysis, raw: text, model: usedModel }) + '\n');
    return res.end();
  } catch (err) {
    done({ status: 500, error: 'unhandled' });
    Sentry.captureException(err);
    logger.error({ err }, 'analyze unhandled error');
    // Map Anthropic SDK errors to client-friendly messages using typed exceptions
    let errorMsg = err instanceof Error ? err.message : 'Analysis failed';
    if (err instanceof Anthropic.RateLimitError) {
      errorMsg = 'Anthropic rate limit exceeded. Wait a moment and retry.';
    } else if (err instanceof Anthropic.AuthenticationError) {
      errorMsg = 'Anthropic API authentication error. Check API key.';
    } else if (err instanceof Anthropic.APIConnectionTimeoutError) {
      // Before the connection branch: it is a subclass of APIConnectionError.
      errorMsg = 'Anthropic did not respond in time. Please retry.';
    } else if (err instanceof Anthropic.APIConnectionError) {
      errorMsg = 'Lost the connection to Anthropic. Please retry.';
    } else if (err instanceof Anthropic.APIError) {
      // `status` is undefined for an APIError built from an SSE `error` event
      // (its `type` is then the event's, e.g. `overloaded_error`) and for
      // APIUserAbortError, which has neither.
      const detail = err.status ?? err.type;
      errorMsg =
        detail == null
          ? 'Analysis service error. Please retry.'
          : `Analysis service error (${detail}). Please retry.`;
    }
    res.write(JSON.stringify({ error: errorMsg }) + '\n');
    return res.end();
  } finally {
    clearInterval(keepalive);
  }
}
