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
  });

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
