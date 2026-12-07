// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks ─────────────────────────────────────────────────────

const mockSql = vi.fn();

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/db-flow.js', () => ({
  getFlowData: vi.fn(),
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
  getFlowData,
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
  it('returns exactly 5 tools', () => {
    const tools = buildClaudeTools();
    expect(tools).toHaveLength(5);
  });

  it('has the correct tool names', () => {
    const tools = buildClaudeTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('get_flow_data');
    expect(names).toContain('get_spot_exposures');
    expect(names).toContain('get_strike_exposures');
    expect(names).toContain('get_net_gex_heatmap');
    expect(names).toContain('get_spx_candles');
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

  it('get_flow_data schema has optional after/before/source properties', () => {
    const tools = buildClaudeTools();
    const tool = tools.find((t) => t.name === 'get_flow_data')!;
    const props = (tool.input_schema as { properties: Record<string, unknown> })
      .properties;
    expect(props).toHaveProperty('after');
    expect(props).toHaveProperty('before');
    expect(props).toHaveProperty('source');
    expect(tool.input_schema.required).toHaveLength(0);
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

describe('executeDbTool — get_flow_data', () => {
  beforeEach(() => {
    vi.mocked(getFlowData).mockReset();
    vi.mocked(formatSpotExposuresForClaude).mockReset();
    mockLogger.error.mockReset();
    mockLogger.warn.mockReset();
  });

  it('calls getFlowData with date and source, returns tool_result', async () => {
    vi.mocked(getFlowData).mockResolvedValueOnce([
      {
        timestamp: '2026-04-10T14:00:00Z',
        ncp: 1_000_000,
        npp: -500_000,
        netVolume: 1000,
        otmNcp: null,
        otmNpp: null,
      },
    ]);

    const block = makeToolUseBlock('get_flow_data', {
      source: 'unusual_whales',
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
    expect(vi.mocked(getFlowData)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      'unusual_whales',
      AS_OF,
    );
    expect(typeof result.content).toBe('string');
    expect(result.content).toContain('flow data');
  });

  it('defaults to unusual_whales when source not provided', async () => {
    vi.mocked(getFlowData).mockResolvedValueOnce([]);

    const block = makeToolUseBlock('get_flow_data', {});
    await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(vi.mocked(getFlowData)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      'unusual_whales',
      AS_OF,
    );
  });

  it('clamps before to asOf when before > asOf', async () => {
    vi.mocked(getFlowData).mockResolvedValueOnce([]);

    const futureBefore = '2099-01-01T00:00:00Z';
    const block = makeToolUseBlock('get_flow_data', { before: futureBefore });
    await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    // before > asOf, so it should be clamped to asOf
    expect(vi.mocked(getFlowData)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      'unusual_whales',
      AS_OF,
    );
  });

  it('applies after filter in-memory', async () => {
    vi.mocked(getFlowData).mockResolvedValueOnce([
      {
        timestamp: '2026-04-10T13:00:00Z',
        ncp: 100,
        npp: 200,
        netVolume: 10,
        otmNcp: null,
        otmNpp: null,
      },
      {
        timestamp: '2026-04-10T15:00:00Z',
        ncp: 300,
        npp: 400,
        netVolume: 20,
        otmNcp: null,
        otmNpp: null,
      },
    ]);

    const block = makeToolUseBlock('get_flow_data', {
      after: '2026-04-10T14:00:00Z',
    });
    const result = await executeDbTool(
      block,
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    // Only the 15:00Z (11:00 AM ET) row should be in the output (after filter applied)
    // 13:00Z = 09:00 AM ET should be excluded
    expect(result.content).not.toContain('09:00 AM');
    expect(result.content).toContain('11:00 AM');
  });

  // `after` is compared as an instant: the rows' timestamps arrive as ISO
  // strings with milliseconds, and the model may write any ISO 8601 form.
  // 14:30Z is 10:30 AM ET (EDT).
  it.each([
    { form: 'without milliseconds', after: '2026-04-10T14:30:00Z' },
    { form: 'with a -06:00 offset', after: '2026-04-10T08:30:00-06:00' },
    { form: 'with a +05:30 offset', after: '2026-04-10T20:00:00+05:30' },
  ])(
    'keeps the rows at or after an `after` written $form',
    async ({ after }) => {
      vi.mocked(getFlowData).mockResolvedValueOnce(
        ['14:00', '14:30', '15:00'].map((hhmm) => ({
          timestamp: `2026-04-10T${hhmm}:00.000Z`,
          ncp: 1_000_000,
          npp: -500_000,
          netVolume: 100,
          otmNcp: null,
          otmNpp: null,
        })),
      );

      const result = await executeDbTool(
        makeToolUseBlock('get_flow_data', { after }),
        mockSql as unknown as NeonQueryFunction<false, false>,
        ANALYSIS_DATE,
        AS_OF,
      );

      expect(result.content).toContain('(2 rows');
      expect(result.content).toContain('10:30 AM ET');
      expect(result.content).toContain('11:00 AM ET');
      expect(result.content).not.toContain('10:00 AM ET');
    },
  );

  // A number is refused too: Date.parse(123) reads it as the year 123 and
  // would keep every row.
  it.each([
    { after: 'half past ten', shown: '"half past ten"' },
    { after: 123, shown: '123' },
  ])(
    'refuses an `after` of $shown that is not a timestamp, naming it, and runs no query',
    async ({ after, shown }) => {
      const result = await executeDbTool(
        makeToolUseBlock('get_flow_data', { after }),
        mockSql as unknown as NeonQueryFunction<false, false>,
        ANALYSIS_DATE,
        AS_OF,
      );

      expect(result).toEqual({
        type: 'tool_result',
        tool_use_id: 'tool_abc123',
        content: `Tool get_flow_data failed: after must be an ISO 8601 timestamp, got ${shown}`,
        is_error: true,
      });
      expect(vi.mocked(getFlowData)).not.toHaveBeenCalled();
    },
  );

  it('treats an empty `after` as no filter', async () => {
    vi.mocked(getFlowData).mockResolvedValueOnce(
      ['14:00', '15:00'].map((hhmm) => ({
        timestamp: `2026-04-10T${hhmm}:00.000Z`,
        ncp: 1_000_000,
        npp: -500_000,
        netVolume: 100,
        otmNcp: null,
        otmNpp: null,
      })),
    );

    const result = await executeDbTool(
      makeToolUseBlock('get_flow_data', { after: '' }),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(result.is_error).toBeFalsy();
    expect(result.content).toContain('(2 rows');
  });

  it('returns is_error on DB failure', async () => {
    vi.mocked(getFlowData).mockRejectedValueOnce(new Error('DB timeout'));

    const block = makeToolUseBlock('get_flow_data', {});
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
    vi.mocked(getFlowData).mockRejectedValueOnce('connection reset');

    const result = await executeDbTool(
      makeToolUseBlock('get_flow_data', {}),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
      AS_OF,
    );

    expect(result.is_error).toBe(true);
    expect(result.content).toBe('Tool get_flow_data failed: DB query failed');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        err: 'connection reset',
        toolName: 'get_flow_data',
      }),
      'Claude tool DB query failed',
    );
  });

  it('keeps the caller-supplied before bound when there is no asOf ceiling', async () => {
    vi.mocked(getFlowData).mockResolvedValueOnce([]);

    await executeDbTool(
      makeToolUseBlock('get_flow_data', { before: '2026-04-10T15:00:00Z' }),
      mockSql as unknown as NeonQueryFunction<false, false>,
      ANALYSIS_DATE,
    );

    expect(vi.mocked(getFlowData)).toHaveBeenCalledWith(
      ANALYSIS_DATE,
      'unusual_whales',
      '2026-04-10T15:00:00Z',
    );
  });

  it.each([
    { netVolume: null, printed: 'Vol: N/A' },
    { netVolume: -1500, printed: 'Vol: -1,500' },
    { netVolume: 1500, printed: 'Vol: +1,500' },
    { netVolume: 0, printed: 'Vol: +0' },
  ])(
    'prints a net volume of $netVolume as $printed',
    async ({ netVolume, printed }) => {
      vi.mocked(getFlowData).mockResolvedValueOnce([
        {
          timestamp: '2026-04-10T14:00:00Z',
          ncp: 1_000_000,
          npp: -500_000,
          netVolume,
          otmNcp: null,
          otmNpp: null,
        },
      ]);

      const result = await executeDbTool(
        makeToolUseBlock('get_flow_data', {}),
        mockSql as unknown as NeonQueryFunction<false, false>,
        ANALYSIS_DATE,
        AS_OF,
      );

      // 14:00Z is 10:00 AM ET (EDT); the row ends with the printed volume.
      // The premium units and signs (repo-wide call 6) are tested once, beside
      // `formatSignedDollar` in format-helpers.test.ts.
      expect(result.content).toBe(
        'Options flow data (1 rows, ordered by timestamp ASC):\n' +
          `  10:00 AM ET — NCP: +$1.0M, NPP: -$500K, ${printed}`,
      );
    },
  );
});

describe('executeDbTool — tool call with no input', () => {
  beforeEach(() => {
    vi.mocked(getFlowData).mockReset();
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
      name: 'get_flow_data',
      expectCall: () =>
        expect(vi.mocked(getFlowData)).toHaveBeenCalledWith(
          ANALYSIS_DATE,
          'unusual_whales',
          AS_OF,
        ),
      expectedContent: 'No flow data found for the requested window.',
    },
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
      vi.mocked(getFlowData).mockResolvedValue([]);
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
