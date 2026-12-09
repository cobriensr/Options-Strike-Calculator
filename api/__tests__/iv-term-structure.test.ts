// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

// The real sendError (it sets no-store), taken from the module that owns it.
vi.mock('../_lib/api-helpers.js', async () => {
  const { sendError } = await vi.importActual<
    typeof import('../_lib/auth-helpers.js')
  >('../_lib/auth-helpers.js');
  return {
    guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
    rejectIfRateLimited: vi.fn(),
    uwFetch: vi.fn(),
    sendError,
  };
});

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    withIsolationScope: vi.fn((cb) => cb({ setTransactionName: vi.fn() })),
    captureException: vi.fn(),
  },
  metrics: {
    request: vi.fn(() => vi.fn()),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import handler, {
  formatIvTermStructureForClaude,
  type IvTermRow,
} from '../iv-term-structure.js';
import {
  guardOwnerOrGuestEndpoint,
  rejectIfRateLimited,
  uwFetch,
} from '../_lib/api-helpers.js';
import { Sentry, metrics } from '../_lib/sentry.js';

const SAMPLE_ROWS: IvTermRow[] = [
  {
    date: '2026-03-26',
    days: 1,
    implied_move_perc: '0.003',
    percentile: '1',
    volatility: '1.739',
  },
  {
    date: '2026-03-26',
    days: 7,
    implied_move_perc: '0.026',
    percentile: '0.52632',
    volatility: '0.278',
  },
  {
    date: '2026-03-26',
    days: 30,
    implied_move_perc: '0.058',
    percentile: '0.77193',
    volatility: '0.299',
  },
];

function stubFetch(data: IvTermRow[] = SAMPLE_ROWS) {
  vi.mocked(uwFetch).mockResolvedValue(data);
}

function stubFetchError(status = 500) {
  vi.mocked(uwFetch).mockRejectedValue(new Error(`UW API ${status}`));
}

describe('GET /api/iv-term-structure', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    process.env.UW_API_KEY = 'test-uw-key';
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
    vi.mocked(rejectIfRateLimited).mockResolvedValue(false);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.unstubAllGlobals();
  });

  // ── Bot check ──────────────────────────────────────────────

  it('returns 403 for bots (via guard)', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(403).json({ error: 'Access denied' });
        return true;
      },
    );
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(403);
    expect(res._json).toMatchObject({ error: 'Access denied' });
  });

  // ── Auth guard ─────────────────────────────────────────────

  it('returns 401 for non-owner (via guard)', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(401);
  });

  it('returns 429 when rate limited', async () => {
    vi.mocked(rejectIfRateLimited).mockImplementation(async (_req, res) => {
      res.status(429).json({ error: 'Rate limited' });
      return true;
    });
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(429);
  });

  // ── Missing API key ────────────────────────────────────────

  it('returns 500 when UW_API_KEY is not set', async () => {
    delete process.env.UW_API_KEY;
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'UW_API_KEY not configured' });
    expect(res._headers['Cache-Control']).toBe('no-store');
    expect(uwFetch).not.toHaveBeenCalled();
  });

  // ── Happy path ─────────────────────────────────────────────

  it('returns IV term structure data', async () => {
    stubFetch();
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(200);
    const json = res._json as { data: IvTermRow[]; date: string };
    expect(json.data).toHaveLength(3);
    expect(json.data[0]!.days).toBe(1);
    expect(json.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('passes correct path and api key to uwFetch', async () => {
    stubFetch();
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    const fetchCall = vi.mocked(uwFetch).mock.calls[0]!;
    expect(fetchCall[0]).toBe('test-uw-key');
    expect(fetchCall[1]).toMatch(
      /^\/stock\/SPX\/interpolated-iv\?date=\d{4}-\d{2}-\d{2}$/,
    );
  });

  // Guarded UW data: a shared-cache directive would let Vercel's CDN serve
  // the response to an anonymous visitor without running the guard.
  it.each([
    ['rows', SAMPLE_ROWS],
    ['an empty array', []],
  ])(
    'caches a 200 with %s in the browser only (private, max-age=300)',
    async (_label, rows) => {
      stubFetch(rows);
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET' }), res);
      expect(res._status).toBe(200);
      expect(res._headers['Cache-Control']).toBe('private, max-age=300');
      expect(Object.values(res._headers).join('\n')).not.toContain('s-maxage');
    },
  );

  it('handles empty data array from UW', async () => {
    stubFetch([]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(200);
    const json = res._json as { data: IvTermRow[] };
    expect(json.data).toEqual([]);
  });

  // ── Error handling ─────────────────────────────────────────

  it('returns 500 when UW API returns error', async () => {
    stubFetchError(502);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal server error' });
    expect(res._headers['Cache-Control']).toBe('no-store');
  });

  it('returns 500 when uwFetch throws', async () => {
    const networkError = new Error('Network error');
    vi.mocked(uwFetch).mockRejectedValue(networkError);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal server error' });
    expect(res._headers['Cache-Control']).toBe('no-store');
    expect(Sentry.captureException).toHaveBeenCalledWith(networkError);
  });

  it('answers 500 with no-store when a throw follows the success Cache-Control', async () => {
    // The metrics callback throws on the 200, after the success header set.
    vi.mocked(metrics.request).mockReturnValueOnce(
      vi.fn((opts?: { status?: number }) => {
        if (opts?.status === 200) throw new Error('late failure');
      }),
    );
    stubFetch();
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(500);
    expect(res._headers['Cache-Control']).toBe('no-store');
  });
});

// ── formatIvTermStructureForClaude ─────────────────────────

describe('formatIvTermStructureForClaude', () => {
  it('returns null for empty rows', () => {
    expect(formatIvTermStructureForClaude([])).toBeNull();
  });

  it('renders markdown table sorted by DTE', () => {
    // Pass rows in reverse order to verify sorting
    const reversed = [...SAMPLE_ROWS].reverse();
    const result = formatIvTermStructureForClaude(reversed);
    expect(result).not.toBeNull();

    const lines = result!.split('\n');
    // Header + separator + 3 data rows
    expect(lines[0]).toContain('DTE');
    expect(lines[0]).toContain('Ann. IV');
    expect(lines[2]).toContain('| 1 |'); // 0DTE row first
    expect(lines[3]).toContain('| 7 |');
    expect(lines[4]).toContain('| 30 |');
  });

  it('formats volatility as percentage', () => {
    const result = formatIvTermStructureForClaude(SAMPLE_ROWS);
    // 1.739 * 100 = 173.9%
    expect(result).toContain('173.9%');
    // 0.299 * 100 = 29.9%
    expect(result).toContain('29.9%');
  });

  it('formats implied move as percentage', () => {
    const result = formatIvTermStructureForClaude(SAMPLE_ROWS);
    // 0.003 * 100 = 0.30%
    expect(result).toContain('0.30%');
    // 0.058 * 100 = 5.80%
    expect(result).toContain('5.80%');
  });

  describe('IV and implied move cells', () => {
    // A value that isn't a finite number prints n/a, as the percentile cell
    // does, not "NaN%" or "Infinity%". Each cell stands alone.
    const row = (patch: Partial<IvTermRow>): IvTermRow => ({
      date: '2026-12-08',
      days: 1,
      implied_move_perc: '0.018',
      percentile: '0.9',
      volatility: '0.24',
      ...patch,
    });
    // ['', '1', IV cell, move cell, percentile cell, ''] of the first row.
    const cellsOfFirstRow = (table: string | null) =>
      table
        ?.split('\n')[2]
        ?.split('|')
        .map((c) => c.trim());

    it('prints a valid row as IV and implied move percentages', () => {
      const cells = cellsOfFirstRow(formatIvTermStructureForClaude([row({})]));
      expect(cells?.slice(2, 5)).toEqual(['24.0%', '1.80%', '90.0th']);
    });

    const NULL = null as unknown as string;
    it.each([
      { what: 'a null IV', patch: { volatility: NULL }, n: 2, kept: '1.80%' },
      {
        what: 'a non-numeric IV',
        patch: { volatility: 'x' },
        n: 2,
        kept: '1.80%',
      },
      {
        what: 'an infinite IV',
        patch: { volatility: 'Infinity' },
        n: 2,
        kept: '1.80%',
      },
      {
        what: 'a null move',
        patch: { implied_move_perc: NULL },
        n: 3,
        kept: '24.0%',
      },
      {
        what: 'a non-numeric move',
        patch: { implied_move_perc: 'x' },
        n: 3,
        kept: '24.0%',
      },
      {
        what: 'an infinite move',
        patch: { implied_move_perc: 'Infinity' },
        n: 3,
        kept: '24.0%',
      },
    ])(
      'prints n/a for $what and keeps the other cell',
      ({ patch, n, kept }) => {
        const table = formatIvTermStructureForClaude([row(patch)]);
        const cells = cellsOfFirstRow(table);
        expect(cells?.[n]).toBe('n/a');
        // The other of the two cells (IV is cell 2, the move is cell 3).
        expect(cells?.[n === 2 ? 3 : 2]).toBe(kept);
        expect(table).not.toMatch(/NaN|Infinity/);
      },
    );
  });

  describe('1y percentile column', () => {
    // UW returns `percentile` as a 0-1 fraction live (2026-12-08: 0.915 for
    // the 91.5th percentile, and exactly 1 on 2026-11-20), though its OpenAPI
    // example shows 0-100. The table prints it on 0-100, picking the scale
    // once from the whole batch.
    const rowsWith = (percentiles: string[]): IvTermRow[] =>
      percentiles.map((percentile, i) => ({
        date: '2026-12-08',
        days: [1, 7, 30][i] ?? 60,
        implied_move_perc: '0.01',
        percentile,
        volatility: '0.2',
      }));
    // The fourth cell of each table row, header and separator skipped.
    const cellsOf = (table: string | null) =>
      table
        ?.split('\n')
        .filter((l) => l.startsWith('|'))
        .slice(2)
        .map((l) => l.split('|')[4]?.trim());
    const percentileCells = (rows: IvTermRow[]) =>
      cellsOf(formatIvTermStructureForClaude(rows));

    it('prints the default fixture, a live 0-1 batch, on 0-100', () => {
      expect(percentileCells(SAMPLE_ROWS)).toEqual([
        '100.0th',
        '52.6th',
        '77.2th',
      ]);
    });

    it('prints a fraction of 0.915 as 91.5th, not 0.9th', () => {
      expect(percentileCells(rowsWith(['0.915', '0.901', '0.9']))).toEqual([
        '91.5th',
        '90.1th',
        '90.0th',
      ]);
    });

    it('prints exactly 1 on every tenor as 100.0th', () => {
      expect(percentileCells(rowsWith(['1', '1', '1']))).toEqual([
        '100.0th',
        '100.0th',
        '100.0th',
      ]);
    });

    it('prints a batch already on 0-100 as it is, not 7719.3th', () => {
      const cells = percentileCells(rowsWith(['100', '77.193', '52.632']));
      expect(cells).toEqual(['100.0th', '77.2th', '52.6th']);
    });

    it('reads a batch with one value above 1 as 0-100 for every row', () => {
      expect(percentileCells(rowsWith(['0.915', '77.193', '0.5']))).toEqual([
        '0.9th',
        '77.2th',
        '0.5th',
      ]);
    });

    // The fraction boundary from above: a 0-100 batch whose top value is in
    // the low single digits still holds one value above 1, so it is 0-100.
    // 1.01 pins the boundary at exactly 1; 1.5 and 2 pin it against a looser
    // threshold such as `<= 2`.
    it.each([
      {
        top: '1.01',
        batch: ['0.5', '1.01', '0.9'],
        cells: ['0.5th', '1.0th', '0.9th'],
      },
      {
        top: '2',
        batch: ['0.5', '1.5', '2'],
        cells: ['0.5th', '1.5th', '2.0th'],
      },
    ])('reads a batch topping out at $top as 0-100', ({ batch, cells }) => {
      expect(percentileCells(rowsWith(batch))).toEqual(cells);
    });

    it.each([
      ['an unparseable', 'x'],
      ['an empty', ''],
      ['an infinite', 'Infinity'],
      ['a missing', undefined as unknown as string],
      ['a null', null as unknown as string],
    ])(
      'prints n/a for %s percentile, and the others keep the fraction scale',
      (_label, bad) => {
        expect(percentileCells(rowsWith(['0.915', bad, '1']))).toEqual([
          '91.5th',
          'n/a',
          '100.0th',
        ]);
      },
    );

    it('keeps a 0-100 batch on its scale around an unparseable row', () => {
      expect(percentileCells(rowsWith(['x', '77.193', '52.632']))).toEqual([
        'n/a',
        '77.2th',
        '52.6th',
      ]);
    });

    it('prints n/a, and no NaN anywhere in the table, when no percentile is a number', () => {
      const table = formatIvTermStructureForClaude(rowsWith(['x', 'y', 'z']));
      expect(cellsOf(table)).toEqual(['n/a', 'n/a', 'n/a']);
      expect(table).not.toContain('NaN');
    });
  });

  describe('σ calibration line', () => {
    // 2026-04-07 midday: the calculator's yearly σ was 19.88% and UW priced
    // the 0DTE row at a 24% yearly IV with a 1.80% move to expiry. The line
    // compares the two yearly figures; the move is not part of it.
    const withZeroDte = (patch: Partial<IvTermRow>): IvTermRow[] =>
      SAMPLE_ROWS.map((r) => (r.days === 1 ? { ...r, ...patch } : r));
    const APRIL_7 = withZeroDte({
      volatility: '0.24',
      implied_move_perc: '0.018',
    });
    const calibrationLine = (rows: IvTermRow[], sigma: string | null) =>
      formatIvTermStructureForClaude(rows, sigma)
        ?.split('\n')
        .find((l) => l.startsWith('σ calibration'));

    it('prints the calculator σ against the 0DTE IV at the table precision', () => {
      expect(calibrationLine(APRIL_7, '0.1988')).toBe(
        'σ calibration: calculator σ = 19.9% vs 0DTE IV = 24.0% → cone is 17% narrower than market pricing.',
      );
    });

    it('leaves the implied move out of the line', () => {
      const line = calibrationLine(APRIL_7, '0.1988');
      expect(line).not.toContain('1.80%');
      expect(line).not.toMatch(/implied move/i);
    });

    it('reports a wider cone when calculator σ is above the 0DTE IV', () => {
      // 24.00% against a 20.0% IV: 20% above it.
      const rows = withZeroDte({ volatility: '0.20' });
      expect(calibrationLine(rows, '0.24')).toBe(
        'σ calibration: calculator σ = 24.0% vs 0DTE IV = 20.0% → cone is 20% wider than market pricing.',
      );
    });

    // The gap is taken from the two figures as printed (one decimal each),
    // rounded once to 0 decimals, and the word follows that figure. So a
    // printed gap under 0.5% is "in line", never "0% narrower", and two
    // figures that print alike are always in line.
    it.each([
      { why: 'σ a hair above the IV', iv: '0.24', sigma: '0.2401' },
      { why: 'σ prints 0.42% below the IV', iv: '0.24', sigma: '0.2390' },
      { why: 'σ prints 0.42% above the IV', iv: '0.24', sigma: '0.2410' },
      { why: 'σ and the IV print alike', iv: '0.1496', sigma: '0.1504' },
    ])('is in line when $why', ({ iv, sigma }) => {
      const line = calibrationLine(withZeroDte({ volatility: iv }), sigma);
      expect(line).toContain('cone is in line with market pricing.');
      expect(line).not.toMatch(/wider|narrower/);
    });

    it('reads σ and an IV that print as 15.0% both as in line, not 1% wider', () => {
      // Raw gap +0.53%: only the unrounded figures differ.
      const rows = withZeroDte({ volatility: '0.1496' });
      expect(calibrationLine(rows, '0.1504')).toBe(
        'σ calibration: calculator σ = 15.0% vs 0DTE IV = 15.0% → cone is in line with market pricing.',
      );
    });

    it.each([
      // 23.8 against 24.0 prints a -0.83% gap, which rounds to 1.
      { gap: '-0.83%', iv: '0.24', sigma: '0.2380', tail: '1% narrower' },
      { gap: '+0.83%', iv: '0.24', sigma: '0.2420', tail: '1% wider' },
      // Exactly -2.5% and +2.5% (19.5 and 20.5 against 20.0): toFixed rounds
      // a tie away from zero, where Math.round would give 2% for the -2.5%.
      { gap: '-2.5%', iv: '0.20', sigma: '0.195', tail: '3% narrower' },
      { gap: '+2.5%', iv: '0.20', sigma: '0.205', tail: '3% wider' },
    ])('prints a printed gap of $gap as "$tail"', ({ iv, sigma, tail }) => {
      expect(calibrationLine(withZeroDte({ volatility: iv }), sigma)).toContain(
        `cone is ${tail} than market pricing.`,
      );
    });

    it.each([
      ['a zero IV', '0'],
      ['an empty IV', ''],
      ['an unparseable IV', 'x'],
      ['an infinite IV', 'Infinity'],
      ['a negative IV', '-0.24'],
      ['an IV that prints as 0.0%', '0.0004'],
      ['a missing IV', undefined as unknown as string],
    ])('skips the line for %s but keeps the table', (_label, volatility) => {
      const result = formatIvTermStructureForClaude(
        withZeroDte({ volatility }),
        '0.1988',
      );

      expect(result).not.toBeNull();
      expect(result).not.toContain('σ calibration');
      expect(result).toContain('| 1 |');
      expect(result).toContain('| 30 |');
    });

    it.each([
      ['an unparseable calculator σ', 'abc'],
      ['a zero calculator σ', '0'],
      ['a negative calculator σ', '-0.1988'],
      ['an infinite calculator σ', 'Infinity'],
      ['a calculator σ that prints as 0.0%', '0.0004'],
    ])('skips the line for %s but keeps the table', (_label, sigma) => {
      const result = formatIvTermStructureForClaude(APRIL_7, sigma);

      expect(result).not.toBeNull();
      expect(result).not.toContain('σ calibration');
      expect(result).toContain('| 1 |');
    });

    it.each([
      ['a zero implied move', '0'],
      ['an unparseable implied move', 'x'],
    ])('still prints the line for %s when the IV is valid', (_l, move) => {
      const rows = withZeroDte({ volatility: '0.24', implied_move_perc: move });
      expect(calibrationLine(rows, '0.1988')).toContain(
        'cone is 17% narrower than market pricing.',
      );
    });
  });

  it('skips σ calibration when calculatorSigma is null', () => {
    const result = formatIvTermStructureForClaude(SAMPLE_ROWS, null);
    expect(result).not.toContain('σ calibration');
  });

  it('skips σ calibration when calculatorSigma is undefined', () => {
    const result = formatIvTermStructureForClaude(SAMPLE_ROWS);
    expect(result).not.toContain('σ calibration');
  });

  // ── Term structure shape ────────────────────────────────────

  it('classifies steep inversion (0DTE IV >> 30D IV)', () => {
    // 0DTE vol = 1.739, 30D vol = 0.299 → ratio = 5.81
    const result = formatIvTermStructureForClaude(SAMPLE_ROWS);
    expect(result).toContain('STEEP INVERSION');
    expect(result).toContain('0DTE/30D ratio');
  });

  it('classifies contango (0DTE IV < 30D IV)', () => {
    const contangoRows: IvTermRow[] = [
      {
        date: '2026-03-26',
        days: 1,
        implied_move_perc: '0.002',
        percentile: '30',
        volatility: '0.15',
      },
      {
        date: '2026-03-26',
        days: 30,
        implied_move_perc: '0.04',
        percentile: '50',
        volatility: '0.20',
      },
    ];
    const result = formatIvTermStructureForClaude(contangoRows);
    expect(result).toContain('CONTANGO');
  });

  it('classifies flat term structure', () => {
    const flatRows: IvTermRow[] = [
      {
        date: '2026-03-26',
        days: 1,
        implied_move_perc: '0.003',
        percentile: '50',
        volatility: '0.20',
      },
      {
        date: '2026-03-26',
        days: 30,
        implied_move_perc: '0.04',
        percentile: '50',
        volatility: '0.20',
      },
    ];
    const result = formatIvTermStructureForClaude(flatRows);
    expect(result).toContain('FLAT');
  });

  it('classifies inverted (moderate)', () => {
    const invertedRows: IvTermRow[] = [
      {
        date: '2026-03-26',
        days: 1,
        implied_move_perc: '0.003',
        percentile: '70',
        volatility: '0.35',
      },
      {
        date: '2026-03-26',
        days: 30,
        implied_move_perc: '0.04',
        percentile: '50',
        volatility: '0.28',
      },
    ];
    const result = formatIvTermStructureForClaude(invertedRows);
    expect(result).toContain('INVERTED');
    expect(result).not.toContain('STEEP INVERSION');
  });

  it('classifies steep contango', () => {
    const steepContangoRows: IvTermRow[] = [
      {
        date: '2026-03-26',
        days: 1,
        implied_move_perc: '0.001',
        percentile: '10',
        volatility: '0.10',
      },
      {
        date: '2026-03-26',
        days: 30,
        implied_move_perc: '0.06',
        percentile: '60',
        volatility: '0.30',
      },
    ];
    const result = formatIvTermStructureForClaude(steepContangoRows);
    expect(result).toContain('STEEP CONTANGO');
  });

  describe('term structure shape guard', () => {
    const pair = (shortVol: string, longVol: string): IvTermRow[] => [
      {
        date: '2026-03-26',
        days: 1,
        implied_move_perc: '0.003',
        percentile: '50',
        volatility: shortVol,
      },
      {
        date: '2026-03-26',
        days: 30,
        implied_move_perc: '0.04',
        percentile: '50',
        volatility: longVol,
      },
    ];

    // The table rows still render; only the shape line needs two usable vols
    // with a positive 30D vol.
    it.each([
      ['a zero 30D vol', '0.2', '0'],
      ['an unparseable 30D vol', '0.2', 'abc'],
      ['an unparseable 0DTE vol', 'abc', '0.2'],
    ])('skips the shape line for %s', (_label, shortVol, longVol) => {
      const result = formatIvTermStructureForClaude(pair(shortVol, longVol));

      expect(result).not.toBeNull();
      expect(result).not.toContain('Term structure shape');
      expect(result).toContain('| 1 |');
      expect(result).toContain('| 30 |');
    });

    // The label reads the ratio as printed (2 decimals), so a ratio that
    // prints as a band's edge is on the edge's own side of it.
    it.each([
      ['0.3004', '0.2', '1.50', 'INVERTED (0DTE IV > 30D IV)'],
      ['0.3016', '0.2', '1.51', 'STEEP INVERSION'],
      ['0.2204', '0.2', '1.10', 'FLAT'],
      ['0.2216', '0.2', '1.11', 'INVERTED (0DTE IV > 30D IV)'],
      ['0.1804', '0.2', '0.90', 'CONTANGO (0DTE IV < 30D IV'],
      ['0.1816', '0.2', '0.91', 'FLAT'],
      ['0.1204', '0.2', '0.60', 'STEEP CONTANGO'],
      ['0.1216', '0.2', '0.61', 'CONTANGO (0DTE IV < 30D IV'],
    ])(
      '0DTE vol %s over 30D vol %s prints %s and reads %s',
      (shortVol, longVol, printed, label) => {
        const result = formatIvTermStructureForClaude(pair(shortVol, longVol));

        expect(result).toContain(`(0DTE/30D ratio: ${printed})`);
        expect(result).toContain(`Term structure shape: ${label}`);
      },
    );
  });

  it('handles single row (no term structure shape)', () => {
    const singleRow: IvTermRow[] = [
      {
        date: '2026-03-26',
        days: 7,
        implied_move_perc: '0.02',
        percentile: '50',
        volatility: '0.25',
      },
    ];
    const result = formatIvTermStructureForClaude(singleRow);
    expect(result).not.toBeNull();
    expect(result).not.toContain('Term structure shape');
  });
});
