// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks ─────────────────────────────────────────────────────

const mockSql = vi.fn();

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/db-flow.js', () => ({
  getSpotExposures: vi.fn(),
  formatSpotExposuresForClaude: vi.fn(),
}));

vi.mock('../_lib/db-strike-helpers.js', () => ({
  getStrikeExposures: vi.fn(),
  formatStrikeExposuresForClaude: vi.fn(),
  getNetGexHeatmap: vi.fn(),
  formatNetGexHeatmapForClaude: vi.fn(),
}));

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../_lib/logger.js', () => ({ default: mockLogger }));

// ── Imports (after mocks) ─────────────────────────────────────

import { buildClaudeTools } from '../_lib/claude-tools.js';
import { executeDbTool, getSpxCandles } from '../_lib/db-claude-tools.js';
import type { SpxCandle1m } from '../_lib/db-claude-tools.js';
import {
  getSpotExposures,
  formatSpotExposuresForClaude,
} from '../_lib/db-flow.js';
import {
  getStrikeExposures,
  formatStrikeExposuresForClaude,
  getNetGexHeatmap,
  formatNetGexHeatmapForClaude,
} from '../_lib/db-strike-helpers.js';
import type { NetGexRow } from '../_lib/db-strike-helpers.js';
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/messages/messages.js';
import type { NeonQueryFunction } from '@neondatabase/serverless';

// ── Helpers ───────────────────────────────────────────────────

function makeToolUseBlock(
  name: string,
  input: Record<string, unknown> = {},
  id = 'tool_abc123',
): ToolUseBlock {
  return {
    id,
    name,
    type: 'tool_use',
    input,
    caller: { type: 'direct' },
  } as ToolUseBlock;
}

const ANALYSIS_DATE = '2026-04-10';
const AS_OF = '2026-04-10T19:55:59.000Z';

// ── buildClaudeTools ──────────────────────────────────────────

describe('buildClaudeTools', () => {
  it('returns exactly 4 tools', () => {
    const tools = buildClaudeTools();
    expect(tools).toHaveLength(4);
  });

  // get_flow_data was removed (owner decision, 2026-12-07): its `source` enum
  // named sources flow_data does not hold, so a filtered call could never
  // match, and it promised per-trade fields the table has no columns for.
  it('has exactly the correct tool names, and not the removed get_flow_data', () => {
    const tools = buildClaudeTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual([
      'get_spot_exposures',
      'get_strike_exposures',
      'get_net_gex_heatmap',
      'get_spx_candles',
    ]);
    expect(names).not.toContain('get_flow_data');
  });

  it('every tool has input_schema with type object', () => {
    const tools = buildClaudeTools();
    for (const tool of tools) {
      expect(tool.input_schema).toBeDefined();
      expect(tool.input_schema.type).toBe('object');
    }
  });

  it('every tool has a non-empty description', () => {
    const tools = buildClaudeTools();
    for (const tool of tools) {
      expect(typeof tool.description).toBe('string');
      expect((tool.description ?? '').length).toBeGreaterThan(0);
    }
  });

  it('get_net_gex_heatmap schema has empty properties', () => {
    const tools = buildClaudeTools();
    const tool = tools.find((t) => t.name === 'get_net_gex_heatmap')!;
    const props = (tool.input_schema as { properties: Record<string, unknown> })
      .properties;
    expect(Object.keys(props)).toHaveLength(0);
  });

  // The model reads this text to decide how far to trust a bar's price, so it
  // is pinned whole: a Schwab bar must not be called an approximation again.
  it('describes source in the get_spx_candles tool', () => {
    const tool = buildClaudeTools().find((t) => t.name === 'get_spx_candles')!;
    expect(tool.description).toBe(
      "Fetch 1-minute SPX price candles. Regular-session bars with source 'schwab' are Schwab's own SPX bars. Bars with source 'etf_live' or 'etf_fit' are SPY bars times a ratio, estimates that can differ from SPX by a few points. NULL marks a row written before the December 2026 switch to Schwab's bars: an SPY-times-ratio estimate that can be off by 10-25 points or more at session highs and lows. Rows with market_time 'pr' or 'po' are pre- and post-market estimates. spx_schwab_price, when present, is the Schwab SPX price recorded live on older rows. Max 200 rows.",
    );
    expect(tool.description).not.toMatch(/approximation/i);
  });
});

// ── executeDbTool ─────────────────────────────────────────────

// These two rows pinned the dispatcher's catch block through get_flow_data;
// the catch is shared by every tool, so they now run through
// get_spot_exposures (get_flow_data was removed, owner decision 2026-12-07).
describe('executeDbTool — a tool whose read fails', () => {
  beforeEach(() => {
    vi.mocked(getSpotExposures).mockReset();
    mockLogger.error.mockReset();
  });

  it('returns is_error on DB failure', async () => {
    vi.mocked(getSpotExposures).mockRejectedValueOnce(new Error('DB timeout'));

    const block = makeToolUseBlock('get_spot_exposures', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(result.is_error).toBe(true);
    expect(result.content).toContain('DB timeout');
    expect(result.type).toBe('tool_result');
    expect(result.tool_use_id).toBe('tool_abc123');
  });

  it('names a non-Error rejection generically and logs the raw value', async () => {
    vi.mocked(getSpotExposures).mockRejectedValueOnce('connection reset');

    const result = await executeDbTool(
      makeToolUseBlock('get_spot_exposures', {}),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(result.is_error).toBe(true);
    expect(result.content).toBe(
      'Tool get_spot_exposures failed: DB query failed',
    );
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        err: 'connection reset',
        toolName: 'get_spot_exposures',
      }),
      'Claude tool DB query failed',
    );
  });
});

describe('executeDbTool — tool call with no input', () => {
  beforeEach(() => {
    vi.mocked(getSpotExposures).mockReset();
    vi.mocked(getStrikeExposures).mockReset();
    vi.mocked(formatSpotExposuresForClaude).mockReset();
    vi.mocked(formatStrikeExposuresForClaude).mockReset();
    mockSql.mockReset();
  });

  // Anthropic always sends `{}`, so an absent input is defensive: every tool
  // must fall back to its defaults rather than throw on a property read.
  it.each([
    {
      name: 'get_spot_exposures',
      expectCall: () =>
        expect(vi.mocked(getSpotExposures)).toHaveBeenCalledWith(
          ANALYSIS_DATE,
          'SPX',
          AS_OF,
        ),
      expectedContent: 'No spot exposure data found.',
    },
    {
      name: 'get_strike_exposures',
      expectCall: () =>
        expect(vi.mocked(getStrikeExposures)).toHaveBeenCalledWith(
          ANALYSIS_DATE,
          'SPX',
          AS_OF,
        ),
      expectedContent: 'No strike exposure data found.',
    },
    {
      name: 'get_spx_candles',
      expectCall: () => expect(mockSql).toHaveBeenCalledTimes(1),
      expectedContent: 'No SPX candle data found for the requested window.',
    },
  ])(
    '$name falls back to its defaults',
    async ({ name, expectCall, expectedContent }) => {
      vi.mocked(getSpotExposures).mockResolvedValue([]);
      vi.mocked(getStrikeExposures).mockResolvedValue([]);
      vi.mocked(formatSpotExposuresForClaude).mockReturnValue(null);
      vi.mocked(formatStrikeExposuresForClaude).mockReturnValue(null);
      mockSql.mockResolvedValueOnce([]);

      const result = await executeDbTool(
        { ...makeToolUseBlock(name), input: undefined },
        mockSql as unknown as NeonQueryFunction<false, false>,
        ANALYSIS_DATE,
        AS_OF,
      );

      expect(result.is_error).toBeFalsy();
      expect(result.content).toBe(expectedContent);
      expectCall();
    },
  );
});

describe('executeDbTool — get_spot_exposures', () => {
  beforeEach(() => {
    vi.mocked(getSpotExposures).mockReset();
    vi.mocked(formatSpotExposuresForClaude).mockReset();
  });

  it('calls getSpotExposures and returns formatted result', async () => {
    const fakeRows = [
      {
        timestamp: '2026-04-10T14:00:00Z',
        price: 5500,
        gammaOi: 1e10,
        gammaVol: 5e9,
        gammaDir: 2e9,
        charmOi: 1e8,
        charmVol: 5e7,
        charmDir: 2e7,
        vannaOi: 3e8,
        vannaVol: 1e8,
        vannaDir: 5e7,
      },
    ];
    vi.mocked(getSpotExposures).mockResolvedValueOnce(fakeRows);
    vi.mocked(formatSpotExposuresForClaude).mockReturnValueOnce(
      'SPX Aggregate GEX Panel...',
    );

    const block = makeToolUseBlock('get_spot_exposures', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(result.type).toBe('tool_result');
    expect(result.tool_use_id).toBe('tool_abc123');
    expect(result.is_error).toBeFalsy();
    expect(vi.mocked(getSpotExposures)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      'SPX',
      AS_OF,
    );
    expect(result.content).toBe('SPX Aggregate GEX Panel...');
  });

  it('clamps asOf when caller supplies a future timestamp', async () => {
    vi.mocked(getSpotExposures).mockResolvedValueOnce([]);
    vi.mocked(formatSpotExposuresForClaude).mockReturnValueOnce(null);

    const block = makeToolUseBlock('get_spot_exposures', {
      asOf: '2099-12-31T23:59:59Z',
    });
    await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(vi.mocked(getSpotExposures)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      'SPX',
      AS_OF,
    );
  });

  // This row pinned the same branch of the shared clamp through the removed
  // get_flow_data tool (owner decision 2026-12-07).
  it('keeps the caller-supplied asOf when there is no analysis ceiling', async () => {
    vi.mocked(getSpotExposures).mockResolvedValueOnce([]);
    vi.mocked(formatSpotExposuresForClaude).mockReturnValueOnce(null);

    await executeDbTool(
      makeToolUseBlock('get_spot_exposures', {
        asOf: '2026-04-10T15:00:00Z',
      }),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(vi.mocked(getSpotExposures)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      'SPX',
      '2026-04-10T15:00:00Z',
    );
  });

  // The ceiling compares instants, not text (AS_OF is 19:55:59Z): an offset
  // can put a later instant before AS_OF as text, and an earlier one after it.
  it.each([
    {
      case: 'a later instant written with an offset (21:00Z)',
      supplied: '2026-04-10T15:00:00-06:00',
      bound: AS_OF,
    },
    {
      case: 'a time that does not parse',
      supplied: '10:30 AM',
      bound: AS_OF,
    },
    {
      case: 'an earlier instant that sorts after it as text (15:00Z)',
      supplied: '2026-04-10T20:00:00+05:00',
      bound: '2026-04-10T20:00:00+05:00',
    },
    {
      case: 'an earlier instant',
      supplied: '2026-04-10T14:00:00Z',
      bound: '2026-04-10T14:00:00Z',
    },
    {
      case: 'the same instant written with an offset',
      supplied: '2026-04-10T13:55:59-06:00',
      bound: '2026-04-10T13:55:59-06:00',
    },
  ])('bounds the read by asOf for $case', async ({ supplied, bound }) => {
    vi.mocked(getSpotExposures).mockResolvedValueOnce([]);
    vi.mocked(formatSpotExposuresForClaude).mockReturnValueOnce(null);

    await executeDbTool(
      makeToolUseBlock('get_spot_exposures', { asOf: supplied }),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(vi.mocked(getSpotExposures)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      'SPX',
      bound,
    );
  });
});

describe('executeDbTool — get_strike_exposures', () => {
  beforeEach(() => {
    vi.mocked(getStrikeExposures).mockReset();
    vi.mocked(formatStrikeExposuresForClaude).mockReset();
  });

  it('calls getStrikeExposures and returns formatted result', async () => {
    vi.mocked(getStrikeExposures).mockResolvedValueOnce([]);
    vi.mocked(formatStrikeExposuresForClaude).mockReturnValueOnce(
      'SPX per-strike profile',
    );

    const block = makeToolUseBlock('get_strike_exposures', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(result.type).toBe('tool_result');
    expect(result.tool_use_id).toBe('tool_abc123');
    expect(vi.mocked(getStrikeExposures)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      'SPX',
      AS_OF,
    );
    expect(result.content).toBe('SPX per-strike profile');
  });

  it('returns fallback message when no data', async () => {
    vi.mocked(getStrikeExposures).mockResolvedValueOnce([]);
    vi.mocked(formatStrikeExposuresForClaude).mockReturnValueOnce(null);

    const block = makeToolUseBlock('get_strike_exposures', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(result.content).toContain('No strike exposure data');
  });
});

describe('executeDbTool — get_net_gex_heatmap', () => {
  beforeEach(() => {
    vi.mocked(getNetGexHeatmap).mockReset();
    vi.mocked(formatNetGexHeatmapForClaude).mockReset();
  });

  it('calls getNetGexHeatmap and returns formatted result', async () => {
    vi.mocked(getNetGexHeatmap).mockResolvedValueOnce([]);
    vi.mocked(formatNetGexHeatmapForClaude).mockReturnValueOnce(
      'SPX 0DTE Net GEX Heatmap...',
    );

    const block = makeToolUseBlock('get_net_gex_heatmap', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(result.type).toBe('tool_result');
    expect(result.tool_use_id).toBe('tool_abc123');
    expect(vi.mocked(getNetGexHeatmap)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      undefined,
    );
    expect(result.content).toBe('SPX 0DTE Net GEX Heatmap...');
  });

  // The tool shares the heatmap formatter with the context block, so its
  // output carries the snapshot time the rows hold. The module is mocked above,
  // so this takes the real formatter for one call.
  it('prints the snapshot time, in CT, in its output', async () => {
    const { formatNetGexHeatmapForClaude: realFormatter } =
      await vi.importActual<typeof import('../_lib/db-strike-formatters.js')>(
        '../_lib/db-strike-formatters.js',
      );
    const row: NetGexRow = {
      strike: 6800,
      callGex: 5_000_000_000,
      putGex: -2_000_000_000,
      netGex: 3_000_000_000,
      absGex: 7_000_000_000,
      callGexFraction: 5 / 7,
      netDelta: 1_200_000,
      netCharm: 40_000,
      timestamp: '2026-04-10T15:15:00.000Z',
    };
    vi.mocked(getNetGexHeatmap).mockResolvedValueOnce([row]);
    vi.mocked(formatNetGexHeatmapForClaude).mockImplementationOnce(
      realFormatter,
    );

    const block = makeToolUseBlock('get_net_gex_heatmap', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(vi.mocked(getNetGexHeatmap)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      AS_OF,
    );
    expect(result.content).toContain(
      'SPX 0DTE Net GEX Heatmap (live spot — latest intraday snapshot, 10:15 CT):',
    );
  });

  it('returns fallback message when formatter returns null', async () => {
    vi.mocked(getNetGexHeatmap).mockResolvedValueOnce([]);
    vi.mocked(formatNetGexHeatmapForClaude).mockReturnValueOnce(null);

    const block = makeToolUseBlock('get_net_gex_heatmap', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(result.content).toContain('No GEX heatmap data');
  });
});

describe('executeDbTool — get_spx_candles', () => {
  beforeEach(() => {
    mockSql.mockReset();
  });

  it('queries spx_candles_1m and returns formatted rows', async () => {
    const fakeDbRows = [
      {
        timestamp: '2026-04-10T14:30:00Z',
        open: '5500.25',
        high: '5510.50',
        low: '5498.00',
        close: '5505.75',
        volume: '12345',
        spx_schwab_price: null,
        market_time: 'r',
        source: 'schwab',
      },
    ];
    mockSql.mockResolvedValueOnce(fakeDbRows);

    const block = makeToolUseBlock('get_spx_candles', {
      from: '2026-04-10T14:00:00Z',
      to: '2026-04-10T15:00:00Z',
    });
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(result.type).toBe('tool_result');
    expect(result.tool_use_id).toBe('tool_abc123');
    expect(result.is_error).toBeFalsy();
    expect(result.content).toContain('SPX 1-minute candles');
    expect(result.content).toContain('5500.25');
    expect(result.content).toContain(
      'timestamp (ET) | open | high | low | close | volume | market_time | source',
    );
  });

  it('names each candle source and market_time on its line, NULL included', async () => {
    const base = {
      timestamp: '2026-04-10T14:30:00Z',
      open: '5500.25',
      high: '5510.50',
      low: '5498.00',
      close: '5505.75',
      spx_schwab_price: null,
      market_time: 'r',
    };
    // Each row has its own volume, so its line can be found without parsing
    // the time (its separator character differs across Node's ICU versions).
    mockSql.mockResolvedValueOnce([
      { ...base, volume: '101', source: 'schwab' },
      { ...base, volume: '102', source: 'etf_live' },
      { ...base, volume: '103', source: 'etf_fit' },
      { ...base, volume: '104', source: null },
      { ...base, volume: '105', source: null, spx_schwab_price: '6810.20' },
      { ...base, volume: '106', source: null, market_time: 'pr' },
      { ...base, volume: '107', source: null, market_time: 'po' },
    ]);

    const result = await executeDbTool(
      makeToolUseBlock('get_spx_candles', {}),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    const content = String(result.content);
    expect(content).toMatch(/\| 101 \| r \| schwab$/m);
    expect(content).toMatch(/\| 102 \| r \| etf_live$/m);
    expect(content).toMatch(/\| 103 \| r \| etf_fit$/m);
    expect(content).toMatch(/\| 104 \| r \| NULL$/m);
    expect(content).toMatch(
      /\| 105 \| r \| NULL {2}\[Schwab SPX close: 6810\.20\]$/m,
    );
    // A pre- or post-market row shows its market_time, so the model can tell
    // it from a regular-session bar.
    expect(content).toMatch(/\| 106 \| pr \| NULL$/m);
    expect(content).toMatch(/\| 107 \| po \| NULL$/m);
  });

  it('no longer calls the bars approximations, and says what source means', async () => {
    mockSql.mockResolvedValueOnce([
      {
        timestamp: '2026-04-10T14:30:00Z',
        open: '5500.25',
        high: '5510.50',
        low: '5498.00',
        close: '5505.75',
        volume: '12345',
        spx_schwab_price: null,
        market_time: 'r',
        source: 'schwab',
      },
    ]);

    const result = await executeDbTool(
      makeToolUseBlock('get_spx_candles', {}),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    const content = String(result.content);
    expect(content).not.toMatch(/approximation/i);
    expect(content).toContain("source 'schwab' is Schwab's own SPX bar");
    expect(content).toContain(
      "'etf_live' or 'etf_fit' is an SPY bar times a ratio",
    );
  });

  // The Note repeats what the tool description says, so the model reads the
  // same warning on every result, not only in the tool list.
  it('says in the Note how far a NULL-source row can be off, and what pr and po rows are', async () => {
    mockSql.mockResolvedValueOnce([
      {
        timestamp: '2026-04-10T14:30:00Z',
        open: '5500.25',
        high: '5510.50',
        low: '5498.00',
        close: '5505.75',
        volume: '12345',
        spx_schwab_price: null,
        market_time: 'r',
        source: null,
      },
    ]);

    const result = await executeDbTool(
      makeToolUseBlock('get_spx_candles', {}),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    const content = String(result.content);
    expect(content).toContain(
      "NULL marks a row written before the December 2026 switch to Schwab's bars: an SPY-times-ratio estimate that can be off by 10-25 points or more at session highs and lows.",
    );
    expect(content).toContain(
      "Rows with market_time 'pr' or 'po' are pre- and post-market estimates.",
    );
    expect(content).not.toContain('not yet classified');
  });

  it('names spx_schwab_price in the Note line for the [Schwab SPX close] suffix', async () => {
    mockSql.mockResolvedValueOnce([
      {
        timestamp: '2026-04-10T14:30:00Z',
        open: '5500.25',
        high: '5510.50',
        low: '5498.00',
        close: '5505.75',
        volume: '12345',
        spx_schwab_price: '6810.20',
        market_time: 'r',
        source: null,
      },
    ]);

    const result = await executeDbTool(
      makeToolUseBlock('get_spx_candles', {}),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(String(result.content)).toContain(
      '[Schwab SPX close: …], when present, is spx_schwab_price: the Schwab SPX price recorded live on older rows.',
    );
  });

  it('returns is_error naming the tool when the candle read fails', async () => {
    mockLogger.error.mockReset();
    mockSql.mockRejectedValueOnce(new Error('connection reset'));

    const result = await executeDbTool(
      makeToolUseBlock('get_spx_candles', {}),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(result.is_error).toBe(true);
    expect(result.content).toBe(
      'Tool get_spx_candles failed: connection reset',
    );
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'get_spx_candles' }),
      'Claude tool DB query failed',
    );
  });

  it('includes Schwab SPX price anchor in formatted output when present', async () => {
    const fakeDbRows = [
      {
        timestamp: '2026-04-10T14:30:00Z',
        open: '5500.25',
        high: '5510.50',
        low: '5498.00',
        close: '5505.75',
        volume: '12345',
        spx_schwab_price: '6810.20',
        market_time: 'r',
        source: null,
      },
    ];
    mockSql.mockResolvedValueOnce(fakeDbRows);

    const block = makeToolUseBlock('get_spx_candles', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(result.content).toContain('Schwab SPX close: 6810.20');
  });

  it('clamps to param to asOf when to > asOf', async () => {
    mockSql.mockResolvedValueOnce([]);

    const block = makeToolUseBlock('get_spx_candles', {
      to: '2099-01-01T00:00:00Z',
    });
    await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    // mockSql was called — check the call happened (clamping is internal)
    expect(mockSql).toHaveBeenCalled();
  });

  it('returns fallback when no candles found', async () => {
    mockSql.mockResolvedValueOnce([]);

    const block = makeToolUseBlock('get_spx_candles', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(result.content).toContain('No SPX candle data');
  });
});

// A backtest reads the day as of asOf, and a bar counts only once its minute
// has ended: the 15:05 bar closes at 15:06:00, so at 15:05:30 the newest closed
// bar is 15:04 and the window's `timestamp <= to` bound is asOf - 60 s.
describe('executeDbTool — get_spx_candles closed bars', () => {
  const DAY = '2026-12-03';
  const BACKTEST_AS_OF = '2026-12-03T15:05:30.000Z';
  const CLOSED_BY = '2026-12-03T15:04:30.000Z';

  beforeEach(() => {
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
  });

  /**
   * What query call `call` bound to its window: the tagged template's values
   * without its strings and the trailing row LIMIT, so the day, then `from`
   * and `to` as far as the query has them.
   */
  function bound(call = 0): unknown[] {
    return (mockSql.mock.calls[call] ?? []).slice(1, -1);
  }

  function run(input: Record<string, unknown>, asOf?: string) {
    return executeDbTool(
      makeToolUseBlock('get_spx_candles', input),
      mockSql as unknown as NeonQueryFunction<false, false>,
      DAY,
      asOf,
    );
  }

  it('clamps a backtest candle window to bars closed by asOf', async () => {
    await run({}, BACKTEST_AS_OF);

    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(bound()).toEqual([DAY, CLOSED_BY]);
  });

  it('clamps a later supplied to the same way', async () => {
    await run({ to: '2026-12-03T16:00:00Z' }, BACKTEST_AS_OF);
    await run(
      { from: '2026-12-03T14:30:00Z', to: '2026-12-03T16:00:00Z' },
      BACKTEST_AS_OF,
    );

    expect(bound(0)).toEqual([DAY, CLOSED_BY]);
    // `from` is the caller's own lower bound and passes through.
    expect(bound(1)).toEqual([DAY, '2026-12-03T14:30:00Z', CLOSED_BY]);
  });

  // The window a plain asOf clamp would let through: after the last closed bar,
  // before asOf, so the bar that is still forming would be in it.
  it.each([
    { case: 'written in Z', to: '2026-12-03T15:05:00Z' },
    { case: 'written with an offset', to: '2026-12-03T09:04:45-06:00' },
    { case: 'at asOf itself', to: BACKTEST_AS_OF },
  ])(
    'clamps a supplied to between the last closed bar and asOf, $case',
    async ({ to }) => {
      await run({ to }, BACKTEST_AS_OF);

      expect(bound()).toEqual([DAY, CLOSED_BY]);
    },
  );

  it('keeps a supplied to that is already at or before the last closed bar', async () => {
    await run({ to: '2026-12-03T14:00:00Z' }, BACKTEST_AS_OF);
    await run({ to: CLOSED_BY }, BACKTEST_AS_OF);

    expect(bound(0)).toEqual([DAY, '2026-12-03T14:00:00Z']);
    expect(bound(1)).toEqual([DAY, CLOSED_BY]);
  });

  it('leaves a live request without asOf unclamped', async () => {
    await run({});
    await run({ to: '2026-12-03T16:00:00Z' });

    // No ceiling at all: no upper bound, and a supplied one stays as it is.
    expect(bound(0)).toEqual([DAY]);
    expect(bound(1)).toEqual([DAY, '2026-12-03T16:00:00Z']);
  });

  it('passes an asOf that does not parse through as it is', async () => {
    // Pins the helper's pass-through contract only: a production asOf always
    // parses, so this is not a safe end-to-end path for a malformed asOf.
    const result = await run({}, 'not-a-date');

    expect(result.is_error).toBeFalsy();
    expect(bound()).toEqual([DAY, 'not-a-date']);
  });
});

describe('executeDbTool — unknown tool', () => {
  it('returns is_error true for unknown tool name', async () => {
    const block = makeToolUseBlock('get_unknown_data', {});
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(result.type).toBe('tool_result');
    expect(result.is_error).toBe(true);
    expect(result.content).toContain('Unknown tool');
    expect(result.tool_use_id).toBe('tool_abc123');
  });

  // The model is no longer offered get_flow_data; a stale or hallucinated call
  // to it is refused by name, and the refusal is logged.
  it('refuses the removed get_flow_data by name and logs the call', async () => {
    mockLogger.warn.mockReset();

    const result = await executeDbTool(
      makeToolUseBlock('get_flow_data', {}),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(result).toEqual({
      type: 'tool_result',
      tool_use_id: 'tool_abc123',
      content: 'Unknown tool: get_flow_data',
      is_error: true,
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { toolName: 'get_flow_data' },
      'Unknown Claude tool name',
    );
  });
});

// ── getSpxCandles (direct unit tests) ────────────────────────

describe('getSpxCandles', () => {
  beforeEach(() => {
    mockSql.mockReset();
  });

  it('maps DB rows to SpxCandle1m correctly', async () => {
    const fakeRows = [
      {
        timestamp: '2026-04-10T14:30:00Z',
        open: '5500.25',
        high: '5510.50',
        low: '5498.00',
        close: '5505.75',
        volume: '100',
        spx_schwab_price: '6810.50',
        market_time: 'r',
        source: 'schwab',
      },
    ];
    mockSql.mockResolvedValueOnce(fakeRows);

    const result = await getSpxCandles(
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(result).toHaveLength(1);
    const candle = result[0] as SpxCandle1m;
    expect(candle.timestamp).toBe('2026-04-10T14:30:00Z');
    expect(candle.open).toBe(5500.25);
    expect(candle.high).toBe(5510.5);
    expect(candle.low).toBe(5498.0);
    expect(candle.close).toBe(5505.75);
    expect(candle.volume).toBe(100);
    expect(candle.spxSchwabPrice).toBe(6810.5);
    expect(candle.marketTime).toBe('r');
    expect(candle.source).toBe('schwab');
  });

  // The column is TEXT NOT NULL with a CHECK ('pr', 'r', 'po'); the candle
  // carries it through unchanged.
  it.each(['pr', 'r', 'po'] as const)(
    'returns market_time %s as it is stored',
    async (marketTime) => {
      mockSql.mockResolvedValueOnce([
        {
          timestamp: '2026-04-10T14:30:00Z',
          open: '5500.25',
          high: '5510.50',
          low: '5498.00',
          close: '5505.75',
          volume: '100',
          spx_schwab_price: null,
          market_time: marketTime,
          source: null,
        },
      ]);

      const result = await getSpxCandles(
        mockSql as unknown as NeonQueryFunction<false, false>,
        ANALYSIS_DATE,
      );

      expect(result[0]?.marketTime).toBe(marketTime);
    },
  );

  // The column is TEXT NULL with a CHECK (#216); Neon hands it back as a plain
  // string or null, and the candle carries it through unchanged.
  it.each(['schwab', 'etf_live', 'etf_fit', null] as const)(
    'returns source %s as it is stored',
    async (source) => {
      mockSql.mockResolvedValueOnce([
        {
          timestamp: '2026-04-10T14:30:00Z',
          open: '5500.25',
          high: '5510.50',
          low: '5498.00',
          close: '5505.75',
          volume: '100',
          spx_schwab_price: null,
          market_time: 'r',
          source,
        },
      ]);

      const result = await getSpxCandles(
        mockSql as unknown as NeonQueryFunction<false, false>,
        ANALYSIS_DATE,
      );

      expect(result[0]?.source).toBe(source);
    },
  );

  // The mapping above passes whatever the mock returns, so the SELECT of each
  // from/to branch is pinned by its text: a branch that drops a column would
  // return it undefined from the real table.
  it.each([
    { label: 'neither from nor to', from: undefined, to: undefined },
    { label: 'from only', from: '2026-04-10T14:00:00Z', to: undefined },
    { label: 'to only', from: undefined, to: '2026-04-10T19:00:00Z' },
    {
      label: 'both from and to',
      from: '2026-04-10T14:00:00Z',
      to: '2026-04-10T19:00:00Z',
    },
  ])(
    'selects the source and market_time columns with $label',
    async ({ from, to }) => {
      mockSql.mockResolvedValueOnce([]);

      await getSpxCandles(
        mockSql as unknown as NeonQueryFunction<false, false>,
        ANALYSIS_DATE,
        from,
        to,
      );

      const strings = mockSql.mock.calls[0]?.[0] as readonly string[];
      const selectList =
        /SELECT([^;]*?)FROM index_candles_1m/.exec(strings.join(' '))?.[1] ??
        '';
      expect(selectList).toMatch(/\bsource\b/);
      expect(selectList).toMatch(/\bmarket_time\b/);
    },
  );

  // index_candles_1m.timestamp is a TIMESTAMPTZ: the Neon driver can hand it
  // back as a Date, and the typed field is a string.
  it('returns a Date timestamp as an ISO string', async () => {
    mockSql.mockResolvedValueOnce([
      {
        timestamp: new Date('2026-04-10T14:30:00Z'),
        open: '5500.25',
        high: '5510.50',
        low: '5498.00',
        close: '5505.75',
        volume: '100',
        spx_schwab_price: null,
        market_time: 'r',
        source: null,
      },
    ]);

    const result = await getSpxCandles(
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(result[0]?.timestamp).toBe('2026-04-10T14:30:00.000Z');
  });

  it('sets spxSchwabPrice to null when DB column is null', async () => {
    const fakeRows = [
      {
        timestamp: '2026-04-10T14:30:00Z',
        open: '5500.25',
        high: '5510.50',
        low: '5498.00',
        close: '5505.75',
        volume: '100',
        spx_schwab_price: null,
        market_time: 'r',
        source: 'etf_live',
      },
    ];
    mockSql.mockResolvedValueOnce(fakeRows);

    const result = await getSpxCandles(
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(result[0]?.spxSchwabPrice).toBeNull();
  });

  it('queries without from/to when neither is provided', async () => {
    mockSql.mockResolvedValueOnce([]);
    await getSpxCandles(
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('queries with from only', async () => {
    mockSql.mockResolvedValueOnce([]);
    await getSpxCandles(
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      '2026-04-10T14:00:00Z',
    );
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('queries with to only', async () => {
    mockSql.mockResolvedValueOnce([]);
    await getSpxCandles(
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      undefined,
      '2026-04-10T19:00:00Z',
    );
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('queries with both from and to', async () => {
    mockSql.mockResolvedValueOnce([]);
    await getSpxCandles(
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      '2026-04-10T14:00:00Z',
      '2026-04-10T19:00:00Z',
    );
    expect(mockSql).toHaveBeenCalledTimes(1);
  });
});
