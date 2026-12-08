// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockSchwabFetch, mockUwFetch, mockRedisGet, mockRedisSet } = vi.hoisted(
  () => ({
    mockSchwabFetch: vi.fn(),
    mockUwFetch: vi.fn(),
    mockRedisGet: vi.fn(),
    mockRedisSet: vi.fn(),
  }),
);

vi.mock('../_lib/schwab-fetch.js', () => ({ schwabFetch: mockSchwabFetch }));
vi.mock('../_lib/uw-fetch.js', () => ({ uwFetch: mockUwFetch }));
// Keep the real safeRedis / safeRedisVoid so "Redis down" exercises the
// production swallow + `redis.error` path; only the client is faked.
vi.mock('../_lib/redis.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/redis.js')>();
  return {
    ...actual,
    limiterRedis: { get: mockRedisGet, set: mockRedisSet },
  };
});
vi.mock('../_lib/sentry.js', () => ({
  metrics: { increment: vi.fn() },
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
}));
vi.mock('../_lib/logger.js', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  classifyVixRatio,
  fetchVixTermStructure,
  parseVixFuturesRegime,
  vixRatio,
} from '../_lib/vix-term-structure.js';
import logger from '../_lib/logger.js';
import { metrics, Sentry } from '../_lib/sentry.js';

// ── Fixtures ────────────────────────────────────────────────

// Friday 2026-10-02, 11:00 ET — the cash session is open.
const NOW = new Date('2026-10-02T15:00:00.000Z');
const VIX_TRADE_MS = NOW.getTime() - 30_000;
const VIX3M_TRADE_MS = NOW.getTime() - 90_000;
const CACHE_KEY = 'vix-term:uw-regime:v2';

function schwabQuote(
  lastPrice: number,
  tradeTime?: number,
  closePrice?: unknown,
) {
  return {
    assetMainType: 'INDEX',
    quote: { lastPrice, closePrice, tradeTime },
  };
}

function schwabOk(data: unknown) {
  return { ok: true as const, data };
}

/** Live quotes; closePrice = the prior session's close (16.39 / 18.58). */
function liveQuotes(vix = 16.5, vix3m = 18.6) {
  mockSchwabFetch.mockResolvedValueOnce(
    schwabOk({
      $VIX: schwabQuote(vix, VIX_TRADE_MS, 16.39),
      $VIX3M: schwabQuote(vix3m, VIX3M_TRADE_MS, 18.58),
    }),
  );
}

/**
 * The live UW shape (wrapped in `data`). Its market.vix / vix3m are
 * intraday values — deliberately different from the Schwab closes so a
 * test would catch them being used as the prior close.
 */
function uwWrapped(market: Record<string, unknown>) {
  return {
    data: {
      date: '2026-10-02',
      ticker: 'SPX',
      market,
      term_structure: { regime: 'contango' },
    },
  };
}

const UW_MARKET = {
  vix: 15.74,
  vix3m: 18.32,
  vix_curve_inverted: false,
  vix_futures_regime: 'contango',
};

/** uwFetch returns `extract(body)` for the module's `(b) => [b]` extractor. */
function uwReturns(body: unknown) {
  mockUwFetch.mockImplementationOnce(
    async (
      _key: string,
      _path: string,
      extract: (b: Record<string, unknown>) => unknown[],
    ) => extract(body as Record<string, unknown>),
  );
}

const ORIGINAL_ENV = process.env;

beforeEach(() => {
  vi.clearAllMocks();
  mockSchwabFetch.mockReset();
  mockUwFetch.mockReset();
  mockRedisGet.mockReset().mockResolvedValue(null);
  mockRedisSet.mockReset().mockResolvedValue('OK');
  process.env = { ...ORIGINAL_ENV, UW_API_KEY: 'test-uw-key' };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
  vi.useRealTimers();
});

// ── Pure helpers ────────────────────────────────────────────

describe('vixRatio', () => {
  it.each([
    [16.39, 18.58, 0.882],
    [18, 18, 1],
    [30, 25, 1.2],
  ])('vixRatio(%s, %s) = %s', (vix, vix3m, expected) => {
    expect(vixRatio(vix, vix3m)).toBe(expected);
  });

  it.each([
    [null, 18],
    [16, undefined],
    [0, 18],
    [16, 0],
    [-1, 18],
    [Number.NaN, 18],
    [16, Number.POSITIVE_INFINITY],
  ])('returns null for unusable inputs (%s, %s)', (vix, vix3m) => {
    expect(vixRatio(vix, vix3m)).toBeNull();
  });
});

describe('classifyVixRatio', () => {
  it.each([
    [0.8, 'CONTANGO'],
    [0.9, 'CONTANGO'], // ≤ 0.90 boundary is CONTANGO
    [0.901, 'FLAT'],
    [0.999, 'FLAT'],
    [1.0, 'BACKWARDATION'], // ≥ 1.00 boundary is BACKWARDATION
    [1.25, 'BACKWARDATION'],
  ] as const)('classifies %s as %s', (ratio, band) => {
    expect(classifyVixRatio(ratio)).toBe(band);
  });
});

describe('parseVixFuturesRegime', () => {
  it.each([
    ['contango', 'CONTANGO'],
    ['flat', 'FLAT'],
    ['backwardation', 'BACKWARDATION'],
    ['  Backwardation ', 'BACKWARDATION'],
  ] as const)('maps %j to %s', (label, band) => {
    expect(parseVixFuturesRegime(label)).toBe(band);
  });

  it.each(['inverted', 'super_contango', ''])(
    'returns null for unknown label %j',
    (label) => {
      expect(parseVixFuturesRegime(label)).toBeNull();
    },
  );
});

// ── fetchVixTermStructure ───────────────────────────────────

describe('fetchVixTermStructure', () => {
  it('returns the live ratio, the prior close from Schwab closePrice, and the UW label (cached 5 min)', async () => {
    liveQuotes(16.5, 18.6);
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result).toEqual({
      live: {
        vix: 16.5,
        vix3m: 18.6,
        ratio: 0.887,
        band: 'CONTANGO',
        // The older of the two trade times, so a lagging VIX3M shows.
        asOf: new Date(VIX3M_TRADE_MS).toISOString(),
      },
      // Schwab closePrice — not UW's intraday market.vix/vix3m.
      priorClose: { vix: 16.39, vix3m: 18.58, ratio: 0.882, band: 'CONTANGO' },
      futuresRegime: 'CONTANGO',
    });
    expect(mockSchwabFetch).toHaveBeenCalledWith(
      '/quotes?symbols=%24VIX%2C%24VIX3M&fields=quote',
    );
    expect(mockUwFetch).toHaveBeenCalledWith(
      'test-uw-key',
      '/stock/SPX/volatility/context',
      expect.any(Function),
    );
    expect(mockRedisSet).toHaveBeenCalledWith(
      CACHE_KEY,
      { ok: true, futuresRegime: 'CONTANGO' },
      { ex: 300 },
    );
    expect(metrics.increment).not.toHaveBeenCalled();
  });

  // ── Prior close (Schwab closePrice) ───────────────────────

  it('omits the prior close after the cash close, when closePrice may have rolled to today', async () => {
    vi.setSystemTime(new Date('2026-10-02T21:00:00.000Z')); // 5 PM ET
    liveQuotes();
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.priorClose).toBeNull();
    expect(result.live).not.toBeNull();
  });

  it('omits the prior close before the open and on a weekend', async () => {
    vi.setSystemTime(new Date('2026-10-02T12:00:00.000Z')); // 8 AM ET
    liveQuotes();
    uwReturns(uwWrapped(UW_MARKET));
    expect((await fetchVixTermStructure()).priorClose).toBeNull();

    vi.setSystemTime(new Date('2026-10-03T15:00:00.000Z')); // Saturday
    liveQuotes();
    uwReturns(uwWrapped(UW_MARKET));
    expect((await fetchVixTermStructure()).priorClose).toBeNull();
  });

  it('keeps the live reading when closePrice is missing or malformed', async () => {
    mockSchwabFetch.mockResolvedValueOnce(
      schwabOk({
        $VIX: schwabQuote(16.5, VIX_TRADE_MS),
        $VIX3M: schwabQuote(18.6, VIX3M_TRADE_MS, 'n/a'),
      }),
    );
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live?.ratio).toBe(0.887);
    expect(result.priorClose).toBeNull();
    expect(metrics.increment).not.toHaveBeenCalled();
  });

  // ── Live (Schwab) failure modes ───────────────────────────

  it('reports vix3m_quote_missing when Schwab omits $VIX3M (partial response), and still returns the label', async () => {
    mockSchwabFetch.mockResolvedValueOnce(
      schwabOk({
        $VIX: schwabQuote(16.5, VIX_TRADE_MS, 16.39),
        errors: { invalidSymbols: ['$VIX3M'] },
      }),
    );
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live).toBeNull();
    expect(result.priorClose).toBeNull();
    expect(result.futuresRegime).toBe('CONTANGO');
    expect(metrics.increment).toHaveBeenCalledWith(
      'vix_term.vix3m_quote_missing',
    );
    expect(metrics.increment).not.toHaveBeenCalledWith(
      'vix_term.live_unavailable',
    );
  });

  it('treats a $VIX3M entry with no lastPrice as missing', async () => {
    mockSchwabFetch.mockResolvedValueOnce(
      schwabOk({
        $VIX: schwabQuote(16.5, VIX_TRADE_MS),
        $VIX3M: { quote: {} },
      }),
    );
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live).toBeNull();
    expect(metrics.increment).toHaveBeenCalledWith(
      'vix_term.vix3m_quote_missing',
    );
  });

  // The once-per-ET-date guard is module state that outlives a test, so each
  // test here runs on its own ET dates, and a silent test starts on a date
  // the previous test did not use. Otherwise a test could pass on the guard
  // alone, without the path it names. Every date is in the cash session
  // unless the test is about the hours.
  describe('a missing $VIX3M quote raises one Sentry warning per ET date, in session', () => {
    const MESSAGE = 'vix term: Schwab returned no usable $VIX3M quote';
    /** `vix3mMissing()`'s response: $VIX there, $VIX3M absent, one error. */
    const CONTEXT = {
      level: 'warning',
      fingerprint: ['vix-term-vix3m-missing'],
      tags: { feature: 'vix_term' },
      extra: {
        schwabErrors: { invalidSymbols: ['$VIX3M'] },
        issues: [expect.objectContaining({ code: 'invalid_type', path: [] })],
        keys: ['$VIX', 'errors'],
      },
    };

    /** $VIX present, $VIX3M rejected: Schwab's partial response. */
    function vix3mMissing() {
      mockSchwabFetch.mockResolvedValueOnce(
        schwabOk({
          $VIX: schwabQuote(16.5, VIX_TRADE_MS, 16.39),
          errors: { invalidSymbols: ['$VIX3M'] },
        }),
      );
      uwReturns(uwWrapped(UW_MARKET));
    }

    it('sends one warning with the stable fingerprint and the feature tag', async () => {
      vi.setSystemTime(new Date('2026-11-02T15:00:00.000Z'));
      vix3mMissing();

      const result = await fetchVixTermStructure();

      expect(result.live).toBeNull();
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(MESSAGE, CONTEXT);
    });

    it('sends nothing for a second miss on the same ET date, and again on the next date', async () => {
      vi.setSystemTime(new Date('2026-11-03T15:00:00.000Z')); // 10 AM ET
      vix3mMissing();
      await fetchVixTermStructure();
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-11-03T20:00:00.000Z')); // 3 PM ET
      vix3mMissing();
      await fetchVixTermStructure();
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-11-04T15:00:00.000Z'));
      vix3mMissing();
      await fetchVixTermStructure();
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(2);
      expect(Sentry.captureMessage).toHaveBeenLastCalledWith(MESSAGE, CONTEXT);

      // Only the Sentry event is once a day: every miss still counts and logs.
      expect(metrics.increment).toHaveBeenCalledTimes(3);
      expect(metrics.increment).toHaveBeenCalledWith(
        'vix_term.vix3m_quote_missing',
      );
      expect(logger.warn).toHaveBeenCalledTimes(3);
    });

    it('carries the zod issues of a $VIX3M entry with no lastPrice, and the response keys', async () => {
      vi.setSystemTime(new Date('2026-11-05T15:00:00.000Z'));
      mockSchwabFetch.mockResolvedValueOnce(
        schwabOk({
          $VIX: schwabQuote(16.5, VIX_TRADE_MS),
          $VIX3M: { quote: {} },
        }),
      );
      uwReturns(uwWrapped(UW_MARKET));

      await fetchVixTermStructure();

      expect(Sentry.captureMessage).toHaveBeenCalledWith(MESSAGE, {
        level: 'warning',
        fingerprint: ['vix-term-vix3m-missing'],
        tags: { feature: 'vix_term' },
        extra: {
          schwabErrors: null,
          issues: [
            expect.objectContaining({
              code: 'invalid_type',
              path: ['quote', 'lastPrice'],
            }),
          ],
          keys: ['$VIX', '$VIX3M'],
        },
      });
    });

    it('sends nothing before the open, and leaves that ET date unspent for the session', async () => {
      vi.setSystemTime(new Date('2026-11-17T12:00:00.000Z')); // 7 AM ET
      vix3mMissing();
      await fetchVixTermStructure();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      // The metric still counts the miss: only the Sentry event is gated.
      expect(metrics.increment).toHaveBeenCalledWith(
        'vix_term.vix3m_quote_missing',
      );

      vi.setSystemTime(new Date('2026-11-17T15:00:00.000Z')); // 10 AM ET
      vix3mMissing();
      await fetchVixTermStructure();
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['after the close', '2026-11-18T22:00:00.000Z'], // 5 PM ET
      ['on a weekend', '2026-11-14T15:00:00.000Z'], // Saturday
    ])('sends nothing %s', async (_when, at) => {
      vi.setSystemTime(new Date(at));
      vix3mMissing();

      const result = await fetchVixTermStructure();

      expect(result.live).toBeNull();
      expect(metrics.increment).toHaveBeenCalledWith(
        'vix_term.vix3m_quote_missing',
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('keeps the result and the log when Sentry itself throws, and still spends the date', async () => {
      vi.setSystemTime(new Date('2026-11-16T15:00:00.000Z'));
      const boom = new Error('sentry transport down');
      vi.mocked(Sentry.captureMessage).mockImplementationOnce(() => {
        throw boom;
      });
      vix3mMissing();

      const result = await fetchVixTermStructure();

      expect(result.live).toBeNull();
      expect(result.priorClose).toBeNull();
      expect(result.futuresRegime).toBe('CONTANGO');
      // The missing-quote log is written before the send, so the throw
      // cannot skip it.
      expect(logger.warn).toHaveBeenCalledWith(
        { schwabErrors: { invalidSymbols: ['$VIX3M'] } },
        expect.stringContaining('no usable $VIX3M quote'),
      );
      // The throw lands in fetchSchwabQuotes's catch.
      expect(Sentry.captureException).toHaveBeenCalledWith(boom);
      expect(metrics.increment).toHaveBeenCalledWith(
        'vix_term.live_unavailable',
      );

      // The date was recorded before the send: the next poll does not retry.
      vix3mMissing();
      await fetchVixTermStructure();
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    });

    it('sends nothing when both quotes are valid', async () => {
      vi.setSystemTime(new Date('2026-11-12T15:00:00.000Z'));
      liveQuotes();
      uwReturns(uwWrapped(UW_MARKET));

      const result = await fetchVixTermStructure();

      expect(result.live).not.toBeNull();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('sends nothing when the Schwab login has lapsed', async () => {
      vi.setSystemTime(new Date('2026-11-13T15:00:00.000Z'));
      mockSchwabFetch.mockResolvedValueOnce({
        ok: false,
        error: '[SCHWAB_TOKEN_EXPIRED] re-auth',
        status: 401,
        code: 'SCHWAB_TOKEN_EXPIRED',
      });
      uwReturns(uwWrapped(UW_MARKET));

      const result = await fetchVixTermStructure();

      expect(result.live).toBeNull();
      expect(metrics.increment).toHaveBeenCalledWith(
        'vix_term.live_logged_out',
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });
  });

  it('reports live_unavailable and warns when the Schwab call fails', async () => {
    mockSchwabFetch.mockResolvedValueOnce({
      ok: false,
      error: '[SCHWAB_API_502] Schwab API error (502): bad gateway',
      status: 502,
      code: 'SCHWAB_API_502',
    });
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live).toBeNull();
    expect(result.futuresRegime).toBe('CONTANGO');
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.live_unavailable');
    expect(logger.warn).toHaveBeenCalledWith(
      { code: 'SCHWAB_API_502', status: 502 },
      expect.stringContaining('Schwab quote call failed'),
    );
  });

  it('counts a logged-out Schwab session quietly as live_logged_out (no warn per poll)', async () => {
    mockSchwabFetch.mockResolvedValueOnce({
      ok: false,
      error: '[SCHWAB_TOKEN_EXPIRED] re-auth',
      status: 401,
      code: 'SCHWAB_TOKEN_EXPIRED',
    });
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live).toBeNull();
    expect(result.priorClose).toBeNull();
    expect(result.futuresRegime).toBe('CONTANGO');
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.live_logged_out');
    expect(metrics.increment).not.toHaveBeenCalledWith(
      'vix_term.live_unavailable',
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('reports live_unavailable when $VIX itself is missing', async () => {
    mockSchwabFetch.mockResolvedValueOnce(
      schwabOk({ $VIX3M: schwabQuote(18.6, VIX3M_TRADE_MS) }),
    );
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live).toBeNull();
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.live_unavailable');
    expect(metrics.increment).not.toHaveBeenCalledWith(
      'vix_term.vix3m_quote_missing',
    );
  });

  // schwabFetch is typed to give `data: Record<string, unknown> | null`: a
  // null body must read as "no quotes", not throw on the lookup.
  it('reports live_unavailable, not a crash, when Schwab answers ok with a null body', async () => {
    mockSchwabFetch.mockResolvedValueOnce(schwabOk(null));
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live).toBeNull();
    // The UW label survives the missing quotes.
    expect(result.futuresRegime).toBe('CONTANGO');
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.live_unavailable');
    expect(metrics.increment).not.toHaveBeenCalledWith(
      'vix_term.vix3m_quote_missing',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      { issues: expect.any(Array) },
      'vix term: Schwab $VIX quote missing or malformed',
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('reports live_unavailable and captures when the Schwab fetch throws', async () => {
    // schwabFetch returns ok:false for every expected failure (a token-store
    // outage is SCHWAB_TOKEN_ERROR, a non-JSON 2xx body SCHWAB_API_BAD_BODY).
    // This guards an unexpected reject, a bug inside the helper.
    const unexpected = new Error('schwabFetch crashed');
    mockSchwabFetch.mockRejectedValueOnce(unexpected);
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live).toBeNull();
    expect(result.futuresRegime).toBe('CONTANGO');
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.live_unavailable');
    expect(Sentry.captureException).toHaveBeenCalledWith(unexpected);
  });

  it('stamps the live reading with the fetch time when a quote has no trade time', async () => {
    mockSchwabFetch.mockResolvedValueOnce(
      schwabOk({
        $VIX: schwabQuote(16.5),
        $VIX3M: schwabQuote(18.6, VIX3M_TRADE_MS),
      }),
    );
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live?.asOf).toBe(NOW.toISOString());
  });

  it('classifies a live inversion as BACKWARDATION', async () => {
    liveQuotes(28, 25);
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(result.live).toMatchObject({ ratio: 1.12, band: 'BACKWARDATION' });
  });

  // ── UW (regime label) failure modes ───────────────────────

  it('reports uw_error and caches the failure for 5 min when UW returns non-200', async () => {
    liveQuotes();
    mockUwFetch.mockRejectedValueOnce(
      new Error('UW API 403: {"reason":"route_not_permitted"}'),
    );

    const result = await fetchVixTermStructure();

    expect(result.futuresRegime).toBeNull();
    expect(result.live).not.toBeNull();
    expect(result.priorClose).not.toBeNull();
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.uw_error');
    expect(mockRedisSet).toHaveBeenCalledWith(
      CACHE_KEY,
      { ok: false },
      { ex: 300 },
    );
  });

  it('reports uw_error without calling UW when UW_API_KEY is unset', async () => {
    delete process.env.UW_API_KEY;
    liveQuotes();

    const result = await fetchVixTermStructure();

    expect(result.futuresRegime).toBeNull();
    expect(mockUwFetch).not.toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.uw_error');
  });

  it('accepts the unwrapped body shape the OpenAPI spec documents', async () => {
    liveQuotes();
    uwReturns({ date: '2026-10-02', ticker: 'SPX', market: UW_MARKET });

    const result = await fetchVixTermStructure();

    expect(result.futuresRegime).toBe('CONTANGO');
    expect(metrics.increment).not.toHaveBeenCalledWith('vix_term.uw_malformed');
  });

  it('reports uw_malformed for a wrapped body whose market block is the wrong type', async () => {
    liveQuotes();
    uwReturns({ data: { ticker: 'SPX', market: 'unavailable' } });

    const result = await fetchVixTermStructure();

    expect(result.futuresRegime).toBeNull();
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.uw_malformed');
    expect(mockRedisSet).toHaveBeenCalledWith(
      CACHE_KEY,
      { ok: false },
      { ex: 300 },
    );
  });

  it('reports uw_malformed for an unwrapped body with no market block', async () => {
    liveQuotes();
    uwReturns({ ticker: 'SPX', iv30: 0.138 });

    const result = await fetchVixTermStructure();

    expect(result.futuresRegime).toBeNull();
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.uw_malformed');
  });

  it('reports uw_malformed when the regime label has the wrong type', async () => {
    liveQuotes();
    uwReturns(uwWrapped({ ...UW_MARKET, vix_futures_regime: 1 }));

    const result = await fetchVixTermStructure();

    expect(result.futuresRegime).toBeNull();
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.uw_malformed');
  });

  it('reports a null regime label as uw_empty (not malformed) with a Sentry message', async () => {
    liveQuotes();
    uwReturns(uwWrapped({ ...UW_MARKET, vix_futures_regime: null }));

    const result = await fetchVixTermStructure();

    expect(result.futuresRegime).toBeNull();
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.uw_empty');
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'vix term: UW market block empty',
      'warning',
    );
    expect(metrics.increment).not.toHaveBeenCalledWith('vix_term.uw_malformed');
    expect(mockRedisSet).toHaveBeenCalledWith(
      CACHE_KEY,
      { ok: true, futuresRegime: null },
      { ex: 300 },
    );
  });

  it('reports a throw nothing inside the UW lookup handles as uw_error, and keeps the live reading', async () => {
    // fetchUwRegime's own steps all handle their failures, so only a throw
    // from outside them reaches its catch: here, Sentry throwing out of the
    // uw_empty branch.
    liveQuotes();
    uwReturns(uwWrapped({ ...UW_MARKET, vix_futures_regime: null }));
    const boom = new Error('sentry transport down');
    vi.mocked(Sentry.captureMessage).mockImplementationOnce(() => {
      throw boom;
    });

    const result = await fetchVixTermStructure();

    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(boom);
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.uw_empty');
    expect(metrics.increment).toHaveBeenCalledWith('vix_term.uw_error');
    // The label is lost, the Schwab reading is not.
    expect(result.futuresRegime).toBeNull();
    expect(result.live?.ratio).toBe(0.887); // 16.5 / 18.6, rounded to 3 places
    // The failed lookup was not cached.
    expect(mockRedisSet).not.toHaveBeenCalled();
  });

  it('reports regime_unrecognized for an unknown label', async () => {
    liveQuotes();
    uwReturns(uwWrapped({ ...UW_MARKET, vix_futures_regime: 'steep' }));

    const result = await fetchVixTermStructure();

    expect(result.futuresRegime).toBeNull();
    expect(result.live).not.toBeNull();
    expect(metrics.increment).toHaveBeenCalledWith(
      'vix_term.regime_unrecognized',
    );
  });

  // ── Redis cache ───────────────────────────────────────────

  it('serves a cached label without calling UW', async () => {
    liveQuotes();
    mockRedisGet.mockResolvedValueOnce({ ok: true, futuresRegime: 'FLAT' });

    const result = await fetchVixTermStructure();

    expect(mockRedisGet).toHaveBeenCalledWith(CACHE_KEY);
    expect(mockUwFetch).not.toHaveBeenCalled();
    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(result.futuresRegime).toBe('FLAT');
  });

  it('serves a cached failure as null without calling UW', async () => {
    liveQuotes();
    mockRedisGet.mockResolvedValueOnce({ ok: false });

    const result = await fetchVixTermStructure();

    expect(mockUwFetch).not.toHaveBeenCalled();
    expect(result.futuresRegime).toBeNull();
    expect(result.live).not.toBeNull();
  });

  it('refetches when the cached value no longer matches the schema', async () => {
    liveQuotes();
    mockRedisGet.mockResolvedValueOnce({ futuresRegime: 'SIDEWAYS' });
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(mockUwFetch).toHaveBeenCalledTimes(1);
    expect(result.futuresRegime).toBe('CONTANGO');
  });

  it('still returns the UW label when Redis is down (read and write fail)', async () => {
    liveQuotes();
    mockRedisGet.mockRejectedValueOnce(new Error('fetch failed'));
    mockRedisSet.mockRejectedValueOnce(new Error('fetch failed'));
    uwReturns(uwWrapped(UW_MARKET));

    const result = await fetchVixTermStructure();

    expect(mockUwFetch).toHaveBeenCalledTimes(1);
    expect(result.futuresRegime).toBe('CONTANGO');
    expect(result.live).not.toBeNull();
    expect(
      vi
        .mocked(metrics.increment)
        .mock.calls.filter(([name]) => name === 'redis.error'),
    ).toHaveLength(2);
  });

  // ── Per-source deadline ───────────────────────────────────

  describe('per-source deadline', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(NOW);
    });

    it('gives up on a hung Schwab call after 4 s and still returns the UW label', async () => {
      mockSchwabFetch.mockReturnValueOnce(new Promise(() => {}));
      uwReturns(uwWrapped(UW_MARKET));

      const pending = fetchVixTermStructure();
      await vi.advanceTimersByTimeAsync(4_000);
      const result = await pending;

      expect(result.live).toBeNull();
      expect(result.priorClose).toBeNull();
      expect(result.futuresRegime).toBe('CONTANGO');
      expect(metrics.increment).toHaveBeenCalledWith(
        'vix_term.live_unavailable',
      );
    });

    it('gives up on a hung UW call after 4 s without negative-caching it', async () => {
      liveQuotes();
      mockUwFetch.mockReturnValueOnce(new Promise(() => {}));

      const pending = fetchVixTermStructure();
      await vi.advanceTimersByTimeAsync(4_000);
      const result = await pending;

      expect(result.live).not.toBeNull();
      expect(result.futuresRegime).toBeNull();
      expect(metrics.increment).toHaveBeenCalledWith('vix_term.uw_error');
      // The abandoned call may still finish and fill the cache itself.
      expect(mockRedisSet).not.toHaveBeenCalled();
    });

    it('keeps a source that settles just inside the deadline', async () => {
      mockSchwabFetch.mockReturnValueOnce(
        new Promise((resolve) => {
          setTimeout(
            () =>
              resolve(
                schwabOk({
                  $VIX: schwabQuote(16.5, VIX_TRADE_MS),
                  $VIX3M: schwabQuote(18.6, VIX3M_TRADE_MS),
                }),
              ),
            3_999,
          );
        }),
      );
      uwReturns(uwWrapped(UW_MARKET));

      const pending = fetchVixTermStructure();
      await vi.advanceTimersByTimeAsync(3_999);
      const result = await pending;

      expect(result.live?.ratio).toBe(0.887);
      expect(metrics.increment).not.toHaveBeenCalled();
    });
  });
});
