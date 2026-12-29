/**
 * POST /api/ml/analyze-plots
 *
 * Runs Claude Sonnet vision analysis on the listed ML pipeline plots (every
 * chart in `ML_PLOT_GROUPS`, or those a body names) stored in Vercel Blob.
 * Called from GitHub Actions after the nightly pipeline uploads plots.
 * Authenticated via CRON_SECRET Bearer token.
 *
 * Only a listed chart is analyzed: a PNG in Blob whose name is not in
 * `src/data/ml-plot-groups.ts` is never sent to Claude and gets no row.
 *
 * Body (optional): `{ "plots": ["flow_by_vix"] }` analyzes only the named
 * plots, each a PNG basename under ml-plots/latest/, so one write-up can be
 * re-run. No body, `''`, `{}` or no `plots` key analyzes every listed plot,
 * which is what the GitHub workflow and the UI trigger
 * (api/ml/trigger-analyze.ts) send. A malformed body is a plain JSON 400. A
 * named plot that is not listed, or has no PNG, ends the stream with the
 * NDJSON line `{ error: 'Unknown plot', plots }` before any Claude call
 * (status 400, or 200 if a keepalive ping already sent the head).
 *
 * Flow:
 *   1. List blobs under ml-plots/latest/, keeping the listed charts
 *   2. Load findings from ml_findings table
 *   3. Analyze the first plot alone (it writes the prompt cache), then all the
 *      others together (Promise.allSettled)
 *   4. For each plot: fetch → base64 → Claude vision → upsert DB. A reply that
 *      is not JSON gets one more call if the time left covers it
 *   5. Return { analyzed, failed, duration_ms }
 *
 * Environment: ANTHROPIC_API_KEY, CRON_SECRET, BLOB_READ_WRITE_TOKEN
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { list, get } from '@vercel/blob';
import Anthropic from '@anthropic-ai/sdk';
import { ANTHROPIC_CLIENT_DEFAULTS } from '../_lib/anthropic-call.js';
import { reportSecretMismatch } from '../_lib/auth-failure.js';
import { getDb } from '../_lib/db.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
// Direct import: the dependency-free module (see secret-compare.ts).
import { bearerMatches } from '../_lib/secret-compare.js';
import { analyzePlotsBodySchema } from '../_lib/validation.js';
import { PLOT_ANALYSIS_SYSTEM_PROMPT } from '../_lib/plot-analysis-prompts.js';
import { getETDateStr } from '../../src/utils/timezone.js';
import {
  isPublicMLPlotName,
  type MLPlotName,
} from '../../src/data/ml-plot-groups.js';

export const config = { maxDuration: 780 };

// Module-level Anthropic singleton — reused across requests
const anthropic = new Anthropic({
  ...ANTHROPIC_CLIENT_DEFAULTS,
  timeout: 120_000,
  maxRetries: 2,
});

const MODEL = 'claude-sonnet-4-6';

/** A retry needs the failed call's duration again, plus this, left in the run. */
const RETRY_MARGIN_MS = 60_000;

/** `retryable`: the reply was not JSON, and there is time to ask again. */
type PlotReply =
  { analysis: Record<string, string> } | { retryable: SyntaxError };

/**
 * Extract the JSON object from Claude's response.
 *
 * Claude sometimes adds preamble text ("Here is my analysis:") or wraps
 * the JSON in a code fence that doesn't start at position 0. This function
 * handles all observed variants in priority order:
 *   1. Response already starts with `{` — fastest path
 *   2. Code fence at the start — original behaviour
 *   3. Code fence embedded anywhere after preamble text
 *   4. Bare `{...}` buried after preamble text
 */
function extractJson(text: string): string {
  const trimmed = text.trim();

  if (trimmed.startsWith('{')) return trimmed;

  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
  }

  const fenceOpen = trimmed.indexOf('```');
  if (fenceOpen !== -1) {
    // Skip past the opening fence + optional language tag to first newline
    const afterFence = trimmed.slice(fenceOpen + 3);
    const nlIdx = afterFence.indexOf('\n');
    const body = nlIdx !== -1 ? afterFence.slice(nlIdx + 1) : afterFence;
    const fenceClose = body.indexOf('```');
    if (fenceClose !== -1) return body.slice(0, fenceClose).trim();
  }

  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) return trimmed.slice(start, end + 1);

  return trimmed;
}

/**
 * Derive the plot name from a blob pathname.
 * e.g. "ml-plots/latest/correlations.png" → "correlations"
 */
function plotNameFromPath(pathname: string): string {
  const filename = pathname.slice(pathname.lastIndexOf('/') + 1);
  return filename.replace(/\.png$/i, '');
}

// No inline prompt — uses the full system prompt from plot-analysis-prompts.ts

/**
 * Extract the relevant findings slice for a given plot name.
 */
function getPlotFindings(
  plotName: MLPlotName,
  findings: Record<string, unknown> | null,
): string {
  if (!findings) return 'No findings data available.';

  // Map plot names to findings sections. eda.py saves its flow-reliability and
  // range-predictor results nested under `eda`, so a plot that reads them names
  // `eda`. The same keys at the top level of the row, the grade-based results
  // eda.py wrote before the review grade was pulled, `phase2` and `backtest`
  // are retired: no script writes them, so naming one would feed Claude frozen
  // April values. The map holds the listed plots and no others: the type fails
  // the build on a listed plot with no entry, and the handler skips a PNG that
  // is not listed (a pulled plot whose PNG still sits in Blob), so no name
  // reaches this lookup without one.
  const sectionMap: Record<MLPlotName, string[]> = {
    correlations: ['eda', 'dataset'],
    timeline: ['eda', 'dataset'],
    stationarity: ['health', 'dataset'],
    flow_reliability: ['eda', 'dataset'],
    dark_pool_vs_range: ['eda', 'dataset'],
    range_by_regime: ['eda', 'dataset'],
    gex_vs_range: ['eda', 'dataset'],
    day_of_week: ['eda', 'dataset'],
    clusters_pca: ['clustering', 'dataset'],
    clusters_heatmap: ['clustering', 'dataset'],
    pin_settlement: ['pin_analysis', 'dataset'],
    pin_time_decay: ['pin_analysis', 'dataset'],
    pin_composite: ['pin_analysis', 'dataset'],
    prev_day_transition: ['eda', 'dataset'],
    cone_consumption: ['eda', 'dataset'],
    flow_by_vix: ['eda', 'dataset'],
    cluster_transitions: ['clustering', 'dataset'],
  };

  const sections = sectionMap[plotName];
  const slice: Record<string, unknown> = {};
  for (const key of sections) {
    if (key in findings) {
      slice[key] = findings[key];
    }
  }

  return Object.keys(slice).length > 0
    ? JSON.stringify(slice, null, 2)
    : 'No relevant findings section for this plot.';
}

/**
 * Analyze a single plot with Claude vision.
 *
 * A reply that is not JSON comes back as `retryable` when another call as long
 * as this one would still end RETRY_MARGIN_MS before `deadlineMs`, and is
 * thrown otherwise.
 */
async function analyzePlot(
  plotName: MLPlotName,
  findings: Record<string, unknown> | null,
  systemPrompt: string,
  deadlineMs: number,
): Promise<PlotReply> {
  // Fetch the plot image from private Blob store
  const blobPath = `ml-plots/latest/${plotName}.png`;
  const result = await get(blobPath, { access: 'private' });
  if (!result) {
    throw new Error(`Blob not found: ${blobPath}`);
  }
  const ab = await new Response(result.stream).arrayBuffer();
  const base64String = Buffer.from(ab).toString('base64');

  const findingsSlice = getPlotFindings(plotName, findings);

  const content: Anthropic.MessageCreateParams['messages'][0]['content'] = [
    {
      type: 'text',
      text: `Analyze the plot: ${plotName}\n\n<underlying_data>\n${findingsSlice}\n</underlying_data>`,
    },
    {
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: base64String,
      },
    },
  ];

  const callStart = Date.now();
  const response = await anthropic.messages
    .stream({
      model: MODEL,
      max_tokens: 64000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      system: [
        {
          type: 'text' as const,
          text: systemPrompt,
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
      ],
      messages: [{ role: 'user' as const, content }],
    } as unknown as Parameters<typeof anthropic.messages.stream>[0])
    .finalMessage();
  const callMs = Date.now() - callStart;

  // Log usage
  const u = response.usage;
  const usage = {
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cacheWrite:
      (u as unknown as Record<string, number>).cache_creation_input_tokens ?? 0,
    cacheRead:
      (u as unknown as Record<string, number>).cache_read_input_tokens ?? 0,
  };

  logger.info(
    {
      plot: plotName,
      model: MODEL,
      ...usage,
    },
    'plot analysis usage',
  );

  // Extract text from response
  const text =
    response.content
      ?.filter((c) => c.type === 'text')
      .map((c) => ('text' in c ? c.text : ''))
      .join('') ?? '';

  // Parse JSON response. Only a parse failure is retried here. SDK errors are
  // left to the client's maxRetries, which covers a stream only up to its
  // response headers: an error after them gets no retry.
  const jsonStr = extractJson(text);
  try {
    return { analysis: JSON.parse(jsonStr) as Record<string, string> };
  } catch (err) {
    if (deadlineMs - Date.now() < callMs + RETRY_MARGIN_MS) throw err;
    return { retryable: err as SyntaxError };
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const done = metrics.request('/api/ml/analyze-plots');
  const startTime = Date.now();

  // ── Method check ────────────────────────────────────────
  if (req.method !== 'POST') {
    done({ status: 405 });
    return res.status(405).json({ error: 'POST only' });
  }

  // ── Auth: Bearer token check against CRON_SECRET ────────
  // One branch for an unset secret and a wrong token: the response is the same
  // for both and so is the report. An unset secret skips the compare.
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || !bearerMatches(req.headers.authorization, cronSecret)) {
    reportSecretMismatch('analyze-plots', req);
    done({ status: 401 });
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    done({ status: 500, error: 'missing_api_key' });
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
  }

  // ── Body: which plots to analyze ────────────────────────
  // Checked after auth, and before the NDJSON headers and the keepalive, so a
  // bad body is a plain JSON 400 with no timer to clear. An absent body
  // (undefined, null or '') reads as `{}`: the workflow sends none and the UI
  // trigger sends none, and both mean every listed plot.
  const rawBody: unknown =
    req.body == null || req.body === '' ? {} : (req.body as unknown);
  const parsedBody = analyzePlotsBodySchema.safeParse(rawBody);
  if (!parsedBody.success) {
    done({ status: 400 });
    return res
      .status(400)
      .json({ error: 'Invalid body', details: parsedBody.error.issues });
  }
  const namedPlots = parsedBody.data.plots;

  // Stream NDJSON progress — keepalive pings prevent Vercel's edge
  // proxy from killing the idle connection during the 10+ min run.
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  const keepalive = setInterval(() => {
    try {
      res.write(JSON.stringify({ ping: true }) + '\n');
    } catch {
      // Response already closed
    }
  }, 25_000);

  try {
    // ── 1. List all blobs under ml-plots/latest/ ──────────
    const { blobs } = await list({ prefix: 'ml-plots/latest/' });
    const allPngBlobs = blobs.filter((b) => b.pathname.endsWith('.png'));

    // Keep only the charts in the shared list, each blob with its typed name.
    // A PNG whose name is not listed (a pulled plot, or a chart added in ml/
    // and not yet listed) is never analyzed, so no write-up of it is made.
    const listedPlots: {
      blob: (typeof blobs)[number];
      plotName: MLPlotName;
    }[] = [];
    const unlistedNames: string[] = [];
    for (const blob of allPngBlobs) {
      const plotName = plotNameFromPath(blob.pathname);
      if (isPublicMLPlotName(plotName)) {
        listedPlots.push({ blob, plotName });
      } else {
        unlistedNames.push(plotName);
      }
    }

    // A named plot that is not listed, or has no PNG, is a 400 that names it,
    // before any Claude call. This runs before the empty-listing branch below,
    // so naming a plot against an empty listing is a 400 too, not a 200 with
    // analyzed: 0. The response is NDJSON by now, so the status is set only
    // while no header has gone out (a keepalive ping that fired while list()
    // was pending sends the head).
    if (namedPlots) {
      const present = new Set<string>(listedPlots.map((p) => p.plotName));
      const missing = [
        ...new Set(namedPlots.filter((name) => !present.has(name))),
      ];
      if (missing.length > 0) {
        clearInterval(keepalive);
        done({ status: 400 });
        if (!res.headersSent) res.status(400);
        res.write(
          JSON.stringify({ error: 'Unknown plot', plots: missing }) + '\n',
        );
        return res.end();
      }
    }

    const named = namedPlots ? new Set(namedPlots) : null;
    const plotsToRun = named
      ? listedPlots.filter((p) => named.has(p.plotName))
      : listedPlots;

    if (plotsToRun.length === 0) {
      clearInterval(keepalive);
      done({ status: 200 });
      // PNGs found but none listed: say which were skipped, so a chart added
      // in ml/ and not to ML_PLOT_GROUPS is not an unexplained `analyzed: 0`.
      // Names only. An empty listing skips nothing and logs nothing.
      if (unlistedNames.length > 0) {
        logger.info(
          { skipped: unlistedNames },
          'No listed plot to analyze; skipped unlisted PNGs',
        );
      }
      res.write(
        JSON.stringify({
          analyzed: 0,
          failed: [],
          duration_ms: Date.now() - startTime,
          message: 'No listed plot found under ml-plots/latest/',
        }) + '\n',
      );
      return res.end();
    }

    logger.info({ plotCount: plotsToRun.length }, 'Starting plot analysis');

    // ── 2. Load findings from DB ──────────────────────────
    const sql = getDb();
    const findingsRows = await sql`
      SELECT findings FROM ml_findings WHERE id = 1
    `;
    const findings =
      findingsRows.length > 0
        ? (findingsRows[0]!.findings as Record<string, unknown>)
        : null;

    // ── 3. Build system prompt (cached across all calls) ──
    const systemPrompt = PLOT_ANALYSIS_SYSTEM_PROMPT;

    // ── 4. First plot sequential (writes cache), rest concurrent (read cache) ──
    // Per Anthropic docs: "send 1 request, await the first streamed token,
    // then fire the remaining N-1. They'll read the cache the first one wrote."
    // We await the full first response (simpler) since the cache is definitely
    // written by then — the remaining plots fire concurrently and all hit cache reads.
    const pipelineDate = getETDateStr(new Date());
    const deadlineMs = startTime + config.maxDuration * 1_000;
    const failed: string[] = [];
    let analyzed = 0;

    // A non-JSON reply with time left is asked for once more. A `parallel` plot
    // does that here. The `first` plot returns false instead, for the caller to
    // queue its `retry` behind the others, which all wait on the first.
    const processPlot = async (
      { blob, plotName }: (typeof plotsToRun)[number],
      turn: 'first' | 'parallel' | 'retry',
    ): Promise<boolean> => {
      const ask = () =>
        analyzePlot(plotName, findings, systemPrompt, deadlineMs);
      let reply = await ask();
      if ('retryable' in reply && turn !== 'retry') {
        logger.warn(
          { plot: plotName, err: reply.retryable },
          'Plot reply was not JSON; retrying',
        );
        if (turn === 'first') return false;
        reply = await ask();
      }
      if ('retryable' in reply) throw reply.retryable;
      const { analysis } = reply;

      await sql`
        INSERT INTO ml_plot_analyses
          (plot_name, blob_url, analysis, pipeline_date, model, updated_at)
        VALUES
          (${plotName}, ${blob.url}, ${JSON.stringify(analysis)}, ${pipelineDate}::date, ${MODEL}, NOW())
        ON CONFLICT (plot_name) DO UPDATE SET
          blob_url = EXCLUDED.blob_url,
          analysis = EXCLUDED.analysis,
          pipeline_date = EXCLUDED.pipeline_date,
          model = EXCLUDED.model,
          updated_at = NOW()
      `;

      analyzed++;
      res.write(
        JSON.stringify({
          plot: plotName,
          status: 'done',
          progress: `${analyzed}/${plotsToRun.length}`,
        }) + '\n',
      );
      return true;
    };

    const recordFailure = (plot: MLPlotName, err: unknown, message: string) => {
      const reason = err instanceof Error ? err.message : String(err);
      failed.push(`${plot}: ${reason}`);
      logger.error({ err, plot }, message);
      Sentry.captureException(err, { tags: { plot } });
    };

    // First plot: sequential — writes the prompt cache
    const [first, ...remainingPlots] = plotsToRun;
    const firstPlot = first!;
    let retryFirst = false;
    try {
      retryFirst = !(await processPlot(firstPlot, 'first'));
    } catch (err) {
      recordFailure(firstPlot.plotName, err, 'First plot analysis failed');
    }

    // Remaining plots, then the first plot's retry: all concurrent — read from
    // prompt cache
    const batch = retryFirst ? [...remainingPlots, firstPlot] : remainingPlots;
    const results = await Promise.allSettled(
      batch.map((plot) =>
        processPlot(plot, plot === firstPlot ? 'retry' : 'parallel'),
      ),
    );
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        recordFailure(
          batch[i]!.plotName,
          result.reason,
          'Plot analysis failed',
        );
      }
    }

    clearInterval(keepalive);
    const durationMs = Date.now() - startTime;
    logger.info(
      { analyzed, failed: failed.length, durationMs },
      'Plot analysis complete',
    );

    done({ status: 200 });
    res.write(
      JSON.stringify({ analyzed, failed, duration_ms: durationMs }) + '\n',
    );
    return res.end();
  } catch (err) {
    clearInterval(keepalive);
    logger.error({ err }, 'Plot analysis endpoint error');
    Sentry.captureException(err);
    done({ status: 500 });
    res.write(
      JSON.stringify({
        error: 'Plot analysis failed',
        message: err instanceof Error ? err.message : 'Unknown error',
      }) + '\n',
    );
    return res.end();
  }
}
