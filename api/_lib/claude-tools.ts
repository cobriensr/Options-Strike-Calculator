/**
 * Claude tool definitions for read-only DB access during analysis generation.
 *
 * These 4 tools let Claude call named functions against Neon Postgres via
 * Anthropic's tool_use API, pulling live trading data on-demand rather than
 * pre-loading everything in the context.
 *
 * All tools are read-only. The dispatcher (db-claude-tools.ts) enforces
 * date-scoping and row caps on every query.
 */

import type { Tool } from '@anthropic-ai/sdk/resources/messages/messages.js';

/**
 * Build the full list of Anthropic Tool definitions for the analyze endpoint.
 * Returns the 4 read-only tools (spot exposures, strike exposures, net GEX
 * heatmap, SPX candles).
 */
export function buildClaudeTools(): Tool[] {
  return [
    {
      name: 'get_spot_exposures',
      description:
        'Fetch aggregate SPX greek exposures (GEX, DEX, CEX, VEX, net delta) for the analysis date.',
      input_schema: {
        type: 'object',
        properties: {
          asOf: {
            type: 'string',
            description:
              'ISO UTC ceiling timestamp. Defaults to analysis asOf. Clamped to asOf so Claude cannot query future data.',
          },
        },
        required: [],
      },
    },
    {
      name: 'get_strike_exposures',
      description:
        "Fetch per-strike OI, gamma, and delta exposures for SPX's 0DTE expiry (today's expiry only) for the analysis date.",
      input_schema: {
        type: 'object',
        properties: {
          asOf: {
            type: 'string',
            description: 'ISO UTC ceiling timestamp.',
          },
        },
        required: [],
      },
    },
    {
      name: 'get_net_gex_heatmap',
      description:
        'Fetch the net GEX heatmap for SPX: gamma walls, acceleration zones, gamma flip zone, and per-strike breakdown ±100pts of the flip zone.',
      input_schema: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
    {
      name: 'get_spx_candles',
      description:
        "Fetch 1-minute SPX price candles. Regular-session bars with source 'schwab' are Schwab's own SPX bars. Bars with source 'etf_live' or 'etf_fit' are SPY bars times a ratio, estimates that can differ from SPX by a few points. NULL marks a row written before the December 2026 switch to Schwab's bars: an SPY-times-ratio estimate that can be off by 10-25 points or more at session highs and lows. Rows with market_time 'pr' or 'po' are pre- and post-market estimates. spx_schwab_price, when present, is the Schwab SPX price recorded live on older rows. Max 200 rows.",
      input_schema: {
        type: 'object',
        properties: {
          from: {
            type: 'string',
            description: 'ISO UTC start timestamp.',
          },
          to: {
            type: 'string',
            description:
              'ISO UTC end timestamp. Max 200 candles returned. Clamped to asOf so Claude cannot query future data.',
          },
        },
        required: [],
      },
    },
  ];
}
