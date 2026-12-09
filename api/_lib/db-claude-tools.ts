/**
 * DB dispatcher for Claude tool_use calls.
 *
 * Each tool name maps to a read-only DB query. Safety invariants:
 *   - All queries are scoped to analysisDate (no cross-date access)
 *   - asOf/to params are clamped to the analysis asOf (no future data leakage)
 *   - Every query has a hard LIMIT (200, 50, or 100 rows)
 *   - DB errors return is_error: true — Claude can handle gracefully
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import type {
  ToolUseBlock,
  ToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/messages/messages.js';
import { withDbRetry } from './db.js';
import { getSpotExposures, formatSpotExposuresForClaude } from './db-flow.js';
import { neonIso } from './db-date.js';
import { MINUTE_MS, type BarSource } from './index-bar-rules.js';
import {
  getStrikeExposures,
  formatStrikeExposuresForClaude,
  getNetGexHeatmap,
  formatNetGexHeatmapForClaude,
} from './db-strike-helpers.js';
import logger from './logger.js';

// Row limits per tool (kept conservative to fit in token budget)
const SPOT_LIMIT = 50;
const STRIKE_LIMIT = 100;
const CANDLE_LIMIT = 200;

// ── SPX 1-minute candle query (local — no shared module for this yet) ──

export interface SpxCandle1m {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  spxSchwabPrice: number | null; // Schwab SPX price recorded live on older rows
  /** The session the bar belongs to: pre-market, regular or post-market. */
  marketTime: 'pr' | 'r' | 'po';
  /**
   * Where the bar came from. Null marks a row written before the December
   * 2026 switch to Schwab's bars (#216): an SPY-times-ratio estimate that can
   * be off by 10-25 points or more at session highs and lows.
   */
  source: BarSource | null;
}

/**
 * Fetch 1-minute SPX candles from the index_candles_1m table (filtered to symbol='SPX').
 *
 * @param db - Neon query function
 * @param date - Trading date (YYYY-MM-DD)
 * @param from - Optional ISO UTC lower bound
 * @param to - Optional ISO UTC upper bound (the caller clamps it to the last
 *   bar closed by asOf, which is `asOf - 60 s`, so a bar still forming at asOf
 *   is never read)
 * @returns Candle rows ordered by timestamp ASC, max CANDLE_LIMIT rows
 */
export async function getSpxCandles(
  db: NeonQueryFunction<false, false>,
  date: string,
  from?: string,
  to?: string,
): Promise<SpxCandle1m[]> {
  let rows: Record<string, unknown>[];

  if (from && to) {
    rows = await withDbRetry(
      () => db`
        SELECT timestamp, open, high, low, close, volume, spx_schwab_price, market_time, source
        FROM index_candles_1m
        WHERE symbol = 'SPX' AND date = ${date} AND timestamp >= ${from} AND timestamp <= ${to}
        ORDER BY timestamp ASC
        LIMIT ${CANDLE_LIMIT}
      `,
      2,
      10_000,
    );
  } else if (from) {
    rows = await withDbRetry(
      () => db`
        SELECT timestamp, open, high, low, close, volume, spx_schwab_price, market_time, source
        FROM index_candles_1m
        WHERE symbol = 'SPX' AND date = ${date} AND timestamp >= ${from}
        ORDER BY timestamp ASC
        LIMIT ${CANDLE_LIMIT}
      `,
      2,
      10_000,
    );
  } else if (to) {
    rows = await withDbRetry(
      () => db`
        SELECT timestamp, open, high, low, close, volume, spx_schwab_price, market_time, source
        FROM index_candles_1m
        WHERE symbol = 'SPX' AND date = ${date} AND timestamp <= ${to}
        ORDER BY timestamp ASC
        LIMIT ${CANDLE_LIMIT}
      `,
      2,
      10_000,
    );
  } else {
    rows = await withDbRetry(
      () => db`
        SELECT timestamp, open, high, low, close, volume, spx_schwab_price, market_time, source
        FROM index_candles_1m
        WHERE symbol = 'SPX' AND date = ${date}
        ORDER BY timestamp ASC
        LIMIT ${CANDLE_LIMIT}
      `,
      2,
      10_000,
    );
  }

  return rows.map((r) => ({
    timestamp: neonIso(r.timestamp as string | Date),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    spxSchwabPrice:
      r.spx_schwab_price != null ? Number(r.spx_schwab_price) : null,
    // TEXT NOT NULL with a CHECK ('pr', 'r', 'po'): Neon returns a plain string.
    marketTime: r.market_time as SpxCandle1m['marketTime'],
    // TEXT NULL with a CHECK (#216): Neon returns a plain string or null.
    source: r.source as BarSource | null,
  }));
}

// ── Tool input shapes (narrowed from unknown) ─────────────────

interface GetSpotExposuresInput {
  asOf?: string;
}

interface GetStrikeExposuresInput {
  asOf?: string;
}

interface GetSpxCandlesInput {
  from?: string;
  to?: string;
}

// ── Clamp helper ──────────────────────────────────────────────

/**
 * Clamp a caller-supplied timestamp to the analysis asOf ceiling.
 * Returns asOf when the supplied value is absent, does not parse, or is a
 * later instant than asOf; otherwise the supplied value. With no ceiling the
 * supplied value is returned as it is.
 *
 * The two are compared as instants, not as text: the model may write any ISO
 * 8601 form, and "2026-12-04T10:30:00-06:00" (16:30Z) sorts below
 * "2026-12-04T15:00:00.000Z" as text although it is the later moment.
 */
function clampToAsOf(
  supplied: string | undefined,
  asOf: string | undefined,
): string | undefined {
  if (!supplied) return asOf;
  if (!asOf) return supplied;
  const suppliedMs = Date.parse(supplied);
  return Number.isNaN(suppliedMs) || suppliedMs > Date.parse(asOf)
    ? asOf
    : supplied;
}

/**
 * The latest `timestamp` a backtest's candle window may reach at `asOf`. A bar
 * is closed once `timestamp + 1 minute <= asOf`, so the window's
 * `timestamp <= to` bound becomes `asOf - 60 s`. An `asOf` of `undefined`
 * (live) stays `undefined`, and one that does not parse is returned as it is,
 * as the plain clamp always has.
 */
function closedBarCutoff(asOf: string | undefined): string | undefined {
  if (asOf === undefined) return undefined;
  const asOfMs = Date.parse(asOf);
  return Number.isNaN(asOfMs)
    ? asOf
    : new Date(asOfMs - MINUTE_MS).toISOString();
}

// ── Main dispatcher ────────────────────────────────────────────

/**
 * Dispatch a Claude tool_use block to the appropriate DB function.
 *
 * @param block - The ToolUseBlock from Anthropic's response
 * @param db - Neon query function (from getDb())
 * @param analysisDate - Trading date in YYYY-MM-DD format (date-scopes all queries)
 * @param asOf - ISO UTC ceiling from the analysis context (clamps time-bounded queries)
 * @returns ToolResultBlockParam ready to be appended to the messages array
 */
export async function executeDbTool(
  block: ToolUseBlock,
  db: NeonQueryFunction<false, false>,
  analysisDate: string,
  asOf?: string,
): Promise<ToolResultBlockParam> {
  const { id: tool_use_id, name, input } = block;

  try {
    switch (name) {
      case 'get_spot_exposures': {
        const inp = (input ?? {}) as GetSpotExposuresInput;
        const effectiveAsOf = clampToAsOf(inp.asOf, asOf);

        const rows = await getSpotExposures(analysisDate, 'SPX', effectiveAsOf);

        const limited = rows.slice(-SPOT_LIMIT);
        const formatted = formatSpotExposuresForClaude(limited);

        return {
          type: 'tool_result',
          tool_use_id,
          content: formatted ?? 'No spot exposure data found.',
        };
      }

      case 'get_strike_exposures': {
        const inp = (input ?? {}) as GetStrikeExposuresInput;
        const effectiveAsOf = clampToAsOf(inp.asOf, asOf);

        const rows = await getStrikeExposures(
          analysisDate,
          'SPX',
          effectiveAsOf,
        );

        const limited = rows.slice(0, STRIKE_LIMIT);
        const formatted = formatStrikeExposuresForClaude(limited);

        return {
          type: 'tool_result',
          tool_use_id,
          content: formatted ?? 'No strike exposure data found.',
        };
      }

      case 'get_net_gex_heatmap': {
        // Clamp to the analysis asOf ceiling so the point-in-time path does
        // not leak post-asOf snapshots (strike_exposures has intraday history).
        const rows = await getNetGexHeatmap(analysisDate, asOf);
        const formatted = formatNetGexHeatmapForClaude(rows);

        return {
          type: 'tool_result',
          tool_use_id,
          content: formatted ?? 'No GEX heatmap data found.',
        };
      }

      case 'get_spx_candles': {
        const inp = (input ?? {}) as GetSpxCandlesInput;
        // Bars that had closed by asOf only: the forming minute is no bar yet.
        const effectiveTo = clampToAsOf(inp.to, closedBarCutoff(asOf));

        const rows = await getSpxCandles(
          db,
          analysisDate,
          inp.from,
          effectiveTo,
        );

        if (rows.length === 0) {
          return {
            type: 'tool_result',
            tool_use_id,
            content: 'No SPX candle data found for the requested window.',
          };
        }

        const lines: string[] = [
          `SPX 1-minute candles (${rows.length} rows, ordered by timestamp ASC):`,
          "  Note: a bar with source 'schwab' is Schwab's own SPX bar. A bar with source 'etf_live' or 'etf_fit' is an SPY bar times a ratio, an estimate that can differ from SPX by a few points. NULL marks a row written before the December 2026 switch to Schwab's bars: an SPY-times-ratio estimate that can be off by 10-25 points or more at session highs and lows. Rows with market_time 'pr' or 'po' are pre- and post-market estimates.",
          '  [Schwab SPX close: …], when present, is spx_schwab_price: the Schwab SPX price recorded live on older rows.',
          '  timestamp (ET) | open | high | low | close | volume | market_time | source',
        ];

        for (const c of rows) {
          const time = new Date(c.timestamp).toLocaleTimeString('en-US', {
            timeZone: 'America/New_York',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
          });
          const schwabSuffix =
            c.spxSchwabPrice != null
              ? `  [Schwab SPX close: ${c.spxSchwabPrice.toFixed(2)}]`
              : '';
          lines.push(
            `  ${time} | ${c.open.toFixed(2)} | ${c.high.toFixed(2)} | ${c.low.toFixed(2)} | ${c.close.toFixed(2)} | ${c.volume} | ${c.marketTime} | ${c.source ?? 'NULL'}${schwabSuffix}`,
          );
        }

        return {
          type: 'tool_result',
          tool_use_id,
          content: lines.join('\n'),
        };
      }

      default: {
        logger.warn({ toolName: name }, 'Unknown Claude tool name');
        return {
          type: 'tool_result',
          tool_use_id,
          content: `Unknown tool: ${name}`,
          is_error: true,
        };
      }
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'DB query failed';
    logger.error({ err, toolName: name }, 'Claude tool DB query failed');
    return {
      type: 'tool_result',
      tool_use_id,
      content: `Tool ${name} failed: ${errMsg}`,
      is_error: true,
    };
  }
}
