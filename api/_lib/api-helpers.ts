/**
 * Barrel re-export of the four cohesive modules that replaced the
 * 866-LOC `api-helpers.ts` god-file (Phase 2 of
 * api-refactor-2026-05-02), plus four named guest-auth guards. Public
 * surface is unchanged — every existing
 * `import { x } from './api-helpers.js'` continues to work.
 *
 * Direct imports from the underlying modules are encouraged for new
 * code so reviewers can see at a glance which concern is in play:
 *
 *   - `./auth-helpers.js`  — owner cookie, bot, guards, rate-limit, cache
 *   - `./guest-auth.js`    — owner-or-guest guards (four names, see below)
 *   - `./uw-fetch.js`      — uwFetch + retry + concurrency map
 *   - `./cron-helpers.js`  — cronGuard + market hours + data quality
 *   - `./schwab-fetch.js`  — Schwab API wrapper + ApiResult
 */

export * from './auth-helpers.js';
export * from './uw-fetch.js';
export * from './cron-helpers.js';
export * from './schwab-fetch.js';

// ============================================================
// GUEST AUTH RE-EXPORTS
// ============================================================

// Endpoints that accept either owner sessions OR valid guest keys import
// these helpers via api-helpers (next to their existing rejectIfNotOwner
// imports) so the rename is a one-symbol swap. Logic lives in guest-auth.ts.
// Re-exported here, not from auth-helpers: guest-auth imports auth-helpers,
// so the re-export there made the two modules import each other.

export {
  rejectIfNotOwnerOrGuest,
  guardOwnerOrGuestEndpoint,
  isOwnerOrGuest,
  isGuest,
} from './guest-auth.js';
