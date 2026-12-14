// @vitest-environment node

/**
 * Shared test helpers for API tests.
 * Provides mock factories for VercelRequest / VercelResponse.
 */

import { expect, vi } from 'vitest';
import type { VercelRequest, VercelResponse } from '@vercel/node';

/** The `cron.failure` tag of a cron wrapper's `cron_health` event. */
type CronHealthKind =
  | 'cron-exception'
  | 'cron-db-timeout'
  | 'cron-status-error'
  | 'cron-guard-failed'
  | 'cron-deadline';

/**
 * The capture context of the `cron_health` event a cron wrapper files for a
 * failed run (withCronInstrumentation / withCronCheckin), for
 * `expect(Sentry.captureMessage).toHaveBeenCalledWith(message, cronHealthEvent(job, kind))`.
 * It pins the per-job fingerprint, the level (a database timeout is a
 * warning, every other kind an error) and the four tags by name; `extra` is
 * whatever the run carried. The exact `extra` of each kind is pinned in
 * cron-instrumentation.test.ts.
 *
 * `alert` is the `cron.alert` tag (Phase 1c): `'open'` when the job's failure
 * streak has just reached its threshold, or when there is no streak (the
 * state store is off outside production, so a handler test with no
 * cron-state mock gets `'open'`); `'none'` for every other failure.
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phases 1b and 1c.
 */
export function cronHealthEvent(
  job: string,
  kind: CronHealthKind,
  alert: 'open' | 'none' = 'open',
) {
  return {
    level: kind === 'cron-db-timeout' ? 'warning' : 'error',
    fingerprint: ['cron-health', job],
    tags: {
      component: 'cron_health',
      'cron.job': job,
      'cron.failure': kind,
      'cron.alert': alert,
    },
    extra: expect.any(Object) as unknown,
  };
}

/** True for a `captureMessage` call that is a cron wrapper's cron_health event. */
export function isCronHealthCall(call: readonly unknown[]): boolean {
  const context = call[1] as { tags?: Record<string, unknown> } | undefined;
  return context?.tags?.component === 'cron_health';
}

/**
 * Stub for the Sentry isolation scope handed to `Sentry.withIsolationScope`
 * callbacks (see api/_lib/request-scope.ts). Returns a fresh object per call
 * so spy assertions don't bleed across tests. Mirrors the real scope surface
 * the wrapper touches: `setTransactionName` + `setTag`.
 */
export function isolationScopeStub() {
  return { setTransactionName: vi.fn(), setTag: vi.fn() };
}

export function mockRequest(
  overrides: Partial<VercelRequest> = {},
): VercelRequest {
  return {
    headers: {},
    query: {},
    ...overrides,
  } as unknown as VercelRequest;
}

export function mockResponse(): VercelResponse & {
  _status: number;
  _json: unknown;
  _headers: Record<string, string>;
  _redirectUrl: string;
  _redirectStatus: number;
  _body: string;
  _contentType: string;
  _chunks: string[];
  headersSent: boolean;
} {
  const res = {
    _status: 200,
    _json: null as unknown,
    _headers: {} as Record<string, string>,
    _redirectUrl: '',
    _redirectStatus: 0,
    _body: '',
    _contentType: '',
    _chunks: [] as string[],
    // Real Node responses flip this to true once the head has been
    // flushed. Tests that exercise the double-write guard set it manually.
    headersSent: false,
    // Real Vercel response sets `statusCode` when `status()` is called
    // (it's an Express-compatible setter). Mirror that so wrappers that
    // read `res.statusCode` directly behave the same in tests.
    statusCode: 200,
    status(code: number) {
      res._status = code;
      res.statusCode = code;
      return res;
    },
    json(data: unknown) {
      res._json = data;
      return res;
    },
    send(body: string) {
      res._body = body;
      return res;
    },
    write(chunk: string) {
      res._chunks.push(chunk);
      return true;
    },
    end() {
      return res;
    },
    setHeader(key: string, value: string) {
      res._headers[key] = value;
      return res;
    },
    redirect(status: number, url: string) {
      res._redirectStatus = status;
      res._redirectUrl = url;
      return res;
    },
  };
  return res as unknown as VercelResponse & typeof res;
}
