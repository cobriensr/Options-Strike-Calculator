// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cronHealthEvent,
  isCronHealthCall,
  mockRequest,
  mockResponse,
} from './helpers';

const { mockSql, mockSentryMessage, mockSentryException } = vi.hoisted(() => ({
  mockSql: vi.fn().mockResolvedValue([]),
  mockSentryMessage: vi.fn(),
  mockSentryException: vi.fn(),
}));

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// cronGuard reports a failed secret check through this module; its own
// test covers what it reports.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: mockSentryException,
    captureMessage: mockSentryMessage,
  },
  metrics: {},
}));

import handler, {
  decodeStrikes,
} from '../cron/populate-periscope-from-gexbot.js';

// Pick a Wednesday during RTH so isMarketHours() passes.
const MARKET_TIME = new Date('2026-05-27T18:00:00.000Z'); // 1pm CT Wed
const WEEKEND_TIME = new Date('2026-05-30T18:00:00.000Z'); // Sat

describe('decodeStrikes', () => {
  it('extracts strike + position-3 value from each mini_contract row', () => {
    const payload = {
      spot: 7513.32,
      mini_contracts: [
        [7375, 0, 0, 55.75, [75.14, 78.34, 77.22], 0, null],
        [7435, 1.158, 1.633, 6500.28, [3655.85, 2920.21, 1216.2], 0, null],
        [7290, 0, 0, -1295.76, [-3509.44, -2211.96, 286.84], 0, null],
      ],
    };
    const out = decodeStrikes(payload);
    expect(out).toEqual([
      { strike: 7375, value: 55.75 },
      { strike: 7435, value: 6500.28 },
      { strike: 7290, value: -1295.76 },
    ]);
  });

  it('rounds non-integer strikes (defensive, GEXBot uses integers)', () => {
    const out = decodeStrikes({
      mini_contracts: [[7435.4, 0, 0, 42, [], 0, null]],
    });
    expect(out).toEqual([{ strike: 7435, value: 42 }]);
  });

  it('drops rows where strike or value is non-finite', () => {
    const out = decodeStrikes({
      mini_contracts: [
        [7435, 0, 0, NaN, [], 0, null],
        [null, 0, 0, 100, [], 0, null],
        [7290, 0, 0, 100, [], 0, null],
      ],
    });
    expect(out).toEqual([{ strike: 7290, value: 100 }]);
  });

  it('returns empty array on missing or non-array mini_contracts', () => {
    expect(decodeStrikes({})).toEqual([]);
    expect(decodeStrikes({ mini_contracts: undefined })).toEqual([]);
    expect(decodeStrikes({ mini_contracts: 'oops' as unknown as [] })).toEqual(
      [],
    );
  });

  it('drops rows shorter than 4 elements', () => {
    const out = decodeStrikes({
      mini_contracts: [
        [7435, 0, 0], // too short
        [7290, 0, 0, 100, []],
      ],
    });
    expect(out).toEqual([{ strike: 7290, value: 100 }]);
  });
});

describe('populate-periscope-from-gexbot handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    process.env = { ...originalEnv };
    vi.setSystemTime(MARKET_TIME);
    process.env.CRON_SECRET = 'test-secret';
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = originalEnv;
  });

  it('skips outside the GexBot live window (cronGuard auto-gates via isGexbotLiveCt)', async () => {
    vi.setSystemTime(WEEKEND_TIME);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
  });

  it('skips after the cash close (16:30 ET) without querying or warning', async () => {
    // 20:30 UTC = 16:30 ET (15:30 CT). GexBot's snapshot is frozen at the
    // 16:00 ET close, so the upstream fetch crons stop at 16:01 ET — a
    // populate run here would only find stale rows and warn "no fresh row".
    vi.setSystemTime(new Date('2026-05-27T20:30:00.000Z'));
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    expect(mockSql).not.toHaveBeenCalled();
    expect(mockSentryMessage).not.toHaveBeenCalled();
  });

  it('treats an all-panels miss in the first minutes after the open as a skipped warm-up, not a Sentry warning', async () => {
    // 13:31 UTC = 09:31 ET. The 09:30 populate run races the same-minute
    // strikes insert, so no row falls inside the 5-min staleness window
    // (D9: daily "3 panel(s) failed" at 13:30:16 UTC).
    vi.setSystemTime(new Date('2026-05-27T13:31:00.000Z'));
    mockSql.mockResolvedValue([]); // every panel SELECT: no fresh row
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'skipped',
      rows: 0,
      panelsWritten: 0,
    });
    expect(mockSql).toHaveBeenCalledTimes(3); // 3 SELECTs, no INSERTs
    expect(mockSentryMessage).not.toHaveBeenCalled();
  });

  it('warns again once the warm-up ends (all-panels miss at 09:33 ET)', async () => {
    // Boundary: the warm-up covers 09:30–09:32 ET only (sinceOpen < 3).
    vi.setSystemTime(new Date('2026-05-27T13:33:00.000Z')); // 09:33 ET
    mockSql.mockResolvedValue([]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({ status: 'error', panelsWritten: 0 });
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'populate-periscope-from-gexbot: 3 panel(s) failed',
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['populate-periscope-from-gexbot', 'panels-failed'],
      }),
    );
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'Cron populate-periscope-from-gexbot returned status error',
      cronHealthEvent('populate-periscope-from-gexbot', 'cron-status-error'),
    );
  });

  it('still warns on an all-panels miss mid-session (11:00 ET)', async () => {
    vi.setSystemTime(new Date('2026-05-27T15:00:00.000Z')); // 11:00 ET
    mockSql.mockResolvedValue([]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'error', panelsWritten: 0 });
    // The cron's one warning, plus the wrapper's cron_health event for the
    // returned error.
    const calls = mockSentryMessage.mock.calls;
    expect(calls.filter((c) => !isCronHealthCall(c))).toHaveLength(1);
    expect(calls.filter(isCronHealthCall)).toEqual([
      [
        'Cron populate-periscope-from-gexbot returned status error',
        cronHealthEvent('populate-periscope-from-gexbot', 'cron-status-error'),
      ],
    ]);
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'populate-periscope-from-gexbot: 3 panel(s) failed',
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['populate-periscope-from-gexbot', 'panels-failed'],
      }),
    );
  });

  it('still warns on a partial miss during the open warm-up', async () => {
    // Only an ALL-panels miss is the open race; one stale panel at 09:31
    // ET while the others are fresh is a real gap and must page as before.
    vi.setSystemTime(new Date('2026-05-27T13:31:00.000Z'));
    const fresh = new Date(Date.now() - 30_000);
    const payload = { mini_contracts: [[7435, 0, 0, 100, [], 0, null]] };
    mockSql
      .mockResolvedValueOnce([{ captured_at: fresh, raw_response: payload }])
      .mockResolvedValueOnce([{ strike: 7435 }])
      .mockResolvedValueOnce([]) // charm: no fresh row
      .mockResolvedValueOnce([{ captured_at: fresh, raw_response: payload }])
      .mockResolvedValueOnce([{ strike: 7435 }]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({ status: 'partial', panelsWritten: 2 });
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'populate-periscope-from-gexbot: 1 panel(s) failed',
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['populate-periscope-from-gexbot', 'panels-failed'],
      }),
    );
  });

  it('returns 500 and reports to Sentry when the periscope_snapshots INSERT rejects', async () => {
    const fresh = new Date(MARKET_TIME.getTime() - 60_000);
    mockSql
      .mockResolvedValueOnce([
        {
          captured_at: fresh,
          raw_response: { mini_contracts: [[7435, 0, 0, 100, [], 0, null]] },
        },
      ])
      .mockRejectedValueOnce(new Error('neon: connection terminated'));
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(mockSentryException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'neon: connection terminated' }),
    );
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'Cron populate-periscope-from-gexbot threw Error',
      cronHealthEvent('populate-periscope-from-gexbot', 'cron-exception'),
    );
  });

  it('rejects without CRON_SECRET', async () => {
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
  });

  it('writes 3 panels when all GEXBot captures are fresh', async () => {
    const freshTimestamp = new Date(MARKET_TIME.getTime() - 60_000); // 1 min ago
    const samplePayload = {
      spot: 7513.32,
      mini_contracts: [
        [7375, 0, 0, 55.75, [], 0, null],
        [7435, 1.16, 1.63, 6500.28, [], 0, null],
      ],
    };
    // SELECT returns one row per panel; INSERT RETURNING returns inserted strikes.
    mockSql
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: samplePayload },
      ]) // SELECT gamma_zero
      .mockResolvedValueOnce([{ strike: 7375 }, { strike: 7435 }]) // INSERT gamma
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: samplePayload },
      ])
      .mockResolvedValueOnce([{ strike: 7375 }, { strike: 7435 }])
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: samplePayload },
      ])
      .mockResolvedValueOnce([{ strike: 7375 }, { strike: 7435 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 6,
      panelsWritten: 3,
    });
    // 3 SELECTs + 3 INSERTs = 6 SQL calls
    expect(mockSql).toHaveBeenCalledTimes(6);
  });

  it("writes every panel in GEXBot's own sign (gamma not negated) and tags the rows source = 'gexbot'", async () => {
    const freshTimestamp = new Date(MARKET_TIME.getTime() - 60_000);
    const payload = {
      mini_contracts: [
        [7375, 0, 0, 55.75, [], 0, null],
        [7435, 0, 0, 6500.28, [], 0, null],
        [7290, 0, 0, -1295.76, [], 0, null],
      ],
    };
    const inserted = [{ strike: 7375 }, { strike: 7435 }, { strike: 7290 }];
    mockSql
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: payload },
      ])
      .mockResolvedValueOnce(inserted)
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: payload },
      ])
      .mockResolvedValueOnce(inserted)
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: payload },
      ])
      .mockResolvedValueOnce(inserted);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._json).toMatchObject({ status: 'success', rows: 9 });

    // The tagged-template mock sees (strings, ...params) per query.
    const inserts = mockSql.mock.calls
      .map(([strings, ...params]) => ({
        text: (strings as TemplateStringsArray).join('$'),
        params: params as unknown[],
      }))
      .filter((q) => q.text.includes('INSERT INTO periscope_snapshots'));
    expect(inserts).toHaveLength(3);

    const byPanel = new Map(
      inserts.map((q) => {
        const panel = q.params.find(
          (p) => p === 'gamma' || p === 'charm' || p === 'vanna',
        );
        const [strikes, values] = q.params.filter(Array.isArray);
        return [panel, { q, strikes, values }];
      }),
    );
    const raw = [55.75, 6500.28, -1295.76];
    expect(byPanel.get('gamma')?.strikes).toEqual([7375, 7435, 7290]);
    // D1 revised (2026-10-29): GEXBot's taker-side sign, never negated.
    expect(byPanel.get('gamma')?.values).toEqual(raw);
    expect(byPanel.get('charm')?.values).toEqual(raw);
    expect(byPanel.get('vanna')?.values).toEqual(raw);
    for (const { q } of byPanel.values()) {
      expect(q.text).toMatch(/\bsource\b/);
      expect(q.params).toContain('gexbot');
    }
  });

  it('reports partial status when some panels missing fresh data', async () => {
    const freshTimestamp = new Date(MARKET_TIME.getTime() - 60_000);
    const samplePayload = {
      mini_contracts: [[7435, 0, 0, 100, [], 0, null]],
    };
    mockSql
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: samplePayload },
      ])
      .mockResolvedValueOnce([{ strike: 7435 }])
      .mockResolvedValueOnce([]) // charm: no fresh row
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: samplePayload },
      ])
      .mockResolvedValueOnce([{ strike: 7435 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'partial', panelsWritten: 2 });
    expect(mockSentryMessage).toHaveBeenCalled();
  });

  it('names a panel whose payload decodes to no strikes, writes nothing for it and warns', async () => {
    const fresh = new Date(MARKET_TIME.getTime() - 60_000);
    const payload = { mini_contracts: [[7435, 0, 0, 100, [], 0, null]] };
    mockSql
      .mockResolvedValueOnce([{ captured_at: fresh, raw_response: {} }]) // gamma: nothing to decode
      .mockResolvedValueOnce([{ captured_at: fresh, raw_response: payload }]) // charm
      .mockResolvedValueOnce([{ strike: 7435 }])
      .mockResolvedValueOnce([{ captured_at: fresh, raw_response: payload }]) // vanna
      .mockResolvedValueOnce([{ strike: 7435 }]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      panelsWritten: 2,
      rows: 2,
      errors: ['gamma_zero: no strikes decoded from payload'],
    });
    // 3 SELECTs and 2 INSERTs: no INSERT for the gamma panel.
    const insertedPanels = mockSql.mock.calls
      .filter(([strings]) =>
        (strings as TemplateStringsArray)
          .join('')
          .includes('INSERT INTO periscope_snapshots'),
      )
      .map(([, ...params]) =>
        params.find(
          (p) => typeof p === 'string' && /^(gamma|charm|vanna)$/.test(p),
        ),
      );
    expect(insertedPanels).toEqual(['charm', 'vanna']);
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'populate-periscope-from-gexbot: 1 panel(s) failed',
      expect.objectContaining({
        level: 'warning',
        extra: { errors: ['gamma_zero: no strikes decoded from payload'] },
      }),
    );
  });

  it('reports error, not success, when no panel decodes to a strike', async () => {
    const fresh = new Date(MARKET_TIME.getTime() - 60_000);
    mockSql.mockResolvedValue([{ captured_at: fresh, raw_response: {} }]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._json).toMatchObject({
      status: 'error',
      panelsWritten: 0,
      rows: 0,
      errors: [
        'gamma_zero: no strikes decoded from payload',
        'charm_zero: no strikes decoded from payload',
        'vanna_zero: no strikes decoded from payload',
      ],
    });
    expect(mockSql).toHaveBeenCalledTimes(3); // the SELECTs only
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'populate-periscope-from-gexbot: 3 panel(s) failed',
      expect.objectContaining({ level: 'warning' }),
    );
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'Cron populate-periscope-from-gexbot returned status error',
      cronHealthEvent('populate-periscope-from-gexbot', 'cron-status-error'),
    );
  });

  describe('the CT timeframe label of a written slice', () => {
    /** Run with only the gamma panel fresh (captured at `capturedAt`) and return its bound timeframe. */
    async function gammaTimeframe(capturedAtIso: string): Promise<unknown> {
      vi.setSystemTime(new Date(Date.parse(capturedAtIso) + 60_000));
      mockSql
        .mockResolvedValueOnce([
          {
            captured_at: new Date(capturedAtIso),
            raw_response: { mini_contracts: [[7435, 0, 0, 100, [], 0, null]] },
          },
        ])
        .mockResolvedValueOnce([{ strike: 7435 }])
        .mockResolvedValueOnce([]) // charm: no fresh row
        .mockResolvedValueOnce([]); // vanna: no fresh row
      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        mockResponse(),
      );
      const insert = mockSql.mock.calls.find(([strings]) =>
        (strings as TemplateStringsArray)
          .join('')
          .includes('INSERT INTO periscope_snapshots'),
      );
      expect(insert, 'expected a periscope_snapshots INSERT').toBeDefined();
      // (strings, capturedAt, expiry, panel, strikes, values, timeframe, source)
      return insert![6];
    }

    it.each([
      ['13:27 CT, mid-slot', '2026-05-27T18:27:00.000Z', '13:20 - 13:30'],
      [
        '13:50 CT, the slot that ends on the hour',
        '2026-05-27T18:50:00.000Z',
        '13:50 - 14:00',
      ],
    ])('labels the slot that contains %s', async (_label, iso, label) => {
      expect(await gammaTimeframe(iso)).toBe(label);
    });

    // The platform always sends an hour and a minute part; the label falls back
    // to 0 for a part it lacks. The stub drops one part of the CT formatter's
    // read and leaves every other formatter (the ET gate) alone.
    it.each([
      ['hour', 'hour', '00:20 - 00:30'],
      ['minute', 'minute', '13:00 - 13:10'],
    ])('reads a missing %s part as 0', async (_label, dropped, label) => {
      const real = Intl.DateTimeFormat.prototype.formatToParts;
      const spy = vi
        .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
        .mockImplementation(function (
          this: Intl.DateTimeFormat,
          date?: Date | number,
        ) {
          const parts = real.call(this, date);
          return this.resolvedOptions().timeZone === 'America/Chicago'
            ? parts.filter((p) => p.type !== dropped)
            : parts;
        });
      try {
        expect(await gammaTimeframe('2026-05-27T18:27:00.000Z')).toBe(label);
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('reports partial (not error) when only one of three panels is written', async () => {
    const freshTimestamp = new Date(MARKET_TIME.getTime() - 60_000);
    const samplePayload = {
      mini_contracts: [[7435, 0, 0, 100, [], 0, null]],
    };
    mockSql
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: samplePayload },
      ])
      .mockResolvedValueOnce([{ strike: 7435 }])
      .mockResolvedValueOnce([]) // charm: no fresh row
      .mockResolvedValueOnce([]); // vanna: no fresh row

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({ status: 'partial', panelsWritten: 1 });
  });

  it('names a JSON-null capture in the reported errors, reports partial, and still writes the other panels', async () => {
    // raw_response is NOT NULL jsonb, which a JSON `null` satisfies. The
    // decoder used to throw on it (TypeError), aborting the run with a 500
    // before the vanna panel was read.
    const freshTimestamp = new Date(MARKET_TIME.getTime() - 60_000);
    const samplePayload = {
      mini_contracts: [[7435, 0, 0, 100, [], 0, null]],
    };
    mockSql
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: samplePayload },
      ]) // SELECT gamma_zero
      .mockResolvedValueOnce([{ strike: 7435 }]) // INSERT gamma
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: null },
      ]) // SELECT charm_zero: a JSON-null capture, so no INSERT
      .mockResolvedValueOnce([
        { captured_at: freshTimestamp, raw_response: samplePayload },
      ]) // SELECT vanna_zero
      .mockResolvedValueOnce([{ strike: 7435 }]); // INSERT vanna

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    const expectedErrors = ['charm_zero: no strikes decoded from payload'];
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      rows: 2,
      panelsWritten: 2,
      errors: expectedErrors,
    });
    // 3 SELECTs + the gamma and vanna INSERTs; none for the null charm row.
    expect(mockSql).toHaveBeenCalledTimes(5);
    expect(mockSentryException).not.toHaveBeenCalled();
    expect(mockSentryMessage).toHaveBeenCalledTimes(1);
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'populate-periscope-from-gexbot: 1 panel(s) failed',
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['populate-periscope-from-gexbot', 'panels-failed'],
        extra: { errors: expectedErrors },
      }),
    );
  });
});
