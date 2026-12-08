// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

const mockSql = vi.fn();
vi.mock('../_lib/db.js', async () => {
  // Keep the REAL withDbRetry so the retry path is genuinely exercised;
  // only the db handle is stubbed.
  const actual =
    await vi.importActual<typeof import('../_lib/db.js')>('../_lib/db.js');
  return {
    getDb: vi.fn(() => mockSql),
    withDbRetry: actual.withDbRetry,
    TransientDbError: actual.TransientDbError,
  };
});

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockGuard } = vi.hoisted(() => ({ mockGuard: vi.fn() }));

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerEndpoint: mockGuard,
}));

// The loader reads the weights store through `getDb`, which the db mock above
// routes into `mockSql`: unmocked, it would eat the responses each test queues
// for the export's own query. The default, set in beforeEach, is the frozen
// seed as the active version.
const { mockLoadLotteryWeights } = vi.hoisted(() => ({
  mockLoadLotteryWeights: vi.fn(),
}));

vi.mock('../_lib/lottery-weights-loader.js', () => ({
  loadLotteryWeights: mockLoadLotteryWeights,
}));

import handler from '../lottery-export.js';
import {
  loadedWeights,
  loadedWithFeedCutoffs,
} from './loaded-lottery-weights.js';

// The seed in the active slot: the loader's answer until a test overrides it.
const SEED_LOADED = loadedWeights();

// A promoted version whose cutoffs differ from the seed's 13 / 10.
const VERSION_16_12 = loadedWithFeedCutoffs('v-16-12', {
  tier1_min_score: 16,
  tier2_min_score: 12,
});

const ROW = {
  id: 42,
  date: '2026-05-04',
  trigger_time_ct: '2026-05-04T19:00:00Z',
  underlying_symbol: 'NVDA',
  option_type: 'C',
  strike: '197.5',
  expiry: '2026-05-06',
  entry_price: '0.55',
  score: 20,
  realized_trail30_10_pct: '12.5',
  realized_eod_pct: '-100',
  peak_ceiling_pct: '40',
  ticker_n_fires: 8147,
  ticker_tier: 'reliable',
};

describe('GET /api/lottery-export', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockGuard.mockResolvedValue(false);
    mockSql.mockResolvedValue([]);
    mockLoadLotteryWeights.mockResolvedValue(SEED_LOADED);
  });

  it('returns 405 for non-GET methods', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'POST' }), res);
    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'GET only' });
  });

  it('short-circuits when guardOwnerEndpoint rejects', async () => {
    mockGuard.mockResolvedValueOnce(true);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 400 on malformed date', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '05/04/2026' } }),
      res,
    );
    expect(res._status).toBe(400);
    expect(res._json).toMatchObject({ error: 'invalid query' });
  });

  it('returns 400 on bad ticker shape', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { ticker: 'nvda' } }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('serves CSV with attachment headers + filename including the date', async () => {
    mockSql.mockResolvedValueOnce([ROW]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );
    expect(res._status).toBe(200);
    expect(res._headers['Content-Type']).toBe('text/csv');
    expect(res._headers['Content-Disposition']).toBe(
      'attachment; filename="lottery-fires-2026-05-04.csv"',
    );
    expect(res._headers['Cache-Control']).toBe('no-store');
    const lines = res._body.split('\n');
    expect(lines[0]).toContain('id,date,trigger_time_ct');
    expect(lines[1]).toContain('NVDA');
  });

  it('appends ticker to the filename when filter is set', async () => {
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-05-04', ticker: 'NVDA' },
      }),
      res,
    );
    expect(res._headers['Content-Disposition']).toBe(
      'attachment; filename="lottery-fires-2026-05-04-NVDA.csv"',
    );
  });

  it('returns empty CSV body (200) when no rows match', async () => {
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );
    expect(res._status).toBe(200);
    expect(res._body).toBe('');
  });

  it('format=json returns structured payload', async () => {
    mockSql.mockResolvedValueOnce([ROW]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-05-04', format: 'json' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as {
      date: string;
      count: number;
      rows: Array<Record<string, unknown>>;
    };
    expect(body.date).toBe('2026-05-04');
    expect(body.count).toBe(1);
    expect(body.rows[0]!.underlying_symbol).toBe('NVDA');
  });

  it('passes filter values into the SQL bindings', async () => {
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: {
          date: '2026-05-04',
          ticker: 'NVDA',
          minScore: '18',
          mode: 'A_intraday_0DTE',
          optionType: 'C',
          tod: 'PM',
        },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const call = mockSql.mock.calls[0] as unknown[];
    const bindings = call.slice(1);
    expect(bindings).toContain('NVDA');
    expect(bindings).toContain(18);
    expect(bindings).toContain('A_intraday_0DTE');
    expect(bindings).toContain('C');
    expect(bindings).toContain('PM');
  });

  it('CSV escapes commas + quotes', async () => {
    mockSql.mockResolvedValueOnce([
      { id: 1, note: 'has, comma', quoted: 'has "quote"' },
    ]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );
    expect(res._body).toContain('"has, comma"');
    expect(res._body).toContain('"has ""quote"""');
  });

  it('CSV quotes a field containing an embedded newline (RFC 4180)', async () => {
    // A `\n` inside a field must trigger quoting so the newline is read as
    // in-field data, not a row terminator. The quoted field stays intact and
    // a downstream parser sees ONE data row, not two.
    mockSql.mockResolvedValueOnce([
      { id: 1, note: 'line one\nline two', plain: 'ok' },
    ]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );
    // Header row + exactly one data row (the embedded \n does NOT split it
    // because the field is quoted). Splitting on the unquoted row terminator:
    expect(res._body).toContain('"line one\nline two"');
    // The plain neighbour field is NOT quoted.
    expect(res._body).toContain(',ok');
  });

  it('CSV quotes a field containing comma, quote AND newline together', async () => {
    mockSql.mockResolvedValueOnce([{ id: 1, messy: 'a,b "c"\nd' }]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );
    // Inner quotes doubled, whole field wrapped in quotes; comma + newline
    // preserved verbatim inside the quoted region.
    expect(res._body).toContain('"a,b ""c""\nd"');
  });

  it('CSV writes JSONB columns as their JSON text, not [object Object]', async () => {
    // `SELECT f.*` returns the JSONB columns parsed: an object for
    // takeit_top_features / takeit_features, an array of legs for spread_legs.
    mockSql.mockResolvedValueOnce([
      {
        ...ROW,
        takeit_top_features: { a: 1, b: 'x,y' },
        takeit_features: { score: 0.5 },
        spread_legs: [{ strike: 100, side: 'buy' }],
      },
    ]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );

    expect(res._status).toBe(200);
    expect(res._body).not.toContain('[object Object]');
    // JSON text holds commas and quotes, so each cell is quoted with the
    // inner quotes doubled.
    expect(res._body).toContain('"{""a"":1,""b"":""x,y""}"');
    expect(res._body).toContain('"{""score"":0.5}"');
    expect(res._body).toContain('"[{""strike"":100,""side"":""buy""}]"');
  });

  it('CSV leaves a null cell empty', async () => {
    mockSql.mockResolvedValueOnce([
      { ...ROW, realized_eod_pct: null, score: 0 },
    ]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );

    const [header, line] = res._body.split('\n') as [string, string];
    const cells = line.split(',');
    const at = header.split(',').indexOf('realized_eod_pct');
    const scoreAt = header.split(',').indexOf('score');
    expect(at).toBeGreaterThan(-1);
    expect(scoreAt).toBeGreaterThan(-1);
    expect(cells[at]).toBe('');
    // A 0 is a value, not an empty cell.
    expect(cells[scoreAt]).toBe('0');
  });

  it('writes Date columns as YYYY-MM-DD for DATE and full ISO for timestamps', async () => {
    // Neon returns DATE and TIMESTAMPTZ columns as Date objects; every other
    // test feeds strings.
    mockSql.mockResolvedValueOnce([
      {
        ...ROW,
        date: new Date('2026-05-04T00:00:00Z'),
        expiry: new Date('2026-05-06T00:00:00Z'),
        trigger_time_ct: new Date('2026-05-04T19:00:00Z'),
      },
    ]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-05-04', format: 'json' },
      }),
      res,
    );

    const rows = (res._json as { rows: Array<Record<string, unknown>> }).rows;
    expect(rows[0]!.date).toBe('2026-05-04');
    expect(rows[0]!.expiry).toBe('2026-05-06');
    expect(rows[0]!.trigger_time_ct).toBe('2026-05-04T19:00:00.000Z');
  });

  it('defaults to today (ET) when no date query param is supplied', async () => {
    // The `date ?? getETDateStr(new Date())` fallback: with no `date` the
    // handler still produces a 200 CSV whose filename carries an ISO date.
    mockSql.mockResolvedValueOnce([ROW]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', query: {} }), res);
    expect(res._status).toBe(200);
    expect(res._headers['Content-Type']).toBe('text/csv');
    // Filename ends in an ISO YYYY-MM-DD date (from getETDateStr).
    expect(res._headers['Content-Disposition']).toMatch(
      /attachment; filename="lottery-fires-\d{4}-\d{2}-\d{2}\.csv"/,
    );
    // The SQL was bound with that same default date (1st binding after the
    // strings array is the targetDate used in `WHERE f.date = ${targetDate}`).
    const bindings = (mockSql.mock.calls[0] as unknown[]).slice(1);
    expect(bindings[0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('returns 500 on DB error', async () => {
    mockSql.mockRejectedValueOnce(new Error('boom'));
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );
    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal error' });
  });

  it('retries a transient DB blip on the first attempt and then succeeds', async () => {
    // First attempt: a retryable Neon blip (matches DB_RETRYABLE_RX).
    // Without withDbRetry wrapping the SELECT, this single rejection
    // would propagate and 500 the export. With the wrap, attempt 2
    // resolves and the CSV is served.
    mockSql
      .mockRejectedValueOnce(new Error('db attempt timeout'))
      .mockResolvedValueOnce([ROW]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );
    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(res._status).toBe(200);
    expect(res._headers['Content-Type']).toBe('text/csv');
    expect(res._body.split('\n')[1]).toContain('NVDA');
  });

  it('does NOT retry a non-retryable DB error (single 500)', async () => {
    mockSql.mockRejectedValueOnce(new Error('syntax error at or near'));
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(500);
  });

  it('soft-degrades to 503 + Retry-After on an exhausted transient blip', async () => {
    // The REAL withDbRetry is used here, so a persistent retryable blip
    // exhausts both attempts and throws a TransientDbError, which
    // sendDbErrorResponse maps to a soft, auto-retrying 503 (no Sentry).
    // Fake timers skip the inter-attempt backoff sleeps.
    vi.useFakeTimers();
    mockSql.mockRejectedValue(new Error('db attempt timeout'));
    const res = mockResponse();
    const promise = handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );
    await vi.runAllTimersAsync();
    await promise;
    vi.useRealTimers();
    expect(res._status).toBe(503);
    expect(res._headers['Retry-After']).toBe('5');
    expect(res._json).toEqual({
      error: 'temporarily unavailable',
      transient: true,
    });
  });
});

// ============================================================
// minTier: the export's floor follows the ACTIVE weights version
// ============================================================
//
// The cutoffs belong to a weights version (`feed_cutoffs`), so `minTier` names
// a tier and the export binds that tier's cutoff from the active version, the
// way the feed does. The loader is mocked at its module boundary (see the top
// of the file). Only the number's source changes: the export still compares
// the bare `f.score` column.
describe('GET /api/lottery-export minTier', () => {
  // The values bound into the export's one query (the tagged template's
  // `...values`).
  const bound = (): unknown[] => (mockSql.mock.calls[0] as unknown[]).slice(1);
  const timesBound = (value: number): number =>
    bound().filter((v) => v === value).length;

  beforeEach(() => {
    vi.resetAllMocks();
    mockGuard.mockResolvedValue(false);
    mockSql.mockResolvedValue([]);
    mockLoadLotteryWeights.mockResolvedValue(SEED_LOADED);
  });

  it.each([
    ['tier1', 16, 13],
    ['tier2', 12, 10],
  ] as const)(
    "minTier=%s binds the active version's cutoff (%i), not the seed's (%i)",
    async (minTier, cutoff, seedCutoff) => {
      mockLoadLotteryWeights.mockResolvedValue(VERSION_16_12);
      mockSql.mockResolvedValueOnce([ROW]);

      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { date: '2026-05-04', minTier, format: 'json' },
        }),
        res,
      );

      expect(res._status).toBe(200);
      // The cutoff binds twice: the IS NULL probe and the comparison.
      expect(timesBound(cutoff)).toBe(2);
      expect(bound()).not.toContain(seedCutoff);
      // It compares the bare score column, as minScore always has.
      const sql = (mockSql.mock.calls[0]![0] as string[])
        .join('?')
        .replace(/\s+/g, ' ');
      expect(sql).toContain('f.score >=');
      // The request is echoed, as minScore is.
      const body = res._json as { filters: Record<string, unknown> };
      expect(body.filters.minTier).toBe(minTier);
      expect(body.filters.minScore).toBeUndefined();
    },
  );

  it('minScore still binds the number it was given, whatever the active cutoffs are', async () => {
    mockLoadLotteryWeights.mockResolvedValue(VERSION_16_12);
    mockSql.mockResolvedValueOnce([ROW]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-05-04', minScore: '14', format: 'json' },
      }),
      res,
    );

    expect(res._status).toBe(200);
    expect(timesBound(14)).toBe(2);
    expect(bound()).not.toContain(16);
    expect(bound()).not.toContain(12);
    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.minScore).toBe(14);
    expect(body.filters.minTier).toBeUndefined();
  });

  it('sets no floor when neither minTier nor minScore is sent', async () => {
    mockLoadLotteryWeights.mockResolvedValue(VERSION_16_12);
    mockSql.mockResolvedValueOnce([ROW]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-04' } }),
      res,
    );

    expect(res._status).toBe(200);
    expect(bound()).not.toContain(16);
    expect(bound()).not.toContain(12);
  });

  it('rejects minTier together with minScore as a 400 before the weights load or any query runs', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-05-04', minTier: 'tier1', minScore: '13' },
      }),
      res,
    );

    expect(res._status).toBe(400);
    expect(res._json).toEqual({
      error: 'invalid query',
      issues: [
        { path: 'minTier', message: 'minTier and minScore are exclusive' },
      ],
    });
    expect(mockLoadLotteryWeights).not.toHaveBeenCalled();
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects an unknown minTier as a 400', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { minTier: 'tier3' } }),
      res,
    );

    expect(res._status).toBe(400);
    expect(mockLoadLotteryWeights).not.toHaveBeenCalled();
    expect(mockSql).not.toHaveBeenCalled();
  });
});
