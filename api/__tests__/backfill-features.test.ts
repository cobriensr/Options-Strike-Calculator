// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
  metrics: { request: vi.fn(() => vi.fn()) },
}));

const { mockGuardOwnerEndpoint, mockBuildFeaturesHandler } = vi.hoisted(() => ({
  mockGuardOwnerEndpoint: vi.fn(),
  mockBuildFeaturesHandler: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerEndpoint: mockGuardOwnerEndpoint,
}));

vi.mock('../cron/build-features.js', () => ({
  default: mockBuildFeaturesHandler,
}));

import handler from '../journal/backfill-features';
import { Sentry, metrics } from '../_lib/sentry.js';

describe('POST /api/journal/backfill-features', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    process.env = { ...originalEnv, CRON_SECRET: 'test-secret' };
    mockGuardOwnerEndpoint.mockResolvedValue(false);
    mockBuildFeaturesHandler.mockImplementation(async (_req, res) => {
      res.status(200).json({ dates: 5, featuresBuilt: 5, errors: 0 });
    });
  });

  it('rejects non-POST methods with 405', async () => {
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(405);
  });

  it('rejects bots with 403 (via guard)', async () => {
    mockGuardOwnerEndpoint.mockImplementationOnce(async (_req, res) => {
      res.status(403).json({ error: 'Access denied' });
      return true;
    });
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(403);
    expect(mockBuildFeaturesHandler).not.toHaveBeenCalled();
  });

  it('rejects non-owner with 401 (via guard)', async () => {
    mockGuardOwnerEndpoint.mockImplementationOnce(async (_req, res) => {
      res.status(401).json({ error: 'Not owner' });
      return true;
    });
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(mockBuildFeaturesHandler).not.toHaveBeenCalled();
  });

  it('returns 500 when CRON_SECRET is unset', async () => {
    delete process.env.CRON_SECRET;
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'CRON_SECRET not configured' });
  });

  it('forwards a synthetic GET request with backfill=true and bearer auth to the cron handler', async () => {
    const req = mockRequest({ method: 'POST', headers: { foo: 'bar' } });
    const res = mockResponse();
    await handler(req, res);

    expect(mockBuildFeaturesHandler).toHaveBeenCalledTimes(1);
    const forwardedReq = mockBuildFeaturesHandler.mock.calls[0]![0];
    expect(forwardedReq.method).toBe('GET');
    expect(forwardedReq.query.backfill).toBe('true');
    expect(forwardedReq.headers.authorization).toBe('Bearer test-secret');
    // Original headers preserved
    expect(forwardedReq.headers.foo).toBe('bar');
  });

  it('passes the cron handler response straight through', async () => {
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ dates: 5, featuresBuilt: 5 });
  });

  it('returns 500 with the error message, and reports it, when the cron handler throws before responding', async () => {
    const downstream = new Error('downstream');
    const done = vi.fn();
    vi.mocked(metrics.request).mockReturnValueOnce(done);
    mockBuildFeaturesHandler.mockRejectedValueOnce(downstream);
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    // headersSent is false, so the catch writes the 500.
    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'downstream' });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(downstream);
    expect(done).toHaveBeenCalledWith({ status: 500, error: 'unhandled' });
  });

  it('reports a throw after the cron handler already sent headers, without writing a second response', async () => {
    const late = new Error('failed mid-stream');
    const done = vi.fn();
    vi.mocked(metrics.request).mockReturnValueOnce(done);
    mockBuildFeaturesHandler.mockRejectedValueOnce(late);
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    res.headersSent = true;
    await handler(req, res);

    // The mock response starts at 200 / null; a second write would change both.
    expect(res._status).toBe(200);
    expect(res._json).toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(late);
    expect(done).toHaveBeenCalledWith({ status: 500, error: 'unhandled' });
  });

  it('answers a non-Error rejection with the generic message and still reports it', async () => {
    mockBuildFeaturesHandler.mockRejectedValueOnce('boom');
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Backfill failed' });
    expect(Sentry.captureException).toHaveBeenCalledWith('boom');
  });
});
