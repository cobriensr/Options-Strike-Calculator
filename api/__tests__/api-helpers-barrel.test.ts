// @vitest-environment node

/**
 * The shape of the auth import graph: `guest-auth` imports `auth-helpers`, and
 * the `api-helpers` barrel is the one place that re-exports the guest guards.
 * `auth-helpers` re-exporting `guest-auth` too would close an import cycle
 * (auth-helpers -> guest-auth -> auth-helpers), so a guard on each side:
 *   - the four guest guards, and the three helpers `guest-auth` takes from
 *     `auth-helpers`, are still exposed by `api-helpers`, each the same
 *     function the defining module exports (the other names `api-helpers`
 *     exposes are not checked here);
 *   - `auth-helpers` exports none of the four guest guards.
 */

import { describe, it, expect, vi } from 'vitest';

// Mock at the module boundary what the barrel's other modules would otherwise
// reach (Redis, Schwab, UW, Sentry, botid), as api-helpers.test.ts does.
vi.mock('botid/server', () => ({
  checkBotId: vi.fn().mockResolvedValue({ isBot: false }),
}));
vi.mock('../_lib/redis.js', () => ({
  redis: { incr: vi.fn(), expire: vi.fn() },
  limiterRedis: { pipeline: vi.fn(), get: vi.fn() },
}));
vi.mock('../_lib/schwab.js', () => ({ getAccessToken: vi.fn() }));
vi.mock('../_lib/uw-concurrency.js', () => ({
  acquireConcurrencySlot: vi.fn(),
  releaseConcurrencySlot: vi.fn(),
}));
vi.mock('../_lib/sentry.js', () => ({
  metrics: { increment: vi.fn(), rateLimited: vi.fn() },
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
}));
vi.mock('../_lib/logger.js', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import * as apiHelpers from '../_lib/api-helpers.js';
import * as authHelpers from '../_lib/auth-helpers.js';
import * as guestAuth from '../_lib/guest-auth.js';

const GUEST_GUARDS = [
  'rejectIfNotOwnerOrGuest',
  'guardOwnerOrGuestEndpoint',
  'isOwnerOrGuest',
  'isGuest',
] as const;

// What guest-auth takes from auth-helpers, and so what api-helpers must still
// hand to its importers from there.
const OWNER_HELPERS = ['checkBot', 'isOwner', 'parseCookies'] as const;

describe('api-helpers barrel and the auth import graph', () => {
  it.each(GUEST_GUARDS)(
    'api-helpers re-exports %s as the guest-auth function',
    (name) => {
      expect(typeof guestAuth[name]).toBe('function');
      expect(apiHelpers[name]).toBe(guestAuth[name]);
    },
  );

  it.each(OWNER_HELPERS)(
    'api-helpers re-exports %s as the auth-helpers function',
    (name) => {
      expect(typeof authHelpers[name]).toBe('function');
      expect(apiHelpers[name]).toBe(authHelpers[name]);
    },
  );

  it.each(GUEST_GUARDS)(
    'auth-helpers does not export %s (it would import guest-auth back)',
    (name) => {
      expect(Object.keys(authHelpers)).not.toContain(name);
    },
  );
});
